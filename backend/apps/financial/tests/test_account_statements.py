"""Complete account / party statements (account_statement.py via statements.py).

The owner's acceptance scenario: a supplier with an opening payable of 10,000, two purchases
(20,000 + 15,000), a payment of 12,000 and a purchase return of 3,000 closes at 30,000 payable —
on the Party Statement, on the Chart of Accounts Statement (Current Liabilities → the supplier's
ledger) and on the Trial Balance, with every transaction listed in date order.
"""
import datetime
from io import BytesIO

from apps.financial.models import AccountingPolicy, ChartOfAccount, JournalEntry
from apps.financial.party_ledgers import ensure_party_ledger, link_existing_parties
from apps.financial.services import create_journal
from apps.financial.settlements import open_bills
from apps.products.models import Product
from apps.purchasing.models import PurchaseInvoice, Supplier
from apps.sales.models import Invoice, Payment

from .helpers import D, TODAY, account, balance, make_user
from .test_opening_entries import API, OpeningBase

URL = '/api/financial/statements/'
D0 = TODAY - datetime.timedelta(days=20)


def day(n):
    return D0 + datetime.timedelta(days=n)


def table_rows(data, key='statement'):
    t = next(t for t in data['tables'] if t['key'] == key)
    return t['rows']


def body(rows):
    return [r for r in rows if r['style'] not in ('opening', 'closing')]


def card(data, label):
    return next(s['value'] for s in data['summary'] if s['label'] == label)


class StatementBase(OpeningBase):
    def setUp(self):
        super().setUp()
        # Documents in these scenarios are dated before today: post them, not "historical".
        policy = AccountingPolicy.get()
        policy.source_start_dates = {}
        policy.save()

    def get(self, code=200, **params):
        res = self.client.get(URL, params)
        self.assertEqual(res.status_code, code, getattr(res, 'data', res.content))
        return res.data

    def booked(self):
        return self.captureOnCommitCallbacks(execute=True)

    def purchase(self, number, amount, date, supplier=None):
        with self.booked():
            return PurchaseInvoice.objects.create(
                invoice_number=number, supplier=supplier or self.supplier, purchase_date=date, purchase_type='CREDIT',
                payment_method='CREDIT', grand_total=D(amount))

    def pay(self, bill_id, amount, date, key):
        with self.booked():
            res = self.client.post('/api/financial/settlements/payment/', {
                'party_kind': 'supplier', 'party': str(self.supplier.pk), 'date': str(date), 'idempotency_key': key,
                'allocations': [{'bill': str(bill_id), 'amount': amount}],
                'payments': [{'method': 'Bank Transfer', 'amount': amount, 'bank_account': str(self.bank.pk)}],
            }, format='json')
        self.assertEqual(res.status_code, 201, res.data)

    def purchase_return(self, amount):
        case = Product.objects.create(name='Lens case', sku='CASE-1', stock=10, cost_price=D(amount))
        self.client.force_authenticate(make_user('SUPER_ADMIN', username='owner'))
        with self.booked():
            res = self.client.post('/api/purchase/returns/', {
                'supplier': str(self.supplier.pk),
                'items': [{'product': str(case.pk), 'return_qty': 1, 'unit_price': amount,
                           'return_reason_category': 'DAMAGED'}],
                'settlements': [{'mode': 'CREDIT', 'amount': amount}]}, format='json')
        self.assertEqual(res.status_code, 201, res.data)
        self.client.force_authenticate(self.user)
        return res.data


class SupplierStatementScenarioTests(StatementBase):
    """Opening 10,000 + PE 20,000 + PE 15,000 − payment 12,000 − return 3,000 = 30,000 payable."""

    def setUp(self):
        super().setUp()
        entry = self.create([
            {'category': 'PAYABLE', 'party_kind': 'supplier', 'party': str(self.supplier.pk),
             'bill_reference': 'OLD-1', 'credit': '10000'},
            {'category': 'BANK', 'account': str(self.bank.pk), 'debit': '40000'},
            self.capital('30000'),
        ], opening_date=str(D0))
        self.assertEqual(self.post(entry['id']).status_code, 200)
        self.pe1 = self.purchase('PE-001', '20000', day(1))
        self.pe2 = self.purchase('PE-002', '15000', day(2))
        self.pay(self.pe1.pk, '12000', day(3), 'pv-12000')
        self.ret = self.purchase_return('3000')
        self.supplier.refresh_from_db()
        self.ap = self.supplier.ledger_account

    def test_party_statement_all_time_lists_every_transaction_and_closes_at_30000(self):
        data = self.get(type='party', party_kind='supplier', party_id=str(self.supplier.pk), all_time=1)
        self.assertEqual(data['title'], 'Supplier Statement')
        self.assertIsNone(data['date_from'])
        rows = table_rows(data)
        lines = body(rows)
        self.assertEqual(len(lines), 5)
        self.assertEqual([r['cells']['txn_type'] for r in lines],
                         ['Opening Entry', 'Purchase Invoice', 'Purchase Invoice',
                          'Payment Voucher (bill-to-bill)', 'Debit Note (Purchase Return)'])
        self.assertEqual([D(r['cells']['balance']) for r in lines],
                         [D('-10000'), D('-30000'), D('-45000'), D('-33000'), D('-30000')])
        self.assertEqual(D(rows[-1]['cells']['balance']), D('-30000'))
        self.assertEqual(D(card(data, 'Opening Balance')), D('0'))
        self.assertEqual(D(card(data, 'Total Debit')), D('15000'))
        self.assertEqual(D(card(data, 'Total Credit')), D('45000'))
        self.assertEqual(D(card(data, 'Closing Balance')), D('-30000'))
        self.assertEqual(card(data, 'Transactions'), 5)
        self.assertEqual(D(card(data, 'Outstanding payable')), D('30000'))
        self.assertTrue(all(r['ref']['entry_id'] for r in lines))          # each row opens its voucher
        self.assertEqual(data['party']['code'], 'SUP-9')
        # Reconciles with the ledger and the Trial Balance.
        self.assertEqual(balance(self.ap.code), D('30000'))
        tb = self.get(type='trial_balance', to_date=str(TODAY))
        ap_row = next(r['cells'] for r in tb['tables'][0]['rows'] if r['cells'].get('code') == self.ap.code)
        self.assertEqual(D(ap_row['cl_cr']), D('30000'))

    def test_current_liabilities_account_selection_gives_the_complete_statement(self):
        options = self.client.get(URL + 'options/').data
        ap = next(a for a in options['accounts'] if a['id'] == str(self.ap.pk))
        self.assertEqual(ap['scope'], 'CURRENT_LIABILITIES')
        data = self.get(type='chart_of_accounts', scope='CURRENT_LIABILITIES', account_id=str(self.ap.pk),
                        from_date=str(D0), to_date=str(TODAY))
        self.assertEqual(data['account']['code'], self.ap.code)
        self.assertEqual(data['account']['group'], 'Sundry Creditors')
        self.assertEqual(data['tables'][0]['key'], 'statement')
        lines = body(table_rows(data))
        self.assertEqual(len(lines), 5)
        self.assertEqual(D(card(data, 'Closing Balance')), D('-30000'))
        self.assertEqual(card(data, 'Transactions'), 5)
        # Nothing of another supplier.
        other = Supplier.objects.create(name='Other Optics', supplier_code='SUP-X')
        self.purchase('PE-X', '999', day(4), supplier=other)
        again = self.get(type='chart_of_accounts', account_id=str(self.ap.pk), from_date=str(D0), to_date=str(TODAY))
        self.assertEqual(len(body(table_rows(again))), 5)
        # The Ledger Statement is the same table.
        led = self.get(type='ledger', account_id=str(self.ap.pk), from_date=str(D0), to_date=str(TODAY))
        self.assertEqual([r['cells'] for r in table_rows(led)], [r['cells'] for r in table_rows(again)])

    def test_date_filter_carries_earlier_lines_into_the_opening_balance(self):
        data = self.get(type='party', party_kind='supplier', party_id=str(self.supplier.pk),
                        from_date=str(day(2)), to_date=str(TODAY))
        self.assertEqual(D(card(data, 'Opening Balance')), D('-30000'))   # 10,000 opening + PE-001
        self.assertEqual(len(body(table_rows(data))), 3)
        self.assertEqual(D(card(data, 'Closing Balance')), D('-30000'))
        one_day = self.get(type='party', party_kind='supplier', party_id=str(self.supplier.pk),
                           from_date=str(day(1)), to_date=str(day(1)))
        self.assertEqual(len(body(table_rows(one_day))), 1)
        self.assertEqual(D(card(one_day, 'Closing Balance')), D('-30000'))

    def test_group_level_consolidated_statement_and_drill_down(self):
        group = self.ap.account_group
        data = self.get(type='chart_of_accounts', scope='CURRENT_LIABILITIES', account_group=str(group.pk),
                        show_entries=1, from_date=str(D0), to_date=str(TODAY))
        summary = data['tables'][0]
        sup_row = next(r for r in summary['rows'] if r.get('account_id') == str(self.ap.pk))
        self.assertEqual(D(sup_row['cells']['closing']), D('-30000'))
        consolidated = table_rows(data)
        self.assertEqual(len(body(consolidated)), 5)
        self.assertIn('account', consolidated[1]['cells'])

    def test_excel_export_contains_every_row(self):
        res = self.client.get(URL, {'type': 'party', 'party_kind': 'supplier', 'party_id': str(self.supplier.pk),
                                    'all_time': 1, 'export': 'xlsx'})
        self.assertEqual(res.status_code, 200)
        from openpyxl import load_workbook
        ws = load_workbook(BytesIO(res.content)).active
        values = [c for row in ws.iter_rows(values_only=True) for c in row if c]
        for number in ('PE-001', 'PE-002'):
            self.assertTrue(any(number in str(v) for v in values), number)
        self.assertTrue(any('Debit Note' in str(v) for v in values))

    def test_voucher_statement_covers_every_voucher_type(self):
        options = self.client.get(URL + 'options/').data
        codes = {v['value'] for v in options['voucher_types']}
        self.assertTrue({'PU', 'DN', 'OB', 'PV', 'SV', 'CN'} <= codes)
        dn = self.get(type='vouchers', voucher_type='DN', all_time=1)
        self.assertEqual(len(table_rows(dn, 'vouchers')), 1)
        pu = self.get(type='vouchers', voucher_type='PU', from_date=str(D0), to_date=str(TODAY))
        self.assertEqual(len(table_rows(pu, 'vouchers')), 2)
        # A draft voucher is listed only on request, labelled, and never totalled.
        JournalEntry.objects.create(entry_number='JV-DRAFT', date=day(5), status='DRAFT', total_amount=D('777'))
        posted = self.get(type='vouchers', from_date=str(D0), to_date=str(TODAY))
        every = self.get(type='vouchers', from_date=str(D0), to_date=str(TODAY), status='all')
        self.assertEqual(len(table_rows(every, 'vouchers')), len(table_rows(posted, 'vouchers')) + 1)
        draft = next(r for r in table_rows(every, 'vouchers') if r['cells']['voucher_no'] == 'JV-DRAFT')
        self.assertIn('not on the books', draft['cells']['status'])
        self.assertIsNone(draft['cells']['amount'])
        footer = lambda d: D(next(t for t in d['tables'] if t['key'] == 'vouchers')['footer'][0]['cells']['amount'])
        self.assertEqual(footer(every), footer(posted))
        # With an account: opening / debit / credit / closing of that account.
        by_acc = self.get(type='vouchers', account_id=str(self.ap.pk), all_time=1)
        self.assertEqual(D(card(by_acc, 'Closing Balance')), D('-30000'))


class LegacyControlAccountTests(StatementBase):
    """A supplier from before per-party sub-ledgers: its older entries are on 2001 Sundry Creditors."""

    def setUp(self):
        super().setUp()
        with self.booked():
            self.old = Supplier.objects.create(name='Legacy Lens Co', supplier_code='SUP-OLD')
        Supplier.objects.filter(pk=self.old.pk).update(ledger_account=None)
        ChartOfAccount.objects.filter(code='AP-SUP-OLD').hard_delete()
        self.old.refresh_from_db()
        self.purchase('PE-L1', '5000', day(1), supplier=self.old)            # on the control account
        self.assertEqual(balance('2001'), D('5000'))
        self.ledger = ensure_party_ledger(self.old)                           # sub-ledger made later
        self.old.refresh_from_db()
        self.purchase('PE-L2', '2000', day(2), supplier=self.old)            # on the sub-ledger

    def test_party_statement_includes_history_on_the_control_account(self):
        data = self.get(type='party', party_kind='supplier', party_id=str(self.old.pk), all_time=1)
        lines = body(table_rows(data))
        self.assertEqual([r['cells']['reference'] for r in lines], ['PE-L1', 'PE-L2'])
        self.assertIn('control account', lines[0]['cells']['account'])
        self.assertNotIn('control account', lines[1]['cells']['account'])
        self.assertEqual(D(card(data, 'Closing Balance')), D('-7000'))
        self.assertEqual(D(card(data, 'Of which on control a/c')), D('-5000'))
        self.assertTrue(any('control account' in n for n in data['notes']))

    def test_account_statement_of_the_sub_ledger_is_complete_too(self):
        data = self.get(type='chart_of_accounts', account_id=str(self.ledger.pk), all_time=1)
        self.assertEqual(len(body(table_rows(data))), 2)
        self.assertEqual(D(card(data, 'Closing Balance')), D('-7000'))
        self.assertEqual(balance(self.ledger.code), D('2000'))               # TB figure, stated in the notes
        self.assertTrue(any('2,000' in n or '2000.00' in n for n in data['notes']))

    def test_no_double_count_after_moving_the_history_onto_the_sub_ledger(self):
        Supplier.objects.filter(pk=self.old.pk).update(ledger_account=None)
        report = link_existing_parties(['supplier'], commit=True)
        self.assertTrue(report)
        self.old.refresh_from_db()
        data = self.get(type='party', party_kind='supplier', party_id=str(self.old.pk), all_time=1)
        self.assertEqual(D(card(data, 'Closing Balance')), D('-7000'))
        self.assertEqual(balance(self.old.ledger_account.code), D('7000'))
        self.assertEqual(balance('2001'), D('0'))


class CustomerAndAccountTypeStatementTests(StatementBase):
    def test_retail_customer_statement_from_the_control_account(self):
        with self.booked():
            inv = Invoice.objects.create(invoice_number='INV-77', invoice_date=day(1), customer=self.asha,
                                         customer_name='Customer A', total_amount=D('5000'), net_amount=D('5000'))
            Payment.objects.create(invoice=inv, customer=self.asha, amount=D('2000'), method='Cash',
                                   payment_date=day(2))
            Invoice.objects.create(invoice_number='INV-78', invoice_date=day(1), customer=self.ravi,
                                   customer_name='Customer B', total_amount=D('900'), net_amount=D('900'))
        data = self.get(type='party', party_kind='customer', party_id=str(self.asha.pk), all_time=1)
        lines = body(table_rows(data))
        self.assertEqual([r['cells']['txn_type'] for r in lines], ['Sales Invoice', 'Receipt'])
        self.assertEqual(D(card(data, 'Closing Balance')), D('3000'))
        self.assertEqual(D(card(data, 'Outstanding receivable')), D('3000'))

    def test_cash_bank_income_expense_and_capital_accounts(self):
        cash, rent, sales, capital = account('1001'), account('5100'), account('4003'), account('3001')
        create_journal(lines=[{'account': cash, 'debit': D('900')}, {'account': sales, 'credit': D('900')}],
                       date=day(1), voucher_type_code='RV', source_module='financial', source_event='voucher')
        create_journal(lines=[{'account': rent, 'debit': D('400')}, {'account': cash, 'credit': D('400')}],
                       date=day(2), voucher_type_code='PV', source_module='financial', source_event='voucher')
        create_journal(lines=[{'account': cash, 'debit': D('1000')}, {'account': capital, 'credit': D('1000')}],
                       date=day(3), voucher_type_code='JV', source_module='financial', source_event='voucher')
        for acc, closing, n, types in ((cash, '1500', 3, ['Receipt Voucher', 'Payment Voucher', 'Journal Voucher']),
                                        (rent, '400', 1, ['Payment Voucher']),
                                        (sales, '-900', 1, ['Receipt Voucher']),
                                        (capital, '-1000', 1, ['Journal Voucher'])):
            data = self.get(type='chart_of_accounts', account_id=str(acc.pk), all_time=1)
            self.assertEqual(D(card(data, 'Closing Balance')), D(closing), acc.code)
            self.assertEqual(card(data, 'Transactions'), n, acc.code)
            self.assertEqual([r['cells']['txn_type'] for r in body(table_rows(data))], types)
        # Opening carried over the From date for an asset.
        data = self.get(type='ledger', account_id=str(cash.pk), from_date=str(day(2)), to_date=str(TODAY))
        self.assertEqual(D(card(data, 'Opening Balance')), D('900'))

    def test_bad_party_requests_are_400(self):
        self.get(code=400, type='party', party_kind='alien', party_id=str(self.asha.pk))
        self.get(code=400, type='party', party_kind='supplier')

    def test_party_picker_search(self):
        res = self.client.get(URL + 'parties/', {'kind': 'supplier', 'q': 'essi'})
        self.assertEqual(res.status_code, 200)
        self.assertEqual([r['code'] for r in res.data['results']], ['SUP-9'])
        self.assertTrue(res.data['results'][0]['ledger_account'].startswith('AP-'))
