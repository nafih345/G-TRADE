"""Purchase accounting end to end: Purchase Entry -> Purchase Return -> Payment Voucher ->
credit adjustment -> supplier ledger / statement / books / reports (supplier_credits.py).

Every scenario checks the posted journals, the bill dues the Payment Voucher works from, the
supplier's AP sub-ledger and Supplier.outstanding_balance, and that the ledger stays balanced.
"""
import datetime
import json

from apps.financial.models import JournalEntry
from apps.financial.settlements import open_bills
from apps.financial.supplier_credits import supplier_credits
from apps.products.models import Product
from apps.purchasing.models import PurchaseInvoice, PurchaseInvoiceItem, PurchaseReturn, Supplier
from apps.purchasing.views import _move_supplier_balances, _payable_claim

from .helpers import D, TODAY, balance, ledger_is_balanced, lines_of, live, make_user
from .test_account_statements import StatementBase, body, table_rows

FIN = '/api/financial'
D0 = TODAY - datetime.timedelta(days=10)


def day(n):
    return D0 + datetime.timedelta(days=n)


class PurchaseFlowBase(StatementBase):
    def setUp(self):
        super().setUp()
        self.supplier.refresh_from_db()
        self.ap = self.supplier.ledger_account.code
        self.frame = Product.objects.create(name='Titan Frame', sku='TF-1', cost_price=D('1000'), stock=50)
        # The owner runs purchases, returns and accounts (Purchase write access + finance role).
        self.user = make_user('SUPER_ADMIN', username='purchase-owner')
        self.client.force_authenticate(self.user)

    # -- documents ------------------------------------------------------------
    def entry(self, number, total, *, date=None, method='CREDIT', ptype='CREDIT', paid='0', tax='0', qty=10,
              supplier=None, bank=None, status='CONFIRMED'):
        """A Purchase Entry with one line of `qty` frames; `tax` is inside `total`."""
        total, tax = D(total), D(tax)
        with self.booked():
            pi = PurchaseInvoice.objects.create(
                invoice_number=number, supplier=supplier or self.supplier, purchase_date=date or day(1),
                purchase_type=ptype, payment_method=method, paid_amount=D(paid), grand_total=total,
                tax_amount=tax, cgst_amount=tax / 2, sgst_amount=tax / 2, status=status,
                bank_account=bank, branch=self.branch)
            PurchaseInvoiceItem.objects.create(
                purchase_invoice=pi, product=self.frame, quantity=D(qty), purchase_rate=(total - tax) / qty,
                gst_percent=D('18') if tax else D('0'), line_total=total)
            # What the Purchase Entry screen's save does to the supplier's Outstanding.
            _move_supplier_balances({}, _payable_claim(pi))
        return pi

    def ret(self, bill, qty, settlements, *, expect=201, supplier=None):
        line = self.client.get('/api/purchase/returns/returnable/', {'document': str(bill.pk)}).data['lines'][0]
        body = {'original_document': str(bill.pk), 'return_date': str(TODAY),
                'items': [{'original_item': line['original_item'], 'return_qty': qty,
                           'return_reason_category': 'DAMAGED'}],
                'settlements': settlements}
        if supplier is not None:
            body['supplier'] = str(supplier.pk)
        with self.booked():
            res = self.client.post('/api/purchase/returns/', body, format='json')
        self.assertEqual(res.status_code, expect, res.data)
        return res.data

    def pv(self, allocations, amount, *, key, on_account='0', method='Cash', expect=201):
        pay = {'method': method, 'amount': str(amount)}
        if method != 'Cash':
            pay['bank_account'] = str(self.bank.pk)
        with self.booked():
            res = self.client.post(f'{FIN}/settlements/payment/', {
                'party_kind': 'supplier', 'party': str(self.supplier.pk), 'date': str(TODAY), 'idempotency_key': key,
                'allocations': [{'bill': str(b.pk), 'amount': str(a)} for b, a in allocations],
                'on_account': str(on_account), 'payments': [pay]}, format='json')
        self.assertEqual(res.status_code, expect, res.data)
        return res.data

    def adjust(self, credits, allocations, *, key, expect=201):
        with self.booked():
            res = self.client.post(f'{FIN}/settlements/adjust/', {
                'party': str(self.supplier.pk), 'date': str(TODAY), 'idempotency_key': key,
                'credits': [{'kind': k, 'id': str(i), 'amount': str(a)} for k, i, a in credits],
                'allocations': [{'bill': str(b.pk), 'amount': str(a)} for b, a in allocations]}, format='json')
        self.assertEqual(res.status_code, expect, getattr(res, 'data', res.content))
        return res.data

    # -- reads ----------------------------------------------------------------
    def dues(self):
        return {b['number']: D(b['due']) for b in open_bills('supplier', party_ids=[self.supplier.pk])
                .get(self.supplier.pk, [])}

    def due_bills(self):
        res = self.client.get(f'{FIN}/settlements/due-bills/', {'party_kind': 'supplier', 'party': str(self.supplier.pk)})
        self.assertEqual(res.status_code, 200, res.data)
        return res.data

    def outstanding(self):
        self.supplier.refresh_from_db()
        return self.supplier.outstanding_balance

    def statement(self):
        return body(table_rows(self.get(type='party', party_kind='supplier', party_id=str(self.supplier.pk), all_time=1)))

    def assert_books(self, payable):
        """Supplier AP ledger, the Outstanding figure and the bill dues - credits all agree."""
        self.assertEqual(balance(self.ap), D(payable))
        self.assertEqual(self.outstanding(), D(payable))
        data = self.due_bills()
        self.assertEqual(D(data['net_due']), D(payable))
        self.assertTrue(ledger_is_balanced())


class PurchaseEntryPostingTests(PurchaseFlowBase):
    def test_credit_purchase_books_inventory_gst_and_the_supplier(self):
        pi = self.entry('PE-1', '11800', tax='1800')
        je = live('purchasing', 'purchase_invoice', pi.pk).get()
        self.assertEqual(lines_of(je), {'1003': D('10000'), '1020': D('1800'), self.ap: D('-11800')})
        self.assertFalse(live('purchasing', 'purchase_payment', pi.pk).exists())
        self.assertEqual(self.dues(), {'PE-1': D('11800')})

    def test_cash_purchase_is_settled_at_entry(self):
        pi = self.entry('PE-2', '5000', method='CASH', ptype='CASH')
        pay = live('purchasing', 'purchase_payment', pi.pk).get()
        self.assertEqual(lines_of(pay), {self.ap: D('5000'), '1001': D('-5000')})
        self.assertEqual(self.dues(), {})
        self.assertEqual(balance(self.ap), D('0'))

    def test_bank_purchase_credits_the_chosen_bank(self):
        pi = self.entry('PE-3', '7000', method='BANK', ptype='CASH', paid='7000', bank=self.bank)
        pay = live('purchasing', 'purchase_payment', pi.pk).get()
        self.assertEqual(lines_of(pay), {self.ap: D('7000'), self.bank.code: D('-7000')})
        self.assertEqual(self.dues(), {})

    def test_partial_payment_at_entry_leaves_the_rest_due(self):
        self.entry('PE-4', '10000', method='CASH', ptype='CREDIT', paid='4000')
        self.assertEqual(self.dues(), {'PE-4': D('6000')})
        self.assertEqual(balance(self.ap), D('6000'))


class PurchaseReturnTests(PurchaseFlowBase):
    def test_full_credit_return_closes_the_bill_and_reverses_gst(self):
        pi = self.entry('PE-10', '11800', tax='1800')
        self.assertEqual(self.outstanding(), D('11800'))
        data = self.ret(pi, 10, [{'mode': 'CREDIT', 'amount': '11800'}])
        je = live('purchasing', 'purchase_return', data['id']).get()
        self.assertEqual(je.voucher_type.code, 'DN')
        self.assertEqual(lines_of(je), {self.ap: D('11800'), '1003': D('-10000'), '1020': D('-1800')})
        # The bill is no longer owed — before this fix it still showed 11,800 due.
        self.assertEqual(self.dues(), {})
        self.assertEqual(supplier_credits(self.supplier), [])
        self.assert_books('0')

    def test_partial_return_with_gst_lowers_the_bill_due(self):
        pi = self.entry('PE-11', '11800', tax='1800')
        data = self.ret(pi, 3, [{'mode': 'CREDIT', 'amount': '3540'}])
        self.assertEqual(D(data['tax_amount']), D('540.00'))
        self.assertEqual(self.dues(), {'PE-11': D('8260')})
        bill = self.due_bills()['bills'][0]
        self.assertEqual(D(bill['returned']), D('3540'))
        self.assert_books('8260')

    def test_cash_refund_return_does_not_touch_the_bill(self):
        pi = self.entry('PE-12', '5000')
        data = self.ret(pi, 2, [{'mode': 'CASH', 'amount': '1000'}])
        je = live('purchasing', 'purchase_return', data['id']).get()
        self.assertEqual(lines_of(je), {'1001': D('1000'), '1003': D('-1000')})
        self.assertEqual(self.dues(), {'PE-12': D('5000')})
        self.assert_books('5000')

    def test_return_against_a_paid_bill_becomes_supplier_credit_and_adjusts_another_bill(self):
        pe1 = self.entry('PE-20', '10000')
        pe2 = self.entry('PE-21', '6000', date=day(2))
        self.pv([(pe1, '10000')], '10000', key='pv-full')
        self.assertEqual(self.dues(), {'PE-21': D('6000')})
        data = self.ret(pe1, 2, [{'mode': 'CREDIT', 'amount': '2000'}])
        # PE-20 was already paid: the 2,000 is a supplier credit, not a negative due.
        credits = supplier_credits(self.supplier)
        self.assertEqual([(c['kind'], c['number'], c['available']) for c in credits],
                         [('purchase_return', data['return_number'], D('2000'))])
        self.assertEqual(D(self.due_bills()['available_credit']), D('2000'))
        self.assert_books('4000')                      # 6,000 owed on PE-21 − 2,000 credit

        adj = self.adjust([('purchase_return', data['id'], '2000')], [(pe2, '2000')], key='adj-1')
        self.assertEqual(adj['voucher_type_code'] if 'voucher_type_code' in adj else 'JV', 'JV')
        self.assertEqual(self.dues(), {'PE-21': D('4000')})
        self.assertEqual(supplier_credits(self.supplier)[0]['available'], D('0'))
        self.assert_books('4000')                      # an adjustment never moves the balance
        je = JournalEntry.objects.get(pk=adj['id'])
        self.assertEqual(lines_of(je), {self.ap: D('0')})
        self.assertEqual(je.metadata['credit_allocations'][0]['number'], data['return_number'])
        self.assertIn('Credit Adjustment', [r['cells']['txn_type'] for r in self.statement()])

        # The credit is spent: the return cannot be cancelled under the adjustment.
        res = self.client.post(f"/api/purchase/returns/{data['id']}/cancel/", {'reason': 'x'}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn(je.entry_number, str(res.data))
        self.assertEqual(PurchaseReturn.objects.get(pk=data['id']).status, 'COMPLETED')

        # Reversing the adjustment re-opens the bill and frees the credit; then the cancel works.
        with self.booked():
            self.assertEqual(self.client.post(f"{FIN}/journals/{adj['id']}/reverse/", {'reason': 'wrong bill'},
                                              format='json').status_code, 200)
        self.assertEqual(self.dues(), {'PE-21': D('6000')})
        self.assertEqual(supplier_credits(self.supplier)[0]['available'], D('2000'))
        self.assert_books('4000')
        with self.booked():
            res = self.client.post(f"/api/purchase/returns/{data['id']}/cancel/", {'reason': 'goods kept'}, format='json')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(supplier_credits(self.supplier), [])
        self.assert_books('6000')

    def test_reversing_the_payment_under_an_adjusted_return_credit_is_refused(self):
        pe1 = self.entry('PE-25', '10000')
        pe2 = self.entry('PE-26', '6000', date=day(2))
        pv = self.pv([(pe1, '10000')], '10000', key='pv-under')
        data = self.ret(pe1, 2, [{'mode': 'CREDIT', 'amount': '2000'}])
        self.adjust([('purchase_return', data['id'], '2000')], [(pe2, '2000')], key='adj-under')
        # Undoing the payment would put the return's 2,000 back onto PE-25 — but it is already
        # spent on PE-26. The reversal is refused and nothing changes.
        with self.booked():
            res = self.client.post(f"{FIN}/journals/{pv['id']}/reverse/", {'reason': 'x'}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('Reverse that adjustment first', str(res.data))
        self.assertEqual(JournalEntry.objects.get(pk=pv['id']).status, 'POSTED')
        self.assertEqual(self.dues(), {'PE-26': D('4000')})
        self.assert_books('4000')

    def test_return_must_match_the_bill_supplier(self):
        other = Supplier.objects.create(name='Other Optics', supplier_code='SUP-77')
        pi = self.entry('PE-30', '3000')
        res = self.ret(pi, 1, [{'mode': 'CREDIT', 'amount': '300'}], expect=400, supplier=other)
        self.assertIn('not of the supplier chosen', str(res))
        self.assertFalse(PurchaseReturn.objects.exists())

    def test_bill_search_lists_only_the_suppliers_bills_with_their_due(self):
        other = Supplier.objects.create(name='Other Optics', supplier_code='SUP-78')
        mine = self.entry('PE-40', '5000')
        self.entry('PE-41', '9000', supplier=other)
        self.ret(mine, 1, [{'mode': 'CREDIT', 'amount': '500'}])
        rows = self.client.get('/api/purchase/returns/source-documents/', {'party': str(self.supplier.pk)}).data
        self.assertEqual([r['number'] for r in rows], ['PE-40'])
        self.assertEqual((D(rows[0]['due']), rows[0]['returnable_units']), (D('4500'), 9))

    def test_return_quantity_cannot_exceed_the_bill(self):
        pi = self.entry('PE-42', '1000', qty=2)
        self.ret(pi, 2, [{'mode': 'CREDIT', 'amount': '1000'}])
        res = self.ret(pi, 1, [{'mode': 'CREDIT', 'amount': '500'}], expect=400)
        self.assertIn('only 0 left to return', str(res))


class PaymentVoucherTests(PurchaseFlowBase):
    def test_full_partial_and_multi_bill_payments(self):
        a = self.entry('PE-50', '4000')
        b = self.entry('PE-51', '6000', date=day(2))
        c = self.entry('PE-52', '2500', date=day(3))
        self.pv([(a, '4000')], '4000', key='pv-a')                         # full, cash
        self.pv([(b, '1000')], '1000', key='pv-b', method='Bank Transfer')  # partial, bank
        self.assertEqual(self.dues(), {'PE-51': D('5000'), 'PE-52': D('2500')})
        pv = self.pv([(b, '5000'), (c, '2500')], '7500', key='pv-bc', method='Bank Transfer')  # several bills
        self.assertEqual(self.dues(), {})
        self.assert_books('0')
        je = JournalEntry.objects.get(pk=pv['id'])
        self.assertEqual(lines_of(je), {self.ap: D('7500'), self.bank.code: D('-7500')})
        # Paying more than is due is refused.
        self.entry('PE-53', '100', date=day(4))
        self.pv([(PurchaseInvoice.objects.get(invoice_number='PE-53'), '150')], '150', key='pv-over', expect=400)
        # Every voucher reaches the supplier statement, the cash / bank books and the transaction report.
        # One row per payable line (the two-bill voucher has two), three distinct vouchers.
        pv_rows = [r for r in self.statement() if r['cells']['txn_type'] == 'Payment Voucher (bill-to-bill)']
        self.assertEqual((len(pv_rows), len({r['ref']['entry_id'] for r in pv_rows})), (4, 3))
        numbers = [JournalEntry.objects.get(idempotency_key=k).entry_number for k in ('pv-a', 'pv-b', 'pv-bc')]
        cash = json.dumps(self.client.get(f'{FIN}/reports/cashbook/', {'date_from': str(D0), 'date_to': str(TODAY)}).data,
                          default=str)
        bank = json.dumps(self.client.get(f'{FIN}/reports/bankbook/', {'date_from': str(D0), 'date_to': str(TODAY),
                                                                         'account': 'all'}).data,
                          default=str)
        txns = json.dumps(self.client.get(f'{FIN}/reports/transactions/', {'date_from': str(D0), 'date_to': str(TODAY)}).data,
                          default=str)
        self.assertIn(numbers[0], cash)
        self.assertIn(numbers[1], bank)
        self.assertIn(numbers[2], bank)
        for n in numbers:
            self.assertIn(n, txns)

    def test_advance_payment_is_a_credit_that_adjusts_a_later_bill(self):
        a = self.entry('PE-60', '3000')
        pv = self.pv([(a, '3000')], '5000', key='pv-adv', on_account='2000')
        self.assert_books('-2000')                                         # we paid 2,000 ahead
        credits = supplier_credits(self.supplier)
        self.assertEqual([(c['kind'], c['number'], c['available']) for c in credits],
                         [('voucher', pv['entry_number'], D('2000'))])
        b = self.entry('PE-61', '2500', date=day(5))
        self.assert_books('500')
        self.adjust([('voucher', pv['id'], '2000')], [(b, '2000')], key='adj-adv')
        self.assertEqual(self.dues(), {'PE-61': D('500')})
        self.assert_books('500')
        # The advance is spent: its voucher cannot be reversed underneath the adjustment.
        with self.booked():
            res = self.client.post(f"{FIN}/journals/{pv['id']}/reverse/", {'reason': 'x'}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertEqual(JournalEntry.objects.get(pk=pv['id']).status, 'POSTED')

    def test_plain_payment_voucher_on_the_supplier_ledger_moves_outstanding_and_is_adjustable(self):
        a = self.entry('PE-70', '8000')
        with self.booked():
            res = self.client.post(f'{FIN}/journals/', {
                'voucher_type_code': 'PV', 'date': str(TODAY), 'narration': 'Paid Essilor', 'reference_no': 'Essilor',
                'reference': 'NEFT-1',
                'lines': [{'account': str(self.supplier.ledger_account_id), 'debit': '3000', 'credit': '0', 'memo': ''},
                          {'account': str(self.bank.pk), 'debit': '0', 'credit': '3000', 'memo': ''}]}, format='json')
        self.assertEqual(res.status_code, 201, res.data)
        # Supplier Outstanding follows the ledger (it used to stay at 8,000).
        self.assert_books('5000')
        self.assertIn(res.data['entry_number'], json.dumps(self.statement(), default=str))
        credit = supplier_credits(self.supplier)[0]
        self.assertEqual((credit['kind'], credit['available'], credit['ref']), ('voucher', D('3000'), 'NEFT-1'))
        self.adjust([('voucher', res.data['id'], '3000')], [(a, '3000')], key='adj-plain')
        self.assertEqual(self.dues(), {'PE-70': D('5000')})
        self.assert_books('5000')

    def test_reversing_a_plain_voucher_restores_outstanding(self):
        self.entry('PE-71', '8000')
        with self.booked():
            res = self.client.post(f'{FIN}/journals/', {
                'voucher_type_code': 'PV', 'date': str(TODAY), 'narration': 'Paid', 'reference_no': '',
                'reference': '',
                'lines': [{'account': str(self.supplier.ledger_account_id), 'debit': '1000', 'credit': '0', 'memo': ''},
                          {'account': str(self.bank.pk), 'debit': '0', 'credit': '1000', 'memo': ''}]}, format='json')
        self.assertEqual(self.outstanding(), D('7000'))
        with self.booked():
            self.client.post(f"{FIN}/journals/{res.data['id']}/reverse/", {'reason': 'error'}, format='json')
        self.assert_books('8000')

    def test_adjustment_guards(self):
        a = self.entry('PE-80', '1000')
        b = self.entry('PE-81', '500', date=day(2))
        pv = self.pv([(a, '1000')], '1600', key='pv-g', on_account='600')
        # More than the credit, more than the bill, totals that differ: all refused, nothing posted.
        self.adjust([('voucher', pv['id'], '700')], [(b, '700')], key='g1', expect=400)
        self.adjust([('voucher', pv['id'], '600')], [(b, '600')], key='g2', expect=400)
        self.adjust([('voucher', pv['id'], '500')], [(b, '400')], key='g3', expect=400)
        self.assertFalse(JournalEntry.objects.filter(metadata__credit_adjustment=True).exists())
        # A retried save (same key) posts once.
        first = self.adjust([('voucher', pv['id'], '500')], [(b, '500')], key='g4')
        again = self.adjust([('voucher', pv['id'], '500')], [(b, '500')], key='g4', expect=200)
        self.assertEqual(first['id'], again['id'])
        self.assertEqual(JournalEntry.objects.filter(metadata__credit_adjustment=True).count(), 1)
        self.assertEqual(supplier_credits(self.supplier)[0]['available'], D('100'))


class PurchaseReportAgreesTests(PurchaseFlowBase):
    def test_report_balance_matches_due_bills_after_returns_and_adjustments(self):
        a = self.entry('PE-90', '10000')
        b = self.entry('PE-91', '4000', date=day(2))
        self.ret(a, 1, [{'mode': 'CREDIT', 'amount': '1000'}])
        pv = self.pv([(a, '2000')], '3000', key='pv-r', on_account='1000')
        self.adjust([('voucher', pv['id'], '1000')], [(b, '1000')], key='adj-r')
        res = self.client.get('/api/purchase/invoices/report/')
        self.assertEqual(res.status_code, 200, res.data)
        rows = {r['invoice_number']: r for r in (res.data.get('rows') or res.data.get('results') or res.data)}
        self.assertEqual(D(rows['PE-90']['balance']), D('7000'))
        self.assertEqual(D(rows['PE-90']['returned_on_credit']), D('1000'))
        self.assertEqual(D(rows['PE-91']['balance']), D('3000'))
        self.assertEqual(D(rows['PE-91']['adjusted_by_credit']), D('1000'))
        self.assertEqual(self.dues(), {'PE-90': D('7000'), 'PE-91': D('3000')})


class PurchaseAuditTests(PurchaseFlowBase):
    def test_clean_books_report_no_problems_and_nothing_is_written(self):
        from apps.financial.purchase_audit import audit_purchases
        self.entry('PE-95', '1000')
        before = JournalEntry.objects.count()
        report = audit_purchases()
        self.assertEqual(report['summary']['total_problems'], 0, report['summary'])
        self.assertEqual(JournalEntry.objects.count(), before)

    def test_flags_an_allocation_to_another_suppliers_bill(self):
        from apps.financial.purchase_audit import audit_purchases
        other = Supplier.objects.create(name='Other', supplier_code='SUP-99')
        theirs = self.entry('PE-96', '1000', supplier=other)
        mine = self.entry('PE-97', '1000')
        pv = self.pv([(mine, '1000')], '1000', key='pv-x')
        je = JournalEntry.objects.get(pk=pv['id'])
        je.metadata['bill_allocations'][0]['id'] = str(theirs.pk)   # simulate a historical bad allocation
        je.save(update_fields=['metadata'])
        report = audit_purchases()
        self.assertEqual([a['problem'] for a in report['allocations']], ['bill belongs to another supplier'])
