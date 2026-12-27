"""Corrects the lines written by the EARLIER version of 0008 where that version already ran. It took
the unit cost from Product.cost_price (which later purchases change) instead of the stock ledger, and
wrote lines without checking them against the posted totals. Where only the current 0008 ran, or no
batch needed lines, this does nothing.

 - Entry not edited since and it passes every check of 0008 (`evaluate`): the lines get the ledger
   cost, and the correction is reported.
 - Entry not edited since and any check fails: nothing is corrected, the lines are flagged for review.
 - Entry without any line: reported again, so that this migration's output lists every locked entry.
 - Entry edited since: nothing is ever recalculated, because an edit re-posts the journal from the
   lines. If a check fails or a line disagrees with the ledger, the lines are flagged; the entry's
   journal needs a person to look at it.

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
        if not lines:
            # Locked. 0008 says so when it skips an entry; its earlier version said nothing.
            problems = backfill.evaluate(apps, batch)['problems']
            backfill.report(schema_editor, f"{backfill.describe(batch)} has no lines and needs review: "
                                           f"{'; '.join(problems)}.")
            continue
        if not any(from_backfill(l) for l in lines):
            continue
        if backfill.untouched(batch, lines):
            if lines[0].data[MARK] is True:
                correct(apps, schema_editor, batch, lines)
        else:
            check_edited(apps, schema_editor, batch, lines)


def correct(apps, schema_editor, batch, lines):
    found = backfill.evaluate(apps, batch)
    want = {i['product_id']: i for i in found['items']}
    problems = found['problems']
    if not problems and {l.product_id: l.quantity for l in lines} != {k: i['quantity'] for k, i in want.items()}:
        problems = ['the lines are not the products and quantities in the ledger']
    if problems:
        flag(lines, '; '.join(problems))
        backfill.report(schema_editor, f"{backfill.describe(batch)} needs review: {'; '.join(problems)}.")
        return
    corrected = 0
    for line in lines:
        cost = want[line.product_id]['unit_cost']
        if line.unit_cost == cost:
            continue
        type(line)._base_manager.filter(pk=line.pk).update(unit_cost=cost, data={
            **line.data, 'cost_price': str(cost),
            FIX: {'unit_cost': str(line.unit_cost), 'cost_price': line.data.get('cost_price', '')}})
        corrected += 1
    if corrected:
        backfill.report(schema_editor, f'{backfill.describe(batch)}: {corrected} line(s) corrected to the cost in '
                                       f'the stock ledger.')


def check_edited(apps, schema_editor, batch, lines):
    found = backfill.evaluate(apps, batch)
    live = [l for l in lines if not l.is_deleted]
    want = {i['product_id']: (i['quantity'], i['unit_cost']) for i in found['items']}
    problems = found['problems']
    if {l.product_id: (l.quantity, l.unit_cost) for l in live} != want or len(live) != len(want):
        problems = [*problems, 'the lines disagree with the ledger']
    if problems:
        flag(live, '; '.join(problems))
        backfill.report(schema_editor, f"{backfill.describe(batch)} was edited after the backfill and needs review, "
                                       f"together with its journal: {'; '.join(problems)}. Nothing was recalculated.")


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
