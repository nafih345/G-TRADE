"""Opening Stock batches saved before lines existed: one OpeningStockLine per product the batch
created, rebuilt from the batch's own StockLedger 'IN' rows (reference_id = batch), so those
entries can be viewed and edited like new ones. Read-only towards stock: no ledger row, product
or journal is touched. Reversing deletes only the lines this migration wrote (marked in data)."""
from decimal import Decimal

from django.db import migrations
from django.utils import timezone

MARK = '_backfilled'


def forwards(apps, schema_editor):
    Batch = apps.get_model('inventory', 'OpeningStockBatch')
    Line = apps.get_model('inventory', 'OpeningStockLine')
    Ledger = apps.get_model('inventory', 'StockLedger')
    Product = apps.get_model('products', 'Product')
    for batch in Batch._base_manager.all().iterator():
        if Line._base_manager.filter(batch_id=batch.pk).exists():
            continue
        rows = list(Ledger._base_manager.filter(reference_id=batch.pk, source_type='OPENING_STOCK', is_deleted=False)
                    .order_by('created_at', 'id').values('product_id', 'quantity', 'unit_cost', 'warehouse_id'))
        if not rows:
            continue
        products = {p.pk: p for p in Product._base_manager.filter(pk__in={r['product_id'] for r in rows})}
        qty, lines, wh = {}, [], None
        for r in rows:
            qty[r['product_id']] = qty.get(r['product_id'], 0) + int(r['quantity'] or 0)
            wh = wh or r['warehouse_id']
        for pos, (pid, q) in enumerate(qty.items(), start=1):
            p = products.get(pid)
            if p is None:
                continue
            extra = p.extra_data or {}
            mrp = extra.get('mrp')
            lines.append(Line(
                tenant_id=batch.tenant_id, batch_id=batch.pk, product_id=pid, position=pos, row_number=pos,
                created_product=True, quantity=q, unit_cost=p.cost_price or Decimal('0'),
                sale_price=p.retail_price, mrp=Decimal(str(mrp)) if mrp not in (None, '') else None,
                data={
                    'name': p.name or '', 'barcode': p.barcode or '', 'secondary_barcode': p.secondary_barcode or '',
                    'category': p.category_name or '', 'brand': p.brand_name or '', 'quantity': str(q),
                    'cost_price': str(p.cost_price or ''), 'sale_price': str(p.retail_price or ''),
                    'mrp': '' if mrp in (None, '') else str(mrp), 'sku': p.sku or '', MARK: True,
                },
            ))
        Line._base_manager.bulk_create(lines)
        if wh and not batch.warehouse_id:
            Batch._base_manager.filter(pk=batch.pk).update(warehouse_id=wh)
        if not batch.entry_date and batch.created_at:
            Batch._base_manager.filter(pk=batch.pk).update(entry_date=(
                timezone.localtime(batch.created_at).date() if timezone.is_aware(batch.created_at) else batch.created_at.date()))


def backwards(apps, schema_editor):
    Line = apps.get_model('inventory', 'OpeningStockLine')
    Line._base_manager.filter(**{f'data__{MARK}': True}).delete()


class Migration(migrations.Migration):

    dependencies = [
        ('inventory', '0007_opening_stock_lines'),
    ]

    operations = [
        migrations.RunPython(forwards, backwards),
    ]
