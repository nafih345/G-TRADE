"""Bank Account Master: mandatory holder / A/c no, multiple accounts, masking + authorised reveal,
audit history, and the bank actually used on Payment / Receipt / Transfer vouchers (posting,
balances, Bank Book, print). Numbers in the test names follow the release test plan."""
from decimal import Decimal

from rest_framework.test import APITestCase

from apps.common import tenancy
from apps.common.models import Tenant
from apps.financial import banks
from apps.financial.models import BankDetail, ChartOfAccount, FinancialAuditLog, JournalEntry

from .helpers import TODAY, ledger_is_balanced, make_user

URL = '/api/financial/banks/'
PICKER = '/api/financial/bank-accounts/'
JOURNALS = '/api/financial/journals/'


def body(bank_name='State Bank of India', number='37287309221234', ifsc='SBIN0001234',
         holder='GreenSol Solutions', **extra):
    return {'bank_name': bank_name, 'account_holder': holder, 'account_number': number, 'ifsc_code': ifsc,
            'branch_name': 'Manjeri', 'account_type': 'CURRENT', **extra}


def bal(pk):
    acc = ChartOfAccount.all_objects.get(pk=pk)
    from django.db.models import Sum
    from apps.financial.models import LedgerEntry
    agg = LedgerEntry.objects.filter(account=acc, journal_entry__status__in=JournalEntry.LEDGER_STATUSES) \
        .aggregate(dr=Sum('debit'), cr=Sum('credit'))
    return (agg['dr'] or Decimal('0')) - (agg['cr'] or Decimal('0'))


class BankMasterTests(APITestCase):
    def setUp(self):
        self.admin = make_user('SUPER_ADMIN', 'boss')
        self.client.force_authenticate(self.admin)

    def create(self, **kw):
        res = self.client.post(URL, body(**kw), format='json')
        self.assertEqual(res.status_code, 201, res.content)
        return res.data

    # TEST 1
    def test_01_create_with_all_details(self):
        row = self.create(notes='Main collections account')
        self.assertEqual((row['bank_name'], row['account_holder'], row['ifsc_code'], row['branch_name']),
                         ('State Bank of India', 'GreenSol Solutions', 'SBIN0001234', 'Manjeri'))
        self.assertEqual((row['account_type'], row['account_type_label']), ('CURRENT', 'Current'))
        self.assertEqual(row['account_number'], 'XXXX XXXX 1234')
        self.assertEqual(row['display_label'], 'State Bank of India – GreenSol Solutions – XXXX XXXX 1234')
        self.assertFalse(row['needs_review'])
        self.assertEqual(row['created_by'], 'boss')
        detail = BankDetail.objects.get(account_id=row['id'])
        self.assertEqual(detail.account_number, '37287309221234')  # stored in full, only shown masked
        self.assertEqual(ChartOfAccount.objects.get(pk=row['id']).account_subtype, 'BANK')

    # TEST 2
    def test_02_holder_is_mandatory(self):
        res = self.client.post(URL, body(holder='  '), format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('account_holder', res.data)
        res = self.client.post(PICKER, {'name': 'Federal', 'account_number': '123456789012', 'ifsc': 'FDRL0001234'},
                               format='json')  # quick-add from a payment screen: same rule
        self.assertIn('account_holder', res.data)

    # TEST 3
    def test_03_account_number_is_mandatory_and_validated(self):
        res = self.client.post(URL, body(number=''), format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('account_number', res.data)
        self.assertIn('account_number', self.client.post(URL, body(number='12AB'), format='json').data)
        self.assertIn('ifsc_code', self.client.post(URL, body(ifsc=''), format='json').data)  # Indian account
        self.assertIn('ifsc_code', self.client.post(URL, body(ifsc='SBIN1234567'), format='json').data)
        self.assertIn('bank_name', self.client.post(URL, body(bank_name=''), format='json').data)
        # Outside India IFSC is optional and the number may be alphanumeric (IBAN-style banks).
        res = self.client.post(URL, body(bank_name='Emirates NBD', number='AE07033123456789', ifsc='',
                                         country='UAE'), format='json')
        self.assertEqual(res.status_code, 201, res.content)

    # TEST 4
    def test_04_multiple_accounts_including_same_bank(self):
        a = self.create()
        b = self.create(number='37287309225678')  # a second SBI account
        c = self.create(bank_name='HDFC Bank', number='50100200309012', ifsc='HDFC0001234')
        self.assertEqual(len({a['name'], b['name'], c['name']}), 3)
        self.assertEqual(b['name'], 'State Bank of India 5678')  # distinct ledger name
        labels = [r['display_label'] for r in self.client.get(PICKER).data]
        self.assertIn('State Bank of India – GreenSol Solutions – XXXX XXXX 5678', labels)
        self.assertIn('HDFC Bank – GreenSol Solutions – XXXX XXXX 9012', labels)
        # The very same account twice is refused (any spacing).
        dup = self.client.post(URL, body(number='3728 7309 2212 34'), format='json')
        self.assertEqual(dup.status_code, 400)
        self.assertIn('already registered', str(dup.data['account_number']))

    # TEST 5
    def test_05_edit_persists_and_is_audited(self):
        row = self.create()
        edited = {**row, 'account_holder': 'GreenSol Solutions LLP', 'branch_name': 'Malappuram',
                  'account_type': 'SAVINGS', 'notes': 'Changed'}
        # The form echoes the masked number back: that means "unchanged", never overwrites it.
        res = self.client.put(f"{URL}{row['id']}/", edited, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        again = self.client.get(f"{URL}{row['id']}/").data
        self.assertEqual((again['account_holder'], again['branch_name'], again['account_type'], again['notes']),
                         ('GreenSol Solutions LLP', 'Malappuram', 'SAVINGS', 'Changed'))
        self.assertEqual(BankDetail.objects.get(account_id=row['id']).account_number, '37287309221234')
        self.assertEqual(again['updated_by'], 'boss')
        history = self.client.get(f"{URL}{row['id']}/history/").data
        self.assertEqual([h['action'] for h in history], ['BANK_ACCOUNT_UPDATED', 'BANK_ACCOUNT_CREATED'])
        self.assertEqual(history[0]['after']['account_holder'], 'GreenSol Solutions LLP')
        self.assertEqual(history[0]['user'], 'boss')
        self.assertNotIn('37287309221234', str(history))  # audit keeps masked values only

    def test_legacy_bank_is_flagged_not_guessed_and_stays_usable(self):
        legacy = ChartOfAccount.objects.create(code='100299', name='Old Bank', account_subtype='BANK',
                                               account_group=banks._bank_group())
        BankDetail.objects.create(account=legacy, bank_name='Old Bank', account_number='0042')
        row = self.client.get(f"{URL}{legacy.pk}/").data
        self.assertTrue(row['needs_review'])
        self.assertEqual(row['missing_fields'], ['account_holder', 'ifsc_code'])
        self.assertEqual(row['account_holder'], '')  # nothing invented
        # Ledger rename / default / status changes don't force the review first...
        res = self.client.patch(f"{URL}{legacy.pk}/", {'account_name': 'Old Bank Current', 'is_default_bank': True},
                                format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertTrue(res.data['is_default_bank'])
        # ...but a real edit of the bank details must complete them.
        res = self.client.put(f"{URL}{legacy.pk}/", {**row, 'account_holder': ''}, format='json')
        self.assertEqual(res.status_code, 400)
        res = self.client.put(f"{URL}{legacy.pk}/", {**row, 'account_holder': 'GreenSol', 'ifsc_code': 'SBIN0000001'},
                              format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertFalse(res.data['needs_review'])
        self.assertEqual(BankDetail.objects.get(account=legacy).account_number, '0042')  # kept as it was

    def test_opening_balance_uses_the_accounting_workflow(self):
        row = self.create(opening_balance='25000', opening_balance_date=TODAY.isoformat())
        self.assertEqual(bal(row['id']), Decimal('25000'))
        ob = JournalEntry.objects.get(source_event='opening_balance', reference_id=row['id'], is_reversal=False,
                                      status='POSTED')
        self.assertEqual(ob.voucher_type.code, 'OB')
        self.assertTrue(ledger_is_balanced())

    def test_activate_deactivate_and_default(self):
        a, b = self.create(), self.create(bank_name='HDFC Bank', number='50100200309012', ifsc='HDFC0001234')
        self.assertTrue(self.client.patch(f"{URL}{a['id']}/", {'is_default_bank': True}, format='json').data['is_default_bank'])
        self.assertEqual(self.client.delete(f"{URL}{a['id']}/").status_code, 400)  # default stays active
        self.assertEqual(self.client.delete(f"{URL}{b['id']}/").data['status'], 'Inactive')
        self.assertNotIn(b['id'], [r['id'] for r in self.client.get(PICKER).data])
        self.assertEqual(self.client.patch(f"{URL}{b['id']}/", {'status': 'Active'}, format='json').data['status'], 'Active')
        actions = [h['action'] for h in self.client.get(f"{URL}{b['id']}/history/").data]
        self.assertEqual(actions[:2], ['BANK_ACCOUNT_ACTIVATED', 'BANK_ACCOUNT_DEACTIVATED'])

    # TEST 14
    def test_14_full_number_only_for_authorised_users(self):
        row = self.create()
        res = self.client.get(f"{URL}{row['id']}/reveal/")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.data['account_number'], '37287309221234')
        self.assertEqual(res['Cache-Control'], 'no-store')
        self.assertTrue(FinancialAuditLog.objects.filter(action='BANK_ACCOUNT_REVEALED', object_id=row['id']).exists())

        self.client.force_authenticate(make_user('MANAGER', 'mgr'))
        self.assertEqual(self.client.get(f"{URL}{row['id']}/reveal/").status_code, 403)
        for path in (URL, PICKER, f"{URL}{row['id']}/", '/api/financial/reports/bankbook/accounts/'):
            res = self.client.get(path)
            self.assertNotIn(b'37287309221234', res.content, path)
        self.assertEqual(self.client.put(f"{URL}{row['id']}/", body(holder='Hacker'), format='json').status_code, 403)
        self.client.force_authenticate(None)
        self.assertEqual(self.client.get(f"{URL}{row['id']}/reveal/").status_code, 403)
        self.assertNotIn(b'37287309221234', self.client.get(PICKER).content)


class BankVoucherTests(APITestCase):
    """Payment / Receipt / Transfer vouchers post to the bank picked, from Finance or Accounts
    (both screens post the same /api/financial/journals/ voucher with the Bank Master account)."""

    def setUp(self):
        self.client.force_authenticate(make_user('ACCOUNTANT', 'acct'))
        admin = make_user('SUPER_ADMIN', 'boss')
        self.client.force_authenticate(admin)
        self.sbi = self.client.post(URL, body(), format='json').data
        self.hdfc = self.client.post(URL, body(bank_name='HDFC Bank', number='50100200309012', ifsc='HDFC0001234'),
                                     format='json').data
        self.rent = ChartOfAccount.objects.filter(account_group__account_type='Expense').first()
        self.income = ChartOfAccount.objects.filter(account_group__account_type='Income').first()

    def voucher(self, code, lines, party='Landlord', reference=''):
        res = self.client.post(JOURNALS, {'voucher_type_code': code, 'date': TODAY.isoformat(),
                                          'narration': f'{code} test', 'reference_no': party, 'reference': reference,
                                          'lines': lines}, format='json')
        return res

    # TESTS 6–9: the same bank account, picked on the Payment Voucher, posts to its own ledger.
    def test_09_payment_voucher_credits_the_selected_source_bank(self):
        res = self.voucher('PV', [
            {'account': str(self.rent.pk), 'debit': '1500', 'credit': 0, 'memo': 'Rent Dec'},
            {'account': self.sbi['id'], 'debit': 0, 'credit': '1500', 'memo': 'Bank Transfer UTR998877 (2026-12-14)'},
        ], reference='RENT-12')
        self.assertEqual(res.status_code, 201, res.content)
        self.assertEqual(bal(self.sbi['id']), Decimal('-1500'))   # Cr source bank
        self.assertEqual(bal(self.hdfc['id']), 0)                 # the other bank untouched
        self.assertEqual(bal(self.rent.pk), Decimal('1500'))      # Dr expense
        self.assertTrue(ledger_is_balanced())
        snap, = res.data['metadata']['bank_accounts']
        self.assertEqual((snap['bank_name'], snap['account_holder'], snap['account_number_masked']),
                         ('State Bank of India', 'GreenSol Solutions', 'XXXX XXXX 1234'))

        # TEST 13: the print carries payee, mode, the bank (masked), UTR and narration.
        doc = self.client.get(f"/api/financial/voucher-print/{res.data['id']}/").data
        self.assertEqual((doc['title'], doc['party'], doc['amount'], doc['reference']),
                         ('Payment Voucher', 'Landlord', '1500.00', 'RENT-12'))
        pay, = doc['bank_lines']
        self.assertEqual((pay['mode'], pay['reference']), ('Bank', 'UTR998877'))
        self.assertEqual(pay['bank']['label'], 'State Bank of India – GreenSol Solutions – XXXX XXXX 1234')
        self.assertEqual(pay['bank']['ifsc_code'], 'SBIN0001234')
        self.assertNotIn('37287309221234', str(doc))
        by_number = self.client.get('/api/financial/voucher-print/', {'number': res.data['entry_number']}).data
        self.assertEqual(by_number['id'], res.data['id'])
        self.assertTrue(all(doc['print_settings'].values()))

        # A later Bank Master edit doesn't rewrite what the posted voucher says.
        self.client.patch(f"{URL}{self.sbi['id']}/", {'account_holder': 'New Holder'}, format='json')
        doc = self.client.get(f"/api/financial/voucher-print/{res.data['id']}/").data
        self.assertEqual(doc['bank_lines'][0]['bank']['account_holder'], 'GreenSol Solutions')

        # Payment report rows show the bank too.
        report = self.client.get('/api/financial/reports/vouchers/', {'voucher': 'PV'}).data
        self.assertEqual(report['rows'][0]['payments'][0]['bank']['account_number_masked'], 'XXXX XXXX 1234')

    # TEST 10
    def test_10_receipt_voucher_debits_the_receiving_bank(self):
        res = self.voucher('RV', [
            {'account': self.hdfc['id'], 'debit': '800', 'credit': 0, 'memo': 'UPI 4455'},
            {'account': str(self.income.pk), 'debit': 0, 'credit': '800', 'memo': 'Misc income'},
        ], party='Walk-in')
        self.assertEqual(res.status_code, 201, res.content)
        self.assertEqual(bal(self.hdfc['id']), Decimal('800'))
        self.assertEqual(bal(self.sbi['id']), 0)

    # TEST 11 + 12
    def test_11_12_bank_transfer_source_to_destination_and_balances(self):
        self.voucher('RV', [
            {'account': self.sbi['id'], 'debit': '5000', 'credit': 0, 'memo': 'Bank Transfer'},
            {'account': str(self.income.pk), 'debit': 0, 'credit': '5000'},
        ])
        res = self.voucher('CV', [
            {'account': self.hdfc['id'], 'debit': '2000', 'credit': 0, 'memo': 'Transfer in'},   # destination
            {'account': self.sbi['id'], 'debit': 0, 'credit': '2000', 'memo': 'Bank Transfer UTR55'},  # source
        ], party='Own transfer')
        self.assertEqual(res.status_code, 201, res.content)
        self.assertEqual(bal(self.sbi['id']), Decimal('3000'))
        self.assertEqual(bal(self.hdfc['id']), Decimal('2000'))
        self.assertTrue(ledger_is_balanced())
        doc = self.client.get(f"/api/financial/voucher-print/{res.data['id']}/").data
        self.assertEqual([s['bank']['account_number_masked'] for s in doc['transfer']['source']], ['XXXX XXXX 1234'])
        self.assertEqual([d['bank']['account_number_masked'] for d in doc['transfer']['destination']], ['XXXX XXXX 9012'])

        # Same account as source and destination is refused; nothing posts.
        before = JournalEntry.objects.count()
        bad = self.voucher('CV', [
            {'account': self.sbi['id'], 'debit': '10', 'credit': 0},
            {'account': self.sbi['id'], 'debit': 0, 'credit': '10'},
        ])
        self.assertEqual(bad.status_code, 400)
        self.assertEqual(JournalEntry.objects.count(), before)

        # Bank Book (reconciliation view): both banks' closing balances agree with the ledger.
        for acc, closing in ((self.sbi, '3000.00'), (self.hdfc, '2000.00')):
            book = self.client.get('/api/financial/reports/bankbook/', {'account': acc['id']}).data
            self.assertEqual(book['summary']['closing_balance'], closing)
            self.assertNotIn('37287309221234', str(book))

    def test_print_settings_admin_only(self):
        res = self.client.put('/api/financial/voucher-print-settings/', {'account_holder': False}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertFalse(self.client.get('/api/financial/voucher-print-settings/').data['account_holder'])
        self.client.force_authenticate(make_user('MANAGER', 'mgr2'))
        self.assertEqual(self.client.put('/api/financial/voucher-print-settings/', {'payee': False},
                                         format='json').status_code, 403)


class BankTenantIsolationTests(APITestCase):
    # TEST 15
    def test_15_each_client_sees_only_its_banks(self):
        self.client.force_authenticate(make_user('SUPER_ADMIN', 'boss'))
        mine = self.client.post(URL, body(), format='json').data
        other_tenant = Tenant.objects.create(name='Client Two', code='client-two-banks')
        with tenancy.use_tenant(other_tenant.pk):
            # The same account number in another client is not a "duplicate"...
            theirs = banks.create_bank(body(bank_name='Their SBI'))
            self.assertEqual([a.pk for a in banks.bank_accounts(include_inactive=True)
                              if a.name == 'Their SBI'], [theirs.pk])
            self.assertFalse(ChartOfAccount.objects.filter(pk=mine['id']).exists())
        # ...and is invisible / unreachable from this client.
        ids = [r['id'] for r in self.client.get(URL).data]
        self.assertIn(mine['id'], ids)
        self.assertNotIn(str(theirs.pk), ids)
        for path in (f"{URL}{theirs.pk}/", f"{URL}{theirs.pk}/reveal/", f"{URL}{theirs.pk}/history/"):
            self.assertEqual(self.client.get(path).status_code, 404, path)
        self.assertEqual(self.client.put(f"{URL}{theirs.pk}/", body(), format='json').status_code, 404)
