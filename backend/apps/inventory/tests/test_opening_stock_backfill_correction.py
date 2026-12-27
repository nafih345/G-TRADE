"""inventory 0008 / 0009: opening stock lines rebuilt from the stock ledger. A batch is rebuilt only
when the ledger reconciles with what was posted, at the ledger's cost; everything else is left alone,
reported, and locked against editing. Also covers installations where the first version of 0008 ran."""
import importlib
from decimal import Decimal as D

from django.apps import apps as global_apps
from django.contrib.auth import get_user_model
from django.db.models import OuterRef, Subquery
from django.utils import timezone
from rest_framework.test import APITestCase

from apps.common.models import Tenant
from apps.common.tenancy import default_tenant_id, unscoped, use_tenant
from apps.company.models import Branch, BranchStock, Company, Warehouse
from apps.financial.models import JournalEntry, LedgerEntry
from apps.inventory.models import OpeningStockBatch, OpeningStockLine, StockLedger
from apps.inventory.stock_utils import adjust_branch_stock_many
from apps.products.models import Product

m8 = importlib.import_module('apps.inventory.migrations.0008_backfill_opening_stock_lines')
m9 = importlib.import_module('apps.inventory.migrations.0009_correct_backfilled_opening_stock_lines')
URL = '/api/inventory/opening-stock/'
Batches, Lines, Ledger, Products = (
    m._base_manager for m in (OpeningStockBatch, OpeningStockLine, StockLedger, Product))


def make_shop(tenant_id, code):
    today = timezone.localdate()
    with use_tenant(tenant_id):
        company = Company.objects.create(name=f'Shop {code}', fiscal_year_start=today, fiscal_year_end=today)
        branch = Branch.objects.create(company=company, name=f'Main {code}', code=f'B{code}', is_default=True)
        return Warehouse.objects.create(branch=branch, name=f'WH {code}', code=f'W{code}')


def old_batch(warehouse, number, items):
    """A batch exactly as the releases before 0007 saved it: products, one IN ledger row each with the
    entered cost, the posted totals, no lines, no warehouse / entry date. items: (name, qty, cost, mrp)."""
    with use_tenant(warehouse.tenant_id):
        batch = OpeningStockBatch.objects.create(
            batch_number=number, method='MANUAL', branch=warehouse.branch, product_count=len(items),
            total_quantity=sum(i[1] for i in items), total_value=sum(i[1] * D(i[2]) for i in items))
        products = [Product.objects.create(
            name=n, sku=f'{number}-{pos}-{warehouse.code}', barcode=f'{number}{pos}{warehouse.code}',
            cost_price=D(cost), retail_price=D(mrp), opening_stock=qty, stock=0, stock_source='OPENING_STOCK',
            extra_data={'mrp': float(mrp)}) for pos, (n, qty, cost, mrp) in enumerate(items)]
        adjust_branch_stock_many({p: p.opening_stock for p in products}, warehouse.branch, ledger={
            'warehouse': warehouse, 'transaction_type': 'IN', 'reference_id': batch.id,
            'reference_number': number, 'source_type': 'OPENING_STOCK'})
        StockLedger.objects.filter(reference_id=batch.id).update(unit_cost=Subquery(
            Product.objects.filter(pk=OuterRef('product_id')).values('cost_price')[:1]))
    return batch, products


def first_version_of_0008(batch):
    """What the original 0008 wrote: the product's cost of that day, no checks, marker True."""
    rows = list(Ledger.filter(reference_id=batch.pk, source_type='OPENING_STOCK', is_deleted=False)
                .order_by('created_at', 'id'))
    qty = {}
    for r in rows:
        qty[r.product_id] = qty.get(r.product_id, 0) + r.quantity
    Lines.bulk_create([OpeningStockLine(
        tenant_id=batch.tenant_id, batch_id=batch.pk, product_id=p.pk, position=i, row_number=i, quantity=qty[p.pk],
        unit_cost=p.cost_price, sale_price=p.retail_price, mrp=D(str(p.extra_data['mrp'])),
        data={'name': p.name, 'barcode': p.barcode, 'sku': p.sku, 'quantity': str(qty[p.pk]),
              'cost_price': str(p.cost_price), 'sale_price': str(p.retail_price), 'mrp': '', '_backfilled': True})
        for i, p in enumerate((Products.get(pk=pid) for pid in qty), start=1)])
    Batches.filter(pk=batch.pk).update(warehouse_id=rows[0].warehouse_id, entry_date=m8.posting_date(batch))


def snapshot():
    """Everything the migrations must never change."""
    return {
        'ledger': sorted(map(str, Ledger.values_list())), 'products': sorted(map(str, Products.values_list())),
        'branch stock': sorted(map(str, BranchStock._base_manager.values_list())),
        'journals': sorted(map(str, JournalEntry._base_manager.values_list())),
        'journal lines': sorted(map(str, LedgerEntry._base_manager.values_list())),
        'batch totals': sorted(map(str, Batches.values_list(
            'id', 'product_count', 'total_quantity', 'total_value', 'status', 'revision', 'updated_at'))),
    }


def lines_state():
    return sorted(str(v) for v in Lines.values_list('batch_id', 'product_id', 'tenant_id', 'quantity', 'unit_cost', 'mrp'))


def header(batch):
    return Batches.values_list('warehouse_id', 'entry_date').get(pk=batch.pk)


class Base(APITestCase):
    def setUp(self):
        self.t1 = default_tenant_id()
        self.wh = make_shop(self.t1, 'A')
        self.admin = get_user_model().objects.create_user(username='boss', password='x', role='SUPER_ADMIN')
        self.client.force_authenticate(self.admin)

    def old(self, number='OS-000001', items=(('Ray', 4, '500', '1200'), ('Blue', 6, '150', '400')), wh=None):
        with self.captureOnCommitCallbacks(execute=True):
            return old_batch(wh or self.wh, number, list(items))

    def forward(self):
        before = snapshot()
        m8.forwards(global_apps, None)
        m9.forwards(global_apps, None)
        self.assertEqual(snapshot(), before, 'the migrations must not change stock, products or journals')

    def back(self):
        before = snapshot()
        m9.backwards(global_apps, None)
        m8.backwards(global_apps, None)
        self.assertEqual(snapshot(), before)

    def edit(self, batch, change=None):
        entry = self.client.get(f'{URL}{batch.pk}/').data
        rows = [dict(r) for r in entry['rows']] or [{'name': 'New', 'quantity': 1, 'cost_price': '1'}]
        if change:
            change(rows)
        with self.captureOnCommitCallbacks(execute=True):
            return self.client.put(f'{URL}{batch.pk}/', {'rows': rows, 'revision': entry['revision'], 'header': {
                'entry_date': entry['entry_date'], 'remarks': 'checked'}}, format='json')

    def set_ray(self, **values):
        return lambda rows: next(r for r in rows if r['name'] == 'Ray').update(values)

    def journal_total(self, batch):
        return [j.total_amount for j in JournalEntry.objects.filter(
            source_event='opening_stock', reference_id=batch.pk, status='POSTED', is_reversal=False)]

    def assertLocked(self, batch, why):
        Lines_before, before = lines_state(), snapshot()
        res = self.edit(batch)
        self.assertEqual((res.status_code, res.data.get('code')), (409, 'review_required'), (why, res.data))
        self.assertIn('locked for review', res.data['detail'])
        self.assertEqual((lines_state(), snapshot()), (Lines_before, before))
        listed = {b['id']: b['review_required'] for b in self.client.get(URL).data}
        self.assertTrue(listed[str(batch.pk)])
        self.assertTrue(self.client.get(f'{URL}{batch.pk}/').data['review_required'])

    def assertSkipped(self, batch, why):
        with self.assertLogs(m8.logger, 'WARNING') as log:
            self.forward()
        self.assertTrue(any(str(batch.pk) in line and why in line for line in log.output), log.output)
        self.assertFalse(Lines.filter(batch_id=batch.pk).exists())
        self.assertEqual(header(batch), (None, None))


class BackfillTests(Base):
    def test_ledger_cost_is_used_and_an_edit_keeps_the_journal_right(self):
        batch, (ray, blue) = self.old()
        self.assertEqual(self.journal_total(batch), [D('2900.00')])
        Products.filter(pk=ray.pk).update(cost_price=D('620'))  # what a later purchase does
        self.forward()
        costs = {l.product_id: (l.quantity, l.unit_cost) for l in Lines.filter(batch_id=batch.pk)}
        self.assertEqual(costs, {ray.pk: (4, D('500.00')), blue.pk: (6, D('150.00'))})
        self.assertEqual(header(batch), (self.wh.pk, timezone.localtime(batch.created_at).date()))
        detail = self.client.get(f'{URL}{batch.pk}/').data
        self.assertEqual(detail['review_required'], '')
        self.assertFalse([k for r in detail['rows'] for k in r if k.startswith('_')])
        res = self.edit(batch)  # remarks only
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(self.journal_total(batch), [D('2900.00')])

    def test_rollback_restores_the_header_and_reapplying_writes_the_same_lines_once(self):
        empty, _ = self.old('OS-000001')
        dated, _ = self.old('OS-000002')
        kept_date = timezone.localdate().replace(day=1)
        Batches.filter(pk=dated.pk).update(warehouse_id=self.wh.pk, entry_date=kept_date)
        self.forward()
        first = lines_state()
        self.assertEqual(len(first), 4)
        self.forward()
        self.assertEqual(lines_state(), first)
        self.back()
        self.assertEqual(lines_state(), [])
        self.assertEqual(header(empty), (None, None))
        self.assertEqual(header(dated), (self.wh.pk, kept_date))
        self.forward()
        self.assertEqual(lines_state(), first)

    def test_rollback_keeps_an_entry_edited_since(self):
        batch, _ = self.old()
        self.forward()
        self.assertEqual(self.edit(batch, self.set_ray(quantity=5)).status_code, 200)
        state, head = lines_state(), header(batch)
        for step in (self.back, self.forward):
            step()
            self.assertEqual((lines_state(), header(batch)), (state, head))
        self.assertEqual(self.edit(batch).status_code, 200)

    def test_two_clients_are_backfilled_separately(self):
        other = Tenant.objects.create(name='Other', code='other')
        mine, _ = self.old()
        theirs, _ = self.old(wh=make_shop(other.pk, 'B'))
        self.forward()
        for batch, tenant in ((mine, self.t1), (theirs, other.pk)):
            rows = Lines.filter(batch_id=batch.pk).values_list('tenant_id', 'product__tenant_id')
            self.assertEqual(list(rows), [(tenant, tenant)] * 2)

    def test_anything_crossing_clients_is_refused(self):
        other = Tenant.objects.create(name='Other', code='other')
        wh2 = make_shop(other.pk, 'B')
        cases = (
            ('ledger rows belong', lambda b, ps: Ledger.filter(product=ps[0]).update(tenant_id=other.pk)),
            ('products belong', lambda b, ps: Products.filter(pk=ps[0].pk).update(tenant_id=other.pk)),
            ('warehouses belong', lambda b, ps: Ledger.filter(reference_id=b.pk).update(warehouse_id=wh2.pk)),
        )
        for n, (why, damage) in enumerate(cases, start=1):
            with self.subTest(why):
                batch, products = self.old(f'OS-00000{n}')
                with unscoped():
                    damage(batch, products)
                self.assertSkipped(batch, why)
                self.assertLocked(batch, why)

    def test_incomplete_history_is_refused(self):
        wh2 = Warehouse.objects.create(branch=self.wh.branch, name='Back', code='WA2')

        def row(b, p, **kw):
            values = dict(tenant_id=b.tenant_id, product=p, warehouse=self.wh, quantity=1, transaction_type='IN',
                          reference_id=b.pk, source_type='OPENING_STOCK', unit_cost=p.cost_price)
            Ledger.create(**{**values, **kw})
        cases = (
            ('no opening stock rows', lambda b, ps: Ledger.filter(reference_id=b.pk).delete()),
            ('1 products in the ledger, 2 posted', lambda b, ps: ps[0].hard_delete()),
            ('4 units in the ledger, 10 posted',
             lambda b, ps: Ledger.filter(product=ps[1]).update(is_deleted=True)),
            ('several warehouses', lambda b, ps: Ledger.filter(product=ps[1]).update(warehouse=wh2)),
            ('a different warehouse', lambda b, ps: Batches.filter(pk=b.pk).update(warehouse=wh2)),
            ('9 units in the ledger', lambda b, ps: row(b, ps[0], quantity=-1, transaction_type='ADJ_SUB')),
            ('zero or negative', lambda b, ps: row(b, ps[0], quantity=-4, transaction_type='ADJ_SUB')),
            ('more than one unit cost', lambda b, ps: row(b, ps[0], unit_cost=D('9'))),
            ('not the value posted', lambda b, ps: Ledger.filter(product=ps[0]).update(unit_cost=D('501'))),
        )
        for n, (why, damage) in enumerate(cases, start=1):
            with self.subTest(why):
                batch, products = self.old(f'OS-00001{n}')
                damage(batch, products)
                with self.assertLogs(m8.logger, 'WARNING') as log:
                    self.forward()
                self.assertTrue(any(str(batch.pk) in l and why in l for l in log.output), log.output)
                self.assertFalse(Lines.filter(batch_id=batch.pk).exists())
                self.assertIsNone(header(batch)[1])
                self.assertLocked(batch, why)

    def test_a_reversal_that_reconciles_is_netted(self):
        batch, (ray, _) = self.old()
        Ledger.create(tenant_id=batch.tenant_id, product=ray, warehouse=self.wh, quantity=-1, unit_cost=D('500'),
                      transaction_type='ADJ_SUB', reference_id=batch.pk, source_type='OPENING_STOCK')
        Batches.filter(pk=batch.pk).update(total_quantity=9, total_value=D('2400'))
        self.forward()
        self.assertEqual(Lines.get(product=ray).quantity, 3)

    def test_product_cost_stands_in_only_when_the_posted_value_proves_it(self):
        proven, (ray, _) = self.old('OS-000001')
        wrong, (ray2, _) = self.old('OS-000002')
        Ledger.filter(product__in=[ray, ray2]).update(unit_cost=None)
        Products.filter(pk=ray2.pk).update(cost_price=D('620'))
        with self.assertLogs(m8.logger, 'WARNING'):
            self.forward()
        line = Lines.get(product=ray)
        self.assertEqual((line.unit_cost, line.data['_backfilled']['cost_source']), (D('500.00'), 'product_cost_price'))
        self.assertFalse(Lines.filter(batch_id=wrong.pk).exists())

    def test_unusable_mrp_is_left_blank(self):
        items = [(f'P{i}', 1, '10', '20') for i in range(6)]
        batch, products = self.old(items=items)
        for p, extra in zip(products, ({'mrp': 'N/A'}, {'mrp': 'NaN'}, {'mrp': -5}, {'mrp': '1e30'}, ['x'], None)):
            Products.filter(pk=p.pk).update(extra_data=extra)
        self.forward()
        self.assertEqual(set(Lines.filter(batch_id=batch.pk).values_list('mrp', flat=True)), {None})

    def test_entries_saved_with_lines_and_drafts_are_left_alone_and_editable(self):
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post(URL + 'manual/', {'rows': [
                {'name': 'Case', 'quantity': 3, 'cost_price': '20'}, {'name': 'Free', 'quantity': 2}]}, format='json')
            self.client.post(URL + 'draft/', {'rows': [{'name': 'Later', 'quantity': 3}]}, format='json')
        own = sorted(map(str, Lines.values_list()))
        with self.assertNoLogs(m8.logger, 'WARNING'):
            self.forward()
            self.back()
        self.assertEqual(sorted(map(str, Lines.values_list())), own)
        batch = Batches.get(pk=res.data['batch']['id'])
        self.assertEqual(self.edit(batch).status_code, 200)
        self.assertEqual({b['review_required'] for b in self.client.get(URL).data}, {''})


class CorrectionTests(Base):
    """Where the first version of 0008 already ran."""

    def damaged(self, number='OS-000001'):
        batch, products = self.old(number)
        Products.filter(pk=products[0].pk).update(cost_price=D('620'))
        first_version_of_0008(batch)
        return batch, products

    def test_costs_are_corrected_and_rollback_puts_them_back(self):
        batch, (ray, blue) = self.damaged()
        wrong = lines_state()
        self.forward()
        self.assertEqual(Lines.get(product=ray).unit_cost, D('500.00'))
        self.assertEqual(Lines.get(product=blue).unit_cost, D('150.00'))
        fixed = lines_state()
        self.forward()
        self.assertEqual(lines_state(), fixed)
        m9.backwards(global_apps, None)
        self.assertEqual(lines_state(), wrong)
        self.assertEqual(set(Lines.get(product=ray).data) & {m9.FIX, m9.REVIEW}, set())
        m8.backwards(global_apps, None)
        self.assertEqual((lines_state(), header(batch)), ([], (None, None)))
        self.forward()
        self.assertEqual(lines_state(), fixed)
        self.assertEqual(self.edit(batch).status_code, 200)
        self.assertEqual(self.journal_total(batch), [D('2900.00')])

    def test_wrong_costs_are_locked_even_before_the_correction_runs(self):
        batch, _ = self.damaged()
        self.assertLocked(batch, 'uncorrected')

    def test_lines_the_ledger_cannot_confirm_are_flagged(self):
        batch, (ray, blue) = self.old()
        wh2 = Warehouse.objects.create(branch=self.wh.branch, name='Back', code='WA2')
        Ledger.filter(product=blue).update(warehouse=wh2)
        first_version_of_0008(batch)
        with self.assertLogs(m8.logger, 'WARNING'):
            self.forward()
        self.assertLocked(batch, 'several warehouses')  # although the totals match
        self.back()
        self.assertEqual(lines_state(), [])

    def test_entry_edited_on_wrong_costs_is_flagged_not_recalculated(self):
        batch, (ray, blue) = self.damaged()
        # An edit accepted by the release that had the first 0008 (no lock): total and journal re-posted.
        from apps.inventory import opening_stock
        real, opening_stock.entries_needing_review = opening_stock.entries_needing_review, lambda batches: {}
        try:
            self.assertEqual(self.edit(batch, self.set_ray(quantity=5)).status_code, 200)
        finally:
            opening_stock.entries_needing_review = real
        self.assertEqual(self.journal_total(batch), [D('4000.00')])  # 5 x 620 + 6 x 150: the damage
        costs = lines_state()
        with self.assertLogs(m8.logger, 'WARNING') as log:
            self.forward()
        self.assertIn('its journal', ' '.join(log.output))
        self.assertEqual(lines_state(), costs)
        self.assertLocked(batch, 'edited')
        self.back()
        self.assertFalse(Lines.filter(data__has_key=m9.REVIEW).exists())

    def test_entry_edited_on_right_costs_stays_editable(self):
        batch, _ = self.old()
        first_version_of_0008(batch)
        self.assertEqual(self.edit(batch, self.set_ray(quantity=5, cost_price='510')).status_code, 200)
        with self.assertNoLogs(m8.logger, 'WARNING'):
            self.forward()
        self.assertEqual(self.edit(batch).status_code, 200)
