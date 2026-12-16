"""Reports → Purchases & Inventory Hub: GET /api/purchase/invoices/report/ (every entry in range,
unpaged — the list endpoint's 20-row pages left the old reports short) and
GET /api/inventory/ledger/movement-report/ (stock received / sold / damaged from the ledger)."""
from django.contrib.auth import get_user_model
from rest_framework.test import APITestCase

from apps.financial.tests.helpers import TODAY, make_product, make_warehouse
from apps.inventory.models import StockAdjustment
from apps.purchasing.models import Supplier


class PurchaseReportTests(APITestCase):
    def setUp(self):
        self.wh = make_warehouse()
        self.supplier = Supplier.objects.create(name='Hoya', supplier_code='SUP-20')
        self.frame = make_product(name='Frame 1001', stock=0)
        owner = get_user_model().objects.create_user(username='owner', password='x', role='SUPER_ADMIN')
        self.client.force_authenticate(owner)

    def _entry(self, number, qty, **kw):
        body = {'invoice_number': number, 'supplier': str(self.supplier.pk), 'purchase_date': TODAY.isoformat(),
                'purchase_type': 'CASH', 'payment_method': 'CASH', 'status': 'CONFIRMED',
                'gross_amount': qty * 100, 'discount_amount': 50, 'grand_total': qty * 100 - 50,
                'paid_amount': qty * 100 - 50, 'balance_amount': 0,
                'items': [{'product': str(self.frame.pk), 'quantity': qty, 'free_quantity': 0, 'purchase_rate': 100,
                           'selling_price': 200, 'line_total': qty * 100}], **kw}
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post('/api/purchase/invoices/', body, format='json')
        self.assertEqual(res.status_code, 201, res.content)

    def test_report_is_unpaged_and_carries_supplier_items_paid_and_discount(self):
        for n in range(22):
            self._entry(f'PE-R-{n}', 2)
        res = self.client.get('/api/purchase/invoices/report/', {'date_from': TODAY.isoformat(),
                                                                   'date_to': TODAY.isoformat()})
        self.assertEqual(res.status_code, 200, res.content)
        rows = res.data['results']
        self.assertEqual(len(rows), 22)
        row = rows[0]
        self.assertEqual((row['supplier'], row['document_type'], row['payment_mode']), ('Hoya', 'Cash Purchase', 'Cash'))
        self.assertEqual((row['discount'], row['total'], row['paid'], row['qty']), ('50.00', '150.00', '150.00', '2'))
        self.assertEqual(row['lines'][0]['name'], 'Frame 1001')

    def test_movement_report_counts_received_and_damaged(self):
        self._entry('PE-M-1', 5)
        StockAdjustment.objects.create(product=self.frame, warehouse=self.wh, branch=self.wh.branch, quantity=1,
                                       adjustment_type='SUB', reason='Damaged in transit')
        res = self.client.get('/api/inventory/ledger/movement-report/', {'date_from': TODAY.isoformat(),
                                                                         'date_to': TODAY.isoformat()})
        self.assertEqual(res.status_code, 200, res.content)
        [item] = res.data['items']
        self.assertEqual((item['name'], item['received']), ('Frame 1001', 5))
        [damaged] = res.data['damaged']
        self.assertEqual((damaged['qty'], damaged['reason']), (1, 'Damaged in transit'))
        self.assertTrue(res.data['can_view_cost'])


class PurchaseReportSearchAndPaymentsTests(APITestCase):
    """Search by supplier / entry / product, payment status, and payments made later by bill-to-bill
    Payment Vouchers (which never touch paid_amount on the entry)."""

    setUp = PurchaseReportTests.setUp
    _entry = PurchaseReportTests._entry

    def _credit_entry(self, number='PE-C-1'):
        self._entry(number, 10, purchase_type='CREDIT', payment_method='CREDIT', paid_amount=0, discount_amount=0,
                    grand_total=1000, gross_amount=1000, balance_amount=1000, supplier_invoice_number='HOYA-77')
        from apps.purchasing.models import PurchaseInvoice
        return PurchaseInvoice.objects.get(supplier_invoice_number='HOYA-77')

    def report(self, **params):
        res = self.client.get('/api/purchase/invoices/report/', {'date_from': TODAY.isoformat(),
                                                                   'date_to': TODAY.isoformat(), **params})
        self.assertEqual(res.status_code, 200, res.content)
        return res.data['results']

    def test_voucher_payment_counts_as_paid_and_sets_status(self):
        from apps.financial.services import create_journal
        from apps.financial.tests.helpers import D, account
        pi = self._credit_entry()
        [row] = self.report()
        self.assertEqual((row['paid'], row['balance'], row['payment_status']), ('0.00', '1000.00', 'UNPAID'))
        self.assertEqual((row['supplier_code'], row['receipt_status']), ('SUP-20', 'Received'))
        create_journal(lines=[{'account': self.supplier.ledger_account, 'debit': D('400')},
                              {'account': account('1001'), 'credit': D('400')}],
                       date=TODAY, voucher_type_code='PV', source_module='financial', source_event='voucher',
                       metadata={'bill_allocations': [{'kind': 'purchase_invoice', 'id': str(pi.pk), 'amount': '400'}],
                                 'settlement_number': 'PV-TEST-1'})
        [row] = self.report()
        self.assertEqual((row['paid'], row['paid_by_vouchers'], row['balance'], row['payment_status']),
                         ('400.00', '400.00', '600.00', 'PARTIAL'))
        self.assertEqual(row['payment_refs'][0]['number'], 'PV-TEST-1')
        self.assertEqual(self.report(payment_status='UNPAID'), [])
        self.assertEqual(len(self.report(payment_status='PARTIAL')), 1)

    def test_search_by_supplier_entry_and_product(self):
        self._number = self._credit_entry().invoice_number
        self.assertEqual(len(self.report(supplier='SUP-20')), 1)
        self.assertEqual(len(self.report(supplier='hoy')), 1)
        self.assertEqual(self.report(supplier='zeiss'), [])
        self.assertEqual(len(self.report(entry='HOYA-77')), 1)
        self.assertEqual(len(self.report(entry=self._number)), 1)
        self.assertEqual(len(self.report(product='Frame 1001')), 1)
        self.assertEqual(self.report(product='no such item'), [])
        self.assertEqual(len(self.report(search='frame')), 1)

    def test_draft_entry_is_not_a_payable(self):
        self._entry('PE-D-1', 3, status='DRAFT', purchase_type='CREDIT', payment_method='CREDIT', paid_amount=0)
        [row] = self.report()
        self.assertEqual((row['balance'], row['payment_status'], row['receipt_status']),
                         ('0.00', 'DRAFT', 'Not received (draft)'))


class StockStatementTests(APITestCase):
    URL = '/api/inventory/ledger/stock-statement/'

    _entry = PurchaseReportTests._entry

    def setUp(self):
        PurchaseReportTests.setUp(self)
        from apps.inventory.stock_utils import adjust_branch_stock
        adjust_branch_stock(self.frame, self.wh.branch, 10, append=True, ledger={
            'transaction_type': 'IN', 'reference_number': 'OPEN-1', 'source_type': 'OPENING_STOCK',
            'unit_cost': 80, 'warehouse': self.wh, 'notes': 'Opening entry'})
        self._entry('PE-S-1', 5)
        from apps.purchasing.models import PurchaseInvoice
        self.pe = PurchaseInvoice.objects.get().invoice_number

    def get(self, **params):
        res = self.client.get(self.URL, params)
        self.assertEqual(res.status_code, 200, res.content)
        return res.data

    def test_opening_stock_is_the_starting_position_not_a_purchase(self):
        data = self.get()
        [row] = data['items']
        self.assertEqual((row['opening_total'], row['opening'], row['purchased'], row['received']), (10, 10, 5, 5))
        self.assertEqual((row['closing'], row['available'], row['unreconciled']), (15, 15, None))
        self.assertEqual((row['opening_unit_cost'], row['opening_value']), ('80.00', '800.00'))
        self.assertEqual((row['last_purchase_entry'], row['supplier'], row['sku']), (self.pe, 'Hoya', self.frame.sku))
        self.assertEqual(data['summary']['opening_value'], '800.00')
        # The movement report keeps opening apart from received too.
        res = self.client.get('/api/inventory/ledger/movement-report/', {'date_from': TODAY.isoformat(),
                                                                         'date_to': TODAY.isoformat()})
        [item] = res.data['items']
        self.assertEqual((item['opening'], item['received']), (10, 5))

    def test_warehouse_wise_and_search(self):
        rows = self.get(group_by='warehouse')['items']
        self.assertTrue(all(r['warehouse'] for r in rows))
        self.assertEqual(sum(r['closing'] for r in rows), 15)
        self.assertEqual(next(r for r in rows if r['warehouse'] == self.wh.name)['opening'], 10)
        self.assertEqual(len(self.get(entry=self.pe)['items']), 1)
        self.assertEqual(len(self.get(supplier='hoya')['items']), 1)
        self.assertEqual(self.get(supplier='zeiss')['items'], [])
        self.assertEqual(len(self.get(search='Frame 1001')['items']), 1)

    def test_period_brings_earlier_movements_forward(self):
        import datetime
        tomorrow = (TODAY + datetime.timedelta(days=1)).isoformat()
        [row] = self.get(date_from=tomorrow, date_to=tomorrow)['items']
        self.assertEqual((row['brought_forward'], row['opening'], row['purchased'], row['closing'], row['opening_total']),
                         (15, 0, 0, 15, 10))
