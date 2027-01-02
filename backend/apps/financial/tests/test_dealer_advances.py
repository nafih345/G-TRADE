"""Wholesale customer advances applied to later bills: the bill and the advance move, the balance doesn't."""
import uuid

from apps.financial.accounts_reports import outstanding_report
from apps.financial.dealer_credits import dealer_credits
from apps.financial.models import FinancialAuditLog, JournalEntry
from apps.sales.models import Dealer, WholesaleInvoice, WholesalePaymentCollection

from .helpers import D, TODAY, balance, make_user, make_warehouse
from .test_party_openings import Base

SETTLE = '/api/financial/settlements'
INVOICES = '/api/sales/wholesale/invoices/'


class DealerAdvanceTests(Base):
    def bill(self, number='WS-1', total='1000', dealer=None, **extra):
        with self.captureOnCommitCallbacks(execute=True):
            return WholesaleInvoice.objects.create(
                invoice_number=number, dealer=dealer or self.dealer, invoice_date=TODAY, due_date=TODAY, grand_total=total,
                due_amount=total, **extra)

    def advance(self, amount='700', **extra):
        return self.set(self.dealer, balance_type='ADVANCE', amount=amount, payment_method='Cash', **extra)

    def on_account(self, amount='300'):
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post(f'{SETTLE}/receipt/', {
                'party_kind': 'dealer', 'party': str(self.dealer.pk), 'date': str(TODAY), 'idempotency_key': uuid.uuid4().hex,
                'on_account': amount, 'allocations': [], 'payments': [{'method': 'Cash', 'amount': amount}]}, format='json')
        self.assertEqual(res.status_code, 201, res.data)
        return WholesalePaymentCollection.objects.get(receipt_number__startswith=res.data['number'])

    def screen(self, **params):
        res = self.client.get(f'{SETTLE}/supplier-credits/', {'party_kind': 'dealer', 'party': str(self.dealer.pk), **params})
        self.assertEqual(res.status_code, 200, res.data)
        return res.data

    def apply(self, credits, bills, ok=True, key=None):
        res = self.client.post(f'{SETTLE}/adjust/', {
            'party_kind': 'dealer', 'party': str(self.dealer.pk), 'date': str(TODAY), 'idempotency_key': key or uuid.uuid4().hex,
            'credits': [{'kind': k, 'id': str(i), 'amount': a} for k, i, a in credits],
            'allocations': [{'bill': str(b), 'amount': a} for b, a in bills]}, format='json')
        if ok:
            self.assertEqual(res.status_code, 201, res.data)
        else:
            self.assertEqual(res.status_code, 400, res.data)
        return res.data

    def reverse(self, number, status=200):
        res = self.client.post(f'/api/financial/journals/{self.entry(number).pk}/reverse/', {'reason': 'Undo'}, format='json')
        self.assertEqual(res.status_code, status, res.data)
        return res.data

    def test_opening_advance_pays_part_of_a_later_bill(self):
        adv, inv = self.advance(), self.bill()
        before = (balance(self.ar), Dealer.objects.get(pk=self.dealer.pk).outstanding_balance)
        got = self.screen()
        self.assertEqual((got['available_credit'], got['total_due'], got['credits'][0]['number']),
                         ('700.00', '1000.00', adv['entry_number']))
        due = self.client.get(f'{SETTLE}/due-bills/', {'party_kind': 'dealer', 'party': str(self.dealer.pk)}).data
        self.assertEqual((due['available_credit'], due['net_due']), ('700.00', '300.00'))

        je = self.apply([('voucher', adv['id'], '700')], [(inv.pk, '700')])
        inv.refresh_from_db()
        self.assertEqual((inv.paid_amount, inv.due_amount, inv.status), (D('700'), D('300'), 'Partial'))
        # No money moved: same ledger, same running balance, one journal on the customer's own account.
        self.assertEqual((balance(self.ar), Dealer.objects.get(pk=self.dealer.pk).outstanding_balance), before)
        self.assertEqual({l.account.code for l in self.entry(je['entry_number']).lines.all()}, {self.ar})
        self.assertEqual(self.screen()['available_credit'], '0.00')
        report = self.outstanding('customer')
        self.assertEqual((report['summary']['due'], report['summary']['advance'], report['ledger']['difference']),
                         ('300.00', '0.00', '0.00'))
        # Party ledger: the bill names the adjustment; nothing is counted twice.
        ledger = self.ledger_rows(self.dealer)
        self.assertEqual((ledger['closing_balance'], ledger['outstanding_bills']), ('300.00', '300.00'))
        row = next(r for r in ledger['rows'] if r.get('bill_id') == str(inv.pk))
        self.assertEqual([(s['number'], s['amount']) for s in row['settled_by']], [(je['entry_number'], '700.00')])
        self.assertTrue(FinancialAuditLog.objects.filter(action='CREDIT_ADJUSTED', object_id=str(je['id'])).exists())

        self.reverse(je['entry_number'])
        inv.refresh_from_db()
        self.assertEqual((inv.paid_amount, inv.due_amount), (D('0'), D('1000')))
        self.assertEqual(self.screen()['available_credit'], '700.00')
        self.assertEqual(balance(self.ar), before[0])

    def test_same_save_twice_applies_once(self):
        adv, inv = self.advance(), self.bill()
        self.apply([('voucher', adv['id'], '400')], [(inv.pk, '400')], key='twice')
        res = self.client.post(f'{SETTLE}/adjust/', {
            'party_kind': 'dealer', 'party': str(self.dealer.pk), 'date': str(TODAY), 'idempotency_key': 'twice',
            'credits': [{'kind': 'voucher', 'id': adv['id'], 'amount': '400'}],
            'allocations': [{'bill': str(inv.pk), 'amount': '400'}]}, format='json')
        self.assertEqual((res.status_code, res.data['duplicate']), (200, True))
        inv.refresh_from_db()
        self.assertEqual(inv.paid_amount, D('400'))

    def test_never_more_than_the_advance_or_the_bill(self):
        adv, inv = self.advance(), self.bill(total='500')
        self.apply([('voucher', adv['id'], '600')], [(inv.pk, '600')], ok=False)
        self.apply([('voucher', adv['id'], '500')], [(inv.pk, '500')])
        other = self.bill('WS-2')
        self.apply([('voucher', adv['id'], '201')], [(other.pk, '201')], ok=False)
        self.apply([('voucher', adv['id'], '200')], [(other.pk, '200')])

    def test_another_customers_bill_is_refused(self):
        adv = self.advance()
        other = self.bill(dealer=Dealer.objects.create(dealer_code='DL-2', business_name='Other Opticals'))
        self.apply([('voucher', adv['id'], '100')], [(other.pk, '100')], ok=False)

    def test_on_account_receipt_is_an_advance_and_is_then_locked(self):
        col, inv = self.on_account(), self.bill()
        self.assertEqual([(c['kind'], c['number']) for c in self.screen()['credits']], [('collection', col.receipt_number)])
        je = self.apply([('collection', col.pk, '300')], [(inv.pk, '300')])
        self.assertEqual(self.outstanding('customer')['ledger']['difference'], '0.00')
        self.client.force_authenticate(make_user('ADMINISTRATOR', username='boss'))
        url = f'/api/sales/wholesale/collections/{col.pk}/'
        res = self.client.patch(url, {'amount_paid': '100'}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn(je['entry_number'], res.data['detail'])
        self.assertEqual(self.client.delete(url).status_code, 400)
        self.assertEqual(self.client.patch(url, {'reference_note': 'Cash counter'}, format='json').status_code, 200)
        self.reverse(je['entry_number'])
        self.assertEqual(self.client.delete(url).status_code, 204)

    def test_manual_receipt_voucher_is_an_advance_and_a_refund_uses_it_up(self):
        def voucher(code, debit, credit, amount):
            res = self.client.post('/api/financial/journals/', {
                'voucher_type_code': code, 'date': str(TODAY), 'narration': code, 'reference_no': 'x', 'lines': [
                    {'account': str(debit), 'debit': amount, 'credit': '0', 'memo': ''},
                    {'account': str(credit), 'debit': '0', 'credit': amount, 'memo': ''}]}, format='json')
            self.assertEqual(res.status_code, 201, res.data)
            return res.data
        from apps.financial.mapping import resolve_role
        cash, ar = resolve_role('CASH').pk, self.dealer.ledger_account_id
        rv = voucher('RV', cash, ar, '500')
        pv = voucher('PV', ar, cash, '200')
        inv = self.bill()
        self.assertEqual(self.screen()['available_credit'], '300.00')
        self.apply([('voucher', rv['id'], '400')], [(inv.pk, '400')], ok=False)
        je = self.apply([('voucher', rv['id'], '300')], [(inv.pk, '300')])
        self.assertIn(je['entry_number'], str(self.reverse(rv['entry_number'], status=400)))
        self.reverse(pv['entry_number'])
        self.assertEqual(self.screen()['available_credit'], '200.00')

    def test_advance_can_pay_an_opening_bill(self):
        opening = self.set(self.dealer, amount='900')
        col = self.on_account()
        self.apply([('collection', col.pk, '300')], [(opening['id'], '300')])
        report = self.outstanding('customer')
        self.assertEqual((report['summary']['due'], report['ledger']['difference']), ('600.00', '0.00'))
        self.assertEqual(self.ledger_rows(self.dealer)['closing_balance'], '600.00')

    def test_used_opening_advance_cannot_change(self):
        adv, inv = self.advance(), self.bill()
        je = self.apply([('voucher', adv['id'], '250')], [(inv.pk, '250')])
        cur = self.client.get(f'/api/financial/party-openings/dealer/{self.dealer.pk}/').data['current']
        self.assertEqual((cur['settled'], cur['unused'], cur['locked_by']), ('250.00', '450.00', [je['entry_number']]))
        res = self.set(self.dealer, ok=False, balance_type='ADVANCE', amount='800', payment_method='Cash')
        self.assertEqual(res.status_code, 400)
        self.assertIn(je['entry_number'], str(res.data))
        self.reverse(je['entry_number'])
        self.advance('800')
        self.assertEqual(self.screen()['available_credit'], '800.00')

    def test_bill_with_an_advance_on_it_is_protected(self):
        adv, inv = self.advance(), self.bill()
        je = self.apply([('voucher', adv['id'], '700')], [(inv.pk, '700')])
        self.client.force_authenticate(make_user('ADMINISTRATOR', username='boss'))
        url = f'{INVOICES}{inv.pk}/'
        for change in ({'status': 'Cancelled'}, {'grand_total': '600'}, {'status': 'Draft'}):
            res = self.client.patch(url, change, format='json')
            self.assertEqual(res.status_code, 400, (change, res.data))
            self.assertIn(je['entry_number'], str(res.data))
        from apps.deletions.policies import POSTED, WholesaleInvoicePolicy
        deps = WholesaleInvoicePolicy().dependencies(inv, POSTED)
        self.assertTrue(any(je['entry_number'] in str(d) for d in deps), deps)
        self.assertGreaterEqual(self.client.delete(url).status_code, 400)
        # A screen opened before the advance was applied still sends "nothing paid".
        res = self.client.patch(url, {'grand_total': '1200', 'paid_amount': '0', 'due_amount': '1200'}, format='json')
        self.assertEqual(res.status_code, 200, res.data)
        inv.refresh_from_db()
        self.assertEqual((inv.paid_amount, inv.due_amount, res.data['paid_amount']), (D('700'), D('500'), '700.00'))
        self.reverse(je['entry_number'])
        self.assertEqual(self.client.patch(url, {'status': 'Cancelled'}, format='json').status_code, 200)

    def test_receipt_of_a_cancelled_bill_becomes_an_advance(self):
        first = self.bill('WS-1', paid_amount='300')
        col = WholesalePaymentCollection.objects.create(receipt_number='C-1', dealer=self.dealer, invoice_number='WS-1',
                                                        payment_date=TODAY, payment_method='Cash', amount_paid='300')
        self.assertEqual(self.screen()['credits'], [])
        WholesaleInvoice.objects.filter(pk=first.pk).update(status='Cancelled')
        second = self.bill('WS-2')
        self.apply([('collection', col.pk, '300')], [(second.pk, '300')])
        self.client.force_authenticate(make_user('ADMINISTRATOR', username='boss'))
        res = self.client.patch(f'{INVOICES}{first.pk}/', {'status': 'Partial'}, format='json')
        self.assertEqual(res.status_code, 400, res.data)

    def test_bill_held_for_delivery_is_left_out(self):
        adv = self.advance()
        held = self.bill(is_posted_to_accounts=False, delivery_status='PENDING_DELIVERY')
        self.assertEqual(self.screen()['bills'], [])
        self.apply([('voucher', adv['id'], '100')], [(held.pk, '100')], ok=False)

    def test_branch_user_sees_only_their_advances(self):
        from apps.company.models import Branch
        company = make_warehouse().branch.company
        mine, other = (Branch.objects.create(company=company, name=n, code=n) for n in ('NTH', 'STH'))
        for n, b in (('C-N', mine), ('C-S', other)):
            WholesalePaymentCollection.objects.create(receipt_number=n, dealer=self.dealer, payment_date=TODAY,
                                                      payment_method='Cash', amount_paid='50', branch=b)
        self.assertEqual([c['number'] for c in dealer_credits(self.dealer, branch_ids=[str(mine.pk)])], ['C-N'])
        self.assertEqual(len(dealer_credits(self.dealer)), 2)
        self.assertTrue(outstanding_report('receivable'))

    def test_correcting_the_adjustment_releases_the_bill(self):
        adv, inv = self.advance(), self.bill()
        je = self.apply([('voucher', adv['id'], '700')], [(inv.pk, '700')])
        url = f"/api/financial/journals/{je['id']}/"
        voucher = self.client.get(f'{url}correction/').data
        res = self.client.post(f'{url}correct/', {**voucher, 'mode': 'voucher', 'status': 'POSTED', 'reason': 'Wrong date'}, format='json')
        self.assertEqual(JournalEntry.objects.get(pk=je['id']).status, 'REVERSED', res.data)
        inv.refresh_from_db()
        self.assertEqual(inv.paid_amount, D('0'))
