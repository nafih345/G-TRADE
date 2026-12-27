"""Corrects the lines written by the EARLIER version of 0008 where that version already ran. It took
the unit cost from Product.cost_price (which later purchases change) instead of the stock ledger, and
wrote lines without checking them against the posted totals. Where only the current 0008 ran, or no
batch needed lines, this does nothing.

 - Entry not edited since, ledger reconciles with the posted totals: the lines get the ledger cost.
 - Entry not edited since, ledger does not reconcile: the lines are flagged for review.
 - Entry edited since: nothing is recalculated, because an edit re-posts the journal from the lines.
   Lines that disagree with the ledger are flagged; the entry's journal needs a person to look at it.

A flagged line (data `_backfill_review`) makes the entry read-only in apps/inventory/opening_stock.py.
Stock, ledger, products, batches and journals are never written. Reversing puts the previous costs
back and removes the flags."""
import importlib
from decimal import Decimal

from django.db import migrations

backfill = importlib.import_module('apps.inventory.migrations.0008_backfill_opening_stock_lines')

MARK = backfill.MARK
FIX = '_backfill_fix'        # {'unit_cost', 'cost_price'}: what the line said before this migration
REVIEW = '_backfill_review'  # why the line cannot be trusted


def from_backfill(line):
    """A line the app itself wrote starts its history with 'created' or 'added'. (An edit rewrites
    `data`, so the marker alone would miss backfilled lines that were edited.)"""
    first = (line.history or [{}])[0]
    return first.get('action') not in ('created', 'added')


def flag(lines, reason):
    for line in lines:
        type(line)._base_manager.filter(pk=line.pk).update(data={**(line.data or {}), REVIEW: reason})


def forwards(apps, schema_editor):
    Batch = apps.get_model('inventory', 'OpeningStockBatch')
    Line = apps.get_model('inventory', 'OpeningStockLine')
    for batch in Batch._base_manager.exclude(status='DRAFT').order_by('created_at', 'id').iterator():
        lines = list(Line._base_manager.filter(batch_id=batch.pk).order_by('position', 'id'))
        if not any(from_backfill(l) for l in lines):
            continue
        if backfill.untouched(batch, lines):
            if lines[0].data[MARK] is True:
                correct(apps, schema_editor, batch, lines)
        else:
            check_edited(apps, schema_editor, batch, lines)


def correct(apps, schema_editor, batch, lines):
    batch.warehouse_id = None  # filled by the earlier version from the ledger, so it proves nothing
    found = backfill.evaluate(apps, batch)
    want = {i['product'].pk: i for i in found['items'] if i['product'] is not None}
    problems = found['problems']
    if not problems and {l.product_id: l.quantity for l in lines} != {k: i['quantity'] for k, i in want.items()}:
        problems = ['the lines are not the products and quantities in the ledger']
    if problems:
        flag(lines, '; '.join(problems))
        backfill.report(schema_editor, f"{backfill.describe(batch)} needs review: {'; '.join(problems)}.")
        return
    for line in lines:
        cost = want[line.product_id]['unit_cost']
        if line.unit_cost == cost:
            continue
        type(line)._base_manager.filter(pk=line.pk).update(unit_cost=cost, data={
            **line.data, 'cost_price': str(cost),
            FIX: {'unit_cost': str(line.unit_cost), 'cost_price': line.data.get('cost_price', '')}})


def check_edited(apps, schema_editor, batch, lines):
    ledger = {}
    for r in backfill.ledger_rows(apps, batch):
        ledger.setdefault(r['product_id'], []).append(r)
    live = [l for l in lines if not l.is_deleted]
    wrong = []
    for line in live:
        rows = ledger.get(line.product_id, [])
        # A ledger row without a cost proves nothing either way.
        other_costs = {r['unit_cost'] for r in rows} - {None, line.unit_cost}
        if from_backfill(line) and (other_costs or sum(r['quantity'] for r in rows) != line.quantity):
            wrong.append(line)
    if set(ledger) - {l.product_id for l in lines}:
        wrong = live  # the ledger moved products this entry no longer mentions
    if wrong:
        flag(wrong, 'edited after an incorrect backfill: the lines disagree with the stock ledger')
        backfill.report(schema_editor, f'{backfill.describe(batch)} was edited after an incorrect backfill: '
                                       f'{len(wrong)} line(s) disagree with the stock ledger. Review the entry AND '
                                       f'its journal; nothing was recalculated.')


def backwards(apps, schema_editor):
    Batch = apps.get_model('inventory', 'OpeningStockBatch')
    Line = apps.get_model('inventory', 'OpeningStockLine')
    unedited = set(Batch._base_manager.filter(revision=0).values_list('pk', flat=True))
    for line in Line._base_manager.filter(data__has_any_keys=[FIX, REVIEW]):
        data = dict(line.data)
        cost = line.unit_cost
        data.pop(REVIEW, None)
        # An entry edited since was re-posted at the corrected cost: that stays.
        if FIX in data and line.batch_id in unedited:
            before = data.pop(FIX)
            cost, data['cost_price'] = Decimal(before['unit_cost']), before['cost_price']
        Line._base_manager.filter(pk=line.pk).update(unit_cost=cost, data=data)


class Migration(migrations.Migration):

    dependencies = [
        ('inventory', '0008_backfill_opening_stock_lines'),
    ]

    operations = [
        migrations.RunPython(forwards, backwards),
    ]
