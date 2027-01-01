"""CI, throwaway database only: data for the Opening Stock browser test (opening_stock_browser.sh).

  seed <file>     schema at inventory 0007: entries as the releases before it saved them, for two clients
  locked <file>   after 0008 / 0009: remember the records of the entries nobody may change
  verify <file>   after the browser test: what the screens did to stock, ledger and journals

Run from backend/. The entries come from the same helpers as the migration's own tests."""
import json
import os
import sys
from decimal import Decimal as D

sys.path.insert(0, os.getcwd())
os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings')
import django  # noqa: E402

django.setup()
from django.conf import settings  # noqa: E402
from django.db import transaction  # noqa: E402
from django.db.models import Sum  # noqa: E402

from apps.common.tenancy import unscoped  # noqa: E402
from apps.common.tenant_onboarding import onboard_tenant  # noqa: E402
from apps.company.models import Warehouse  # noqa: E402
from apps.financial.models import JournalEntry  # noqa: E402
from apps.inventory.models import OpeningStockBatch  # noqa: E402
from apps.inventory.tests.test_opening_stock_backfill_correction import (  # noqa: E402
    Batches, Ledger, Lines, Products, damage, old_batch)

ITEMS = (('Ray', 4, '500', '1200'), ('Blue', 6, '150', '400'))  # 10 units, 2900.00
GOOD, NOT_REBUILT, CORRECTED, FLAGGED, OTHER_CLIENT = (f'OS-00090{n}' for n in range(1, 6))


def seed(password):
    if OpeningStockBatch._base_manager.exists():
        raise SystemExit('refusing: this database already holds opening stock')
    shops = [onboard_tenant(name=f'Browser Shop {x}', admin_username=f'browser-{x.lower()}', password=password)[0]
             for x in 'AB']

    def entry(tenant, number):
        with transaction.atomic():
            return old_batch(Warehouse._base_manager.filter(tenant_id=tenant.pk).first(), number, list(ITEMS))

    made = {n: entry(shops[0], n) for n in (GOOD, NOT_REBUILT, CORRECTED, FLAGGED)}
    made[OTHER_CLIENT] = entry(shops[1], OTHER_CLIENT)
    with unscoped():
        for number in (GOOD, CORRECTED):  # a later purchase changes the product's cost
            Products.filter(pk=made[number][1][0].pk).update(cost_price=D('620'))
    damage('units differ', *made[NOT_REBUILT])
    damage('journal missing', *made[FLAGGED])
    return {'user': 'browser-a', 'entries': {n: str(b.pk) for n, (b, _) in made.items()},
            'barcode': made[GOOD][1][0].barcode}


def records(batch_id):
    products = list(Ledger.filter(reference_id=batch_id).values_list('product_id', flat=True))
    return [sorted(map(str, qs.values_list())) for qs in (
        Batches.filter(pk=batch_id), Lines.filter(batch_id=batch_id), Ledger.filter(reference_id=batch_id),
        JournalEntry._base_manager.filter(reference_id=batch_id), Products.filter(pk__in=products))]


def verify(data):
    failed = []

    def check(name, got, want):
        print('ok  ' if got == want else 'FAIL', name, '' if got == want else f'got {got}, expected {want}')
        if got != want:
            failed.append(f'{name}: got {got}, expected {want}')

    def state(batch):
        ledger = Ledger.filter(reference_id=batch.pk, is_deleted=False)
        return {'units': batch.total_quantity, 'value': str(batch.total_value),
                'ledger': ledger.aggregate(n=Sum('quantity'))['n'],
                'costs': sorted({str(c) for c in ledger.values_list('unit_cost', flat=True)}),
                'journal': [str(a) for a in JournalEntry._base_manager.filter(
                    source_event='opening_stock', reference_id=batch.pk, status='POSTED', is_reversal=False)
                    .values_list('total_amount', flat=True)],
                'on hand': sum(Products.filter(pk__in=ledger.values('product_id')).values_list('stock', flat=True))}

    ids = data['entries']
    get = lambda number: Batches.get(pk=ids[number])  # noqa: E731
    check('edited entry: one unit more at the posted cost, journal follows', state(get(GOOD)), {
        'units': 11, 'value': '3400.00', 'ledger': 11, 'costs': ['150.00', '500.00'], 'journal': ['3400.00'], 'on hand': 11})
    check('corrected entry: saved without changes, value and journal kept', state(get(CORRECTED)), {
        'units': 10, 'value': '2900.00', 'ledger': 10, 'costs': ['150.00', '500.00'], 'journal': ['2900.00'], 'on hand': 10})
    for number in (NOT_REBUILT, FLAGGED, OTHER_CLIENT):
        check(f'{number}: nothing changed', records(ids[number]) == data['locked'][number], True)
    new = Batches.filter(tenant_id=get(GOOD).tenant_id).exclude(pk__in=ids.values()).order_by('batch_number')
    check('two new entries', new.count(), 2)
    if new.count() == 2:
        check('new entry', state(new[0]), {'units': 5, 'value': '700.00', 'ledger': 5, 'costs': ['100.00', '200.00'],
                                           'journal': ['700.00'], 'on hand': 5})
        # An imported sheet: 4 units, a blank Stock Quantity (kept, no stock moved), and 9 units of a barcode without a name.
        check('imported entry', {**state(new[1]), 'items': new[1].product_count}, {
            'units': 13, 'value': '0.00', 'ledger': 13, 'costs': ['0.00'], 'journal': [], 'on hand': 13, 'items': 3})
    for f in failed:
        print(f'::error title=Opening Stock data after the browser test::{f}')
    sys.exit(bool(failed))


if __name__ == '__main__':
    db = settings.DATABASES['default']
    if db.get('HOST') not in ('127.0.0.1', 'localhost') or db.get('USER') != 'ci':
        raise SystemExit('refusing: only for the throwaway CI database')
    step, path = sys.argv[1:3]
    if step == 'seed':  # each shop is set up as itself, like in the app
        data = seed(os.environ['BROWSER_TEST_PASSWORD'])
    else:
        data = json.load(open(path, encoding='utf-8'))
        with unscoped():
            if step == 'verify':
                verify(data)
            data['locked'] = {n: records(data['entries'][n]) for n in (NOT_REBUILT, FLAGGED, OTHER_CLIENT)}
    json.dump(data, open(path, 'w', encoding='utf-8'))
