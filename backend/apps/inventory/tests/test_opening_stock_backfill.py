"""inventory 0008: Opening Stock batches saved before OpeningStockLine existed get their lines rebuilt
from the batch's own 'OPENING_STOCK' ledger rows. This is the upgrade path for an installation (Local
or Cloud) that used Opening Stock on an older build. Stock, ledger and products must not change; the
migration must be safe to re-run; reversing removes only the lines it wrote."""
import importlib
from decimal import Decimal

from django.apps import apps as global_apps
from django.contrib.auth import get_user_model
from rest_framework.test import APITestCase

from apps.company.models import BranchStock
from apps.financial.tests.helpers import make_warehouse
from apps.inventory.models import OpeningStockBatch, OpeningStockLine, StockLedger
from apps.products.models import Product

backfill = importlib.import_module('apps.inventory.migrations.0008_backfill_opening_stock_lines')
URL = '/api/inventory/opening-stock/'


class OpeningStockBackfillMigrationTests(APITestCase):
    def setUp(self):
        make_warehouse()
        admin = get_user_model().objects.create_user(username='boss', password='x', role='SUPER_ADMIN')
        self.client.force_authenticate(admin)

    def _state(self):
        return {
            'ledger': sorted(StockLedger.objects.values_list('product_id', 'quantity', 'source_type', 'reference_id')),
            'branch_stock': sorted(BranchStock.objects.values_list('product_id', 'quantity')),
            'products': sorted(Product.objects.values_list('id', 'stock', 'cost_price', 'retail_price', 'barcode')),
        }

    def test_old_batch_gets_lines_without_touching_stock_and_reverses_cleanly(self):
        rows = [{'name': 'Ray Frame', 'quantity': 4, 'cost_price': '500', 'sale_price': '1200', 'barcode': 'BF1001'},
                {'name': 'Blue Lens', 'quantity': 6, 'cost_price': '150', 'sale_price': '400', 'barcode': 'BF1002'}]
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post(URL + 'manual/', {'rows': rows}, format='json')
        self.assertIn(res.status_code, (200, 201), res.content)
        batch = OpeningStockBatch.objects.get()
        self.assertEqual(StockLedger.objects.filter(reference_id=batch.pk, source_type='OPENING_STOCK').count(), 2)

        # What a batch from before 0007 looks like: no line rows at all (a plain .delete() only
        # soft-deletes, and the migration rightly skips a batch that has any line row).
        qs = OpeningStockLine._base_manager.filter(batch=batch)
        qs._raw_delete(qs.db)
        self.assertFalse(OpeningStockLine._base_manager.filter(batch=batch).exists())
        before = self._state()

        backfill.forwards(global_apps, None)
        lines = list(OpeningStockLine.objects.filter(batch=batch).order_by('position'))
        self.assertEqual(len(lines), 2)
        by_name = {ln.data['name']: ln for ln in lines}
        self.assertEqual(by_name['Ray Frame'].quantity, 4)
        self.assertEqual(by_name['Blue Lens'].quantity, 6)
        self.assertEqual(by_name['Ray Frame'].unit_cost, Decimal('500'))
        self.assertEqual(by_name['Ray Frame'].data['barcode'], 'BF1001')
        self.assertTrue(all(ln.data.get(backfill.MARK) for ln in lines))
        self.assertEqual(self._state(), before, 'backfill must not change stock, ledger or products')

        backfill.forwards(global_apps, None)  # re-run (e.g. a retried upgrade): nothing doubles
        self.assertEqual(OpeningStockLine.objects.filter(batch=batch).count(), 2)

        backfill.backwards(global_apps, None)
        self.assertEqual(OpeningStockLine.objects.filter(batch=batch).count(), 0)
        self.assertEqual(self._state(), before)

    def test_batch_saved_with_lines_is_left_alone(self):
        with self.captureOnCommitCallbacks(execute=True):
            self.client.post(URL + 'manual/', {'rows': [{'name': 'Case', 'quantity': 3, 'cost_price': '20'}]},
                             format='json')
        own = list(OpeningStockLine.objects.values_list('id', 'quantity', 'data'))
        backfill.forwards(global_apps, None)
        backfill.backwards(global_apps, None)  # only removes rows the migration marked
        self.assertEqual(list(OpeningStockLine.objects.values_list('id', 'quantity', 'data')), own)
