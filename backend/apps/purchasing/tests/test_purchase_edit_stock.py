"""Purchase Entry edit (PUT /api/purchase/invoices/<id>/) must move stock by the difference only.

Reported 2026-11-25 on the Windows local install: an entry of 1001×10 + 1002×10, edited to
1001×10 + 1002×20, left stock at 20 / 30 instead of 10 / 20.
"""
from unittest import mock

from rest_framework.test import APITestCase

from apps.company.models import Branch, BranchStock, Company, Warehouse
from apps.financial.tests.helpers import TODAY, make_product, make_warehouse
from apps.inventory.models import StockLedger
from apps.inventory.stock_utils import adjust_branch_stock
from apps.purchasing.models import PurchaseInvoice, PurchaseInvoiceItem, Supplier


class PurchaseEditStockTests(APITestCase):
    def setUp(self):
        self.wh = make_warehouse()
        self.branch = self.wh.branch
        self.supplier = Supplier.objects.create(name='Hoya', supplier_code='SUP-10')
        self.p1001 = make_product(name='1001', stock=0)
        self.p1002 = make_product(name='1002', stock=0)

    # ---- helpers ---------------------------------------------------------------------------

    def body(self, items, **kw):
        total = sum(i['line_total'] for i in items)
        return {'invoice_number': 'PE-EDIT-1', 'supplier': str(self.supplier.pk),
                'purchase_date': TODAY.isoformat(), 'purchase_type': 'CREDIT', 'payment_method': 'CREDIT',
                'status': 'CONFIRMED', 'grand_total': total, 'balance_amount': total, 'items': items, **kw}

    def line(self, product, qty, free=0, rate=100):
        return {'product': str(product.pk), 'quantity': qty, 'free_quantity': free, 'purchase_rate': rate,
                'selling_price': 200, 'line_total': qty * rate}

    def create(self, items, **kw):
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post('/api/purchase/invoices/', self.body(items, **kw), format='json')
        self.assertEqual(res.status_code, 201, res.content)
        return res.data['id']

    def update(self, inv_id, items, expect=200, **kw):
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.put(f'/api/purchase/invoices/{inv_id}/', self.body(items, **kw), format='json')
        self.assertEqual(res.status_code, expect, res.content)
        return res

    def stock(self, *products):
        out = []
        for p in products:
            p.refresh_from_db()
            out.append(p.stock)
        return tuple(out)

    def assert_ledger_matches(self, inv_id, expected):
        """Live ledger rows for this entry net to exactly what the entry now says, per product,
        and BranchStock agrees with Product.stock."""
        net = {}
        for pid, qty in StockLedger.objects.filter(reference_id=inv_id).values_list('product_id', 'quantity'):
            net[pid] = net.get(pid, 0) + qty
        net = {k: v for k, v in net.items() if v}
        self.assertEqual(net, {p.pk: q for p, q in expected.items() if q})
        for p in expected:
            p.refresh_from_db()
            self.assertEqual(sum(BranchStock.objects.filter(product=p).values_list('quantity', flat=True)), p.stock)

    # ---- the reported case -----------------------------------------------------------------

    def test_critical_regression_only_changed_line_moves(self):
        inv = self.create([self.line(self.p1001, 10), self.line(self.p1002, 10)])
        self.assertEqual(self.stock(self.p1001, self.p1002), (10, 10))
        self.update(inv, [self.line(self.p1001, 10), self.line(self.p1002, 20)])
        self.assertEqual(self.stock(self.p1001, self.p1002), (10, 20))
        self.assert_ledger_matches(inv, {self.p1001: 10, self.p1002: 20})

    def test_install_without_warehouse_still_reverses(self):
        """No Warehouse row: the stock helper can't write StockLedger rows (warehouse is NOT
        NULL), so 'reverse what the ledger says' found nothing and the edit re-added everything."""
        Warehouse.objects.all().hard_delete()
        inv = self.create([self.line(self.p1001, 10), self.line(self.p1002, 10)])
        self.assertEqual(self.stock(self.p1001, self.p1002), (10, 10))
        self.update(inv, [self.line(self.p1001, 10), self.line(self.p1002, 20)])
        self.assertEqual(self.stock(self.p1001, self.p1002), (10, 20))
        self.update(inv, [self.line(self.p1001, 10), self.line(self.p1002, 20)])
        self.assertEqual(self.stock(self.p1001, self.p1002), (10, 20))

    # ---- the matrix ------------------------------------------------------------------------

    def test_edit_without_changes(self):
        inv = self.create([self.line(self.p1001, 10), self.line(self.p1002, 10)])
        before = StockLedger.objects.filter(reference_id=inv).count()
        self.update(inv, [self.line(self.p1001, 10), self.line(self.p1002, 10)])
        self.assertEqual(self.stock(self.p1001, self.p1002), (10, 10))
        # Nothing moved, so nothing new in the stock history.
        self.assertEqual(StockLedger.objects.filter(reference_id=inv).count(), before)
        self.assert_ledger_matches(inv, {self.p1001: 10, self.p1002: 10})

    def test_increase_one(self):
        inv = self.create([self.line(self.p1001, 10), self.line(self.p1002, 10)])
        self.update(inv, [self.line(self.p1001, 15), self.line(self.p1002, 10)])
        self.assertEqual(self.stock(self.p1001, self.p1002), (15, 10))
        self.assert_ledger_matches(inv, {self.p1001: 15, self.p1002: 10})

    def test_decrease_one(self):
        inv = self.create([self.line(self.p1001, 10), self.line(self.p1002, 10)])
        self.update(inv, [self.line(self.p1001, 4), self.line(self.p1002, 10)])
        self.assertEqual(self.stock(self.p1001, self.p1002), (4, 10))
        self.assert_ledger_matches(inv, {self.p1001: 4, self.p1002: 10})

    def test_change_several(self):
        inv = self.create([self.line(self.p1001, 10), self.line(self.p1002, 10)])
        self.update(inv, [self.line(self.p1001, 3), self.line(self.p1002, 25, free=2)])
        self.assertEqual(self.stock(self.p1001, self.p1002), (3, 27))
        self.assert_ledger_matches(inv, {self.p1001: 3, self.p1002: 27})

    def test_reordered_lines_match_by_product_not_position(self):
        inv = self.create([self.line(self.p1001, 10), self.line(self.p1002, 10)])
        self.update(inv, [self.line(self.p1002, 20), self.line(self.p1001, 10)])
        self.assertEqual(self.stock(self.p1001, self.p1002), (10, 20))

    def test_add_new_product(self):
        p1003 = make_product(name='1003', stock=0)
        inv = self.create([self.line(self.p1001, 10), self.line(self.p1002, 10)])
        self.update(inv, [self.line(self.p1001, 10), self.line(self.p1002, 10), self.line(p1003, 7)])
        self.assertEqual(self.stock(self.p1001, self.p1002, p1003), (10, 10, 7))
        self.assert_ledger_matches(inv, {self.p1001: 10, self.p1002: 10, p1003: 7})

    def test_remove_product(self):
        inv = self.create([self.line(self.p1001, 10), self.line(self.p1002, 10)])
        self.update(inv, [self.line(self.p1001, 10)])
        self.assertEqual(self.stock(self.p1001, self.p1002), (10, 0))
        self.assert_ledger_matches(inv, {self.p1001: 10, self.p1002: 0})

    def test_remove_then_add_back(self):
        inv = self.create([self.line(self.p1001, 10), self.line(self.p1002, 10)])
        self.update(inv, [self.line(self.p1001, 10)])
        self.update(inv, [self.line(self.p1001, 10), self.line(self.p1002, 6)])
        self.assertEqual(self.stock(self.p1001, self.p1002), (10, 6))
        self.assert_ledger_matches(inv, {self.p1001: 10, self.p1002: 6})

    def test_supplier_and_invoice_number_change(self):
        other = Supplier.objects.create(name='Essilor', supplier_code='SUP-11')
        inv = self.create([self.line(self.p1001, 10), self.line(self.p1002, 10)])
        self.update(inv, [self.line(self.p1001, 10), self.line(self.p1002, 10)],
                    supplier=str(other.pk), invoice_number='PE-EDIT-RENAMED', supplier_invoice_number='S-99')
        self.assertEqual(self.stock(self.p1001, self.p1002), (10, 10))
        self.assertEqual(PurchaseInvoice.objects.get(pk=inv).supplier_id, other.pk)
        self.assert_ledger_matches(inv, {self.p1001: 10, self.p1002: 10})

    def test_same_update_twice(self):
        inv = self.create([self.line(self.p1001, 10), self.line(self.p1002, 10)])
        items = [self.line(self.p1001, 10), self.line(self.p1002, 20)]
        self.update(inv, items)
        self.update(inv, items)
        self.assertEqual(self.stock(self.p1001, self.p1002), (10, 20))
        self.assert_ledger_matches(inv, {self.p1001: 10, self.p1002: 20})

    def test_failed_update_rolls_back(self):
        inv = self.create([self.line(self.p1001, 10), self.line(self.p1002, 10)])
        ledger_before = list(StockLedger.all_objects.filter(reference_id=inv)
                             .order_by('created_at').values_list('pk', 'quantity', 'is_deleted'))
        items_before = list(PurchaseInvoiceItem.objects.filter(purchase_invoice_id=inv)
                            .values_list('product_id', 'quantity'))
        with mock.patch('apps.purchasing.views.PurchaseInvoiceViewSet._reload_for_response',
                        side_effect=RuntimeError('boom')):
            self.client.raise_request_exception = False
            res = self.client.put(f'/api/purchase/invoices/{inv}/',
                                  self.body([self.line(self.p1001, 10), self.line(self.p1002, 20)]), format='json')
            self.client.raise_request_exception = True
        self.assertEqual(res.status_code, 500)
        self.assertEqual(self.stock(self.p1001, self.p1002), (10, 10))
        self.assertEqual(list(StockLedger.all_objects.filter(reference_id=inv).order_by('created_at')
                              .values_list('pk', 'quantity', 'is_deleted')), ledger_before)
        self.assertEqual(sorted(PurchaseInvoiceItem.objects.filter(purchase_invoice_id=inv)
                                .values_list('product_id', 'quantity')), sorted(items_before))

    def test_other_movements_are_preserved(self):
        # 5 on the shelf beforehand, a sale of 3 and an adjustment of +2 after the purchase.
        adjust_branch_stock(self.p1001, self.branch, 5, ledger={'transaction_type': 'ADJ_ADD'})
        inv = self.create([self.line(self.p1001, 10), self.line(self.p1002, 10)])
        adjust_branch_stock(self.p1001, self.branch, -3, ledger={'transaction_type': 'OUT'})
        adjust_branch_stock(self.p1002, self.branch, 2, ledger={'transaction_type': 'ADJ_ADD'})
        self.assertEqual(self.stock(self.p1001, self.p1002), (12, 12))
        self.update(inv, [self.line(self.p1001, 10), self.line(self.p1002, 20)])
        self.assertEqual(self.stock(self.p1001, self.p1002), (12, 22))
        self.assert_ledger_matches(inv, {self.p1001: 10, self.p1002: 20})

    def test_history_is_kept(self):
        """Edits add correcting rows; the original receipt row stays visible in the history."""
        inv = self.create([self.line(self.p1001, 10), self.line(self.p1002, 10)])
        first = set(StockLedger.objects.filter(reference_id=inv).values_list('pk', flat=True))
        self.update(inv, [self.line(self.p1001, 10), self.line(self.p1002, 20)])
        alive = set(StockLedger.objects.filter(reference_id=inv).values_list('pk', flat=True))
        self.assertTrue(first <= alive, 'original receipt rows must not be deleted')
        extra = StockLedger.objects.filter(reference_id=inv).exclude(pk__in=first)
        self.assertEqual(list(extra.values_list('product_id', 'quantity')), [(self.p1002.pk, 10)])

    def test_draft_to_confirmed_and_cancel(self):
        inv = self.create([self.line(self.p1001, 10)], status='DRAFT')
        self.assertEqual(self.stock(self.p1001), (0,))
        self.update(inv, [self.line(self.p1001, 10)])
        self.assertEqual(self.stock(self.p1001), (10,))
        self.update(inv, [self.line(self.p1001, 10)], status='CANCELLED')
        self.assertEqual(self.stock(self.p1001), (0,))
        self.assert_ledger_matches(inv, {self.p1001: 0})

    def test_legacy_soft_deleted_history_is_not_counted(self):
        """Entries edited by the old code have soft-deleted ledger rows; only live rows count."""
        inv = self.create([self.line(self.p1001, 10)])
        StockLedger.objects.filter(reference_id=inv).update(is_deleted=True)
        StockLedger.objects.create(product=self.p1001, warehouse=self.wh, branch=self.branch, quantity=10,
                                   transaction_type='IN', reference_id=inv)
        self.update(inv, [self.line(self.p1001, 12)])
        self.assertEqual(self.stock(self.p1001), (12,))
        self.assert_ledger_matches(inv, {self.p1001: 12})

    def test_branch_change_moves_stock_between_branches(self):
        company = Company.objects.first()
        b2 = Branch.objects.create(company=company, name='Second', code='B2')
        Warehouse.objects.create(branch=b2, name='WH2', code='WH2')
        inv = self.create([self.line(self.p1001, 10)], branch=str(self.branch.pk))
        self.update(inv, [self.line(self.p1001, 10)], branch=str(b2.pk))
        self.assertEqual(BranchStock.objects.get(product=self.p1001, branch=self.branch).quantity, 0)
        self.assertEqual(BranchStock.objects.get(product=self.p1001, branch=b2).quantity, 10)
        self.assertEqual(self.stock(self.p1001), (10,))
