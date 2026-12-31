"""inventory 0008 (as released: it has run on live installations) and 0009, which corrects and completes
what it wrote. An entry is touched only when every record behind it is complete and agrees with what was
posted; everything else is flagged, reported, and locked against editing. DAMAGE lists each reason, and
every scenario (damaged before 0008 ran, after it, partly missing lines, edited since) goes through all."""
import importlib
from contextlib import contextmanager
from decimal import Decimal as D, InvalidOperation
from unittest import SkipTest

from django.apps import apps as global_apps
from django.contrib.auth import get_user_model
from django.db import connection, transaction
from django.db.models import F, OuterRef, Subquery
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


def run_0008():
    m8.forwards(global_apps, None)


def ledger_row(batch, product, **values):
    first = Ledger.filter(reference_id=batch.pk).first()
    Ledger.create(**{**dict(
        tenant_id=batch.tenant_id, product=product, warehouse_id=first.warehouse_id, branch_id=first.branch_id, quantity=1,
        unit_cost=product.cost_price, transaction_type='IN', reference_id=batch.pk, source_type='OPENING_STOCK',
        reference_number=batch.batch_number), **values})


def split_row(batch, product, **values):
    """One unit of the product's row moved to a second row: the totals stay right."""
    Ledger.filter(reference_id=batch.pk, product=product).update(quantity=F('quantity') - 1)
    ledger_row(batch, product, **values)


def lose(model, **which):
    """Remove records behind the foreign keys' back, as a damaged or hand-edited database would."""
    with connection.cursor() as cursor:
        cursor.execute("SELECT current_setting('is_superuser')")
        if cursor.fetchone()[0] != 'on':  # a Windows Local test run; the main CI runs this as superuser
            raise SkipTest('only a database superuser can remove records behind the foreign keys')
        cursor.execute('SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED')  # settle earlier inserts
        cursor.execute('SET session_replication_role = replica')
        try:
            rows = model._base_manager.filter(**which)
            rows._raw_delete(rows.db)
        finally:
            cursor.execute('SET session_replication_role = DEFAULT')


@contextmanager
def rolled_back():
    with transaction.atomic():
        yield
        transaction.set_rollback(True)


def journals(batch):
    return JournalEntry._base_manager.filter(source_module='inventory', source_event='opening_stock',
                                             reference_id=batch.pk, status='POSTED', is_reversal=False)


def second_warehouse(batch):
    return Warehouse._base_manager.get_or_create(tenant_id=batch.tenant_id, code='WA2', defaults={
        'branch_id': batch.branch_id, 'name': 'Back'})[0]


def other_client():
    return Tenant.objects.get_or_create(code='other', defaults={'name': 'Other'})[0].pk


def own_warehouse_lost(batch):
    wh = Warehouse._base_manager.create(tenant_id=batch.tenant_id, code=f'L{batch.batch_number}', name='Lost',
                                        branch_id=batch.branch_id)
    Ledger.filter(reference_id=batch.pk).update(warehouse=wh)
    Batches.filter(pk=batch.pk, warehouse_id__isnull=False).update(warehouse=wh)
    lose(Warehouse, pk=wh.pk)


def foreign_warehouse(batch):
    tenant = other_client()
    wh = Warehouse._base_manager.filter(tenant_id=tenant).first() or make_shop(tenant, 'X')
    Ledger.filter(reference_id=batch.pk).update(warehouse=wh)
    Batches.filter(pk=batch.pk, warehouse_id__isnull=False).update(warehouse=wh)


# name: (damage(batch, products), the exact reasons reported). Batch: Ray 4 x 500, Blue 6 x 150 = 2900.
DAMAGE = {
    'reversal pair that still adds up': (lambda b, ps: (
        ledger_row(b, ps[0]), ledger_row(b, ps[0], quantity=-1, transaction_type='ADJ_SUB')), ['reversal or negative rows']),
    'zero-quantity row': (lambda b, ps: ledger_row(b, ps[0], quantity=0), ['reversal or negative rows']),
    'negative row typed IN': (lambda b, ps: (
        ledger_row(b, ps[0]), ledger_row(b, ps[0], quantity=-1)), ['reversal or negative rows']),
    'positive row that is not IN': (
        lambda b, ps: split_row(b, ps[0], transaction_type='ADJ_ADD'), ['reversal or negative rows']),
    'item reversed below zero': (lambda b, ps: ledger_row(b, ps[0], quantity=-5), [
        'units differ', 'value differs', 'reversal or negative rows', 'an item nets to zero or less']),
    'cost missing on every row of an item': (
        lambda b, ps: Ledger.filter(product=ps[0]).update(unit_cost=None), ['items with no unit cost']),
    'cost missing on every row': (
        lambda b, ps: Ledger.filter(reference_id=b.pk).update(unit_cost=None), ['items with no unit cost']),
    'cost missing on some rows of an item': (
        lambda b, ps: split_row(b, ps[0], unit_cost=None), ['items with some unit costs missing']),
    'several costs for one item': (
        lambda b, ps: split_row(b, ps[0], unit_cost=D('600')), ['items with several unit costs']),
    'product record missing': (lambda b, ps: lose(Product, pk=ps[0].pk), ['product record missing']),
    'warehouse record missing': (lambda b, ps: own_warehouse_lost(b), ['warehouse record missing']),
    'product deleted with its ledger rows': (
        lambda b, ps: Ledger.filter(product=ps[0]).delete(), ['item count differs', 'units differ', 'value differs']),
    'all ledger rows gone': (lambda b, ps: Ledger.filter(reference_id=b.pk).delete(), [
        'no opening stock rows in the ledger', 'item count differs', 'units differ', 'value differs']),
    'ledger rows of another client': (
        lambda b, ps: Ledger.filter(product=ps[0]).update(tenant_id=other_client()), ['belongs to another client']),
    'product of another client': (
        lambda b, ps: Products.filter(pk=ps[0].pk).update(tenant_id=other_client()), ['belongs to another client']),
    'warehouse of another client': (lambda b, ps: foreign_warehouse(b), ['belongs to another client']),
    'two warehouses': (
        lambda b, ps: Ledger.filter(product=ps[1]).update(warehouse=second_warehouse(b)), ['several warehouses']),
    'entry names another warehouse': (
        lambda b, ps: Batches.filter(pk=b.pk).update(warehouse=second_warehouse(b)),
        ['ledger warehouse is not the entry warehouse']),
    'item count differs': (lambda b, ps: Batches.filter(pk=b.pk).update(product_count=3), ['item count differs']),
    'units differ': (lambda b, ps: Batches.filter(pk=b.pk).update(total_quantity=11), ['units differ']),
    'value differs': (lambda b, ps: (
        Batches.filter(pk=b.pk).update(total_value=D('3000')), journals(b).update(total_amount=D('3000'))), ['value differs']),
    'deleted ledger row': (lambda b, ps: ledger_row(b, ps[0], is_deleted=True), ['has deleted ledger rows']),
    'ledger row of another source': (
        lambda b, ps: ledger_row(b, ps[0], source_type=''), ['has ledger rows of another source']),
    'journal missing': (lambda b, ps: journals(b).update(status='CANCELLED'), ['no journal']),
    'journal differs': (lambda b, ps: journals(b).update(total_amount=D('2899.99')), ['journal differs']),
    'journal of another client': (
        lambda b, ps: journals(b).update(tenant_id=other_client()), ['journal belongs to another client']),
}


def damage(name, batch, products):
    with unscoped():
        DAMAGE[name][0](batch, products)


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
        run_0008()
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

    def assertReported(self, log, batch, reasons):
        line = next((l for l in log.output if str(batch.pk) in l), None)
        self.assertIsNotNone(line, log.output)
        self.assertIn(f"review: {'; '.join(reasons)}.", line.replace('review, together with its journal: ', 'review: '))


class BackfillTests(Base):
    """Both migrations in one go, on entries without lines."""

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

    def test_several_ledger_rows_of_one_product_are_added_up(self):
        batch, (ray, blue) = self.old(items=[('Ray', 4, '499.99', '1200'), ('Blue', 6, '150.35', '400')])
        split_row(batch, ray)
        Ledger.filter(product=ray, quantity=3).update(quantity=2)
        ledger_row(batch, ray)
        self.assertEqual(sorted(Ledger.filter(product=ray).values_list('quantity', flat=True)), [1, 1, 2])
        Products.filter(pk=ray.pk).update(cost_price=D('620'))
        self.forward()
        self.assertEqual(sorted(Lines.values_list('quantity', 'unit_cost')), [(4, D('499.99')), (6, D('150.35'))])
        self.assertEqual(self.edit(batch).status_code, 200)

    def test_rollback_and_reapplying_write_the_same_lines_once(self):
        self.old('OS-000001')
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
        self.assertEqual(header(dated), (self.wh.pk, kept_date))
        self.forward()
        self.assertEqual(lines_state(), first)

    def test_rollback_keeps_an_entry_edited_since(self):
        """Also the lines the edit did not change: 0008 alone would delete those."""
        for number, change in (('OS-000001', self.set_ray(quantity=5)), ('OS-000002', None)):
            with self.subTest(number):
                batch, _ = self.old(number)
                self.forward()
                self.assertEqual(self.edit(batch, change).status_code, 200)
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

    def test_product_cost_is_never_used_even_when_it_would_add_up(self):
        batch, products = self.old()
        damage('cost missing on every row', batch, products)
        with self.assertLogs(m9.logger, 'WARNING'):
            self.forward()
        self.assertFalse(Lines.exclude(data__has_key=m9.REVIEW).exists())
        self.assertLocked(batch, 'cost only known from the product')

    def test_entry_without_value_needs_no_journal(self):
        batch, _ = self.old(items=[('Free', 2, '0', '10')])
        self.assertEqual(self.journal_total(batch), [])
        self.forward()
        self.assertEqual(Lines.get().unit_cost, D('0'))
        self.assertEqual(self.edit(batch).status_code, 200)

    def test_posted_entry_without_any_row_is_locked_even_when_its_totals_are_zero(self):
        batch, _ = self.old()
        Batches.filter(pk=batch.pk).update(product_count=0, total_quantity=0, total_value=0)
        with self.assertLogs(m9.logger, 'WARNING'):
            self.forward()
        self.assertLocked(batch, 'no rows')

    def test_0008_stops_without_a_trace_on_an_mrp_that_is_no_number(self):
        """A known limit of the released 0008: the precheck lists such entries (section 5)."""
        batch, (ray, _) = self.old()
        Products.filter(pk=ray.pk).update(extra_data={'mrp': 'N/A'})
        with self.assertRaises(InvalidOperation), transaction.atomic():
            run_0008()
        self.assertEqual((Lines.count(), header(batch)), (0, (None, None)))

    def test_entries_saved_with_lines_and_drafts_are_left_alone_and_editable(self):
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post(URL + 'manual/', {'rows': [
                {'name': 'Case', 'quantity': 3, 'cost_price': '20'}, {'name': 'Free', 'quantity': 2}]}, format='json')
            self.client.post(URL + 'draft/', {'rows': [{'name': 'Later', 'quantity': 3}]}, format='json')
        own = sorted(map(str, Lines.values_list()))
        with self.assertNoLogs(m9.logger, 'WARNING'):
            self.forward()
            self.back()
        self.assertEqual(sorted(map(str, Lines.values_list())), own)
        batch = Batches.get(pk=res.data['batch']['id'])
        self.assertEqual(self.edit(batch).status_code, 200)
        self.assertEqual({b['review_required'] for b in self.client.get(URL).data}, {''})


class CorrectionTests(Base):
    """Where 0008 ran some time ago, and purchases and edits came in between."""

    def damaged(self, number='OS-000001'):
        batch, products = self.old(number)
        Products.filter(pk=products[0].pk).update(cost_price=D('620'))
        run_0008()
        return batch, products

    def test_costs_are_corrected_and_rollback_puts_them_back(self):
        batch, (ray, blue) = self.damaged()
        wrong = lines_state()
        with self.assertLogs(m9.logger, 'WARNING') as log:
            self.forward()
        self.assertIn('1 line(s) corrected', log.output[0])  # never silently
        self.assertEqual(Lines.get(product=ray).unit_cost, D('500.00'))
        self.assertEqual(Lines.get(product=blue).unit_cost, D('150.00'))
        fixed = lines_state()
        self.forward()
        self.assertEqual(lines_state(), fixed)
        m9.backwards(global_apps, None)
        self.assertEqual(lines_state(), wrong)
        self.assertEqual(set(Lines.get(product=ray).data) & {m9.FIX, m9.REVIEW}, set())
        m8.backwards(global_apps, None)
        self.assertEqual(lines_state(), [])
        self.forward()
        self.assertEqual(lines_state(), fixed)
        self.assertEqual(self.edit(batch).status_code, 200)
        self.assertEqual(self.journal_total(batch), [D('2900.00')])

    def test_wrong_costs_are_locked_even_before_the_correction_runs(self):
        batch, _ = self.damaged()
        self.assertLocked(batch, 'uncorrected')

    def flagged_for_every_doubt(self, numbers, before=lambda batch, products: None, after=lambda batch, products: None):
        for n, (name, (_, reasons)) in enumerate(DAMAGE.items(), start=1):
            with self.subTest(name), rolled_back():
                batch, products = self.old(f'OS-{numbers}{n:02}')
                Products.filter(pk=products[1].pk).update(retail_price=D('401'))
                before(batch, products)
                damage(name, batch, products)
                after(batch, products)
                was, head = lines_state(), header(batch)
                with self.assertLogs(m9.logger, 'WARNING') as log:
                    m9.forwards(global_apps, None)
                mine = [l for l in log.output if str(batch.pk) in l]
                self.assertEqual(len(mine), 1, log.output)
                for reason in reasons:
                    self.assertIn(reason, mine[0])
                self.assertEqual((lines_state(), header(batch)), (was, head), 'nothing may be created or corrected')
                self.assertFalse(Lines.filter(batch_id=batch.pk).exclude(data__has_key=m9.REVIEW).exists())
                self.assertLocked(batch, name)
                m9.backwards(global_apps, None)
                self.assertFalse(Lines.filter(data__has_any_keys=[m9.REVIEW, m9.FIX, m9.CREATED]).exists())
                self.assertEqual((lines_state(), header(batch)), (was, head))

    def test_every_doubt_from_before_0008_flags_the_lines(self):
        self.flagged_for_every_doubt('0001', after=lambda b, ps: run_0008())

    def test_every_doubt_flags_the_lines_and_corrects_nothing(self):
        self.flagged_for_every_doubt('0002', before=lambda b, ps: run_0008())

    def test_every_doubt_flags_an_entry_edited_since(self):
        def edited(batch, products):
            run_0008()
            self.assertEqual(self.edit(batch).status_code, 200)
        self.flagged_for_every_doubt('0003', before=edited)

    def test_every_doubt_creates_no_missing_line(self):
        def partial(batch, products):
            run_0008()
            Lines.filter(batch_id=batch.pk, product=products[1]).delete()
        self.flagged_for_every_doubt('0004', before=partial)

    def test_entry_0008_passed_over_is_reported_and_locked(self):
        batch, products = self.old()
        damage('all ledger rows gone', batch, products)
        run_0008()
        with self.assertLogs(m9.logger, 'WARNING') as log:
            m9.forwards(global_apps, None)
        self.assertReported(log, batch, DAMAGE['all ledger rows gone'][1])
        self.assertLocked(batch, 'no lines')

    def test_a_wrong_cost_is_not_corrected_when_anything_else_is_in_doubt(self):
        batch, products = self.damaged()
        damage('journal missing', batch, products)
        with self.assertLogs(m9.logger, 'WARNING'):
            self.forward()
        self.assertEqual(Lines.get(product=products[0]).unit_cost, D('620.00'))
        self.assertLocked(batch, 'journal')

    def test_removed_and_reduced_items_of_a_normal_edit_are_not_a_doubt(self):
        batch, _ = self.old()
        run_0008()

        def change(rows):
            rows[:] = [r for r in rows if r['name'] == 'Ray']
            rows[0]['quantity'] = 3
        self.assertEqual(self.edit(batch, change).status_code, 200)
        with self.assertNoLogs(m9.logger, 'WARNING'):
            self.forward()
        self.assertEqual(self.edit(batch).status_code, 200)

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
        with self.assertLogs(m9.logger, 'WARNING') as log:
            self.forward()
        self.assertIn('its journal', ' '.join(log.output))
        self.assertEqual(lines_state(), costs)
        self.assertLocked(batch, 'edited')
        self.back()
        self.assertFalse(Lines.filter(data__has_key=m9.REVIEW).exists())

    def test_entry_edited_on_right_costs_stays_editable(self):
        batch, _ = self.old()
        run_0008()
        self.assertEqual(self.edit(batch, self.set_ray(quantity=5, cost_price='510')).status_code, 200)
        with self.assertNoLogs(m9.logger, 'WARNING'):
            self.forward()
        self.assertEqual(self.edit(batch).status_code, 200)


class MissingLineTests(Base):
    """Entries that have some of their lines: 0008 passed over them as a whole."""
    ITEMS = (('Ray', 4, '500', '1200'), ('Blue', 6, '150', '400'), ('Zed', 3, '99.95', '250'))

    def partial(self, keep=1, **line):
        """Lines for the first `keep` products only, written by neither the app nor 0008."""
        batch, products = self.old(items=self.ITEMS)
        for i, p in enumerate(products[:keep], start=1):
            Lines.create(**{**dict(
                tenant_id=batch.tenant_id, batch_id=batch.pk, product=p, position=i, row_number=i, unit_cost=p.cost_price,
                quantity=p.opening_stock, data={'name': p.name, 'note': 'mine'}), **line})
        Products.filter(pk__in=[p.pk for p in products]).update(cost_price=D('620'))
        return batch, products

    def full(self, batch):
        rows = Lines.filter(batch_id=batch.pk)
        self.assertEqual(len(set(rows.values_list('position', flat=True))), len(rows), 'no position twice')
        return sorted(rows.values_list('product__name', 'quantity', 'unit_cost'))

    WANT = [('Blue', 6, D('150.00')), ('Ray', 4, D('500.00')), ('Zed', 3, D('99.95'))]

    def test_only_the_missing_lines_are_created_and_rollback_removes_only_those(self):
        for keep in (1, 2):
            with self.subTest(keep=keep), rolled_back():
                batch, products = self.partial(keep)
                own, head = sorted(map(str, Lines.values_list())), header(batch)
                self.assertEqual(head, (None, None))
                with self.assertLogs(m9.logger, 'WARNING') as log:
                    self.forward()
                self.assertIn(f'{3 - keep} missing line(s) created', log.output[0])
                self.assertEqual(self.full(batch), self.WANT)
                self.assertEqual(sorted(map(str, Lines.exclude(data__has_key=m9.CREATED).values_list())), own)
                self.assertEqual(header(batch), (self.wh.pk, timezone.localtime(batch.created_at).date()))
                done = sorted(map(str, Lines.values_list()))
                self.forward()
                self.assertEqual(sorted(map(str, Lines.values_list())), done, 'a second run changes nothing')
                self.back()
                self.assertEqual((sorted(map(str, Lines.values_list())), header(batch)), (own, head))
                self.forward()
                self.assertEqual(self.full(batch), self.WANT)
                self.assertEqual(self.edit(batch, self.set_ray(quantity=5)).status_code, 200)
                self.assertEqual(self.journal_total(batch), [D('3699.85')])  # 5 x 500 + 6 x 150 + 3 x 99.95

    def test_missing_line_and_wrong_costs_of_0008_in_one_entry(self):
        batch, products = self.old(items=self.ITEMS)
        Products.filter(pk=products[0].pk).update(cost_price=D('620'))
        run_0008()
        Lines.filter(product=products[2]).delete()
        was = lines_state()
        self.forward()
        self.assertEqual(self.full(batch), self.WANT)
        m9.backwards(global_apps, None)
        self.assertEqual(lines_state(), was)

    def test_line_missing_from_an_entry_the_app_saved(self):
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post(URL + 'manual/', {'rows': [
                {'name': 'Case', 'quantity': 3, 'cost_price': '20'}, {'name': 'Cloth', 'quantity': 2, 'cost_price': '5'},
            ]}, format='json')
        batch = Batches.get(pk=res.data['batch']['id'])
        Lines.filter(product__name='Cloth').delete()
        self.assertLocked(batch, 'incomplete')
        self.forward()
        self.assertEqual(self.full(batch), [('Case', 3, D('20.00')), ('Cloth', 2, D('5.00'))])
        self.assertEqual(self.edit(batch).status_code, 200)

    def test_nothing_is_created_beside_a_line_that_disagrees_with_the_ledger(self):
        for name, line in {'quantity': {'quantity': 5}, 'cost': {'unit_cost': D('501')}}.items():
            with self.subTest(name), rolled_back():
                batch, _ = self.partial(**line)
                with self.assertLogs(m9.logger, 'WARNING') as log:
                    self.forward()
                self.assertReported(log, batch, ['the lines disagree with the ledger'])
                self.assertEqual(Lines.count(), 1)
                self.assertLocked(batch, name)
        with self.subTest('product twice'), rolled_back():
            batch, products = self.partial()
            Lines.create(tenant_id=batch.tenant_id, batch_id=batch.pk, product=products[0], position=2, quantity=4,
                         unit_cost=D('500'))
            with self.assertLogs(m9.logger, 'WARNING'):
                self.forward()
            self.assertEqual(Lines.count(), 2)
            self.assertLocked(batch, 'twice')

    def test_archived_product_still_gets_its_line(self):
        batch, products = self.partial()
        Products.filter(pk=products[2].pk).update(is_deleted=True, is_active=False)
        self.forward()
        self.assertEqual(self.full(batch), self.WANT)

    def test_unusable_mrp_is_left_blank_on_created_lines(self):
        items = [('First', 1, '10', '20')] + [(f'P{i}', 1, '10', '20') for i in range(6)]
        batch, products = self.old(items=items)
        Lines.create(tenant_id=batch.tenant_id, batch_id=batch.pk, product=products[0], position=1, quantity=1,
                     unit_cost=D('10'))
        for p, extra in zip(products[1:], ({'mrp': 'N/A'}, {'mrp': 'NaN'}, {'mrp': -5}, {'mrp': '1e30'}, ['x'], None)):
            Products.filter(pk=p.pk).update(extra_data=extra)
        self.forward()
        self.assertEqual(list(Lines.values_list('mrp', flat=True)), [None] * 7)

    def test_rollback_keeps_created_lines_once_the_entry_was_edited(self):
        batch, _ = self.partial()
        self.forward()
        self.assertEqual(self.edit(batch).status_code, 200)  # remarks only: no line changes
        state, head = lines_state(), header(batch)
        with self.assertLogs(m9.logger, 'WARNING') as log:
            self.back()
        self.assertIn('they are kept', log.output[0])
        self.assertEqual((lines_state(), header(batch)), (state, head))
        with self.assertNoLogs(m9.logger, 'WARNING'):
            self.forward()
        self.assertEqual(lines_state(), state)
        self.assertEqual(self.edit(batch).status_code, 200)
