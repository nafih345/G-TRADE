"""Sales screens' read paths: query budgets that must not grow with the number of rows.

Hosted, every SQL query is a network round trip to the database (Render → Neon), so a list whose
query count grows per row costs seconds. These seed production-like volumes and pin each read to a
constant number of queries. Set PERF_REPORT=1 to print counts, timings and payload sizes.
"""
import os
import time
from datetime import date, timedelta
from decimal import Decimal

from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APITestCase

from apps.products.models import Product
from apps.sales.models import Customer, EyeExamination, Invoice, InvoiceItem, Payment, Service

N_PRODUCTS = 600
N_CUSTOMERS = 300
N_INVOICES = 240


def seed():
    today = date(2026, 12, 1)
    products = Product.objects.bulk_create([
        Product(name=f'Frame {i}', sku=f'SKU-{i}', cost_price=Decimal('400'), retail_price=Decimal('900'),
                stock=5, barcode=f'89000{i:05d}', category_name='Frames' if i % 2 else 'Lens')
        for i in range(N_PRODUCTS)])
    customers = Customer.objects.bulk_create([
        Customer(name=f'Patient {i}', phone=f'90000{i:05d}', patient_code=f'P-{1000 + i}')
        for i in range(N_CUSTOMERS)])
    EyeExamination.objects.bulk_create([
        EyeExamination(customer=customers[i], patient_name=customers[i].name)
        for i in range(0, N_CUSTOMERS, 2)])
    invoices = Invoice.objects.bulk_create([
        Invoice(invoice_number=f'INV-{i:05d}', invoice_date=today - timedelta(days=i % 60),
                customer=customers[i % N_CUSTOMERS], customer_name=customers[i % N_CUSTOMERS].name,
                document_type=('ORDER', 'INVOICE', 'QUOTATION')[i % 3], status='PARTIAL',
                total_amount=Decimal('1800'), net_amount=Decimal('1800'), paid_amount=Decimal('500'))
        for i in range(N_INVOICES)])
    InvoiceItem.objects.bulk_create([
        InvoiceItem(invoice=inv, product=products[(i * 2 + k) % N_PRODUCTS], quantity=1,
                    unit_price=Decimal('900'), subtotal=Decimal('900'))
        for i, inv in enumerate(invoices) for k in range(2)])
    Payment.objects.bulk_create([
        Payment(invoice=inv, customer=inv.customer, amount=Decimal('500'), payment_date=today,
                method='Cash', receipt_no=f'RCPT-{i:05d}')
        for i, inv in enumerate(invoices)])
    Service.objects.bulk_create([Service(name=f'Service {i}', service_code=f'SV{i}', default_price=Decimal('100')) for i in range(10)])
    return invoices


class SalesReadPathBudgets(APITestCase):
    @classmethod
    def setUpTestData(cls):
        cls.invoices = seed()

    def measure(self, url):
        with CaptureQueriesContext(connection) as ctx:
            t0 = time.perf_counter()
            res = self.client.get(url)
            elapsed = time.perf_counter() - t0
        self.assertEqual(res.status_code, 200, res.content[:500])
        if os.environ.get('PERF_REPORT'):
            print(f'\nPERF {url:70s} queries={len(ctx.captured_queries):4d} '
                  f'ms={elapsed * 1000:7.0f} bytes={len(res.content):9d}')
        return len(ctx.captured_queries), res

    def test_report(self):
        inv = self.invoices[0]
        for url in [
            '/api/sales/invoices/?page=1&page_size=500',
            '/api/sales/invoices/?page=1&page_size=50',
            f'/api/sales/invoices/{inv.pk}/',
            '/api/sales/customers/?page=1&page_size=500',
            '/api/sales/payments/?page=1&page_size=500',
            '/api/sales/eye-examinations/',
            '/api/products/products/',
            '/api/products/products/?page=1&page_size=50&search=Frame 1',
            '/api/sales/services/',
        ]:
            self.measure(url)

    def test_list_queries_do_not_grow_with_rows(self):
        for base in ('/api/sales/invoices/', '/api/sales/customers/', '/api/sales/payments/'):
            small, _ = self.measure(f'{base}?page=1&page_size=10')
            large, res = self.measure(f'{base}?page=1&page_size=500')
            self.assertEqual(small, large, base)
            self.assertLessEqual(large, 10, base)
            self.assertGreater(len(res.json()['results']), 10, base)

    def test_invoice_rows_carry_authoritative_totals(self):
        """The Orders / Dashboard rows are drawn straight from these figures — never estimated."""
        _, res = self.measure('/api/sales/invoices/?page=1&page_size=5')
        row = res.json()['results'][0]
        for key in ('net_amount', 'total_amount', 'paid_amount', 'balance_due', 'payment_status', 'items'):
            self.assertIn(key, row)
        self.assertEqual(row['net_amount'], '1800.00')
        self.assertEqual(row['balance_due'], '1300.00')
        self.assertEqual(len(row['items']), 2)

    def test_server_timing_header(self):
        res = self.client.get('/api/sales/services/')
        header = res.headers.get('Server-Timing', '')
        self.assertRegex(header, r'^db;dur=[\d.]+;desc="\d+ queries", app;dur=[\d.]+$')

    def test_summary_view_matches_full_rows(self):
        """?view=summary carries the same stored figures as the full list, only fewer fields."""
        from apps.sales.views import INVOICE_ITEM_SUMMARY_FIELDS, INVOICE_SUMMARY_FIELDS
        q_full, full = self.measure('/api/sales/invoices/?page=1&page_size=200')
        q_sum, summary = self.measure('/api/sales/invoices/?page=1&page_size=200&view=summary')
        self.assertEqual(q_sum, q_full)
        self.assertLess(len(summary.content), len(full.content) * 0.75)
        full_rows = {r['id']: r for r in full.json()['results']}
        for row in summary.json()['results']:
            self.assertEqual(set(row), set(INVOICE_SUMMARY_FIELDS))
            whole = full_rows[row['id']]
            for key in INVOICE_SUMMARY_FIELDS:
                if key != 'items':
                    self.assertEqual(row[key], whole[key], key)
            self.assertEqual(len(row['items']), len(whole['items']))
            for line, whole_line in zip(row['items'], whole['items']):
                self.assertEqual(set(line), set(INVOICE_ITEM_SUMMARY_FIELDS))
                self.assertEqual(line, {k: whole_line[k] for k in INVOICE_ITEM_SUMMARY_FIELDS})

    def test_summary_view_is_list_only(self):
        inv = self.invoices[0]
        res = self.client.get(f'/api/sales/invoices/{inv.pk}/?view=summary')
        self.assertIn('payment_splits', res.json())  # the detail stays whole
