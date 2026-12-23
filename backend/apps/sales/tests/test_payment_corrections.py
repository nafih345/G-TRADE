"""Invoice Payment History + payment-method corrections + split Add Payment.

A correction edits the saved receipt in place (no extra receipt), reverses + re-posts its journal
in the same transaction, never moves the bill's Total Paid unless the amount itself changes, and
writes one PaymentCorrection audit row.
"""
import datetime
from decimal import Decimal as D

from django.utils import timezone
from rest_framework.test import APITestCase

from apps.financial.models import AccountGroup, ChartOfAccount, FiscalPeriod, JournalEntry
from apps.financial.tests.helpers import balance, ledger_is_balanced, live, make_user
from apps.sales.models import Invoice, Payment, PaymentCorrection

TODAY = timezone.localdate()
INV = '/api/sales/invoices/'
PAY = '/api/sales/payments/'


def make_bank(name='HDFC Current', code='100261'):
    group = AccountGroup.objects.get(name='Bank Accounts')
    return ChartOfAccount.objects.create(code=code, name=name, account_group=group, account_subtype='BANK')


class PaymentCorrectionBase(APITestCase):
    role = 'ADMINISTRATOR'

    def setUp(self):
        self.user = make_user(self.role, username=f'pc_{self.role.lower()}')
        self.client.force_authenticate(self.user)
        self.hdfc = make_bank()
        self.sbi = make_bank('SBI Savings', '100262')

    def booked(self):
        return self.captureOnCommitCallbacks(execute=True)

    def order_with_advance(self, total=5000, advance=500, date=None):
        """Day 1: an order for lens + frame, ₹advance taken in cash (a BILLING receipt)."""
        with self.booked():
            res = self.client.post(INV, {
                'document_type': 'ORDER', 'invoice_date': str(date or TODAY - datetime.timedelta(days=6)),
                'total_amount': total, 'net_amount': total, 'items': [], 'customer_name': 'Rahul Nair',
                'payment_splits': {'cash': advance},
            }, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        return res.data['id']

    def settle(self, order_id, balance_receipts, total=5000, advance=500):
        """Day 7: the order is collected, billed and the balance received."""
        with self.booked():
            res = self.client.patch(f'{INV}{order_id}/', {
                'document_type': 'INVOICE', 'net_amount': total, 'items': [], 'payment_splits': {'cash': advance},
                'fulfillment_status': 'Delivered', 'balance_receipts': balance_receipts,
            }, format='json')
        self.assertEqual(res.status_code, 200, res.content)

    def history(self, invoice_id):
        res = self.client.get(f'{INV}{invoice_id}/payment-history/')
        self.assertEqual(res.status_code, 200, res.content)
        return res.data

    def correct(self, payment_id, expect=200, **body):
        with self.booked():
            res = self.client.post(f'{PAY}{payment_id}/correct/', body, format='json')
        self.assertEqual(res.status_code, expect, res.content)
        return res.data

    def invoice_with_cash(self, amount=1000, net=2000):
        with self.booked():
            res = self.client.post(INV, {
                'document_type': 'INVOICE', 'invoice_date': str(TODAY), 'total_amount': net, 'net_amount': net,
                'items': [], 'customer_name': 'Asha Menon', 'payment_splits': {'cash': amount},
            }, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        return res.data['id'], Payment.objects.get(invoice_id=res.data['id'])


class OrderAdvanceThenBalanceTests(PaymentCorrectionBase):
    def test_balance_wrongly_recorded_as_cash_is_corrected_to_upi(self):
        order = self.order_with_advance()
        self.settle(order, {'cash': 4500})
        balance_pay = Payment.objects.get(invoice_id=order, source='')
        advance_pay = Payment.objects.get(invoice_id=order, source='BILLING')
        self.assertEqual(balance('1001'), D('5000'))

        data = self.history(order)
        self.assertEqual([p['amount'] for p in data['payments']], ['500.00', '4500.00'])
        self.assertEqual([p['kind'] for p in data['payments']], ['Advance at booking', 'Balance payment'])
        self.assertEqual(data['summary']['cash'], '5000.00')
        self.assertEqual(data['summary']['payment_count'], 2)
        old_entry = live('sales', 'payment', balance_pay.pk).get()

        data = self.correct(balance_pay.pk, method='UPI', bank_account=str(self.hdfc.pk), reference_no='UTR-77',
                            expected_updated_at=next(p['updated_at'] for p in data['payments'] if p['id'] == str(balance_pay.pk)))
        self.assertTrue(data['changed'])

        # Same receipt, edited in place; no new receipt, Total Paid unchanged.
        self.assertEqual(Payment.all_objects.filter(invoice_id=order).count(), 2)
        balance_pay.refresh_from_db()
        self.assertEqual((balance_pay.method, balance_pay.amount, balance_pay.bank_account_id, balance_pay.reference_no),
                         ('UPI', D('4500'), self.hdfc.pk, 'UTR-77'))
        self.assertEqual(balance_pay.payment_date, TODAY)
        inv = Invoice.objects.get(pk=order)
        self.assertEqual((inv.paid_amount, inv.net_amount, inv.status), (D('5000'), D('5000'), 'PAID'))
        self.assertEqual(data['summary']['balance_due'], '0.00')
        self.assertEqual((data['summary']['cash'], data['summary']['upi']), ('500.00', '4500.00'))

        # Books: cash 500, the picked bank 4500, the customer owes nothing, revenue untouched.
        self.assertEqual(balance('1001'), D('500'))
        self.assertEqual(balance('100261'), D('4500'))
        self.assertEqual(balance('1004'), D('0'))
        sale = live('sales', 'invoice', order).get()
        self.assertEqual(sum(l.credit for l in sale.lines.all()), D('5000'))  # one sale, revenue as billed
        self.assertTrue(ledger_is_balanced())
        old_entry.refresh_from_db()
        self.assertEqual(old_entry.status, 'REVERSED')
        self.assertEqual(live('sales', 'payment', balance_pay.pk).count(), 1)
        advance_pay.refresh_from_db()
        self.assertFalse(advance_pay.is_deleted)

        # Audit row.
        c = PaymentCorrection.objects.get(payment=balance_pay)
        self.assertEqual((c.old_method, c.new_method, c.old_amount, c.new_amount), ('Cash', 'UPI', D('4500'), D('4500')))
        self.assertEqual(c.corrected_by_name, self.user.username)
        self.assertEqual(c.old_entry_number, old_entry.entry_number)
        self.assertTrue(c.reversal_entry_number and c.new_entry_number)
        self.assertIn('method', c.changed_fields)
        self.assertEqual(data['corrections'][0]['new_method'], 'UPI')
        row = next(p for p in data['payments'] if p['id'] == str(balance_pay.pk))
        self.assertEqual(row['journal_entry'], c.new_entry_number)
        self.assertEqual(row['corrections'], 1)
        hist = self.client.get(f'{PAY}{balance_pay.pk}/corrections/').data
        self.assertEqual(len(hist['corrections']), 1)

    def test_cash_and_bank_books_reflect_the_correction(self):
        order = self.order_with_advance()
        self.settle(order, {'cash': 4500})
        pay = Payment.objects.get(invoice_id=order, source='')
        self.correct(pay.pk, method='upi', bank_account=str(self.hdfc.pk))
        cash = ChartOfAccount.objects.get(code='1001')
        cb = self.client.get('/api/financial/reports/cashbook/', {
            'account': str(cash.pk), 'date_from': str(TODAY - datetime.timedelta(days=30)), 'date_to': str(TODAY)}).data
        self.assertEqual(cb['summary']['closing_balance'], '500.00')
        bb = self.client.get('/api/financial/reports/bankbook/', {
            'account': str(self.hdfc.pk), 'date_from': str(TODAY - datetime.timedelta(days=30)), 'date_to': str(TODAY)})
        self.assertEqual(bb.status_code, 200, bb.content)
        self.assertEqual(D(str(bb.data['summary']['closing_balance'])), D('4500'))

    def test_advance_then_bank_balance(self):
        order = self.order_with_advance()
        self.settle(order, {'bank': {'amount': 4500, 'bank_account': str(self.sbi.pk), 'reference': 'NEFT1'}})
        data = self.history(order)
        self.assertEqual((data['summary']['cash'], data['summary']['bank'], data['summary']['balance_due']),
                         ('500.00', '4500.00', '0.00'))
        self.assertEqual(balance('100262'), D('4500'))


class MethodCorrectionTests(PaymentCorrectionBase):
    def test_upi_corrected_to_cash(self):
        inv, pay = self.invoice_with_cash()
        self.correct(pay.pk, method='UPI', bank_account=str(self.hdfc.pk))
        self.correct(pay.pk, method='Cash')
        pay.refresh_from_db()
        self.assertEqual((pay.method, pay.bank_account_id, pay.reference_no), ('Cash', None, ''))
        self.assertEqual(balance('1001'), D('1000'))
        self.assertEqual(balance('100261'), D('0'))
        self.assertEqual(PaymentCorrection.objects.filter(payment=pay).count(), 2)
        self.assertEqual(Invoice.objects.get(pk=inv).paid_amount, D('1000'))
        self.assertTrue(ledger_is_balanced())

    def test_cash_corrected_to_bank_transfer(self):
        inv, pay = self.invoice_with_cash()
        data = self.correct(pay.pk, method='Bank Transfer', bank_account=str(self.sbi.pk), reference_no='IMPS9')
        self.assertEqual(data['summary']['bank'], '1000.00')
        self.assertEqual(balance('100262'), D('1000'))
        self.assertEqual(balance('1001'), D('0'))
        self.assertEqual(Invoice.objects.get(pk=inv).payment_method, 'Bank Transfer')

    def test_digital_mode_needs_a_bank(self):
        inv, pay = self.invoice_with_cash()
        data = self.correct(pay.pk, expect=400, method='UPI')
        self.assertIn('bank_account', data)
        pay.refresh_from_db()
        self.assertEqual(pay.method, 'Cash')
        self.assertFalse(PaymentCorrection.objects.exists())

    def test_unknown_method_and_non_bank_ledger_refused(self):
        inv, pay = self.invoice_with_cash()
        self.correct(pay.pk, expect=400, method='Bitcoin')
        cash = ChartOfAccount.objects.get(code='1001')
        self.correct(pay.pk, expect=400, method='UPI', bank_account=str(cash.pk))

    def test_resending_the_same_values_changes_nothing(self):
        inv, pay = self.invoice_with_cash()
        self.correct(pay.pk, method='UPI', bank_account=str(self.hdfc.pk))
        entries = JournalEntry.objects.count()
        data = self.correct(pay.pk, method='UPI', bank_account=str(self.hdfc.pk))
        self.assertFalse(data['changed'])
        self.assertEqual(JournalEntry.objects.count(), entries)
        self.assertEqual(PaymentCorrection.objects.count(), 1)

    def test_stale_screen_is_refused(self):
        inv, pay = self.invoice_with_cash()
        stale = self.history(inv)['payments'][0]['updated_at']
        self.correct(pay.pk, method='UPI', bank_account=str(self.hdfc.pk))
        data = self.correct(pay.pk, expect=409, method='Card', bank_account=str(self.hdfc.pk), expected_updated_at=stale)
        self.assertEqual(data['code'], 'stale')
        pay.refresh_from_db()
        self.assertEqual(pay.method, 'UPI')

    def test_cancelled_receipt_cannot_be_corrected(self):
        inv, pay = self.invoice_with_cash()
        Payment.all_objects.filter(pk=pay.pk).update(status='CANCELLED')
        self.client.post(f'{PAY}{pay.pk}/correct/', {'method': 'UPI'}, format='json')
        self.assertFalse(PaymentCorrection.objects.exists())

    def test_new_sale_resave_keeps_a_corrected_billing_receipt(self):
        inv, pay = self.invoice_with_cash()
        self.correct(pay.pk, method='UPI', bank_account=str(self.hdfc.pk))
        # New Sale edit restores payment_splits from the server ({upi: 1000}) and sends it back.
        detail = self.client.get(f'{INV}{inv}/').data
        self.assertEqual(detail['payment_splits']['upi'], '1000.00')
        with self.booked():
            res = self.client.patch(f'{INV}{inv}/', {'items': [], 'payment_splits': detail['payment_splits'],
                                                      'payment_banks': {'upi': str(self.hdfc.pk)}}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        pay.refresh_from_db()
        self.assertFalse(pay.is_deleted)
        self.assertEqual(Payment.all_objects.filter(invoice_id=inv).count(), 1)

    def test_two_billing_receipts_on_one_mode_are_not_merged(self):
        with self.booked():
            res = self.client.post(INV, {
                'document_type': 'INVOICE', 'invoice_date': str(TODAY), 'total_amount': 2000, 'net_amount': 2000,
                'items': [], 'customer_name': 'Asha Menon', 'payment_splits': {'cash': 500, 'upi': 1000},
                'payment_banks': {'upi': str(self.hdfc.pk)},
            }, format='json')
        inv = res.data['id']
        upi = Payment.objects.get(invoice_id=inv, method='UPI')
        self.correct(upi.pk, method='Cash')  # it was really cash
        with self.booked():
            res = self.client.patch(f'{INV}{inv}/', {'items': [], 'payment_splits': {'cash': 1500}}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        live_rows = Payment.objects.filter(invoice_id=inv)
        self.assertEqual(sorted(p.amount for p in live_rows), [D('500'), D('1000')])
        self.assertEqual(Payment.all_objects.filter(invoice_id=inv).count(), 2)
        self.assertEqual(Invoice.objects.get(pk=inv).paid_amount, D('1500'))
        self.assertEqual(balance('1001'), D('1500'))


class DateAndAmountTests(PaymentCorrectionBase):
    def test_payment_date_change_needs_a_reason_and_keeps_the_invoice_date(self):
        inv, pay = self.invoice_with_cash()
        earlier = TODAY - datetime.timedelta(days=2)
        self.correct(pay.pk, expect=400, payment_date=str(earlier))
        self.correct(pay.pk, payment_date=str(earlier), reason='Paid two days earlier')
        pay.refresh_from_db()
        self.assertEqual(pay.payment_date, earlier)
        self.assertEqual(Invoice.objects.get(pk=inv).invoice_date, TODAY)
        self.assertEqual(live('sales', 'payment', pay.pk).get().date, earlier)
        c = PaymentCorrection.objects.get()
        self.assertEqual((c.old_payment_date, c.new_payment_date), (TODAY, earlier))

    def test_future_date_refused(self):
        inv, pay = self.invoice_with_cash()
        self.correct(pay.pk, expect=400, payment_date=str(TODAY + datetime.timedelta(days=1)), reason='x')

    def test_amount_change_by_administrator_moves_total_paid(self):
        inv, pay = self.invoice_with_cash(amount=1000, net=2000)
        self.correct(pay.pk, expect=400, amount='1200')  # reason required
        data = self.correct(pay.pk, amount='1200', reason='Miskeyed')
        self.assertEqual(Invoice.objects.get(pk=inv).paid_amount, D('1200'))
        self.assertEqual(data['summary']['balance_due'], '800.00')
        self.assertEqual(balance('1001'), D('1200'))
        self.correct(pay.pk, expect=400, amount='2500', reason='too much')

    def test_closed_period_is_refused_and_nothing_changes(self):
        inv, pay = self.invoice_with_cash()
        FiscalPeriod.objects.create(name='Closed', start_date=TODAY - datetime.timedelta(days=1),
                                    end_date=TODAY + datetime.timedelta(days=1), status='CLOSED')
        data = self.correct(pay.pk, expect=409, method='UPI', bank_account=str(self.hdfc.pk))
        self.assertEqual(data['code'], 'period_closed')
        pay.refresh_from_db()
        self.assertEqual(pay.method, 'Cash')
        self.assertFalse(PaymentCorrection.objects.exists())


class CashierPermissionTests(PaymentCorrectionBase):
    role = 'CASHIER'

    def test_cashier_can_fix_the_method_but_not_the_amount(self):
        inv, pay = self.invoice_with_cash()
        self.assertFalse(self.history(inv)['permissions']['can_edit_amount'])
        self.correct(pay.pk, method='UPI', bank_account=str(self.hdfc.pk))
        self.correct(pay.pk, expect=403, amount='900', reason='x')
        self.assertEqual(Invoice.objects.get(pk=inv).paid_amount, D('1000'))

    def test_direct_edit_off_needs_approval(self):
        inv, pay = self.invoice_with_cash()
        # Past the creator's 30-minute grace window, with Direct Edit for Sales switched off.
        Invoice.all_objects.filter(pk=inv).update(created_by=None)
        self.user.can_edit_sales = False
        self.user.save()
        data = self.correct(pay.pk, expect=403, method='UPI', bank_account=str(self.hdfc.pk))
        self.assertEqual(data['code'], 'edit_approval_required')
        self.assertTrue(self.history(inv)['permissions']['edit_needs_approval'])


class AddPaymentTests(PaymentCorrectionBase):
    def make_invoice(self, net=5000, cash=500):
        with self.booked():
            res = self.client.post(INV, {
                'document_type': 'INVOICE', 'invoice_date': str(TODAY), 'total_amount': net, 'net_amount': net,
                'items': [], 'customer_name': 'Asha Menon', 'payment_splits': {'cash': cash},
            }, format='json')
        return res.data['id']

    def add(self, inv, expect=201, **body):
        with self.booked():
            res = self.client.post(f'{INV}{inv}/add-payments/', body, format='json')
        self.assertEqual(res.status_code, expect, res.content)
        return res.data

    def test_split_payment_is_one_receipt_per_mode(self):
        inv = self.make_invoice()
        data = self.add(inv, total='2000', payments=[
            {'method': 'Cash', 'amount': 500},
            {'method': 'UPI', 'amount': 1000, 'bank_account': str(self.hdfc.pk), 'reference_no': 'UTR1'},
            {'method': 'Bank Transfer', 'amount': 500, 'bank_account': str(self.sbi.pk)},
        ])
        self.assertEqual(len(data['created']), 3)
        s = data['summary']
        self.assertEqual((s['total_paid'], s['balance_due'], s['cash'], s['upi'], s['bank'], s['payment_count']),
                         ('2500.00', '2500.00', '1000.00', '1000.00', '500.00', 4))
        self.assertEqual(Invoice.objects.get(pk=inv).status, 'PARTIAL')
        self.assertEqual((balance('1001'), balance('100261'), balance('100262')), (D('1000'), D('1000'), D('500')))
        self.assertEqual(balance('1004'), D('2500'))
        self.assertTrue(ledger_is_balanced())
        # One split line can later be corrected without touching the others.
        upi = Payment.objects.get(invoice_id=inv, method='UPI')
        self.correct(upi.pk, method='Cash')
        self.assertEqual(Payment.objects.get(invoice_id=inv, method='Bank Transfer').amount, D('500'))
        self.assertEqual(Invoice.objects.get(pk=inv).paid_amount, D('2500'))

    def test_total_must_match_and_balance_cannot_be_exceeded(self):
        inv = self.make_invoice()
        self.add(inv, expect=400, total='900', payments=[{'method': 'Cash', 'amount': 1000}])
        self.add(inv, expect=400, payments=[{'method': 'Cash', 'amount': 4501}])
        self.add(inv, expect=400, payments=[{'method': 'UPI', 'amount': 100}])  # no bank
        self.assertEqual(Payment.objects.filter(invoice_id=inv).count(), 1)
        self.add(inv, payments=[{'method': 'Cash', 'amount': 4500}])
        self.assertEqual(Invoice.objects.get(pk=inv).status, 'PAID')
        self.add(inv, expect=400, payments=[{'method': 'Cash', 'amount': 1}])

    def test_quotation_takes_no_payment(self):
        with self.booked():
            res = self.client.post(INV, {'document_type': 'QUOTATION', 'invoice_date': str(TODAY), 'total_amount': 100,
                                         'net_amount': 100, 'items': [], 'customer_name': 'Asha Menon'}, format='json')
        self.add(res.data['id'], expect=409, payments=[{'method': 'Cash', 'amount': 10}])


class HistoricalBillTests(PaymentCorrectionBase):
    def test_paid_amount_without_receipts_is_shown_not_guessed(self):
        inv = Invoice.objects.create(invoice_number='INV-OLD-1', invoice_date=TODAY, customer_name='Old Bill',
                                     total_amount=D('800'), net_amount=D('800'), paid_amount=D('800'),
                                     payment_method='Cash', status='PAID')
        data = self.history(inv.pk)
        self.assertEqual(data['payments'], [])
        self.assertEqual((data['summary']['total_paid'], data['summary']['without_receipt']), ('800.00', '800.00'))


def finance_user():
    """An Administrator: may change a receipt's amount (finance role with Sales access)."""
    return make_user('ADMINISTRATOR', username='pc_finance_helper')


class SpecScenarioTests(AddPaymentTests):
    """The 2026-12-23 spec: invoice ₹3,000 paid Cash 500 + UPI 1,500 + Cash 1,000; the last
    ₹1,000 was really UPI."""

    def three_payments(self):
        inv = self.make_invoice(net=3000, cash=500)
        self.add(inv, payments=[{'method': 'UPI', 'amount': 1500, 'bank_account': str(self.hdfc.pk), 'reference_no': 'UTR-1'}])
        self.add(inv, payments=[{'method': 'Cash', 'amount': 1000}])
        return inv

    def test_last_cash_payment_corrected_to_upi(self):
        inv = self.three_payments()
        data = self.history(inv)
        self.assertEqual([(p['method'], p['amount']) for p in data['payments']],
                         [('Cash', '500.00'), ('UPI', '1500.00'), ('Cash', '1000.00')])
        self.assertTrue(all(p['editable'] for p in data['payments']))   # every row has Edit
        self.assertEqual((balance('1001'), balance('100261'), balance('1004')), (D('1500'), D('1500'), D('0')))
        last = Payment.objects.get(invoice_id=inv, method='Cash', source='')
        old_entry = live('sales', 'payment', last.pk).get()

        data = self.correct(last.pk, method='UPI', bank_account=str(self.hdfc.pk), reference_no='UTR-2')
        s = data['summary']
        self.assertEqual((s['cash'], s['upi'], s['total_paid'], s['balance_due'], s['payment_count']),
                         ('500.00', '2500.00', '3000.00', '0.00', 3))
        # No duplicate receipt; amount and date kept; bill unchanged.
        self.assertEqual(Payment.all_objects.filter(invoice_id=inv).count(), 3)
        last.refresh_from_db()
        self.assertEqual((last.method, last.amount, last.payment_date), ('UPI', D('1000'), TODAY))
        bill = Invoice.objects.get(pk=inv)
        self.assertEqual((bill.net_amount, bill.paid_amount, bill.status), (D('3000'), D('3000'), 'PAID'))
        # Cash −1,000, bank +1,000, receivable unchanged (0), books balanced.
        self.assertEqual((balance('1001'), balance('100261'), balance('1004')), (D('500'), D('2500'), D('0')))
        self.assertTrue(ledger_is_balanced())
        tb = self.client.get('/api/financial/reports/trial-balance/').data
        self.assertTrue(tb.get('balanced', True), tb)
        # The original journal is reversed (kept), the new one says what happened.
        old_entry.refresh_from_db()
        self.assertEqual(old_entry.status, 'REVERSED')
        new_entry = live('sales', 'payment', last.pk).get()
        self.assertIn('Payment Method Corrected: Cash → UPI', new_entry.narration)
        self.assertEqual(new_entry.metadata.get('method'), 'UPI')
        # Audit history.
        c = PaymentCorrection.objects.get(payment=last)
        self.assertEqual((c.old_method, c.new_method, c.old_amount, c.new_amount, c.old_payment_date, c.new_payment_date),
                         ('Cash', 'UPI', D('1000'), D('1000'), TODAY, TODAY))
        self.assertEqual(c.corrected_by_name, self.user.username)

    def test_bank_corrected_to_upi_moves_between_banks(self):
        inv = self.make_invoice(net=2000, cash=0)
        self.add(inv, payments=[{'method': 'Bank Transfer', 'amount': 1000, 'bank_account': str(self.sbi.pk)}])
        pay = Payment.objects.get(invoice_id=inv, method='Bank Transfer')
        self.correct(pay.pk, method='UPI', bank_account=str(self.hdfc.pk))
        self.assertEqual((balance('100262'), balance('100261'), balance('1004')), (D('0'), D('1000'), D('1000')))
        self.assertEqual(Invoice.objects.get(pk=inv).paid_amount, D('1000'))
        self.assertIn('Bank Transfer → UPI', live('sales', 'payment', pay.pk).get().narration)
        self.assertTrue(ledger_is_balanced())

    def test_upi_corrected_back_to_cash(self):
        inv = self.three_payments()
        upi = Payment.objects.get(invoice_id=inv, method='UPI')
        self.correct(upi.pk, method='Cash')
        self.assertEqual((balance('1001'), balance('100261')), (D('3000'), D('0')))
        self.assertIn('UPI → Cash', live('sales', 'payment', upi.pk).get().narration)

    def test_uncorrected_receipt_narration_is_unchanged(self):
        inv = self.make_invoice(net=1000, cash=1000)
        pay = Payment.objects.get(invoice_id=inv)
        self.assertNotIn('Corrected', live('sales', 'payment', pay.pk).get().narration)

    def test_raw_patch_of_a_bill_receipt_is_refused(self):
        inv = self.three_payments()
        last = Payment.objects.get(invoice_id=inv, method='Cash', source='')
        res = self.client.patch(f'{PAY}{last.pk}/', {'method': 'UPI'}, format='json')
        self.assertEqual(res.status_code, 409, res.content)
        self.assertEqual(res.data['code'], 'use_payment_correction')
        last.refresh_from_db()
        self.assertEqual(last.method, 'Cash')
        self.assertFalse(PaymentCorrection.objects.exists())
