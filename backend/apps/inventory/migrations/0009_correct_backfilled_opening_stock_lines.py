"""Makes the lines of every posted Opening Stock entry agree with the stock ledger. 0008 has already
run on live installations, so it stays as released and everything it got wrong is put right here:

 - it took the unit cost from Product.cost_price, which every later purchase changes;
 - it passed over a whole entry as soon as that entry had a single line;
 - it checked nothing against the posted totals.

An entry has to prove itself first (evaluate): plain incoming rows only, every one with its unit cost,
product and warehouse, all of one client and one warehouse, adding up to the posted item count, units
and value and to the journal that was booked. Several rows of one product are added up; they must
carry one cost, because a line holds one. scripts/precheck_opening_stock_backfill.sql applies the same
rules, in the same words, to a restored copy.

 - Proven: products without a line get one, at the ledger's quantity and cost, and the lines 0008
   wrote get the ledger's cost. Nothing else about existing lines changes.
 - Not proven, or an existing line disagrees in a way 0008 does not explain: nothing is created or
   corrected. The lines are flagged (data `_backfill_review`) and the entry is reported.
   apps/inventory/opening_stock.py refuses to edit it until a person has reviewed it, because an edit
   re-posts the journal from the lines.
 - An entry edited since is never re-costed: a wrong cost has already reached its journal.

Never written: stock, ledger, products, journals, an entry's totals. Only the warehouse and entry date
of an entry that gets lines here are filled, when empty, as 0008 does. Sale price and MRP were never kept in the ledger; on new lines they are today's product values, for display.

Reversing deletes the lines created here, empties what was filled here, puts the previous costs back
and removes the flags. What a user edited since is left alone: those lines are the user's record now."""
import datetime
import logging
from decimal import Decimal, InvalidOperation

from django.db import migrations
from django.utils import timezone

MARK = '_backfilled'            # True on the lines 0008 wrote
CREATED = '_backfill_created'   # this migration created the line: {'revision', 'filled'} of the entry at that time
FIX = '_backfill_fix'           # {'unit_cost', 'cost_price'}: what the line said before this migration
REVIEW = '_backfill_review'     # why the line cannot be trusted
CENT = Decimal('0.01')
MAX_MONEY = Decimal('9999999999.99')  # numeric(12, 2)

logger = logging.getLogger('django.inventory.opening_stock_backfill')


def report(schema_editor, message):
    """To the log, and to the console of whoever runs `migrate`."""
    logger.warning(message)
    if schema_editor is not None:
        print(f'\n    {message}', end='')


def describe(batch):
    return f'Opening stock {batch.batch_number or batch.pk} (tenant {batch.tenant_id}, id {batch.pk})'


def ledger_rows(apps, batch):
    Ledger = apps.get_model('inventory', 'StockLedger')
    return list(Ledger._base_manager.filter(reference_id=batch.pk, source_type='OPENING_STOCK', is_deleted=False)
                .order_by('created_at', 'id')
                .values('tenant_id', 'product_id', 'quantity', 'unit_cost', 'warehouse_id', 'transaction_type',
                        'reference_number'))


def posting_date(batch):
    at = batch.created_at
    if at is None:
        return None
    return timezone.localtime(at).date() if timezone.is_aware(at) else at.date()


def safe_money(value):
    """The amount, or None for anything that is not a plain price (free text, NaN, negative…)."""
    if value in (None, '') or isinstance(value, bool):
        return None
    try:
        amount = Decimal(str(value).strip())
        if not amount.is_finite() or amount < 0 or amount > MAX_MONEY:
            return None
        return amount.quantize(CENT)
    except (InvalidOperation, ValueError):
        return None


def journal_problem(apps, batch):
    """The entry's live journal must be there and carry the posted value (none when that is zero)."""
    Journal = apps.get_model('financial', 'JournalEntry')
    live = list(Journal._base_manager.filter(
        source_module='inventory', source_event='opening_stock', reference_id=batch.pk, status='POSTED',
        is_reversal=False, is_deleted=False).values_list('tenant_id', 'total_amount'))
    if any(tenant != batch.tenant_id for tenant, _ in live):
        return 'journal belongs to another client'
    if not live and batch.total_value:
        return 'no journal'
    if sum((amount for _, amount in live), Decimal('0')) != Decimal(batch.total_value or 0):
        return 'journal differs'
    return None


def evaluate(apps, batch):
    """What the batch's lines should be: {'items', 'warehouse_id', 'problems'}. Any problem means
    the records cannot be trusted to describe the whole batch, and nothing may be written from them.

    An edit in the app appends its own rows, numbered OS-000001/E1: those may reduce stock, and an
    item it removed nets to zero."""
    Ledger = apps.get_model('inventory', 'StockLedger')
    Product = apps.get_model('products', 'Product')
    Warehouse = apps.get_model('company', 'Warehouse')
    rows = ledger_rows(apps, batch)
    linked = Ledger._base_manager.filter(reference_id=batch.pk)
    products = {p.pk: p for p in Product._base_manager.filter(pk__in={r['product_id'] for r in rows})}
    warehouses = dict(Warehouse._base_manager.filter(pk__in={r['warehouse_id'] for r in rows})
                      .values_list('pk', 'tenant_id'))
    grouped = {}
    for r in rows:
        grouped.setdefault(r['product_id'], []).append(r)
    edited = bool(batch.revision)
    items = []
    for pid, group in grouped.items():
        quantity = sum(r['quantity'] for r in group)
        if edited and quantity == 0:
            continue
        costs = {r['unit_cost'] for r in group}
        items.append({'product_id': pid, 'product': products.get(pid), 'quantity': quantity, 'costs': costs,
                      'unit_cost': min(costs - {None}, default=None)})
    originals = [r for r in rows if not (edited and r['reference_number'].startswith(f'{batch.batch_number}/E'))]
    used = {r['warehouse_id'] for r in rows}
    tenants = {r['tenant_id'] for r in rows} | {p.tenant_id for p in products.values()} | set(warehouses.values())
    cost_missing = any(None in i['costs'] for i in items)

    checks = (
        (not rows, 'no opening stock rows in the ledger'),
        (len(items) != batch.product_count, 'item count differs'),
        (sum(i['quantity'] for i in items) != batch.total_quantity, 'units differ'),
        (not cost_missing and sum((i['quantity'] * i['unit_cost'] for i in items), Decimal('0')).quantize(CENT)
         != Decimal(batch.total_value or 0), 'value differs'),
        (set(grouped) - set(products), 'product record missing'),
        (used - set(warehouses), 'warehouse record missing'),
        (len(used) > 1, 'several warehouses'),
        (batch.warehouse_id and used - {batch.warehouse_id}, 'ledger warehouse is not the entry warehouse'),
        (tenants - {batch.tenant_id}, 'belongs to another client'),
        (any(r['quantity'] <= 0 or r['transaction_type'] != 'IN' for r in originals), 'reversal or negative rows'),
        (any(i['quantity'] <= 0 for i in items), 'an item nets to zero or less'),
        (any(i['costs'] == {None} for i in items), 'items with no unit cost'),
        (any(None in i['costs'] and len(i['costs']) > 1 for i in items), 'items with some unit costs missing'),
        (any(len(i['costs'] - {None}) > 1 for i in items), 'items with several unit costs'),
        (linked.filter(source_type='OPENING_STOCK', is_deleted=True).exists(), 'has deleted ledger rows'),
        (linked.exclude(source_type='OPENING_STOCK').exists(), 'has ledger rows of another source'),
    )
    problems = [text for failed, text in checks if failed]
    journal = journal_problem(apps, batch)
    return {'items': items, 'warehouse_id': rows[0]['warehouse_id'] if rows else None,
            'problems': problems + ([journal] if journal else [])}


def untouched(batch, lines):
    """Only 0008 has written the entry's lines: nobody edited the entry since."""
    return not batch.revision and all(
        (l.data or {}).get(MARK) and not l.history and not l.is_deleted for l in lines)


def from_backfill(line):
    """A line the app itself wrote starts its history with 'created' or 'added'. (An edit rewrites
    `data`, so the marker alone would miss backfilled lines that were edited.)"""
    first = (line.history or [{}])[0]
    return first.get('action') not in ('created', 'added')


def forwards(apps, schema_editor):
    Batch = apps.get_model('inventory', 'OpeningStockBatch')
    Line = apps.get_model('inventory', 'OpeningStockLine')
    for batch in Batch._base_manager.exclude(status='DRAFT').order_by('created_at', 'id').iterator():
        lines = list(Line._base_manager.filter(batch_id=batch.pk).order_by('position', 'id'))
        live = [l for l in lines if not l.is_deleted]
        found = evaluate(apps, batch)
        with_line = {l.product_id for l in lines}
        missing = [i for i in found['items'] if i['product_id'] not in with_line]
        if lines and not missing and not any(from_backfill(l) for l in lines):
            continue  # saved with its lines by the app, and complete

        recost = untouched(batch, lines)  # the costs are 0008's own, and no journal was built on them
        problems = found['problems']
        if not problems:
            said = sorted((str(l.product_id), l.quantity, None if recost else l.unit_cost) for l in live)
            want = sorted((str(i['product_id']), i['quantity'], None if recost else i['unit_cost'])
                          for i in found['items'] if i['product_id'] in with_line)
            if said != want:
                problems = ['the lines disagree with the ledger']
        if problems:
            flag(live, '; '.join(problems))
            why = '; '.join(problems)
            if not lines:
                text = f'has no lines and needs review: {why}.'
            elif batch.revision:
                text = f'was edited since and needs review, together with its journal: {why}. Nothing was changed.'
            else:
                text = f'needs review: {why}.'
            report(schema_editor, f'{describe(batch)} {text}')
            continue

        corrected = correct(live, {i['product_id']: i['unit_cost'] for i in found['items']}) if recost else 0
        if missing:
            filled = {}
            if not batch.warehouse_id:
                filled['warehouse_id'] = found['warehouse_id']
            if not batch.entry_date and posting_date(batch):
                filled['entry_date'] = posting_date(batch)
            create(Line, batch, missing, after=max((l.position for l in lines), default=0), filled=filled)
            if filled:
                Batch._base_manager.filter(pk=batch.pk).update(**filled)
        done = [f'{corrected} line(s) corrected to the cost in the stock ledger'] if corrected else []
        done += [f'{len(missing)} missing line(s) created from the stock ledger'] if missing else []
        if done:
            report(schema_editor, f"{describe(batch)}: {', '.join(done)}.")


def flag(lines, reason):
    for line in lines:
        type(line)._base_manager.filter(pk=line.pk).update(data={**(line.data or {}), REVIEW: reason})


def correct(lines, costs):
    corrected = 0
    for line in lines:
        cost = costs[line.product_id]
        if line.unit_cost == cost:
            continue
        type(line)._base_manager.filter(pk=line.pk).update(unit_cost=cost, data={
            **line.data, 'cost_price': str(cost),
            FIX: {'unit_cost': str(line.unit_cost), 'cost_price': line.data.get('cost_price', '')}})
        corrected += 1
    return corrected


def create(Line, batch, items, *, after, filled):
    mark = {'revision': batch.revision, 'filled': {k: str(v) for k, v in filled.items()}}
    lines = []
    for pos, item in enumerate(items, start=after + 1):
        p = item['product']
        extra = p.extra_data if isinstance(p.extra_data, dict) else {}
        mrp = safe_money(extra.get('mrp'))
        lines.append(Line(
            tenant_id=batch.tenant_id, batch_id=batch.pk, product_id=p.pk, position=pos, row_number=pos,
            created_product=p.stock_source == 'OPENING_STOCK', quantity=item['quantity'],
            unit_cost=item['unit_cost'], sale_price=p.retail_price, mrp=mrp,
            data={
                'name': p.name or '', 'barcode': p.barcode or '', 'secondary_barcode': p.secondary_barcode or '',
                'category': p.category_name or '', 'brand': p.brand_name or '', 'quantity': str(item['quantity']),
                'cost_price': str(item['unit_cost']), 'sale_price': str(p.retail_price or ''),
                'mrp': '' if mrp is None else str(mrp), 'sku': p.sku or '',
                CREATED: mark,
            },
        ))
    Line._base_manager.bulk_create(lines, batch_size=500)


def backwards(apps, schema_editor):
    Batch = apps.get_model('inventory', 'OpeningStockBatch')
    Line = apps.get_model('inventory', 'OpeningStockLine')
    revisions = dict(Batch._base_manager.values_list('pk', 'revision'))
    kept, filled = set(), {}
    for line in Line._base_manager.filter(data__has_any_keys=[CREATED, FIX, REVIEW, MARK]):
        data, cost = dict(line.data), line.unit_cost
        edited = revisions[line.batch_id] > 0
        data.pop(REVIEW, None)
        if CREATED in data:
            if data[CREATED]['revision'] == revisions[line.batch_id] and not line.history and not line.is_deleted:
                filled[line.batch_id] = data[CREATED]['filled']
                Line._base_manager.filter(pk=line.pk).delete()
                continue
            kept.add(line.batch_id)
            data.pop(CREATED)
        if FIX in data:
            before = data.pop(FIX)
            if not edited:  # an entry edited since was re-posted at the corrected cost: that stays
                cost, data['cost_price'] = Decimal(before['unit_cost']), before['cost_price']
        if edited:
            # Reversing 0008 deletes every line that still has its marker, also of an entry a user
            # has edited since. Without the marker it leaves them.
            data.pop(MARK, None)
        if (data, cost) != (line.data, line.unit_cost):
            Line._base_manager.filter(pk=line.pk).update(unit_cost=cost, data=data)
    for batch in Batch._base_manager.filter(pk__in=filled):
        was = filled[batch.pk]
        empty = {}
        if was.get('warehouse_id') and str(batch.warehouse_id) == was['warehouse_id']:
            empty['warehouse_id'] = None
        if was.get('entry_date') and batch.entry_date == datetime.date.fromisoformat(was['entry_date']):
            empty['entry_date'] = None
        if empty:
            Batch._base_manager.filter(pk=batch.pk).update(**empty)
    for batch in Batch._base_manager.filter(pk__in=kept):
        report(schema_editor, f'{describe(batch)} was edited after its missing lines were created: they are kept.')


class Migration(migrations.Migration):

    dependencies = [
        ('inventory', '0008_backfill_opening_stock_lines'),
        ('financial', '0011_remove_journalsequence_uniq_journal_sequence_and_more'),  # journals per client
    ]

    operations = [
        migrations.RunPython(forwards, backwards),
    ]
