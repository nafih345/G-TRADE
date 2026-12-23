"""New Sale "Apply Discount to All Products" (bulk discount) on the server.

The bulk discount is not a second discount system: the browser writes it into each line's own
`discount` (so bill_math prices, taxes and books it exactly like a typed discount) and also sends
`bulk_discount` = the part of that discount that came from the bulk operation. The server stores
that part in InvoiceItem.bulk_discount_share (inside discount_amount, never on top of it) and
refuses impossible line discounts. Frontend twin: src/utils/__tests__/bulkDiscount.test.js.
"""
from decimal import Decimal as D

from django.test import TestCase
from rest_framework.test import APIClient

from apps.sales.models import Invoice, InvoiceItem

from .test_service_tax_discount import URL, ServiceBillTestMixin, balanced, code, live_journal, net_lines


def product(price, discount=0, bulk=None, tax_rate=0, qty=1, name='Frame'):
    line = {'service': None, 'item_type': 'PRODUCT', 'description': name, 'quantity': qty,
            'unit_price': price, 'discount': discount, 'tax_rate': tax_rate,
            'tax_amount': 999, 'subtotal': 999}   # stale client figures — the server re-prices
    if bulk is not None:
        line['bulk_discount'] = bulk
    return line


class BulkDiscountBillTests(ServiceBillTestMixin, TestCase):
    def setUp(self):
        self.client = APIClient()

    def post_raw(self, items, **extra):
        body = {'document_type': 'INVOICE', 'invoice_date': '2026-12-23', 'status': 'UNPAID',
                'customer_name': 'Anjali Menon', 'total_amount': 1, 'tax_amount': 1, 'discount_amount': 0,
                'net_amount': 1, 'bill_discount': 0, 'items': items, **extra}
        return self.client.post(URL, body, format='json')

    # --- calculation + storage -------------------------------------------------------------

    def test_same_discount_on_10_products_books_one_discount(self):
        # 10 products x Rs 1,000, Rs 50 bulk discount each = Rs 500 off, Rs 9,500 payable.
        inv = self.bill([product(1000, discount=50, bulk=50, name=f'Frame {i}') for i in range(10)])
        self.assertEqual((inv.total_amount, inv.discount_amount, inv.net_amount),
                         (D('10000.00'), D('500.00'), D('9500.00')))
        items = list(inv.items.all())
        self.assertTrue(all(it.discount_amount == D('50.00') and it.bulk_discount_share == D('50.00') for it in items))
        je = live_journal(inv.pk).get()
        self.assertTrue(balanced(je))
        # Discount Allowed carries the Rs 500 once — the bulk share is not booked again.
        self.assertEqual(net_lines(je), {code('RETAIL_RECEIVABLE'): D('9500.00'),
                                         code('DISCOUNT_ALLOWED'): D('500.00'),
                                         code('RETAIL_SALES'): D('-10000.00')})

    def test_distributed_total_over_different_prices_reconciles_exactly(self):
        # Rs 500 split over 300 / 700 / 1000 / 1333 (as the browser's planBulkDiscount does).
        shares = ['45.00', '105.01', '150.02', '199.97']   # = bulkDiscount.test.js
        prices = [300, 700, 1000, 1333]
        inv = self.bill([product(p, discount=s, bulk=s) for p, s in zip(prices, shares)])
        self.assertEqual(inv.discount_amount, D('500.00'))
        self.assertEqual(sum((it.bulk_discount_share for it in inv.items.all()), D('0')), D('500.00'))
        self.assertEqual(inv.net_amount, D(sum(prices)) - D('500.00'))

    def test_own_plus_bulk_on_one_line_taxes_the_discounted_base(self):
        # Rs 1,000 at 18%: own Rs 100 + bulk Rs 50 = Rs 150 off -> 850 + 153 tax = 1,003.
        inv = self.bill([product(1000, discount=150, bulk=50, tax_rate=18)])
        it = inv.items.get()
        self.assertEqual((it.discount_amount, it.bulk_discount_share, it.tax_amount, it.subtotal),
                         (D('150.00'), D('50.00'), D('153.00'), D('1003.00')))
        self.assertEqual((inv.discount_amount, inv.tax_amount, inv.net_amount),
                         (D('150.00'), D('153.00'), D('1003.00')))
        je = live_journal(inv.pk).get()
        self.assertTrue(balanced(je))
        self.assertEqual(net_lines(je)[code('DISCOUNT_ALLOWED')], D('150.00'))
        self.assertEqual(net_lines(je)[code('GST_OUTPUT')], D('-153.00'))

    def test_bulk_and_bill_discount_together_count_once_each(self):
        inv = self.bill([product(1000, discount=100, bulk=100), product(1000, discount=0)], bill_discount=90)
        # line discounts 100 + bill discount 90 = 190
        self.assertEqual((inv.discount_amount, inv.bill_discount, inv.net_amount),
                         (D('190.00'), D('90.00'), D('1810.00')))
        self.assertEqual(net_lines(live_journal(inv.pk).get())[code('DISCOUNT_ALLOWED')], D('190.00'))

    def test_line_without_bulk_key_keeps_null_share(self):
        inv = self.bill([product(500, discount=20)])
        self.assertIsNone(inv.items.get().bulk_discount_share)

    def test_zero_price_line_with_no_discount_is_accepted(self):
        inv = self.bill([product(0, discount=0, bulk=0), product(400, discount=40, bulk=40)])
        self.assertEqual(inv.net_amount, D('360.00'))

    # --- validation ------------------------------------------------------------------------

    def assertRefused(self, items, fragment):
        before = Invoice.objects.count(), InvoiceItem.objects.count()
        res = self.post_raw(items)
        self.assertEqual(res.status_code, 400, res.content)
        self.assertIn(fragment, str(res.data))
        self.assertEqual((Invoice.objects.count(), InvoiceItem.objects.count()), before)

    def test_negative_discount_refused(self):
        self.assertRefused([product(500, discount=-10)], 'cannot be negative')

    def test_discount_over_line_amount_refused(self):
        self.assertRefused([product(500, discount=500.01)], 'more than the line amount')

    def test_discount_over_qty_times_price_refused(self):
        self.assertRefused([product(500, discount=1100, qty=2)], 'more than the line amount')

    def test_bulk_more_than_line_discount_refused(self):
        self.assertRefused([product(500, discount=10, bulk=20)], 'bulk discount 20.00 is more than')

    def test_negative_bulk_refused(self):
        self.assertRefused([product(500, discount=10, bulk=-1)], 'bulk discount must be')

    def test_non_numeric_discount_refused(self):
        self.assertRefused([product(500, discount='abc')], 'not a number')

    def test_full_line_discount_allowed(self):
        inv = self.bill([product(500, discount=500, bulk=500), product(100)])
        self.assertEqual(inv.net_amount, D('100.00'))

    # --- edit ------------------------------------------------------------------------------

    def test_edit_replaces_bulk_and_reposts_one_journal(self):
        inv = self.bill([product(1000, discount=100, bulk=100), product(1000, discount=100, bulk=100)])
        self.assertEqual(inv.discount_amount, D('200.00'))
        # Re-applied as Rs 50 each, then line 2 edited by hand to Rs 30 own (+ Rs 50 bulk).
        body = {'bill_discount': 0, 'net_amount': 1,
                'items': [product(1000, discount=50, bulk=50), product(1000, discount=80, bulk=50)]}
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.patch(f'{URL}{inv.pk}/', body, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        inv.refresh_from_db()
        self.assertEqual((inv.discount_amount, inv.net_amount), (D('130.00'), D('1870.00')))
        self.assertEqual(sorted(it.bulk_discount_share for it in inv.items.all()), [D('50.00'), D('50.00')])
        je = live_journal(inv.pk).get()   # exactly one live journal after the re-post
        self.assertEqual(net_lines(je)[code('DISCOUNT_ALLOWED')], D('130.00'))
        self.assertEqual(net_lines(je)[code('RETAIL_RECEIVABLE')], D('1870.00'))

    def test_edit_clearing_bulk(self):
        inv = self.bill([product(1000, discount=100, bulk=100)])
        body = {'bill_discount': 0, 'net_amount': 1, 'items': [product(1000, discount=0, bulk=0)]}
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.patch(f'{URL}{inv.pk}/', body, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        inv.refresh_from_db()
        self.assertEqual((inv.discount_amount, inv.net_amount), (D('0.00'), D('1000.00')))
        self.assertNotIn(code('DISCOUNT_ALLOWED'), net_lines(live_journal(inv.pk).get()))

    def test_edit_with_bad_discount_leaves_bill_untouched(self):
        inv = self.bill([product(1000, discount=100, bulk=100)])
        res = self.client.patch(f'{URL}{inv.pk}/', {'bill_discount': 0, 'items': [product(1000, discount=1500)]},
                                format='json')
        self.assertEqual(res.status_code, 400, res.content)
        inv.refresh_from_db()
        self.assertEqual((inv.discount_amount, inv.net_amount), (D('100.00'), D('900.00')))
        self.assertEqual(inv.items.get().bulk_discount_share, D('100.00'))

    def test_detail_returns_bulk_share(self):
        inv = self.bill([product(1000, discount=60, bulk=40)])
        res = self.client.get(f'{URL}{inv.pk}/')
        self.assertEqual(res.status_code, 200)
        self.assertEqual(D(str(res.data['items'][0]['bulk_discount_share'])), D('40.00'))
