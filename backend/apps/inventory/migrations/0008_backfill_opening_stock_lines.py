"""Opening Stock batches saved before lines existed: one OpeningStockLine per product, rebuilt from
the batch's own StockLedger rows (reference_id = batch, source_type OPENING_STOCK) so those entries
can be viewed and edited like new ones. Stock, ledger, products and journals are never written.

A batch is rebuilt completely or not at all. How old batches were saved is a hypothesis, so each one
has to prove itself against the totals it was posted with (product_count, total_quantity,
total_value). One that does not reconcile is left exactly as it is and reported; it then has no
lines, and apps/inventory/opening_stock.py refuses to edit it until it has been reviewed.

Unit cost is the ledger's: the cost at posting. Product.cost_price moves with every later purchase,
so it is used only where the ledger row has no cost, and then only counts if the batch still adds up
to its posted value. Sale price and MRP were never kept in the ledger: they are today's product
values, for display.

Reversing deletes the lines written here and empties the warehouse / entry date filled here. A batch
that a user edited since is left alone: its lines are the user's record now.

An earlier version of this file (marker `_backfilled: true`) has run on some installations. Changing
this file does not re-run it there: 0009 corrects what that version wrote."""
import datetime
import logging
from decimal import Decimal, InvalidOperation

from django.db import migrations
from django.utils import timezone

MARK = '_backfilled'  # in OpeningStockLine.data: {'v': 2, …} here, True from the earlier version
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
                .values('tenant_id', 'product_id', 'quantity', 'unit_cost', 'warehouse_id'))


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


def evaluate(apps, batch):
    """What the batch's lines should be: {'items', 'warehouse_id', 'problems'}. Any problem means
    the ledger cannot be trusted to describe the whole batch, and nothing may be written from it."""
    Product = apps.get_model('products', 'Product')
    Warehouse = apps.get_model('company', 'Warehouse')
    rows = ledger_rows(apps, batch)
    if not rows:
        return {'items': [], 'warehouse_id': None, 'problems': ['no opening stock rows in the stock ledger']}

    problems = []
    products = {p.pk: p for p in Product._base_manager.filter(pk__in={r['product_id'] for r in rows})}
    warehouses = dict(Warehouse._base_manager.filter(pk__in={r['warehouse_id'] for r in rows})
                      .values_list('pk', 'tenant_id'))
    if any(r['tenant_id'] != batch.tenant_id for r in rows):
        problems.append('ledger rows belong to another client')
    if any(p.tenant_id != batch.tenant_id for p in products.values()):
        problems.append('products belong to another client')
    if any(t != batch.tenant_id for t in warehouses.values()):
        problems.append('warehouses belong to another client')
    if any(r['product_id'] not in products for r in rows):
        problems.append('products are missing')
    if len({r['warehouse_id'] for r in rows}) > 1:
        problems.append('ledger rows are spread over several warehouses')
    elif batch.warehouse_id and batch.warehouse_id != rows[0]['warehouse_id']:
        problems.append('the ledger names a different warehouse than the entry')

    grouped = {}
    for r in rows:
        grouped.setdefault(r['product_id'], []).append(r)
    items = []
    for pid, group in grouped.items():
        # Reversals and corrections net off; the totals below decide whether the net is right.
        quantity = sum(int(r['quantity'] or 0) for r in group)
        if quantity <= 0:
            problems.append('a product has a zero or negative opening quantity')
        costs = {r['unit_cost'] for r in group if r['unit_cost'] is not None}
        if len(costs) > 1:
            problems.append('a product has more than one unit cost')
        source = 'ledger'
        if not costs and pid in products:
            costs, source = {products[pid].cost_price or Decimal('0')}, 'product_cost_price'
        items.append({'product': products.get(pid), 'quantity': quantity, 'cost_source': source,
                      'unit_cost': min(costs) if costs else Decimal('0')})

    if len(items) != batch.product_count:
        problems.append(f'{len(items)} products in the ledger, {batch.product_count} posted')
    quantity = sum(i['quantity'] for i in items)
    if quantity != batch.total_quantity:
        problems.append(f'{quantity} units in the ledger, {batch.total_quantity} posted')
    value = sum((i['quantity'] * i['unit_cost'] for i in items), Decimal('0'))
    if value.quantize(CENT) != Decimal(batch.total_value or 0).quantize(CENT):
        problems.append('the ledger value is not the value posted')
    return {'items': items, 'warehouse_id': rows[0]['warehouse_id'], 'problems': list(dict.fromkeys(problems))}


def forwards(apps, schema_editor):
    Batch = apps.get_model('inventory', 'OpeningStockBatch')
    Line = apps.get_model('inventory', 'OpeningStockLine')
    for batch in Batch._base_manager.exclude(status='DRAFT').order_by('created_at', 'id').iterator():
        if Line._base_manager.filter(batch_id=batch.pk).exists():
            continue  # already has lines (saved with them, or backfilled by an earlier run)
        found = evaluate(apps, batch)
        if found['problems']:
            if batch.product_count or batch.total_quantity or batch.total_value or found['items']:
                report(schema_editor, f"{describe(batch)} NOT backfilled, needs review: "
                                      f"{'; '.join(found['problems'])}.")
            continue

        fill = {}
        if not batch.warehouse_id:
            fill['warehouse_id'] = found['warehouse_id']
        if not batch.entry_date and posting_date(batch):
            fill['entry_date'] = posting_date(batch)
        mark = {'v': 2, 'set_warehouse': str(fill['warehouse_id']) if 'warehouse_id' in fill else None,
                'set_entry_date': fill['entry_date'].isoformat() if 'entry_date' in fill else None}
        lines = []
        for pos, item in enumerate(found['items'], start=1):
            p = item['product']
            extra = p.extra_data if isinstance(p.extra_data, dict) else {}
            mrp = safe_money(extra.get('mrp'))
            lines.append(Line(
                tenant_id=batch.tenant_id, batch_id=batch.pk, product_id=p.pk, position=pos, row_number=pos,
                created_product=True, quantity=item['quantity'], unit_cost=item['unit_cost'],
                sale_price=p.retail_price, mrp=mrp,
                data={
                    'name': p.name or '', 'barcode': p.barcode or '', 'secondary_barcode': p.secondary_barcode or '',
                    'category': p.category_name or '', 'brand': p.brand_name or '', 'quantity': str(item['quantity']),
                    'cost_price': str(item['unit_cost']), 'sale_price': str(p.retail_price or ''),
                    'mrp': '' if mrp is None else str(mrp), 'sku': p.sku or '',
                    MARK: {**mark, 'cost_source': item['cost_source']},
                },
            ))
        Line._base_manager.bulk_create(lines, batch_size=500)
        if fill:
            Batch._base_manager.filter(pk=batch.pk).update(**fill)


def untouched(batch, lines):
    """Only this backfill has written the batch's lines: nobody edited the entry since."""
    return not batch.revision and all(
        (l.data or {}).get(MARK) and not l.history and not l.is_deleted for l in lines)


def backwards(apps, schema_editor):
    Batch = apps.get_model('inventory', 'OpeningStockBatch')
    Line = apps.get_model('inventory', 'OpeningStockLine')
    marked = set(Line._base_manager.filter(data__has_key=MARK).values_list('batch_id', flat=True))
    for batch in Batch._base_manager.filter(pk__in=marked).order_by('created_at', 'id'):
        lines = list(Line._base_manager.filter(batch_id=batch.pk))
        if not untouched(batch, lines):
            report(schema_editor, f'{describe(batch)} was edited after the backfill: its lines, warehouse and '
                                  f'entry date are kept.')
            continue
        mark = lines[0].data[MARK]
        empty = {}
        if isinstance(mark, dict):
            if mark.get('set_warehouse') and str(batch.warehouse_id) == mark['set_warehouse']:
                empty['warehouse_id'] = None
            filled = mark.get('set_entry_date')
            if filled and batch.entry_date == datetime.date.fromisoformat(filled):
                empty['entry_date'] = None
        else:
            # The earlier version recorded nothing, but both columns were created empty by 0007 and
            # whatever else fills them on a posted entry also writes that entry's lines.
            if batch.warehouse_id in {r['warehouse_id'] for r in ledger_rows(apps, batch)}:
                empty['warehouse_id'] = None
            if batch.entry_date and batch.entry_date == posting_date(batch):
                empty['entry_date'] = None
        Line._base_manager.filter(batch_id=batch.pk).delete()
        if empty:
            Batch._base_manager.filter(pk=batch.pk).update(**empty)


class Migration(migrations.Migration):

    dependencies = [
        ('inventory', '0007_opening_stock_lines'),
    ]

    operations = [
        migrations.RunPython(forwards, backwards),
    ]
