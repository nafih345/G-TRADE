"""New Sale invoice-level Discount (the "Discount" box in the payment summary).

It is the bill's `bill_discount`: bill_math spreads it over the lines after their own (product /
bulk) discounts, tax is charged on what is left, and the sales journal books it as Discount
Allowed. Out-of-range figures are refused (400), never trimmed. Frontend twin:
src/utils/__tests__/invoiceDiscount.test.js.
"""
from decimal import Decimal as D

from django.test import TestCase
from rest_framework.test import APIClient

from apps.financial.models import JournalEntry
from apps.sales.models import Invoice

from .test_bulk_discount import product
from .test_service_tax_discount import URL, ServiceBillTestMixin, balanced, code, live_journal, net_lines


def receivable_balance(invoice_id):
    """Net Dr on the customer receivable over every live sales journal of this bill (sale + receipts)."""
    from apps.sales.models import Payment
    pays = [str(p) for p in Payment.objects.filter(invoice_id=invoice_id).values_list('pk', flat=True)]
    total = D('0')
    entries = JournalEntry.objects.filter(source_module='sales', status='POSTED')
    for je in entries:
        if str(je.reference_id) not in [str(invoice_id), *pays]:
            continue
        total += net_lines(je).get(code('RETAIL_RECEIVABLE'), D('0'))
    return total


class InvoiceDiscountTests(ServiceBillTestMixin, TestCase):
    def setUp(self):
        self.client = APIClient()

    def post_raw(self, items, **extra):
        body = {'document_type': 'INVOICE', 'invoice_date': '2026-12-23', 'status': 'UNPAID',
                'customer_name': 'Anjali Menon', 'total_amount': 1, 'tax_amount': 1, 'discount_amount': 0,
                'net_amount': 1, 'items': items, **extra}
        return self.client.post(URL, body, format='json')

    def test_no_discount(self):
        inv = self.bill([product(10000)])
        self.assertEqual((inv.discount_amount, inv.bill_discount, inv.net_amount), (D('0.00'), D('0.00'), D('10000.00')))
        self.assertNotIn(code('DISCOUNT_ALLOWED'), net_lines(live_journal(inv.pk).get()))

    def test_spec_example_10000_less_500_paid_5000(self):
        inv = self.bill([product(6000), product(2000, qty=2)], bill_discount=500, cash=5000)
        self.assertEqual((inv.total_amount, inv.discount_amount, inv.bill_discount, inv.net_amount),
                         (D('10000.00'), D('500.00'), D('500.00'), D('9500.00')))
        self.assertEqual((inv.paid_amount, inv.status), (D('5000.00'), 'PARTIAL'))
        self.assertEqual(inv.net_amount - inv.paid_amount, D('4500.00'))   # Balance Due
        self.assertEqual(sum((it.bill_discount_share for it in inv.items.all()), D('0')), D('500.00'))
        je = live_journal(inv.pk).get()
        self.assertTrue(balanced(je))
        self.assertEqual(net_lines(je), {code('RETAIL_RECEIVABLE'): D('9500.00'),
                                         code('DISCOUNT_ALLOWED'): D('500.00'),
                                         code('RETAIL_SALES'): D('-10000.00')})
        # Customer ledger: 9,500 billed − 5,000 received = 4,500 still owed.
        self.assertEqual(receivable_balance(inv.pk), D('4500.00'))

    def test_full_payment_clears_the_balance(self):
        inv = self.bill([product(10000)], bill_discount=500, cash=9500)
        self.assertEqual((inv.net_amount, inv.paid_amount, inv.status), (D('9500.00'), D('9500.00'), 'PAID'))
        self.assertEqual(receivable_balance(inv.pk), D('0.00'))

    def test_order_with_advance(self):
        inv = self.bill([product(4000)], bill_discount=400, cash=1000, document_type='ORDER')
        self.assertEqual((inv.document_type, inv.net_amount, inv.paid_amount), ('ORDER', D('3600.00'), D('1000.00')))
        self.assertEqual(inv.net_amount - inv.paid_amount, D('2600.00'))

    def test_product_discount_and_invoice_discount_count_once_each(self):
        # 2 x 5,000: line 1 has 1,000 own; then 900 off the bill (pro-rata on 4,000 / 5,000).
        inv = self.bill([product(5000, discount=1000), product(5000)], bill_discount=900)
        self.assertEqual((inv.discount_amount, inv.bill_discount, inv.net_amount),
                         (D('1900.00'), D('900.00'), D('8100.00')))
        shares = sorted(it.bill_discount_share for it in inv.items.all())
        self.assertEqual(shares, [D('400.00'), D('500.00')])
        self.assertEqual(net_lines(live_journal(inv.pk).get())[code('DISCOUNT_ALLOWED')], D('1900.00'))

    def test_taxable_and_non_taxable_lines(self):
        # 1,000 @18% + 1,000 @0%; 200 off -> 100 each; tax 18% of 900 = 162.
        inv = self.bill([product(1000, tax_rate=18), product(1000, tax_rate=0, name='Case')], bill_discount=200)
        self.assertEqual((inv.discount_amount, inv.tax_amount, inv.net_amount), (D('200.00'), D('162.00'), D('1962.00')))
        je = live_journal(inv.pk).get()
        self.assertTrue(balanced(je))
        self.assertEqual(net_lines(je)[code('GST_OUTPUT')], D('-162.00'))
        self.assertEqual(net_lines(je)[code('RETAIL_RECEIVABLE')], D('1962.00'))

    def test_edit_replaces_the_discount_and_reposts_one_journal(self):
        inv = self.bill([product(10000)], bill_discount=500)
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.patch(f'{URL}{inv.pk}/', {'bill_discount': 750, 'net_amount': 1, 'items': [product(10000)]},
                                    format='json')
        self.assertEqual(res.status_code, 200, res.content)
        inv.refresh_from_db()
        self.assertEqual((inv.discount_amount, inv.net_amount), (D('750.00'), D('9250.00')))
        je = live_journal(inv.pk).get()   # one live journal, not 500 + 750
        self.assertEqual(net_lines(je)[code('DISCOUNT_ALLOWED')], D('750.00'))

    def test_edit_resending_the_same_discount_does_not_double_it(self):
        inv = self.bill([product(10000)], bill_discount=500)
        with self.captureOnCommitCallbacks(execute=True):
            self.client.patch(f'{URL}{inv.pk}/', {'bill_discount': 500, 'net_amount': 1, 'items': [product(10000)]},
                              format='json')
        inv.refresh_from_db()
        self.assertEqual((inv.discount_amount, inv.net_amount), (D('500.00'), D('9500.00')))

    def test_negative_discount_refused(self):
        res = self.post_raw([product(1000)], bill_discount=-10)
        self.assertEqual(res.status_code, 400, res.content)
        self.assertIn('bill_discount', res.data)
        self.assertFalse(Invoice.objects.exists())

    def test_discount_over_the_eligible_amount_refused(self):
        # 1,000 gross, 200 own line discount -> at most 800 may come off the bill.
        res = self.post_raw([product(1000, discount=200)], bill_discount=800.01)
        self.assertEqual(res.status_code, 400, res.content)
        self.assertIn('more than', str(res.data['bill_discount']))
        self.assertFalse(Invoice.objects.exists())
        self.assertEqual(self.post_raw([product(1000, discount=200)], bill_discount=800).status_code, 201)

    def test_non_numeric_discount_refused(self):
        res = self.post_raw([product(1000)], bill_discount='abc')
        self.assertEqual(res.status_code, 400, res.content)

    def test_edit_with_too_large_discount_leaves_the_bill_untouched(self):
        inv = self.bill([product(1000)], bill_discount=100)
        res = self.client.patch(f'{URL}{inv.pk}/', {'bill_discount': 5000, 'items': [product(1000)]}, format='json')
        self.assertEqual(res.status_code, 400, res.content)
        inv.refresh_from_db()
        self.assertEqual((inv.discount_amount, inv.net_amount), (D('100.00'), D('900.00')))

    def test_detail_returns_bill_discount_for_edit_restore(self):
        inv = self.bill([product(1000)], bill_discount=125)
        data = self.client.get(f'{URL}{inv.pk}/').data
        self.assertEqual(D(str(data['bill_discount'])), D('125.00'))
