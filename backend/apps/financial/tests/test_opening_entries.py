"""Accounts → Opening Entries: the starting position goes through the real engine and every
book, report and voucher picks it up (TEST 1–19 of the Opening Entry spec)."""
import socket
from unittest import mock

from django.db.models import Sum
from rest_framework.test import APITestCase

from apps.company.models import BranchStock
from apps.financial import opening_entries as oe
from apps.financial import reports
from apps.financial.models import ChartOfAccount, FinancialAuditLog, JournalEntry, OpeningEntry
from apps.financial.pl_statement import profit_and_loss_statement
from apps.financial.settlements import open_bills
from apps.inventory.models import StockLedger
from apps.products.models import Product
from apps.purchasing.models import PurchaseInvoice, Supplier
from apps.sales.models import Customer, Dealer, Invoice, InvoiceItem

from .helpers import D, TODAY, balance, ledger_is_balanced, lines_of, make_user, make_warehouse
from .test_payment_banks import make_bank

API = '/api/financial/opening-entries'


class OpeningBase(APITestCase):
    def setUp(self):
        self.user = make_user('ACCOUNTANT')
        self.client.force_authenticate(self.user)
        self.wh = make_warehouse()
        self.branch = self.wh.branch
        self.bank = make_bank()
        self.frames = Product.objects.create(name='Ray-Ban Frame', sku='RB-01', barcode='8901', cost_price=D('1000'), stock=0)
        self.lenses = Product.objects.create(name='Single Vision Lens', sku='SV-01', cost_price=D('0'), stock=0)
        with self.captureOnCommitCallbacks(execute=True):
            self.asha = Customer.objects.create(name='Customer A', patient_code='P-1001', phone='9000000001')
            self.ravi = Customer.objects.create(name='Customer B', patient_code='P-1002', phone='9000000002')
            self.dealer = Dealer.objects.create(dealer_code='DL-1', business_name='Vision Traders')
            self.supplier = Supplier.objects.create(name='Essilor India', supplier_code='SUP-9')

    # -- helpers -----------------------------------------------------------
    def create(self, lines, **header):
        body = {'opening_date': str(TODAY), 'reference': 'GO-LIVE', 'narration': 'Shop opening', 'lines': lines}
        body.update(header)
        res = self.client.post(f'{API}/', body, format='json')
        self.assertIn(res.status_code, (200, 201), res.data)
        return res.data

    def post(self, entry_id):
        with self.captureOnCommitCallbacks(execute=True):
            return self.client.post(f'{API}/{entry_id}/post/', {}, format='json')

    def reverse(self, entry_id, reason='Entered in error'):
        with self.captureOnCommitCallbacks(execute=True):
            return self.client.post(f'{API}/{entry_id}/reverse/', {'reason': reason}, format='json')

    def capital(self, amount, sub='Owner Capital'):
        return {'category': 'CAPITAL', 'sub_type': sub, 'credit': str(amount)}

    def shop_lines(self):
        """The spec's illustrative ₹3,00,000 opening allocation."""
        return [
            {'category': 'INVENTORY', 'sub_type': 'Frames', 'product': str(self.frames.pk), 'quantity': 100,
             'unit_cost': '1000', 'batch_serial': 'LOT-A'},
            {'category': 'INVENTORY', 'sub_type': 'Prescription Lenses', 'product': str(self.lenses.pk), 'quantity': 250,
             'unit_cost': '200'},
            {'category': 'FIXED_ASSET', 'sub_type': 'Furniture', 'debit': '50000'},
            {'category': 'ADVANCE', 'sub_type': 'Shop Advance / Rent Deposit', 'debit': '30000'},
            {'category': 'EXPENSE', 'sub_type': 'Shop Setup Expenses', 'debit': '20000'},
            {'category': 'CASH', 'sub_type': 'Cash in Hand', 'debit': '20000'},
            {'category': 'BANK', 'account': str(self.bank.pk), 'debit': '30000'},
            self.capital('300000'),
        ]

    def post_shop(self):
        entry = self.create(self.shop_lines())
        res = self.post(entry['id'])
        self.assertEqual(res.status_code, 200, res.data)
        return res.data

    def tb(self):
        return reports.trial_balance()


class CreateAndPostTests(OpeningBase):
    def test_01_balanced_entry_posts_one_ob_journal(self):
        entry = self.create([{'category': 'CASH', 'sub_type': 'Cash in Hand', 'debit': '5000'}, self.capital('5000')])
        self.assertEqual(entry['status'], 'DRAFT')
        self.assertTrue(entry['number'].startswith('OE-'))
        self.assertTrue(entry['problems']['can_post'], entry['problems'])
        self.assertEqual(entry['prepared_by'], self.user.username)
        posted = self.post(entry['id']).data
        self.assertEqual(posted['status'], 'POSTED')
        self.assertEqual(posted['approved_by'], self.user.username)
        je = JournalEntry.objects.get(source_event='opening_entry', reference_id=entry['id'])
        self.assertEqual(je.voucher_type.code, 'OB')
        self.assertEqual(je.date, TODAY)
        self.assertEqual(lines_of(je), {'1001': D('5000'), '3010': D('-5000')})
        self.assertEqual(ChartOfAccount.objects.get(code='3010').name, "Owner's Capital")
        self.assertTrue(ledger_is_balanced())

    def test_02_unbalanced_entry_needs_confirmation_then_posts_as_entered(self):
        lines = [{'category': 'CASH', 'sub_type': 'Cash in Hand', 'debit': '5000'}, self.capital('4000')]
        check = self.client.post(f'{API}/check/', {'opening_date': str(TODAY), 'lines': lines}, format='json').data
        self.assertTrue(check['can_post'], check)              # allowed, but…
        self.assertTrue(check['needs_confirmation'])
        self.assertEqual(check['balance_status'], 'UNBALANCED')
        self.assertEqual(D(check['difference']), D('1000'))
        self.assertIn('Difference: ₹1,000.00', check['unbalanced_warning'])
        entry = self.create(lines)
        # Post without confirming (= Cancel in the dialog): refused, nothing written.
        res = self.post(entry['id'])
        self.assertEqual(res.status_code, 409)
        self.assertEqual(res.data['code'], 'unbalanced_confirmation_required')
        self.assertEqual((D(res.data['total_debit']), D(res.data['total_credit']), D(res.data['difference'])),
                         (D('5000'), D('4000'), D('1000')))
        self.assertEqual(OpeningEntry.objects.get(pk=entry['id']).status, 'DRAFT')
        self.assertFalse(JournalEntry.objects.filter(source_event='opening_entry').exists())
    def test_03_three_lakh_capital_allocation(self):
        posted = self.post_shop()
        self.assertEqual(D(posted['total_debit']), D('300000'))
        self.assertEqual(D(posted['total_credit']), D('300000'))
        je = JournalEntry.objects.get(source_event='opening_entry', reference_id=posted['id'])
        self.assertEqual(lines_of(je), {
            '1003': D('150000'), '1500': D('50000'), '1240': D('30000'), '5150': D('20000'),
            '1001': D('20000'), '100201': D('30000'), '3010': D('-300000'),
        })
        # Capital is equity, the advance and furniture are assets; nothing is revenue.
        self.assertEqual(ChartOfAccount.objects.get(code='3010').account_type, 'Equity')
        self.assertEqual(ChartOfAccount.objects.get(code='1240').account_type, 'Asset')
        self.assertFalse(je.lines.filter(account__account_group__account_type='Income').exists())

    def test_04_opening_inventory_quantity_and_valuation(self):
        posted = self.post_shop()
        self.frames.refresh_from_db()
        self.lenses.refresh_from_db()
        self.assertEqual(self.frames.stock, 100)
        self.assertEqual(self.lenses.stock, 250)
        self.assertEqual(BranchStock.objects.get(product=self.frames, branch=self.branch).quantity, 100)
        self.assertEqual(self.lenses.cost_price, D('200'))  # a product with no cost takes its opening cost
        row = StockLedger.objects.get(product=self.frames, reference_id=posted['id'])
        self.assertEqual((row.transaction_type, row.quantity, row.source_type, row.unit_cost, row.reference_number),
                         ('IN', 100, 'OPENING_STOCK', D('1000.00'), posted['number']))
        self.assertIn('LOT-A', row.notes)
        summary = self.client.get(f'{API}/summary/').data
        inv = summary['inventory']
        self.assertTrue(inv['reconciled'])
        self.assertEqual(D(inv['opening_value_booked']), D('150000'))
        self.assertEqual(D(inv['inventory_ledger_now']), D('150000'))
        self.assertEqual(D(inv['stock_valuation_now']), D('150000'))   # Σ on-hand × cost = the ledger
        self.assertEqual(inv['units'], 350)

    def test_05_cash_and_bank_balances(self):
        self.post_shop()
        self.assertEqual(balance('1001'), D('20000'))
        self.assertEqual(balance('100201'), D('30000'))
        res = self.client.get('/api/financial/reports/bankbook/', {'date_from': str(TODAY), 'date_to': str(TODAY),
                                                                   'account': str(self.bank.pk)})
        if res.status_code == 200 and 'summary' in res.data:
            self.assertEqual(D(res.data['summary']['closing_balance']), D('30000'))

    def test_08_fixed_asset_with_accumulated_depreciation(self):
        entry = self.create([
            {'category': 'FIXED_ASSET', 'sub_type': 'Computers', 'debit': '60000', 'accumulated_depreciation': '10000'},
            self.capital('50000'),
        ])
        self.assertTrue(entry['problems']['can_post'], entry['problems'])
        self.assertEqual(D(entry['total_debit']), D('60000'))
        self.assertEqual(D(entry['total_credit']), D('60000'))
        posted = self.post(entry['id']).data
        je = JournalEntry.objects.get(reference_id=posted['id'], source_event='opening_entry')
        self.assertEqual(lines_of(je), {'1520': D('60000'), '1590': D('-10000'), '3010': D('-50000')})
        bs = reports.balance_sheet()
        self.assertEqual(D(bs['total_assets']), D('50000'))   # cost less accumulated depreciation
        self.assertTrue(bs['balanced'])

    def test_09_opening_lines_are_the_first_ledger_lines(self):
        self.post_shop()
        cash = ChartOfAccount.objects.get(code='1001')
        res = self.client.get('/api/financial/reports/general-ledger/', {'account': str(cash.pk)})
        self.assertEqual(res.status_code, 200, res.data)
        rows = res.data['lines']
        self.assertEqual((rows[0]['voucher_type'], rows[0]['source_event'], D(rows[0]['debit'])),
                         ('OB', 'opening_entry', D('20000')))
        self.assertEqual(D(res.data['closing_balance']), D('20000'))

    def test_income_account_and_wrong_types_are_refused(self):
        sales = ChartOfAccount.objects.get(code='4001')
        entry = self.create([{'category': 'OTHER', 'account': str(sales.pk), 'credit': '1000'},
                             {'category': 'CASH', 'sub_type': 'Cash in Hand', 'debit': '1000'}])
        self.assertFalse(entry['problems']['can_post'])
        self.assertIn('never revenue', str(entry['problems']['row_errors']))
        cash = ChartOfAccount.objects.get(code='1001')
        entry = self.create([{'category': 'BANK', 'account': str(cash.pk), 'debit': '1000'}, self.capital('1000')])
        self.assertIn('not a bank account', str(entry['problems']['row_errors']))
        entry = self.create([{'category': 'INVENTORY', 'debit': '1000'}, self.capital('1000')])
        self.assertIn('linked to an inventory item', str(entry['problems']['row_errors']))


class UnbalancedPostingTests(OpeningBase):
    def confirm_post(self, entry_id):
        with self.captureOnCommitCallbacks(execute=True):
            return self.client.post(f'{API}/{entry_id}/post/', {'confirm_unbalanced': True}, format='json')

    def test_debit_greater_than_credit_posts_after_confirmation_unchanged(self):
        entry = self.create(self.shop_lines()[:-1] + [self.capital('280000')])   # Dr 3,00,000 / Cr 2,80,000
        self.assertEqual(entry['problems']['balance_status'], 'UNBALANCED')
        self.assertEqual(D(entry['problems']['difference']), D('20000'))
        res = self.confirm_post(entry['id'])
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual((res.data['status'], res.data['balance_status']), ('POSTED', 'UNBALANCED'))
        self.assertEqual((D(res.data['total_debit']), D(res.data['total_credit'])), (D('300000'), D('280000')))
        conf = res.data['unbalanced_confirmation']
        self.assertEqual((conf['confirmed_by'], D(conf['difference'])), (self.user.username, D('20000')))
        je = JournalEntry.objects.get(source_event='opening_entry', reference_id=entry['id'])
        # Booked exactly as entered: no capital / suspense balancing line.
        self.assertEqual(lines_of(je), {
            '1003': D('150000'), '1500': D('50000'), '1240': D('30000'), '5150': D('20000'),
            '1001': D('20000'), '100201': D('30000'), '3010': D('-280000')})
        self.assertFalse(je.lines.filter(account__name__icontains='suspense').exists())
        self.frames.refresh_from_db()
        self.assertEqual(self.frames.stock, 100)
        # Audit history records the confirmation and who gave it.
        hist = self.client.get(f'{API}/{entry["id"]}/history/').data['results']
        actions = [h['action'] for h in hist]
        self.assertIn('OPENING_ENTRY_UNBALANCED_CONFIRMED', actions)
        confirmed = next(h for h in hist if h['action'] == 'OPENING_ENTRY_UNBALANCED_CONFIRMED')
        self.assertEqual(confirmed['actor'], self.user.username)
        self.assertIn('20,000.00', confirmed['summary'])
        # Reports say it plainly — never "balanced".
        tb = reports.trial_balance()
        self.assertFalse(tb['balanced'])
        self.assertEqual(D(tb['difference']), D('20000'))
        self.assertEqual(D(tb['opening_difference']), D('20000'))
        self.assertIn(entry['number'], tb['warnings'][0])
        self.assertFalse(reports.balance_sheet()['balanced'])
        self.assertTrue(reports.balance_sheet()['warnings'])
        otb = self.client.get(f'{API}/trial-balance/').data
        self.assertEqual(otb['balance_status'], 'UNBALANCED')
        self.assertEqual(otb['unbalanced_entries'][0]['entry_number'], entry['number'])
        summary = self.client.get(f'{API}/summary/').data
        self.assertFalse(summary['balanced'])
        self.assertEqual(D(summary['unbalanced']['net_difference']), D('20000'))
        listing = self.client.get(f'{API}/').data['results']
        self.assertEqual(listing[0]['balance_status'], 'UNBALANCED')
        cash = ChartOfAccount.objects.get(code='1001')
        gl = self.client.get('/api/financial/reports/general-ledger/', {'account': str(cash.pk)}).data
        self.assertTrue(gl['lines'][0]['unbalanced_opening'])
        st = self.client.get('/api/financial/statements/', {'type': 'trial_balance', 'date_from': str(TODAY),
                                                            'date_to': str(TODAY)})
        if st.status_code == 200:
            self.assertFalse(st.data['balanced'])
            self.assertTrue(st.data['warnings'])

    def test_credit_greater_than_debit_and_reversal_restores_balance(self):
        entry = self.create([{'category': 'CASH', 'sub_type': 'Cash in Hand', 'debit': '7000'}, self.capital('10000')])
        self.assertEqual(D(entry['problems']['difference']), D('-3000'))
        self.assertEqual(self.post(entry['id']).status_code, 409)     # cancelled → not posted
        res = self.confirm_post(entry['id'])
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(lines_of(JournalEntry.objects.get(reference_id=entry['id'], source_event='opening_entry')),
                         {'1001': D('7000'), '3010': D('-10000')})
        self.assertEqual(D(reports.trial_balance()['difference']), D('-3000'))
        self.assertEqual(self.reverse(entry['id']).status_code, 200)
        tb = reports.trial_balance()
        self.assertTrue(tb['balanced'])
        self.assertEqual(tb['warnings'], [])

    def test_balanced_entry_needs_no_confirmation(self):
        entry = self.create([{'category': 'CASH', 'sub_type': 'Cash in Hand', 'debit': '100'}, self.capital('100')])
        self.assertFalse(entry['problems']['needs_confirmation'])
        res = self.post(entry['id'])
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.data['balance_status'], 'BALANCED')
        self.assertIsNone(res.data['unbalanced_confirmation'])
        self.assertFalse(FinancialAuditLog.objects.filter(action='OPENING_ENTRY_UNBALANCED_CONFIRMED').exists())

    def test_other_vouchers_keep_strict_balance_rule(self):
        from apps.financial.services import AccountingError, create_journal
        cash, rent = ChartOfAccount.objects.get(code='1001'), ChartOfAccount.objects.get(code='5100')
        for code in ('JV', 'PV', 'RV', 'CV'):
            res = self.client.post('/api/financial/journals/', {
                'voucher_type_code': code, 'date': str(TODAY), 'narration': 'x', 'idempotency_key': f'k-{code}',
                'confirm_unbalanced': True, 'allow_unbalanced': True,
                'lines': [{'account': str(rent.pk), 'debit': '100'}, {'account': str(cash.pk), 'credit': '90'}],
            }, format='json')
            self.assertEqual(res.status_code, 400, (code, res.data))
        with self.assertRaises(AccountingError):   # the engine refuses it for any other source
            create_journal(lines=[{'account': rent, 'debit': '100'}, {'account': cash, 'credit': '90'}],
                           voucher_type_code='JV', source_module='financial', source_event='voucher',
                           allow_unbalanced=True)
        self.assertFalse(JournalEntry.objects.exists())


class PartyTests(OpeningBase):
    def party_entry(self):
        lines = [
            {'category': 'RECEIVABLE', 'party_kind': 'customer', 'party': str(self.asha.pk), 'bill_reference': 'OLD-101',
             'bill_date': str(TODAY), 'due_date': str(TODAY), 'bill_amount': '12000', 'paid_amount': '2000'},
            {'category': 'RECEIVABLE', 'party_kind': 'customer', 'party': str(self.ravi.pk), 'debit': '15000'},
            {'category': 'RECEIVABLE', 'party_kind': 'dealer', 'party': str(self.dealer.pk), 'bill_reference': 'W-9',
             'debit': '5000'},
            {'category': 'PAYABLE', 'party_kind': 'supplier', 'party': str(self.supplier.pk), 'bill_reference': 'ESS-55',
             'credit': '12000'},
            {'category': 'BANK', 'account': str(self.bank.pk), 'debit': '30000'},
            self.capital('48000'),
        ]
        entry = self.create(lines)
        self.assertTrue(entry['problems']['can_post'], entry['problems'])
        res = self.post(entry['id'])
        self.assertEqual(res.status_code, 200, res.data)
        return res.data

    def test_06_customer_receivables_reach_bills_outstanding_ledger_and_tb(self):
        self.party_entry()
        bills = self.client.get('/api/financial/settlements/due-bills/',
                                {'party_kind': 'customer', 'party': str(self.asha.pk)}).data['bills']
        self.assertEqual([(b['kind'], b['number'], D(b['due']), D(b['total']), D(b['paid'])) for b in bills],
                         [('opening_balance', 'OLD-101', D('10000'), D('12000'), D('2000'))])
        self.assertEqual(bills[0]['account_code'], '1004')
        out = self.client.get('/api/financial/reports/customer-outstanding/').data
        dues = {r['name']: D(r['due']) for r in out['rows']}
        self.assertEqual(dues['Customer A'], D('10000'))
        self.assertEqual(dues['Customer B'], D('15000'))
        self.assertEqual(dues['Vision Traders'], D('5000'))
        led = self.client.get('/api/financial/settlements/party-ledger/',
                              {'party_kind': 'customer', 'party': str(self.asha.pk)}).data
        self.assertEqual(D(led['closing_balance']), D('10000'))
        self.assertEqual(led['rows'][0]['type'], 'BILL')
        self.assertEqual(balance('1004'), D('25000'))
        self.dealer.refresh_from_db()
        self.assertEqual(self.dealer.outstanding_balance, D('5000'))

    def test_07_supplier_payables_reach_bills_and_ledger(self):
        self.party_entry()
        bills = open_bills('supplier', party_ids=[self.supplier.pk])[self.supplier.pk]
        self.assertEqual([(b['number'], b['due']) for b in bills], [('ESS-55', D('12000'))])
        ap = self.supplier.ledger_account.code
        self.assertEqual(bills[0]['account_code'], ap)
        self.assertEqual(balance(ap), D('12000'))
        out = self.client.get('/api/financial/reports/supplier-outstanding/').data
        self.assertEqual({r['name']: D(r['due']) for r in out['rows']}, {'Essilor India': D('12000')})
        self.supplier.refresh_from_db()
        self.assertEqual(self.supplier.outstanding_balance, D('12000'))

    def test_10_payment_voucher_pays_supplier_from_opening_bank_balance(self):
        self.party_entry()
        bill = open_bills('supplier', party_ids=[self.supplier.pk])[self.supplier.pk][0]
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post('/api/financial/settlements/payment/', {
                'party_kind': 'supplier', 'party': str(self.supplier.pk), 'date': str(TODAY), 'idempotency_key': 'pv-1',
                'allocations': [{'bill': bill['id'], 'amount': '7000'}],
                'payments': [{'method': 'Bank Transfer', 'amount': '7000', 'bank_account': str(self.bank.pk)}],
            }, format='json')
        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual(balance('100201'), D('23000'))            # 30,000 opening − 7,000 paid
        self.assertEqual(balance(self.supplier.ledger_account.code), D('5000'))
        self.assertEqual(open_bills('supplier', party_ids=[self.supplier.pk])[self.supplier.pk][0]['due'], D('5000'))
        # Reversal of an entry whose bill is settled is refused.
        entry = OpeningEntry.objects.get(status='POSTED')
        res = self.reverse(entry.pk)
        self.assertEqual(res.status_code, 400)
        self.assertIn('Reverse those vouchers first', res.data['error'])

    def test_11_receipt_voucher_reduces_customer_outstanding_and_reversal_reopens(self):
        self.party_entry()
        bill = open_bills('customer', party_ids=[self.asha.pk])[self.asha.pk][0]
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post('/api/financial/settlements/receipt/', {
                'party_kind': 'customer', 'party': str(self.asha.pk), 'date': str(TODAY), 'idempotency_key': 'rv-1',
                'allocations': [{'bill': bill['id'], 'amount': '4000'}],
                'payments': [{'method': 'Cash', 'amount': '4000'}],
            }, format='json')
        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual(len(res.data['journals']), 1)
        rv = JournalEntry.objects.get(entry_number=res.data['journals'][0])
        self.assertEqual(rv.voucher_type.code, 'RV')
        self.assertEqual(lines_of(rv), {'1001': D('4000'), '1004': D('-4000')})
        self.assertEqual(open_bills('customer', party_ids=[self.asha.pk])[self.asha.pk][0]['due'], D('6000'))
        out = self.client.get('/api/financial/reports/customer-outstanding/').data
        self.assertEqual({r['name']: D(r['due']) for r in out['rows']}['Customer A'], D('6000'))
        led = self.client.get('/api/financial/settlements/party-ledger/',
                              {'party_kind': 'customer', 'party': str(self.asha.pk)}).data
        self.assertEqual(D(led['closing_balance']), D('6000'))
        self.assertIn('RECEIPT', [r['type'] for r in led['rows']])
        detail = self.client.get('/api/financial/settlements/voucher/', {'number': res.data['number']})
        self.assertEqual(detail.status_code, 200, detail.data)
        self.assertEqual(D(detail.data['party_outstanding']), D('6000'))
        # Reversing the receipt journal re-opens the opening bill.
        with self.captureOnCommitCallbacks(execute=True):
            r = self.client.post(f'/api/financial/journals/{rv.pk}/reverse/', {'reason': 'wrong party'}, format='json')
        self.assertEqual(r.status_code, 200, r.data)
        self.assertEqual(open_bills('customer', party_ids=[self.asha.pk])[self.asha.pk][0]['due'], D('10000'))
        self.assertTrue(ledger_is_balanced())

    def test_dealer_receipt_settles_opening_bill(self):
        self.party_entry()
        bill = open_bills('dealer', party_ids=[self.dealer.pk])[self.dealer.pk][0]
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post('/api/financial/settlements/receipt/', {
                'party_kind': 'dealer', 'party': str(self.dealer.pk), 'date': str(TODAY), 'idempotency_key': 'rv-d',
                'allocations': [{'bill': bill['id'], 'amount': '5000'}],
                'payments': [{'method': 'Bank Transfer', 'amount': '5000', 'bank_account': str(self.bank.pk)}],
            }, format='json')
        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual(open_bills('dealer', party_ids=[self.dealer.pk]), {})
        self.dealer.refresh_from_db()
        self.assertEqual(self.dealer.outstanding_balance, D('0'))

    def test_customer_reference_already_invoiced_is_refused(self):
        Invoice.objects.create(invoice_number='INV-77', invoice_date=TODAY, customer=self.asha, customer_name='Customer A',
                               net_amount=D('900'), total_amount=D('900'))
        entry = self.create([
            {'category': 'RECEIVABLE', 'party_kind': 'customer', 'party': str(self.asha.pk), 'bill_reference': 'INV-77',
             'debit': '900'},
            self.capital('900'),
        ])
        self.assertIn('counting it twice', str(entry['problems']['row_errors']))


class AfterOpeningTests(OpeningBase):
    def test_12_13_14_15_purchases_sales_tb_profit_and_balance_sheet(self):
        self.post_shop()
        with self.captureOnCommitCallbacks(execute=True):
            pi = PurchaseInvoice.objects.create(invoice_number='PE-1', supplier=self.supplier, purchase_date=TODAY,
                                                purchase_type='CREDIT', payment_method='CREDIT', grand_total=D('10000'))
            inv = Invoice.objects.create(invoice_number='INV-1', invoice_date=TODAY, customer_name='Walk-in',
                                         total_amount=D('3000'), net_amount=D('3000'))
            InvoiceItem.objects.create(invoice=inv, product=self.frames, item_type='PRODUCT', quantity=2,
                                       unit_price=D('1500'), subtotal=D('3000'))
            inv.save()
        # TEST 12: the purchase adds to, and the sale's cost comes out of, the opening inventory.
        self.assertEqual(balance('1003'), D('150000') + D('10000') - D('2000'))
        self.assertEqual(balance(self.supplier.ledger_account.code), D('10000'))
        self.assertEqual(balance('1004'), D('3000'))
        # TEST 13: trial balance (whole books, and opening only).
        tb = self.tb()
        self.assertTrue(tb['balanced'])
        otb = self.client.get(f'{API}/trial-balance/').data
        self.assertTrue(otb['balanced'])
        self.assertEqual(D(otb['total_debit']), D('300000'))
        # TEST 14: gross profit = sales − COGS (opening stock is not an expense); net after the setup expense.
        pl = profit_and_loss_statement(TODAY, TODAY)['summary']
        self.assertEqual(D(pl['direct_income']), D('3000'))
        self.assertEqual(D(pl['direct_expenses']), D('2000'))
        self.assertEqual(D(pl['gross_profit']), D('1000'))
        self.assertEqual(D(pl['indirect_expenses']), D('20000'))
        self.assertEqual(D(pl['net_profit']), D('-19000'))
        # TEST 15: balance sheet balances, capital in equity.
        bs = reports.balance_sheet()
        self.assertTrue(bs['balanced'], bs)
        equity = {a['code']: D(a['amount']) for g in bs['equity'] for a in g['accounts']}
        self.assertEqual(equity['3010'], D('300000'))
        self.assertEqual(D(bs['retained_earnings']), D('-19000'))
        self.assertEqual(D(bs['total_assets']), D('300000') + D('10000') - D('19000'))
        statements_bs = self.client.get('/api/financial/statements/', {'type': 'balance_sheet', 'date_from': str(TODAY),
                                                                       'date_to': str(TODAY)})
        if statements_bs.status_code == 200:
            self.assertTrue(statements_bs.data['balanced'])

    def test_16_reversal_adjustment_and_history(self):
        posted = self.post_shop()
        # A posted entry is never edited.
        res = self.client.put(f'{API}/{posted["id"]}/', {'narration': 'x', 'lines': []}, format='json')
        self.assertEqual(res.status_code, 400)
        # Nor reversed from the generic journal screen (stock would be left behind).
        je = JournalEntry.objects.get(source_event='opening_entry', reference_id=posted['id'])
        res = self.client.post(f'/api/financial/journals/{je.pk}/reverse/', {'reason': 'x'}, format='json')
        self.assertEqual(res.status_code, 400)
        # Adjustment: 10 more frames found + a missing customer balance.
        adj = self.create([
            {'category': 'INVENTORY', 'product': str(self.frames.pk), 'quantity': 10, 'unit_cost': '1000'},
            {'category': 'RECEIVABLE', 'party_kind': 'customer', 'party': str(self.asha.pk), 'debit': '2000'},
            self.capital('12000', sub='Additional Capital'),
        ], kind='ADJUSTMENT', adjusts=posted['id'])
        self.assertTrue(adj['problems']['can_post'], adj['problems'])
        res = self.post(adj['id'])
        self.assertEqual(res.status_code, 200, res.data)
        self.frames.refresh_from_db()
        self.assertEqual(self.frames.stock, 110)
        # The original cannot be reversed while its adjustment stands.
        res = self.reverse(posted['id'])
        self.assertEqual(res.status_code, 400)
        self.assertIn('Adjustment', res.data['error'])
        self.assertEqual(self.reverse(adj['id']).status_code, 200)
        res = self.reverse(posted['id'], reason='Wrong opening date')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(res.data['status'], 'REVERSED')
        self.frames.refresh_from_db()
        self.lenses.refresh_from_db()
        self.assertEqual((self.frames.stock, self.lenses.stock), (0, 0))
        for code in ('1003', '1001', '3010', '1004'):
            self.assertEqual(balance(code), 0, code)
        je.refresh_from_db()
        self.assertEqual(je.status, 'REVERSED')
        actions = list(FinancialAuditLog.objects.filter(object_type='opening_entry', object_id=posted['id'])
                       .order_by('created_at').values_list('action', flat=True))
        self.assertEqual(actions, ['OPENING_ENTRY_CREATED', 'OPENING_ENTRY_POSTED', 'OPENING_ENTRY_REVERSED'])
        hist = self.client.get(f'{API}/{posted["id"]}/history/').data['results']
        self.assertEqual(hist[-1]['action'], 'OPENING_ENTRY_REVERSED')
        self.assertIn('Wrong opening date', hist[-1]['summary'])
        # After the reversal a fresh opening entry may be posted.
        again = self.create(self.shop_lines())
        self.assertTrue(again['problems']['can_post'], again['problems'])
        self.assertTrue(ledger_is_balanced())

    def test_draft_edit_and_delete(self):
        entry = self.create([{'category': 'CASH', 'sub_type': 'Cash in Hand', 'debit': '100'}])
        self.assertTrue(entry['problems']['needs_confirmation'])   # postable only after confirming it unbalanced
        res = self.client.put(f'{API}/{entry["id"]}/', {
            'lines': [{'category': 'CASH', 'sub_type': 'Cash in Hand', 'debit': '100'}, self.capital('100')]},
            format='json')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertTrue(res.data['problems']['can_post'])
        self.assertEqual(self.client.delete(f'{API}/{entry["id"]}/').status_code, 204)
        self.assertEqual(self.client.get(f'{API}/').data['results'], [])


class DuplicateTests(OpeningBase):
    def test_17_duplicate_opening_stock_is_prevented(self):
        posted = self.post_shop()
        # A second opening entry (same branch) is refused while the first stands.
        second = self.create([{'category': 'CASH', 'sub_type': 'Petty Cash', 'debit': '100'}, self.capital('100')])
        self.assertIn('already the posted opening entry', ' '.join(second['problems']['errors']))
        # An adjustment repeating the same product twice is refused.
        adj = self.create([
            {'category': 'INVENTORY', 'product': str(self.frames.pk), 'quantity': 1, 'unit_cost': '1000'},
            {'category': 'INVENTORY', 'product': str(self.frames.pk), 'quantity': 1, 'unit_cost': '1000'},
            self.capital('2000'),
        ], kind='ADJUSTMENT', adjusts=posted['id'])
        self.assertIn('Same product as row 1', str(adj['problems']['row_errors']))
        # A product loaded by Inventory → Opening Stock cannot be opened again.
        Product.objects.filter(pk=self.lenses.pk).update(stock_source='OPENING_STOCK')
        self.reverse(posted['id'])
        Product.objects.filter(pk=self.lenses.pk).update(stock=0)
        BranchStock.objects.filter(product=self.lenses).update(quantity=0)
        fresh = self.create(self.shop_lines())
        self.assertIn('Inventory → Opening Stock', str(fresh['problems']['row_errors']))
        self.assertEqual(self.post(fresh['id']).status_code, 400)
        self.assertEqual(StockLedger.objects.filter(product=self.frames, quantity__gt=0).aggregate(t=Sum('quantity'))['t'], 100)

    def test_existing_product_matched_by_opening_stock_cannot_be_opened_again(self):
        # Inventory → Opening Stock matched an EXISTING product (its stock_source stays ''): the
        # units it added are already valued by that entry's journal, so an opening entry refuses it.
        from apps.inventory.models import OpeningStockBatch, OpeningStockLine
        batch = OpeningStockBatch.objects.create(batch_number='OS-000009', method='MANUAL', status='POSTED')
        OpeningStockLine.objects.create(batch=batch, product=self.frames, created_product=False, quantity=5,
                                        unit_cost=D('1000'))
        self.assertEqual(Product.objects.get(pk=self.frames.pk).stock_source, '')
        entry = self.create(self.shop_lines())
        self.assertIn('Inventory → Opening Stock (OS-000009)', str(entry['problems']['row_errors']))
        self.assertEqual(self.post(entry['id']).status_code, 400)

    def test_legacy_opening_balance_and_opening_entry_never_both(self):
        from apps.financial.services import post_opening_balances
        ChartOfAccount.objects.filter(pk=self.bank.pk).update(opening_balance=D('1000'), opening_balance_date=TODAY)
        with self.captureOnCommitCallbacks(execute=True):
            post_opening_balances(account_ids=[self.bank.pk])
        entry = self.create([{'category': 'BANK', 'account': str(self.bank.pk), 'debit': '1000'}, self.capital('1000')])
        self.assertIn('already has an opening balance posted', str(entry['problems']['row_errors']))
        # And the other way round: an account in a posted opening entry refuses a typed opening.
        self.post_shop_cash_only()
        cash = ChartOfAccount.objects.get(code='1001')
        ChartOfAccount.objects.filter(pk=cash.pk).update(opening_balance=D('50'))
        with self.assertRaises(Exception):
            post_opening_balances(account_ids=[cash.pk])

    def post_shop_cash_only(self):
        entry = self.create([{'category': 'CASH', 'sub_type': 'Cash in Hand', 'debit': '700'}, self.capital('700')])
        self.assertEqual(self.post(entry['id']).status_code, 200)

    def test_value_existing_stock_books_value_without_adding_quantity(self):
        Product.objects.filter(pk=self.frames.pk).update(stock=40)  # e.g. an Excel import (no accounting)
        entry = self.create([
            {'category': 'INVENTORY', 'product': str(self.frames.pk), 'quantity': 40, 'unit_cost': '1000',
             'stock_mode': 'EXISTING'},
            self.capital('40000'),
        ])
        self.assertTrue(entry['problems']['can_post'], entry['problems'])
        self.post(entry['id'])
        self.frames.refresh_from_db()
        self.assertEqual(self.frames.stock, 40)
        self.assertEqual(balance('1003'), D('40000'))
        too_many = self.create([
            {'category': 'INVENTORY', 'product': str(self.lenses.pk), 'quantity': 5, 'unit_cost': '10',
             'stock_mode': 'EXISTING'}, self.capital('50')], kind='ADJUSTMENT', adjusts=entry['id'])
        self.assertIn('on hand to value', str(too_many['problems']['row_errors']))


class IsolationAndOfflineTests(OpeningBase):
    def test_18_tenant_isolation(self):
        from apps.common import tenancy
        from apps.common.models import Tenant
        self.post_shop()
        other = Tenant.objects.create(name='Other Shop', code='other-shop')
        with tenancy.use_tenant(other.pk):
            self.assertEqual(OpeningEntry.objects.count(), 0)
            self.assertEqual(oe.list_entries(), [])
            self.assertEqual(oe.opening_trial_balance()['rows'], [])
            self.assertEqual(open_bills('customer'), {})
        self.assertEqual(OpeningEntry.objects.count(), 1)

    def test_19_works_offline(self):
        """The whole flow is local: no network call anywhere (Windows edition with no internet)."""
        def refuse(*a, **k):
            raise OSError('network disabled for this test')
        with mock.patch.object(socket.socket, 'connect', refuse), \
                mock.patch.object(socket, 'create_connection', refuse):
            posted = self.post_shop()
            self.assertEqual(posted['status'], 'POSTED')
            self.assertTrue(self.client.get(f'{API}/summary/').data['balanced'])
            self.assertEqual(self.reverse(posted['id']).status_code, 200)

    def test_import_template_rows(self):
        from django.core.files.uploadedfile import SimpleUploadedFile
        csv = ('category,sub_type,account_code,party_type,party_code,bill_reference,bill_date,due_date,bill_amount,'
               'paid_amount,sku_or_barcode,quantity,unit_cost,batch_serial,stock_mode,accumulated_depreciation,debit,credit,memo\n'
               'Capital,Owner Capital,,,,,,,,,,,,,,,,5000,\n'
               'Customer,,,customer,P-1001,OLD-1,,,1000,,,,,,,,,,\n'
               'Stock,Frames,,,,,,,,,8901,2,1000,,,,,,\n'
               'Cash,Cash in Hand,1001,,,,,,,,,,,,,,2000,,\n'
               'Bogus,,,,,,,,,,,,,,,,,,\n')
        f = SimpleUploadedFile('opening.csv', csv.encode(), content_type='text/csv')
        res = self.client.post(f'{API}/import/', {'file': f}, format='multipart')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual([l['category'] for l in res.data['lines']], ['CAPITAL', 'RECEIVABLE', 'INVENTORY', 'CASH'])
        self.assertEqual(res.data['lines'][1]['party'], str(self.asha.pk))
        self.assertEqual(res.data['lines'][2]['product'], str(self.frames.pk))
        self.assertEqual(len(res.data['errors']), 1)
        entry = self.create(res.data['lines'])
        self.assertTrue(entry['problems']['can_post'], entry['problems'])
        xlsx = self.client.get(f'{API}/', {'export': 'xlsx'})
        self.assertEqual(xlsx.status_code, 200)
        self.assertTrue(xlsx.content[:2] == b'PK')

    def test_viewer_cannot_post(self):
        entry = self.create([{'category': 'CASH', 'sub_type': 'Cash in Hand', 'debit': '5'}, self.capital('5')])
        self.client.force_authenticate(make_user('MANAGER', username='mgr'))
        self.assertEqual(self.client.get(f'{API}/{entry["id"]}/').status_code, 200)
        self.assertEqual(self.post(entry['id']).status_code, 403)
