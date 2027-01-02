"""Opening balance entered on a wholesale customer / supplier: right ledger, right voucher, no duplicates."""
import datetime
from unittest import mock

from django.db import transaction
from rest_framework.test import APITestCase

from apps.financial import party_openings as po
from apps.financial.models import FinancialAuditLog, JournalEntry
from apps.financial.services import create_journal, post_opening_balances, reverse_entry
from apps.financial.settlements import open_bills
from apps.financial.supplier_credits import supplier_credits
from apps.purchasing.models import Supplier
from apps.sales.models import Dealer

from .helpers import D, TODAY, account, balance, ledger_is_balanced, lines_of, make_user
from .test_payment_banks import make_bank

API = '/api/financial/party-openings'
LAST_MONTH = TODAY.replace(day=1) - datetime.timedelta(days=5)


class Base(APITestCase):
    def setUp(self):
        from apps.financial.mapping import resolve_role
        self.user = make_user('ACCOUNTANT')
        self.client.force_authenticate(self.user)
        self.bank = make_bank()
        self.cash, self.equity = resolve_role('CASH').code, resolve_role('OPENING_EQUITY').code
        self.dealer = Dealer.objects.create(dealer_code='DL-1', business_name='Vision Traders')
        self.supplier = Supplier.objects.create(name='Essilor India', supplier_code='SUP-9')
        self.dealer.refresh_from_db()
        self.supplier.refresh_from_db()
        self.ar, self.ap = self.dealer.ledger_account.code, self.supplier.ledger_account.code

    def tearDown(self):
        self.assertTrue(ledger_is_balanced())

    def set(self, party, ok=True, **data):
        kind = 'dealer' if isinstance(party, Dealer) else 'supplier'
        body = {'balance_type': po.OWED[kind], 'amount': '1000', 'date': str(TODAY), 'narration': 'Go live', **data}
        res = self.client.post(f'{API}/{kind}/{party.pk}/', body, format='json')
        if ok:
            self.assertEqual(res.status_code, 200, res.data)
        party.refresh_from_db()
        return res.data['current'] if ok else res

    def entry(self, number):
        return JournalEntry.objects.get(entry_number=number)

    def recent(self, voucher):
        res = self.client.get('/api/financial/recent-vouchers/', {'voucher': voucher})
        self.assertEqual(res.status_code, 200, res.data)
        return res.data['rows']

    def outstanding(self, side):
        return self.client.get(f'/api/financial/reports/{side}-outstanding/').data

    def ledger_rows(self, party):
        kind = 'dealer' if isinstance(party, Dealer) else 'supplier'
        return self.client.get('/api/financial/settlements/party-ledger/', {'party_kind': kind, 'party': str(party.pk)}).data


class DealerOpeningTests(Base):
    def test_receivable_is_an_open_bill_with_no_receipt(self):
        cur = self.set(self.dealer, amount='1500')
        self.assertEqual(cur['voucher_type'], 'OB')
        self.assertEqual(lines_of(self.entry(cur['entry_number'])), {self.ar: D('1500'), self.equity: D('-1500')})
        self.assertEqual((self.dealer.outstanding_balance, self.dealer.opening_balance), (D('1500'), D('1500')))
        self.assertEqual(self.recent('RV'), [])
        row = self.outstanding('customer')['rows'] if 'rows' in self.outstanding('customer') else self.outstanding('customer')['parties']
        self.assertEqual((row[0]['name'], row[0]['due']), ('Vision Traders', '1500.00'))
        self.assertEqual(self.ledger_rows(self.dealer)['closing_balance'], '1500.00')

    def test_amount_already_received_makes_one_linked_receipt_voucher(self):
        cur = self.set(self.dealer, amount='1500', date=str(LAST_MONTH), received_amount='600',
                       received_date=str(LAST_MONTH), payment_method='UPI', bank_account=str(self.bank.pk), ref_no='UTR77')
        rows = self.recent('RV')
        self.assertEqual(len(rows), 1)
        rv = rows[0]
        self.assertEqual((rv['party'], rv['amount'], rv['date'], rv['payments'][0]['mode']),
                         ('Vision Traders', '600.00', str(LAST_MONTH), 'UPI'))
        self.assertEqual(rv['opening'], {'id': cur['id'], 'number': cur['entry_number']})
        self.assertEqual(rv['origin_label'], 'Opening Balance Receipt')
        self.assertTrue(rv['narration'])
        self.assertEqual(lines_of(self.entry(rv['voucher_no'])), {self.bank.code: D('600'), self.ar: D('-600')})
        self.assertEqual((cur['settled'], cur['due'], cur['vouchers'][0]['automatic']), ('600.00', '900.00', True))
        self.assertEqual(balance(self.ar), D('900'))
        self.assertEqual(self.dealer.outstanding_balance, D('900'))
        # The same form again (double click, retry): nothing new.
        self.set(self.dealer, amount='1500', date=str(LAST_MONTH), received_amount='600',
                 received_date=str(LAST_MONTH), payment_method='UPI', bank_account=str(self.bank.pk), ref_no='UTR77')
        self.assertEqual(len(self.recent('RV')), 1)

    def test_advance_makes_a_receipt_voucher(self):
        cur = self.set(self.dealer, balance_type='ADVANCE', amount='700', payment_method='Cash')
        self.assertEqual(cur['voucher_type'], 'RV')
        rows = self.recent('RV')
        self.assertEqual([(r['voucher_no'], r['party'], r['narration']) for r in rows],
                         [(cur['entry_number'], 'Vision Traders', 'Go live')])
        self.assertEqual(lines_of(self.entry(cur['entry_number'])), {self.cash: D('700'), self.ar: D('-700')})
        self.assertEqual(self.dealer.outstanding_balance, D('-700'))
        data = self.outstanding('customer')
        self.assertEqual((data['summary']['advance'], data['summary']['net_due']), ('700.00', '-700.00'))
        self.assertEqual(data['ledger']['difference'], '0.00')
        self.assertEqual(self.ledger_rows(self.dealer)['closing_balance'], '-700.00')

    def test_advance_already_in_opening_cash_makes_no_voucher(self):
        cur = self.set(self.dealer, balance_type='ADVANCE', amount='700', payment_method='OPENING')
        self.assertEqual(cur['voucher_type'], 'OB')
        self.assertEqual(lines_of(self.entry(cur['entry_number'])), {self.equity: D('700'), self.ar: D('-700')})
        self.assertEqual(self.recent('RV'), [])

    def test_edit_reverses_and_reposts_without_duplicates(self):
        first = self.set(self.dealer, amount='1500', received_amount='600', payment_method='Cash')
        second = self.set(self.dealer, amount='2000', received_amount='500', payment_method='Cash',
                          expected=first['id'], reason='Typing mistake')
        self.assertNotEqual(first['id'], second['id'])
        self.assertEqual(self.entry(first['entry_number']).status, 'REVERSED')  # kept, not deleted
        self.assertEqual(po.live_journals('dealer').count(), 1)
        self.assertEqual([r['amount'] for r in self.recent('RV') if r['status'] == 'POSTED'], ['500.00'])
        self.assertEqual(balance(self.ar), D('1500'))
        self.assertEqual(balance(self.cash), D('500'))
        self.assertEqual(self.dealer.outstanding_balance, D('1500'))
        self.assertEqual(list(FinancialAuditLog.objects.filter(object_type='party_opening').order_by('created_at')
                              .values_list('action', flat=True)), ['PARTY_OPENING_CREATED', 'PARTY_OPENING_CHANGED'])

    def test_narration_edit_moves_no_figure(self):
        first = self.set(self.dealer)
        n = JournalEntry.objects.count()
        second = self.set(self.dealer, narration='Balance as per old book')
        self.assertEqual((first['id'], n), (second['id'], JournalEntry.objects.count()))
        self.assertEqual(second['narration'], 'Balance as per old book')

    def test_remove_and_add_again(self):
        self.set(self.dealer, received_amount='100', payment_method='Cash')
        self.assertIsNone(self.set(self.dealer, amount='0'))
        self.assertEqual((balance(self.ar), balance(self.cash)), (D('0'), D('0')))
        self.assertEqual((self.dealer.outstanding_balance, self.dealer.opening_balance), (D('0'), D('0')))
        self.assertTrue(self.set(self.dealer, amount='50'))

    def test_settled_by_another_voucher_cannot_be_changed(self):
        cur = self.set(self.dealer)
        bill = open_bills('dealer', party_ids=[self.dealer.pk])[self.dealer.pk][0]
        self.assertEqual(bill['number'], cur['entry_number'])
        res = self.client.post('/api/financial/settlements/receipt/', {
            'party_kind': 'dealer', 'party': str(self.dealer.pk), 'date': str(TODAY), 'idempotency_key': 'k1',
            'allocations': [{'bill': bill['id'], 'amount': '400'}], 'payments': [{'method': 'Cash', 'amount': '400'}]},
            format='json')
        self.assertIn(res.status_code, (200, 201), res.data)
        self.dealer.refresh_from_db()
        self.assertEqual(self.dealer.outstanding_balance, D('600'))
        res = self.set(self.dealer, ok=False, amount='5')
        self.assertEqual(res.status_code, 400)
        self.assertIn('already been settled', res.data['error'])
        self.assertEqual(balance(self.ar), D('600'))

    def test_stale_screen_is_refused(self):
        self.set(self.dealer)
        self.assertEqual(self.set(self.dealer, ok=False, amount='5', expected='').status_code, 409)

    def test_bad_input(self):
        tomorrow = str(TODAY + datetime.timedelta(days=1))
        for bad in ({'amount': '-5'}, {'amount': 'abc'}, {'balance_type': 'PAYABLE'}, {'date': tomorrow}, {'date': ''},
                    {'balance_type': 'ADVANCE'}, {'balance_type': 'ADVANCE', 'payment_method': 'UPI'},
                    {'received_amount': '2000', 'payment_method': 'Cash'}):
            self.assertEqual(self.set(self.dealer, ok=False, **bad).status_code, 400, bad)
        self.assertEqual(JournalEntry.objects.count(), 0)

    def test_database_refuses_a_second_live_opening(self):
        self.set(self.dealer)
        with self.assertRaises(Exception), transaction.atomic():
            create_journal(lines=[{'account': self.dealer.ledger_account, 'debit': D('1'), 'credit': 0},
                                  {'account': account(self.equity), 'debit': 0, 'credit': D('1')}],
                           date=TODAY, voucher_type_code='OB', source_module='financial', source_event='party_opening',
                           reference_id=self.dealer.pk, user=self.user)
        self.assertEqual(po.live_journals('dealer').count(), 1)

    def test_generic_reversal_is_refused(self):
        cur = self.set(self.dealer, balance_type='ADVANCE', payment_method='Cash')
        res = self.client.post(f"/api/financial/journals/{cur['id']}/reverse/", {'reason': 'x'}, format='json')
        self.assertIn(res.status_code, (400, 404), getattr(res, 'data', None))
        self.assertEqual(self.entry(cur['entry_number']).status, 'POSTED')

    def test_receipt_reversed_on_its_own_can_be_made_again(self):
        from apps.financial.settlements import on_voucher_reversed
        data = {'received_amount': '100', 'payment_method': 'Cash'}
        cur = self.set(self.dealer, **data)
        rv = self.entry(cur['vouchers'][0]['number'])
        reverse_entry(rv, user=self.user, reason='x')
        on_voucher_reversed(rv)
        self.assertEqual(self.set(self.dealer, **data)['settled'], '100.00')
        self.assertEqual(balance(self.ar), D('900'))

    def test_manager_reads_but_cannot_write(self):
        self.client.force_authenticate(make_user('MANAGER'))
        self.assertEqual(self.client.get(f'{API}/dealer/{self.dealer.pk}/').status_code, 200)
        self.assertEqual(self.set(self.dealer, ok=False).status_code, 403)

    def test_a_dealer_with_an_opening_is_not_deleted(self):
        self.set(self.dealer)
        self.client.force_authenticate(make_user('ADMINISTRATOR'))
        self.assertEqual(self.client.delete(f'/api/sales/wholesale/dealers/{self.dealer.pk}/').status_code, 400)


class SupplierOpeningTests(Base):
    def test_payable_never_makes_a_receipt_voucher(self):
        cur = self.set(self.supplier, amount='2500')
        self.assertEqual(cur['voucher_type'], 'OB')
        self.assertEqual(lines_of(self.entry(cur['entry_number'])), {self.equity: D('2500'), self.ap: D('-2500')})
        self.assertEqual(self.recent('RV') + self.recent('PV'), [])
        self.assertEqual(self.supplier.outstanding_balance, D('2500'))
        self.assertEqual(self.outstanding('supplier')['summary']['due'], '2500.00')
        self.assertEqual(self.ledger_rows(self.supplier)['closing_balance'], '2500.00')

    def test_received_amount_is_ignored_for_a_supplier(self):
        self.set(self.supplier, received_amount='10', payment_method='Cash')
        self.assertEqual(self.recent('RV'), [])

    def test_advance_makes_a_payment_voucher_and_a_usable_credit(self):
        cur = self.set(self.supplier, balance_type='ADVANCE', amount='800', payment_method='Bank Transfer',
                       bank_account=str(self.bank.pk))
        self.assertEqual(cur['voucher_type'], 'PV')
        self.assertEqual(lines_of(self.entry(cur['entry_number'])), {self.ap: D('800'), self.bank.code: D('-800')})
        self.assertEqual(self.recent('RV'), [])
        self.assertEqual(self.recent('PV')[0]['party'], 'Essilor India')
        self.assertEqual(self.supplier.outstanding_balance, D('-800'))
        self.assertEqual([str(c['available']) for c in supplier_credits(self.supplier)], ['800.00'])
        changed = self.set(self.supplier, balance_type='ADVANCE', amount='900', payment_method='OPENING')
        self.assertEqual(changed['voucher_type'], 'OB')
        self.assertEqual(self.supplier.outstanding_balance, D('-900'))
        self.assertEqual([str(c['available']) for c in supplier_credits(self.supplier)], ['900.00'])


class CreateWithOpeningTests(Base):
    def setUp(self):
        super().setUp()
        self.client.force_authenticate(make_user('ADMINISTRATOR'))  # an Accountant may not add suppliers

    def test_create_dealer_with_advance(self):
        res = self.client.post('/api/sales/wholesale/dealers/', {
            'dealer_code': 'DL-2', 'business_name': 'New Optics', 'phone': '90000',
            'opening': {'balance_type': 'ADVANCE', 'amount': '300', 'date': str(TODAY), 'payment_method': 'Cash'}}, format='json')
        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual(self.recent('RV')[0]['party'], 'New Optics')
        self.assertEqual(Dealer.objects.get(dealer_code='DL-2').outstanding_balance, D('-300'))

    def test_create_supplier_with_payable(self):
        res = self.client.post('/api/purchase/suppliers/', {
            'name': 'Hoya', 'opening': {'balance_type': 'PAYABLE', 'amount': '450', 'date': str(TODAY)}}, format='json')
        self.assertEqual(res.status_code, 201, res.data)
        s = Supplier.objects.get(name='Hoya')
        self.assertEqual((s.outstanding_balance, balance(s.ledger_account.code)), (D('450'), D('450')))

    def test_refused_opening_saves_no_party(self):
        bad = {'balance_type': 'ADVANCE', 'amount': '300', 'date': str(TODAY)}
        self.assertEqual(self.client.post('/api/sales/wholesale/dealers/', {
            'dealer_code': 'DL-2', 'business_name': 'New Optics', 'phone': '90000', 'opening': bad}, format='json').status_code, 400)
        self.assertEqual(self.client.post('/api/purchase/suppliers/', {'name': 'Hoya', 'opening': bad},
                                          format='json').status_code, 400)
        self.client.force_authenticate(make_user('MANAGER'))
        self.assertEqual(self.client.post('/api/sales/wholesale/dealers/', {
            'dealer_code': 'DL-2', 'business_name': 'New Optics', 'phone': '90000',
            'opening': {**bad, 'payment_method': 'Cash'}}, format='json').status_code, 403)
        self.assertFalse(Dealer.objects.filter(dealer_code='DL-2').exists() or Supplier.objects.filter(name='Hoya').exists())

    def test_without_opening_nothing_is_posted(self):
        for extra in ({}, {'opening': None}, {'opening': {'amount': '0'}}):
            n = Dealer.objects.count()
            res = self.client.post('/api/sales/wholesale/dealers/', {'dealer_code': f'DL-X{n}', 'business_name': f'X{n}', 'phone': '90000', **extra},
                                   format='json')
            self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual(JournalEntry.objects.count(), 0)

    def test_editing_a_dealer_cannot_move_its_opening_balance(self):
        self.set(self.dealer)
        self.client.patch(f'/api/sales/wholesale/dealers/{self.dealer.pk}/', {'opening_balance': '9', 'city': 'Kochi'}, format='json')
        self.dealer.refresh_from_db()
        self.assertEqual(self.dealer.opening_balance, D('1000'))


class ExistingDataTests(Base):
    def setUp(self):
        super().setUp()
        self.typed = Dealer.objects.create(dealer_code='DL-5', business_name='Old Typed', opening_balance=D('400'),
                                           outstanding_balance=D('400'))
        self.owed = Supplier.objects.create(name='Old Supplier', supplier_code='SUP-5', outstanding_balance=D('900'))
        self.booked = Dealer.objects.create(dealer_code='DL-6', business_name='Old Booked', opening_balance=D('250'))
        self.booked.refresh_from_db()
        post_opening_balances(user=self.user, account_ids=[self.booked.ledger_account_id])

    def found(self):
        return sorted((i['issue'], i['name']) for i in self.client.get(f'{API}/audit/').data['issues'])

    def test_audit_then_reconcile(self):
        self.assertEqual(self.found(), [('not_a_bill', 'Old Booked'), ('not_posted', 'Old Supplier'), ('not_posted', 'Old Typed')])
        before = set(JournalEntry.objects.values_list('pk', flat=True))
        ok = mock.Mock(status='SUCCESS', backup_identifier='B-1')
        with mock.patch('apps.security.backup.service.start_client_backup', return_value=ok) as backup:
            res = self.client.post(f'{API}/reconcile/', {}, format='json')
        self.assertEqual(res.status_code, 200, res.data)
        backup.assert_called_once()
        self.assertEqual({r['outcome'] for r in res.data['results']}, {'fixed'})
        self.assertEqual(self.found(), [])
        self.assertTrue(before <= set(JournalEntry.objects.values_list('pk', flat=True)))  # history kept
        for party, amount in ((self.typed, '400'), (self.owed, '900'), (self.booked, '250')):
            party.refresh_from_db()
            self.assertEqual(balance(party.ledger_account.code), D(amount))
            self.assertEqual(party.ledger_account.opening_balance, D('0'))
            self.assertEqual(party.outstanding_balance, D(amount))
        post_opening_balances(user=self.user)  # the old button must not book them again
        self.assertEqual(balance(self.typed.ledger_account.code), D('400'))

    def test_failed_backup_changes_nothing(self):
        n = JournalEntry.objects.count()
        with mock.patch('apps.security.backup.service.start_client_backup',
                        return_value=mock.Mock(status='FAILED', error_summary='disk full')):
            self.assertEqual(self.client.post(f'{API}/reconcile/', {}, format='json').status_code, 400)
        self.assertEqual(JournalEntry.objects.count(), n)

    def test_old_record_is_offered_on_the_form_and_taken_over_on_save(self):
        data = self.client.get(f'{API}/dealer/{self.booked.pk}/').data
        self.assertEqual((data['legacy']['amount'], data['current']), ('250.00', None))
        self.set(self.booked, amount='300')
        self.assertEqual((balance(self.booked.ledger_account.code), self.booked.outstanding_balance), (D('300'), D('300')))

    def test_party_in_an_opening_entry_is_refused_both_ways(self):
        body = {'opening_date': str(TODAY), 'reference': 'GO', 'narration': 'x', 'lines': [
            {'category': 'RECEIVABLE', 'party_kind': 'dealer', 'party': str(self.dealer.pk), 'debit': '100'},
            {'category': 'CAPITAL', 'sub_type': 'Owner Capital', 'credit': '100'}]}
        api = '/api/financial/opening-entries'
        draft = self.client.post(f'{api}/', body, format='json').data
        self.set(self.dealer)
        res = self.client.post(f"{api}/{draft['id']}/post/", {}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('already has an opening balance', str(res.data))
        self.set(self.dealer, amount='0')
        self.assertEqual(self.client.post(f"{api}/{draft['id']}/post/", {}, format='json').status_code, 200)
        self.assertEqual(self.set(self.dealer, ok=False).status_code, 400)
        self.assertEqual(balance(self.ar), D('100'))
