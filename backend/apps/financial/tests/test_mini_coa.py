"""Mini Chart of Accounts (mini_coa.py): a simple screen over the existing Chart of Accounts.

Covers the spec's test list: account creation per type, Furniture → sub-furniture hierarchy, automatic
codes, duplicate validation, creation from / use in Opening Entries, posting opening balances, Dr/Cr
balances, transaction history, parent consolidation, deactivation, deletion refusal and Trial Balance
/ Balance Sheet reconciliation."""
import datetime

from rest_framework.test import APITestCase

from apps.financial import reports
from apps.financial.models import ChartOfAccount, FinancialAuditLog, JournalEntry, LedgerEntry
from apps.financial.services import AccountingError, create_journal

from .helpers import D, TODAY, ledger_is_balanced, make_user

API = '/api/financial/accounts'
OE_API = '/api/financial/opening-entries'


class MiniBase(APITestCase):
    def setUp(self):
        self.user = make_user('ACCOUNTANT')
        self.client.force_authenticate(self.user)

    def mk(self, name, account_type='Asset', expect=201, **extra):
        res = self.client.post(f'{API}/mini-create/', {'name': name, 'account_type': account_type, **extra}, format='json')
        self.assertEqual(res.status_code, expect, res.data)
        return res.data

    def rows(self, **params):
        res = self.client.get(f'{API}/mini/', params)
        self.assertEqual(res.status_code, 200, res.data)
        return {r['name']: r for r in res.data['results']}

    def furniture_tree(self):
        furniture = self.mk('Furniture', is_group=True, group_name='Fixed Assets', description='Office furniture and fittings.')
        office = self.mk('Office Furniture', parent_account=furniture['id'])
        showroom = self.mk('Showroom Furniture', parent_account=furniture['id'])
        storage = self.mk('Storage Furniture', parent_account=furniture['id'])
        return furniture, office, showroom, storage

    def post_opening(self, lines):
        res = self.client.post(f'{OE_API}/', {'opening_date': str(TODAY), 'lines': lines}, format='json')
        self.assertIn(res.status_code, (200, 201), res.data)
        with self.captureOnCommitCallbacks(execute=True):
            posted = self.client.post(f"{OE_API}/{res.data['id']}/post/", {}, format='json')
        self.assertEqual(posted.status_code, 200, posted.data)
        return posted.data

    def opening_books(self):
        """The spec's example: Furniture 50k (30k office + 20k showroom), Computers 30k, Cash 20k,
        Owner's Capital 1,00,000."""
        furniture, office, showroom, storage = self.furniture_tree()
        computers = self.mk('Computer Equipment', group_name='Fixed Assets')
        capital = self.mk("Proprietor's Capital", account_type='Equity')
        cash = ChartOfAccount.objects.get(code='1001')
        entry = self.post_opening([
            {'category': 'FIXED_ASSET', 'account': office['id'], 'debit': '30000'},
            {'category': 'FIXED_ASSET', 'account': showroom['id'], 'debit': '20000'},
            {'category': 'FIXED_ASSET', 'account': computers['id'], 'debit': '30000'},
            {'category': 'CASH', 'account': str(cash.pk), 'debit': '20000'},
            {'category': 'CAPITAL', 'account': capital['id'], 'credit': '100000'},
        ])
        return locals()


class CreateTests(MiniBase):
    def test_01_create_asset_account(self):
        before = JournalEntry.objects.count()
        row = self.mk('Cash Drawer Float')
        self.assertEqual(row['code'], 'AST-001')
        self.assertEqual(row['account_type'], 'Asset')
        self.assertEqual(row['group_name'], 'Current Assets')
        self.assertEqual(row['account_subtype'], 'OTHER_ASSET')
        self.assertEqual(row['status'], 'Active')
        self.assertEqual(row['normal_balance'], 'Debit')
        self.assertTrue(row['postable'])
        # It is a real Chart of Accounts row, and saving it posts nothing.
        acc = ChartOfAccount.objects.get(pk=row['id'])
        self.assertEqual(acc.created_by, self.user)
        self.assertEqual(JournalEntry.objects.count(), before)
        log = FinancialAuditLog.objects.get(action='ACCOUNT_CREATED', object_id=row['id'])
        self.assertEqual(log.actor, self.user)
        self.assertEqual(log.after['name'], 'Cash Drawer Float')

    def test_02_furniture_parent_group_account(self):
        f = self.mk('Furniture', is_group=True, group_name='Fixed Assets', description='Office furniture and fittings.')
        self.assertTrue(f['is_group'])
        self.assertFalse(f['postable'])
        self.assertEqual(f['group_name'], 'Fixed Assets')
        self.assertEqual(f['account_subtype'], 'FIXED_ASSET')
        # A group carries no opening balance of its own.
        res = self.mk('Showroom Fittings', is_group=True, opening_balance='100', expect=400)
        self.assertIn('opening_balance', res)

    def test_03_sub_furniture_accounts_and_tree_order(self):
        furniture, office, showroom, storage = self.furniture_tree()
        for sub in (office, showroom, storage):
            self.assertEqual(sub['parent_id'], furniture['id'])
            self.assertEqual(sub['group_name'], 'Fixed Assets')  # inherited from the parent
            self.assertEqual(sub['account_subtype'], 'FIXED_ASSET')
            self.assertEqual(sub['level'], 1)
            self.assertTrue(sub['path'].startswith('Furniture › '))
        res = self.client.get(f'{API}/mini/', {'parent': furniture['id']})
        names = [r['name'] for r in res.data['results']]
        self.assertEqual(names, ['Furniture', 'Office Furniture', 'Showroom Furniture', 'Storage Furniture'])
        self.assertEqual(self.rows()['Furniture']['children_count'], 3)
        # Multiple levels: a sub-sub-account.
        desk = self.mk('Office Desks', parent_account=office['id'])
        self.assertEqual(desk['level'], 2)
        self.assertTrue(ChartOfAccount.objects.get(pk=office['id']).is_group)  # unused ledger became a heading

    def test_03b_used_ledger_is_not_turned_into_a_group(self):
        cash = ChartOfAccount.objects.get(code='1001')  # system account: keeps its own postings
        sub = self.mk('Counter Cash', parent_account=str(cash.pk))
        self.assertFalse(sub['parent_became_group'])
        cash.refresh_from_db()
        self.assertFalse(cash.is_group)

    def test_04_liability_equity_income_expense(self):
        expected = {
            'Liability': ('Business Loan', 'LIA-001', 'Credit', 'Current Liabilities'),
            'Equity': ("Owner's Drawings Capital", 'EQT-001', 'Credit', 'Capital Account'),
            'Income': ('Fitting Charges', 'INC-001', 'Credit', 'Other Income'),
            'Expense': ('Furniture Maintenance', 'EXP-001', 'Debit', 'Indirect Expenses'),
        }
        for acc_type, (name, code, side, group) in expected.items():
            row = self.mk(name, account_type=acc_type)
            self.assertEqual((row['code'], row['normal_balance'], row['group_name'], row['account_type']),
                             (code, side, group, acc_type))

    def test_05_automatic_codes(self):
        self.assertEqual(self.mk('Asset One')['code'], 'AST-001')
        self.assertEqual(self.mk('Asset Two')['code'], 'AST-002')
        # A soft-deleted code stays taken.
        ChartOfAccount.objects.filter(code='AST-002').update(is_deleted=True)
        self.assertEqual(self.mk('Asset Three')['code'], 'AST-003')
        # An accountant cannot type a code: the server allocates one.
        self.assertEqual(self.mk('Asset Four', code='MY-CODE')['code'], 'AST-004')
        opts = self.client.get(f'{API}/mini-options/').data
        self.assertFalse(opts['can_edit_code'])
        self.assertEqual(next(t for t in opts['types'] if t['value'] == 'Asset')['next_code'], 'AST-005')
        # A Super Admin may.
        self.client.force_authenticate(make_user('SUPER_ADMIN', 'boss'))
        self.assertEqual(self.mk('Asset Five', code='FA-100')['code'], 'FA-100')

    def test_06_duplicate_validation(self):
        self.mk('Furniture', is_group=True)
        res = self.mk('furniture', expect=400)          # names are unique, case-insensitive
        self.assertIn('already exists', res['error'])
        self.client.force_authenticate(make_user('SUPER_ADMIN', 'boss'))
        res = self.mk('Vehicles', code='1001', expect=400)  # code of Cash in Hand
        self.assertIn('code', res)
        # Sub-account type must match the parent.
        loan = self.mk('Loans', account_type='Liability')
        res = self.mk('Car Loan', account_type='Asset', parent_account=loan['id'], expect=400)
        self.assertIn('same type', res['error'])


class OpeningEntryIntegrationTests(MiniBase):
    def test_07_create_from_opening_entries_with_typed_opening_balance(self):
        before = JournalEntry.objects.count()
        row = self.mk('Vehicles (Delivery Van)', group_name='Fixed Assets', opening_balance='50000', balance_type='Debit')
        self.assertEqual((row['opening_balance'], row['balance_type'], row['opening_posted']), ('50000.00', 'Debit', False))
        self.assertEqual(ChartOfAccount.objects.get(pk=row['id']).opening_balance, D('50000'))
        self.assertEqual(JournalEntry.objects.count(), before)   # typed only — Opening Entries posts it
        # Credit opening on an asset is stored against the normal side (negative).
        odd = self.mk('Asset Credit Opening', opening_balance='100', balance_type='Credit')
        self.assertEqual((odd['opening_balance'], odd['balance_type']), ('100.00', 'Credit'))
        self.assertEqual(ChartOfAccount.objects.get(pk=odd['id']).opening_balance, D('-100'))

    def test_08_new_account_appears_in_posting_dropdown_immediately(self):
        furniture, office, *_ = self.furniture_tree()
        postable = self.rows(postable=1, account_type='Asset')
        self.assertIn('Office Furniture', postable)
        self.assertNotIn('Furniture', postable)                 # group heading is not selectable
        self.assertIn('Cash in Hand', postable)                 # existing compatible accounts too
        self.client.post(f"{API}/{office['id']}/set-status/", {'status': 'Inactive'}, format='json')
        self.assertNotIn('Office Furniture', self.rows(postable=1))
        # The full COA list (what Opening Entries loads) carries is_group so the picker can hide it.
        res = self.client.get(f'{API}/')
        self.assertTrue(next(a for a in res.data if a['id'] == furniture['id'])['is_group'])

    def test_09_posting_opening_balances(self):
        books = self.opening_books()
        je = JournalEntry.objects.get(source_event='opening_entry', reference_id=books['entry']['id'])
        self.assertEqual(je.voucher_type.code, 'OB')
        self.assertEqual(je.lines.count(), 5)
        self.assertTrue(ledger_is_balanced())
        rows = self.rows()
        self.assertTrue(rows['Office Furniture']['opening_posted'])
        self.assertEqual(rows['Office Furniture']['opening_balance'], '30000.00')

    def test_09b_group_account_cannot_take_an_opening_row(self):
        furniture, *_ = self.furniture_tree()
        res = self.client.post(f'{OE_API}/check/', {'opening_date': str(TODAY), 'lines': [
            {'category': 'FIXED_ASSET', 'account': furniture['id'], 'debit': '1000'},
            {'category': 'CAPITAL', 'sub_type': 'Owner Capital', 'credit': '1000'}]}, format='json')
        self.assertFalse(res.data['can_post'])
        self.assertIn('group account', ' '.join(sum(res.data['row_errors'].values(), [])))

    def test_10_debit_credit_balances(self):
        self.opening_books()
        rows = self.rows()
        self.assertEqual((rows['Office Furniture']['current_balance'], rows['Office Furniture']['current_side']),
                         ('30000.00', 'Debit'))
        cap = rows["Proprietor's Capital"]
        self.assertEqual((cap['current_balance'], cap['current_side'], cap['normal_balance']), ('100000.00', 'Credit', 'Credit'))
        self.assertFalse(cap['unusual_balance'])
        self.assertEqual((cap['total_debit'], cap['total_credit']), ('0.00', '100000.00'))

    def test_11_transaction_history_with_dates_and_drafts(self):
        books = self.opening_books()
        office = books['office']
        cash = ChartOfAccount.objects.get(code='1001')
        with self.captureOnCommitCallbacks(execute=True):
            create_journal(lines=[{'account': office['id'], 'debit': '5000'}, {'account': cash, 'credit': '5000'}],
                           date=TODAY, narration='New chair', voucher_type_code='JV', user=self.user)
            create_journal(lines=[{'account': office['id'], 'debit': '999'}, {'account': cash, 'credit': '999'}],
                           date=TODAY, narration='Draft only', voucher_type_code='JV', status='DRAFT', user=self.user)
        data = self.client.get(f"{API}/{office['id']}/mini/").data
        self.assertEqual(data['transactions']['count'], 2)                 # OB + JV; the draft never counts
        cards = {c['label']: c['value'] for c in data['summary']}
        self.assertEqual(D(cards['Closing Balance']), D('35000'))
        self.assertEqual(data['account']['current_balance'], '35000.00')
        self.assertEqual(len(data['related_opening_entries']), 1)
        self.assertTrue(data['related_opening_entries'][0]['affects_balance'])
        self.assertEqual(data['account']['ancestors'][0]['name'], 'Furniture')
        self.assertEqual(data['account']['created_by'], self.user.username)
        # Date filter: a range before the entries has none; opening carries into a later range.
        old = TODAY - datetime.timedelta(days=400)
        none = self.client.get(f"{API}/{office['id']}/mini/", {'date_from': str(old), 'date_to': str(old + datetime.timedelta(days=30))}).data
        self.assertEqual(none['transactions']['count'], 0)
        later = TODAY + datetime.timedelta(days=1)
        after = self.client.get(f"{API}/{office['id']}/mini/", {'date_from': str(later), 'date_to': str(later)}).data
        self.assertEqual(D({c['label']: c['value'] for c in after['summary']}['Opening Balance']), D('35000'))

    def test_12_parent_consolidated_balance_without_double_counting(self):
        books = self.opening_books()
        rows = self.rows()
        f = rows['Furniture']
        self.assertEqual((f['current_balance'], f['current_side'], f['own_debit']), ('50000.00', 'Debit', '0.00'))
        self.assertEqual(f['opening_balance'], '50000.00')
        detail = self.client.get(f"{API}/{books['furniture']['id']}/mini/").data
        self.assertEqual(detail['transactions']['count'], 1)            # one journal, two lines
        self.assertEqual(D({c['label']: c['value'] for c in detail['summary']}['Total Debit']), D('50000'))
        # Nobody can post straight to the heading.
        with self.assertRaises(AccountingError):
            create_journal(lines=[{'account': books['furniture']['id'], 'debit': '10'},
                                  {'account': '1001', 'credit': '10'}], date=TODAY, voucher_type_code='JV')

    def test_13_deactivate_and_reactivate(self):
        furniture, office, showroom, storage = self.furniture_tree()
        res = self.client.post(f"{API}/{furniture['id']}/set-status/", {'status': 'Inactive'}, format='json')
        self.assertEqual(res.status_code, 400)                          # active sub-accounts first
        self.assertIn('sub-account', res.data['error'])
        res = self.client.post(f"{API}/{storage['id']}/set-status/", {'status': 'Inactive'}, format='json')
        self.assertEqual(res.data['status'], 'Inactive')
        with self.assertRaises(AccountingError):
            create_journal(lines=[{'account': storage['id'], 'debit': '10'}, {'account': '1001', 'credit': '10'}],
                           date=TODAY, voucher_type_code='JV')
        self.assertTrue(FinancialAuditLog.objects.filter(action='ACCOUNT_DEACTIVATED', object_id=storage['id']).exists())
        res = self.client.post(f"{API}/{storage['id']}/set-status/", {'status': 'Active'}, format='json')
        self.assertEqual(res.data['status'], 'Active')
        # System accounts used by posting rules stay active.
        cash = ChartOfAccount.objects.get(code='1001')
        self.assertEqual(self.client.post(f'{API}/{cash.pk}/set-status/', {'status': 'Inactive'}, format='json').status_code, 400)
        # A manager may view but not change.
        self.client.force_authenticate(make_user('MANAGER', 'mgr'))
        self.assertEqual(self.client.get(f'{API}/mini/').status_code, 200)
        self.assertEqual(self.client.post(f"{API}/{storage['id']}/set-status/", {'status': 'Inactive'}, format='json').status_code, 403)

    def test_14_used_account_is_never_deleted(self):
        books = self.opening_books()
        office = books['office']
        res = self.client.delete(f"{API}/{office['id']}/")
        self.assertEqual(res.status_code, 400)
        acc = ChartOfAccount.all_objects.get(pk=office['id'])
        self.assertFalse(acc.is_deleted)
        self.assertTrue(LedgerEntry.objects.filter(account=acc).exists())
        # An account only named on a draft opening entry is protected too.
        spare = self.mk('Spare Asset')
        self.client.post(f'{OE_API}/', {'opening_date': str(TODAY), 'lines': [
            {'category': 'OTHER', 'account': spare['id'], 'debit': '10'}]}, format='json')
        self.assertEqual(self.client.delete(f"{API}/{spare['id']}/").status_code, 400)
        # An unused account can still be removed (soft delete, as before).
        unused = self.mk('Typo Account')
        self.assertEqual(self.client.delete(f"{API}/{unused['id']}/").status_code, 200)

    def test_15_trial_balance_and_balance_sheet_reconcile(self):
        books = self.opening_books()
        tb = reports.trial_balance()
        self.assertTrue(tb['balanced'])
        self.assertEqual(D(tb['total_debit']), D('100000'))
        codes = {r['code'] for r in tb['rows']}
        self.assertIn(books['office']['code'], codes)
        self.assertNotIn(books['furniture']['code'], codes)      # heading has no lines: never double counted
        bs = reports.balance_sheet()
        self.assertTrue(bs['balanced'])
        self.assertEqual(D(bs['total_assets']), D('100000'))
        self.assertEqual(D(bs['total_liabilities_and_equity']), D('100000'))
        # Mini Chart roots (consolidated) add up to the same totals.
        roots = [r for r in self.client.get(f'{API}/mini/').data['results'] if r['level'] == 0 and r['account_type'] == 'Asset']
        signed = sum(D(r['current_balance']) * (1 if r['current_side'] != 'Credit' else -1) for r in roots)
        self.assertEqual(signed, D('100000'))


class EditTests(MiniBase):
    def test_edit_records_before_and_after(self):
        row = self.mk('Shop Signboard', group_name='Fixed Assets')
        res = self.client.patch(f"{API}/{row['id']}/mini/", {'name': 'Shop Sign Board', 'description': 'LED board'}, format='json')
        self.assertEqual(res.status_code, 200, res.data)
        log = FinancialAuditLog.objects.filter(action='ACCOUNT_CHANGED', object_id=row['id']).latest('created_at')
        self.assertEqual((log.before['name'], log.after['name']), ('Shop Signboard', 'Shop Sign Board'))
        self.assertEqual(log.actor, self.user)
        # Code changes need Super Admin / Administrator.
        res = self.client.patch(f"{API}/{row['id']}/mini/", {'code': 'X-1'}, format='json')
        self.assertEqual(res.status_code, 400)
        history = self.client.get(f"{API}/{row['id']}/mini/").data['history']
        self.assertEqual({h['action'] for h in history}, {'ACCOUNT_CREATED', 'ACCOUNT_CHANGED'})

    def test_posted_opening_balance_is_locked(self):
        books = self.opening_books()
        res = self.client.patch(f"{API}/{books['office']['id']}/mini/", {'opening_balance': '1', 'balance_type': 'Debit'}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('Opening Adjustment', res.data['error'])
