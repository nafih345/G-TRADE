"""Service Master tax switch (default OFF / 0%), service discounts and their journals.

The figures are the ones in the 2026-12-16 spec: a Rs 200 service with a Rs 10 discount and Tax
OFF is Rs 190 payable, and the journal books Dr Receivable 190 + Dr Discount 10 / Cr Service
revenue 200 (the cash receipt then clears the receivable).
"""
import io
from decimal import Decimal as D

from django.core.management import call_command
from django.test import SimpleTestCase, TestCase
from rest_framework.test import APITestCase

from apps.financial.mapping import resolve_role
from apps.financial.models import JournalEntry, LedgerEntry
from apps.sales.bill_math import compute_bill, line_amounts, service_tax_config
from apps.sales.models import Invoice, InvoiceItem, Service

URL = '/api/sales/invoices/'
SVC_URL = '/api/sales/services/'


def code(role):
    return resolve_role(role).code


def live_journal(invoice_id):
    return JournalEntry.objects.filter(source_module='sales', source_event='invoice', reference_id=invoice_id,
                                       status='POSTED', is_reversal=False)


def net_lines(entry):
    out = {}
    for ln in entry.lines.select_related('account'):
        out[ln.account.code] = out.get(ln.account.code, D('0')) + ln.debit - ln.credit
    return out


def balanced(entry):
    dr = sum((l.debit for l in entry.lines.all()), D('0'))
    cr = sum((l.credit for l in entry.lines.all()), D('0'))
    return dr == cr


class BillMathTests(SimpleTestCase):
    def test_200_no_discount_no_tax(self):
        r = line_amounts(1, 200)
        self.assertEqual((r['tax'], r['total']), (D('0.00'), D('200.00')))

    def test_200_less_10_no_tax_is_190(self):
        r = line_amounts(1, 200, discount=10)
        self.assertEqual((r['discount'], r['tax'], r['total']), (D('10.00'), D('0.00'), D('190.00')))

    def test_200_at_5_percent(self):
        r = line_amounts(1, 200, rate=5)
        self.assertEqual((r['taxable'], r['tax'], r['total']), (D('200.00'), D('10.00'), D('210.00')))

    def test_discount_then_tax_on_the_discounted_base(self):
        r = line_amounts(1, 200, discount=10, rate=5)
        self.assertEqual((r['taxable'], r['tax'], r['total']), (D('190.00'), D('9.50'), D('199.50')))

    def test_inclusive_tax_is_carved_out_of_the_price(self):
        r = line_amounts(1, 210, rate=5, inclusive=True)
        self.assertEqual((r['taxable'], r['tax'], r['total']), (D('200.00'), D('10.00'), D('210.00')))

    def test_percentage_discount_arrives_as_its_rupee_value(self):
        # New Sale turns 10% of Rs 200 into Rs 20 before it sends the line.
        self.assertEqual(line_amounts(1, 200, discount=20)['total'], D('180.00'))

    def test_bill_discount_is_spread_and_tax_follows_it(self):
        lines, totals = compute_bill([
            {'qty': 1, 'price': 200, 'discount': 0, 'rate': 0},
            {'qty': 1, 'price': 100, 'discount': 0, 'rate': 18},
        ], bill_discount=30)
        self.assertEqual([l['bill_share'] for l in lines], [D('20.00'), D('10.00')])
        self.assertEqual(lines[1]['tax'], D('16.20'))  # 18% of 90, not of 100
        self.assertEqual(totals['discount'], D('30.00'))
        self.assertEqual(totals['net'], D('180.00') + D('90.00') + D('16.20'))

    def test_bill_discount_shares_always_add_up(self):
        lines, totals = compute_bill([{'qty': 1, 'price': p, 'discount': 0, 'rate': 0} for p in (100, 100, 100)], 10)
        self.assertEqual(sum(l['bill_share'] for l in lines), D('10.00'))
        self.assertEqual(totals['net'], D('290.00'))

    def test_discount_is_never_applied_twice_or_below_zero(self):
        lines, totals = compute_bill([{'qty': 1, 'price': 50, 'discount': 60, 'rate': 0}], 25)
        self.assertEqual((totals['discount'], totals['net']), (D('50.00'), D('0.00')))

    def test_service_config_off_means_zero_whatever_is_stored(self):
        svc = Service(name='x', tax_applicable=False, tax_percentage=D('18'))
        self.assertEqual(service_tax_config(svc), (False, D('0.00'), 'EXCLUSIVE'))
        svc = Service(name='x', tax_applicable=True, tax_percentage=D('5'), tax_type='INCLUSIVE')
        self.assertEqual(service_tax_config(svc), (True, D('5'), 'INCLUSIVE'))


class ServiceMasterTaxTests(APITestCase):
    def test_new_service_defaults_to_tax_off_and_zero(self):
        res = self.client.post(SVC_URL, {'name': 'Nose Pad Fix', 'default_price': 200}, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        self.assertFalse(res.data['tax_applicable'])
        self.assertEqual(res.data['tax_percentage'], '0.00')
        self.assertEqual(res.data['tax_type'], 'EXCLUSIVE')

    def test_seeded_default_services_are_tax_off(self):
        rows = self.client.get(SVC_URL).data
        rows = rows['results'] if isinstance(rows, dict) else rows
        self.assertTrue(rows)
        self.assertTrue(all(not r['tax_applicable'] and r['tax_percentage'] == '0.00' for r in rows))

    def test_admin_can_enable_and_disable_tax(self):
        sid = self.client.post(SVC_URL, {'name': 'Tint', 'default_price': 200}, format='json').data['id']
        on = self.client.patch(f'{SVC_URL}{sid}/', {'tax_applicable': True, 'tax_percentage': 5}, format='json')
        self.assertEqual(on.status_code, 200, on.content)
        self.assertEqual((on.data['tax_applicable'], on.data['tax_percentage']), (True, '5.00'))
        off = self.client.patch(f'{SVC_URL}{sid}/', {'tax_applicable': False}, format='json')
        self.assertEqual((off.data['tax_applicable'], off.data['tax_percentage']), (False, '0.00'))
        self.assertEqual(Service.objects.get(pk=sid).tax_percentage, D('0'))

    def test_enabling_tax_needs_a_rate(self):
        res = self.client.post(SVC_URL, {'name': 'Coating', 'tax_applicable': True}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('tax_percentage', res.data)

    def test_each_service_keeps_its_own_setting(self):
        a = self.client.post(SVC_URL, {'name': 'A', 'default_price': 100}, format='json').data
        b = self.client.post(SVC_URL, {'name': 'B', 'default_price': 100, 'tax_applicable': True,
                                       'tax_percentage': 12}, format='json').data
        self.assertEqual((a['tax_percentage'], b['tax_percentage']), ('0.00', '12.00'))

    def test_existing_service_with_a_stored_rate_reads_as_off(self):
        # What migration 0047 leaves on an old row: rate kept, switch OFF -> billed at 0%.
        svc = Service.objects.create(service_code='SRV900', name='Old Repair', default_price=250,
                                     tax_percentage=D('18'))
        data = self.client.get(f'{SVC_URL}{svc.pk}/').data
        self.assertEqual((data['tax_applicable'], data['tax_percentage'], data['configured_tax_percentage']),
                         (False, '0.00', '18.00'))


class ServiceBillTestMixin:
    def make_service(self, price=200, **kw):
        return Service.objects.create(service_code=f'SRV{Service.all_objects.count() + 100}', name='Frame Repair',
                                      default_price=price, **kw)

    def line(self, service=None, price=200, discount=0, tax_rate=0, item_type='SERVICE', **kw):
        return {'service': str(service.pk) if service else None, 'item_type': item_type, 'description': 'Line',
                'quantity': 1, 'unit_price': price, 'discount': discount, 'tax_rate': tax_rate,
                # deliberately stale client figures: the server must not trust them
                'tax_amount': 999, 'subtotal': 999, **kw}

    def bill(self, items, bill_discount=0, cash=None, **extra):
        body = {'document_type': 'INVOICE', 'invoice_date': '2026-12-16', 'status': 'UNPAID',
                'customer_name': 'Anjali Menon', 'total_amount': 1, 'tax_amount': 1, 'discount_amount': 0,
                'net_amount': 1, 'bill_discount': bill_discount, 'items': items}
        if cash is not None:
            body['payment_splits'] = {'cash': cash, 'card': 0, 'upi': 0, 'bank': 0}
        body.update(extra)
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post(URL, body, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        return Invoice.objects.get(pk=res.data['id'])


class ServiceInvoiceAccountingTests(ServiceBillTestMixin, TestCase):
    def setUp(self):
        from rest_framework.test import APIClient
        self.client = APIClient()

    def test_200_service_less_10_tax_off_books_190(self):
        svc = self.make_service()
        # The browser even tries 18% — the Service Master says OFF, so it is 0.
        inv = self.bill([self.line(svc, discount=10, tax_rate=18)], cash=190)
        self.assertEqual((inv.total_amount, inv.discount_amount, inv.tax_amount, inv.net_amount),
                         (D('200.00'), D('10.00'), D('0.00'), D('190.00')))
        self.assertEqual(inv.status, 'PAID')
        it = inv.items.get()
        self.assertEqual((it.tax_rate, it.tax_amount, it.discount_amount, it.subtotal),
                         (D('0.00'), D('0.00'), D('10.00'), D('190.00')))

        je = live_journal(inv.pk).get()
        self.assertTrue(balanced(je))
        self.assertEqual(net_lines(je), {code('RETAIL_RECEIVABLE'): D('190.00'),
                                         code('DISCOUNT_ALLOWED'): D('10.00'),
                                         code('SERVICE_REVENUE'): D('-200.00')})
        self.assertFalse(LedgerEntry.objects.filter(journal_entry=je, account__code=code('GST_OUTPUT')).exists())
        # The cash receipt: Dr Cash 190 / Cr Receivable 190, booked once.
        pay = JournalEntry.objects.filter(source_module='sales', source_event='payment', status='POSTED',
                                          is_reversal=False)
        self.assertEqual(pay.count(), 1)
        self.assertEqual(net_lines(pay.get()), {code('CASH'): D('190.00'),
                                                code('RETAIL_RECEIVABLE'): D('-190.00')})

    def test_200_service_no_discount_no_tax_is_200(self):
        inv = self.bill([self.line(self.make_service())])
        self.assertEqual(inv.net_amount, D('200.00'))
        self.assertEqual(net_lines(live_journal(inv.pk).get()),
                         {code('RETAIL_RECEIVABLE'): D('200.00'), code('SERVICE_REVENUE'): D('-200.00')})

    def test_bill_level_discount_is_in_the_journal(self):
        inv = self.bill([self.line(self.make_service())], bill_discount=10)
        self.assertEqual((inv.discount_amount, inv.bill_discount, inv.net_amount),
                         (D('10.00'), D('10.00'), D('190.00')))
        self.assertEqual(inv.items.get().bill_discount_share, D('10.00'))
        self.assertEqual(net_lines(live_journal(inv.pk).get()),
                         {code('RETAIL_RECEIVABLE'): D('190.00'), code('DISCOUNT_ALLOWED'): D('10.00'),
                          code('SERVICE_REVENUE'): D('-200.00')})

    def test_tax_on_service_5_percent(self):
        svc = self.make_service(tax_applicable=True, tax_percentage=5)
        inv = self.bill([self.line(svc, tax_rate=0)])  # client says 0 — the master says 5
        self.assertEqual((inv.tax_amount, inv.net_amount), (D('10.00'), D('210.00')))
        je = live_journal(inv.pk).get()
        self.assertTrue(balanced(je))
        self.assertEqual(net_lines(je), {code('RETAIL_RECEIVABLE'): D('210.00'), code('SERVICE_REVENUE'): D('-200.00'),
                                         code('GST_OUTPUT'): D('-10.00')})

    def test_tax_on_service_with_discount_taxes_the_discounted_amount(self):
        svc = self.make_service(tax_applicable=True, tax_percentage=5)
        inv = self.bill([self.line(svc, discount=10)])
        self.assertEqual((inv.discount_amount, inv.tax_amount, inv.net_amount),
                         (D('10.00'), D('9.50'), D('199.50')))
        self.assertEqual(net_lines(live_journal(inv.pk).get()),
                         {code('RETAIL_RECEIVABLE'): D('199.50'), code('DISCOUNT_ALLOWED'): D('10.00'),
                          code('SERVICE_REVENUE'): D('-200.00'), code('GST_OUTPUT'): D('-9.50')})

    def test_inclusive_service_tax(self):
        svc = self.make_service(price=210, tax_applicable=True, tax_percentage=5, tax_type='INCLUSIVE')
        inv = self.bill([self.line(svc, price=210)])
        self.assertEqual((inv.tax_amount, inv.net_amount), (D('10.00'), D('210.00')))
        self.assertTrue(inv.items.get().tax_inclusive)
        self.assertEqual(net_lines(live_journal(inv.pk).get())[code('SERVICE_REVENUE')], D('-200.00'))

    def test_multiple_services_with_different_tax_settings(self):
        off = self.make_service()
        on = self.make_service(price=100, tax_applicable=True, tax_percentage=18)
        inv = self.bill([self.line(off, discount=10), self.line(on, price=100, discount=0)])
        self.assertEqual((inv.tax_amount, inv.net_amount), (D('18.00'), D('190.00') + D('118.00')))
        je = live_journal(inv.pk).get()
        self.assertTrue(balanced(je))
        self.assertEqual(net_lines(je)[code('SERVICE_REVENUE')], D('-300.00'))

    def test_service_revenue_is_not_skewed_by_a_taxed_discounted_product(self):
        svc = self.make_service()
        product_line = self.line(None, price=1000, discount=100, tax_rate=18, item_type='PRODUCT')
        inv = self.bill([self.line(svc, discount=10), product_line])
        je = live_journal(inv.pk).get()
        lines = net_lines(je)
        self.assertEqual(lines[code('SERVICE_REVENUE')], D('-200.00'))
        self.assertEqual(lines[code('RETAIL_SALES')], D('-1000.00'))
        self.assertEqual(lines[code('DISCOUNT_ALLOWED')], D('110.00'))
        self.assertEqual(lines[code('GST_OUTPUT')], D('-162.00'))
        self.assertTrue(balanced(je))

    def test_edit_and_repost_keeps_one_live_journal(self):
        svc = self.make_service()
        inv = self.bill([self.line(svc, discount=10)])
        body = {'bill_discount': 0, 'net_amount': 1, 'items': [self.line(svc, discount=20)]}
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.patch(f'{URL}{inv.pk}/', body, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        inv.refresh_from_db()
        self.assertEqual(inv.net_amount, D('180.00'))
        je = live_journal(inv.pk).get()
        self.assertEqual(net_lines(je), {code('RETAIL_RECEIVABLE'): D('180.00'), code('DISCOUNT_ALLOWED'): D('20.00'),
                                         code('SERVICE_REVENUE'): D('-200.00')})

    def test_edit_keeps_the_rate_the_bill_was_taxed_at(self):
        svc = self.make_service(tax_applicable=True, tax_percentage=5)
        inv = self.bill([self.line(svc)])
        Service.objects.filter(pk=svc.pk).update(tax_applicable=False, tax_percentage=0)
        with self.captureOnCommitCallbacks(execute=True):
            self.client.patch(f'{URL}{inv.pk}/', {'bill_discount': 0, 'items': [self.line(svc)]}, format='json')
        inv.refresh_from_db()
        self.assertEqual((inv.tax_amount, inv.net_amount), (D('10.00'), D('210.00')))

    def test_historical_bill_is_untouched_by_a_master_change(self):
        svc = self.make_service(tax_applicable=True, tax_percentage=18)
        inv = Invoice.objects.create(invoice_number='INV-OLD-1', customer_name='Old Customer', document_type='INVOICE',
                                     invoice_date='2026-12-01',
                                     total_amount=200, tax_amount=36, net_amount=236, status='UNPAID')
        InvoiceItem.objects.create(invoice=inv, service=svc, item_type='SERVICE', quantity=1, unit_price=200,
                                   tax_rate=18, tax_amount=36, subtotal=236)
        res = self.client.patch(f'{SVC_URL}{svc.pk}/', {'tax_applicable': False}, format='json')
        self.assertEqual(res.status_code, 200)
        it = inv.items.get()
        inv.refresh_from_db()
        self.assertEqual((it.tax_rate, it.tax_amount, it.subtotal, inv.net_amount),
                         (D('18.00'), D('36.00'), D('236.00'), D('236.00')))

    def test_older_client_bill_discount_still_reaches_the_journal(self):
        # A New Sale build from before this fix: no bill_discount, header discount = line discounts
        # only, net already less the overall discount.
        svc = self.make_service()
        body = {'document_type': 'INVOICE', 'invoice_date': '2026-12-16', 'status': 'UNPAID',
                'customer_name': 'Anjali Menon', 'total_amount': 200, 'tax_amount': 0, 'discount_amount': 0,
                'net_amount': 190,
                'items': [{'service': str(svc.pk), 'item_type': 'SERVICE', 'quantity': 1, 'unit_price': 200,
                           'discount': 0, 'tax_rate': 0, 'tax_amount': 0, 'subtotal': 200}]}
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post(URL, body, format='json')
        inv = Invoice.objects.get(pk=res.data['id'])
        self.assertEqual((inv.discount_amount, inv.net_amount), (D('10.00'), D('190.00')))
        self.assertEqual(net_lines(live_journal(inv.pk).get()),
                         {code('RETAIL_RECEIVABLE'): D('190.00'), code('DISCOUNT_ALLOWED'): D('10.00'),
                          code('SERVICE_REVENUE'): D('-200.00')})


class ReconciliationReportTests(ServiceBillTestMixin, TestCase):
    def test_flags_a_bill_whose_journal_missed_the_discount_and_changes_nothing(self):
        from apps.financial.integration import schedule  # noqa: F401  (engine loaded)
        svc = self.make_service()
        with self.captureOnCommitCallbacks(execute=True):
            # Saved the old way: overall discount left out of discount_amount.
            inv = Invoice.objects.create(invoice_number='INV-OLD-2', customer_name='Old Customer', invoice_date='2026-12-01',
                                         document_type='INVOICE', total_amount=200, discount_amount=0,
                                         tax_amount=0, net_amount=190, status='UNPAID')
            InvoiceItem.objects.create(invoice=inv, service=svc, item_type='SERVICE', quantity=1,
                                       unit_price=200, tax_rate=0, tax_amount=0, subtotal=200)
            inv.save()
        before = list(LedgerEntry.objects.values_list('pk', 'debit', 'credit').order_by('pk'))
        out = io.StringIO()
        call_command('sales_discount_reconciliation', stdout=out)
        text = out.getvalue()
        self.assertIn('INV-OLD-2', text)
        self.assertIn('discount 10.00 on the bill, 0.00 in the journal', text)
        self.assertIn('READ-ONLY', text)
        self.assertEqual(list(LedgerEntry.objects.values_list('pk', 'debit', 'credit').order_by('pk')), before)
