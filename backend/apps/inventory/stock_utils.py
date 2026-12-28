"""Per-branch stock helpers.

BranchStock(product, branch) is the source of truth for on-hand quantity once Multi-Branch
is in use. Product.stock is kept as the derived sum across every branch so all the existing
code and screens that read Product.stock keep working unchanged.

Every stock movement (sale, purchase, adjustment, transfer) should go through
adjust_branch_stock so the per-branch quantity, the Product.stock rollup, and the
StockLedger audit row stay consistent.
"""

from django.db import transaction
from django.db.models import F, OuterRef, Subquery, Sum, Value
from django.db.models.functions import Coalesce


def _default_branch():
    from apps.company.models import Branch
    return Branch.get_default()


def ensure_warehouse(branch):
    """The warehouse stock-ledger rows for `branch` are filed under — its own, else any, else a
    new "Main Warehouse" for the branch. StockLedger.warehouse is NOT NULL: without this an
    install whose warehouse was never seeded moved stock with no ledger row at all, and every
    edit that reverses "what the ledger says was received" then reversed nothing (Purchase
    Entry edits re-added the whole entry). None only when there is no branch either."""
    import uuid
    from apps.company.models import Warehouse
    warehouse = None
    if branch is not None:
        warehouse = Warehouse.objects.filter(branch=branch).order_by('created_at').first()
    warehouse = warehouse or Warehouse.objects.order_by('created_at').first()
    if warehouse is None and branch is not None:
        code = 'WH-MAIN' if not Warehouse.all_objects.filter(code='WH-MAIN').exists() \
            else f"WH-{uuid.uuid4().hex[:6].upper()}"
        warehouse = Warehouse.objects.create(branch=branch, name='Main Warehouse', code=code)
    return warehouse


def negative_stock_blocked():
    """True when Settings → Business & Localization has "Allow Negative Stock" switched off."""
    from apps.company.localization import get_preference
    return not get_preference('allow_negative_stock')


def _refuse_shortfalls(shortfalls):
    """shortfalls: [(product, on_hand_before, requested)] → one 400 naming every short line."""
    from rest_framework.exceptions import ValidationError
    lines = [f"{getattr(p, 'name', '') or p.pk}: {max(on_hand, 0)} in stock, {req} needed"
             for p, on_hand, req in shortfalls]
    raise ValidationError({
        'detail': 'Not enough stock — negative stock is not allowed (Settings → Business & Localization). '
                  + '; '.join(lines),
        'code': 'insufficient_stock',
        'items': [{'product': str(p.pk), 'name': getattr(p, 'name', ''), 'on_hand': on_hand, 'requested': req}
                  for p, on_hand, req in shortfalls],
    })


@transaction.atomic
def adjust_branch_stock(product, branch, delta, *, ledger=None, enforce_stock=False, append=False, guard=None):
    """Apply `delta` (may be negative) to BranchStock for (product, branch).

    ledger: optional dict of StockLedger kwargs (transaction_type, reference_id, notes,
    warehouse). When given, a StockLedger row is written with the branch attached.
    Returns the updated BranchStock row (or None when the fallback path adjusted
    Product.stock directly because no branch could be resolved).

    enforce_stock: refuse (400, nothing saved) a reduction that would take the quantity below
    zero while negative stock is switched off. Callers set it for real outflows (sales, stock
    adjustments) — not for the reverse-then-reapply steps of an edit, whose intermediate dip
    below zero is not a real shortfall.

    guard: optional callable({product: (on_hand, units out)}, branch), run while the stock row is
    locked, that raises to refuse the movement (purchasing.lens_allocation.StockGuard: lenses
    reserved for another customer's order).
    """
    from apps.company.models import BranchStock
    from apps.inventory.models import StockLedger

    if product is None:
        return None

    if branch is None:
        branch = _default_branch()

    delta = int(delta)

    if branch is None:
        # Multi-Branch has never been set up (no Branch rows at all) — there is no
        # BranchStock to move, so keep the scalar Product.stock correct directly.
        # Without this the whole call used to no-op and a sale/purchase never changed
        # inventory at all.
        if guard is not None and delta < 0:
            type(product).all_objects.select_for_update().filter(pk=product.pk).values_list('pk').first()
            _refresh_stock(product)
            guard({product: (int(product.stock or 0), -delta)}, None)
        if enforce_stock and delta < 0 and (product.stock or 0) + delta < 0 and negative_stock_blocked():
            _refuse_shortfalls([(product, int(product.stock or 0), -delta)])
        _apply_scalar_stock(product, delta)
        _write_ledger(None, product, delta, ledger, append)
        return None

    # Use all_objects: the (product, branch) unique constraint still covers soft-deleted rows,
    # so a get_or_create through the default (alive-only) manager would raise IntegrityError if
    # one was ever soft-deleted. Match on any row and revive it instead.
    row, _created = BranchStock.all_objects.select_for_update().get_or_create(
        product=product, branch=branch, defaults={'quantity': 0}
    )
    revived = bool(getattr(row, 'is_deleted', False))
    if revived:
        row.is_deleted = False
    # Re-read Product.stock now that the row is locked: the caller loaded `product` before the
    # lock, and a concurrent sale may have committed since. Reconciling against that stale copy
    # used to overwrite the other sale's deduction (a lost update — stock "didn't go down").
    _refresh_stock(product)
    # When this branch holds the product's ONLY stock row (the normal single-branch shop, and
    # every product added by the Excel importer or the Product Master screen — neither touches
    # BranchStock), the scalar Product.stock is the authoritative on-hand figure. Reconcile the
    # row to it before applying `delta` so the movement adds to the real quantity instead of to
    # a freshly-created 0 or a value left stale by a direct Product.stock edit. Without this a
    # purchase of 10 could turn 50 on-hand into 10, and a sale of 1 could turn 50 into -1.
    only_row = not BranchStock.objects.filter(product=product).exclude(pk=row.pk).exists()
    if only_row and (row.quantity or 0) != int(product.stock or 0):
        row.quantity = int(product.stock or 0)

    if guard is not None and delta < 0:
        guard({product: (row.quantity or 0, -delta)}, branch)
    if enforce_stock and delta < 0 and (row.quantity or 0) + delta < 0 and negative_stock_blocked():
        _refuse_shortfalls([(product, row.quantity or 0, -delta)])
    row.quantity = (row.quantity or 0) + delta
    row.save(update_fields=['quantity', 'updated_at'] + (['is_deleted'] if revived else []))

    _sync_product_total(product)

    _write_ledger(branch, product, delta, ledger, append)
    return row


@transaction.atomic
def adjust_branch_stock_many(deltas, branch, *, ledger=None, enforce_stock=False, append=False, guard=None):
    """Batched adjust_branch_stock for one document touching many products.

    deltas: {Product instance: delta}. Same rules as adjust_branch_stock — revive soft-deleted
    rows, reconcile a product's only row to Product.stock first, keep Product.stock as the
    sum, one StockLedger row per product — but in a fixed handful of queries instead of ~10
    per product. That difference is what made a many-line Purchase Entry take seconds on the
    hosted database, where every query is a network round trip.

    append: write the ledger rows even when this reference already has rows for the product
    (a document edit's correcting movement). Default: one row per (reference, product, branch).
    """
    from django.utils import timezone
    from apps.company.models import BranchStock, Warehouse
    from apps.inventory.models import StockLedger

    deltas = {p: int(d) for p, d in deltas.items() if p is not None}
    if not deltas:
        return
    if branch is None:
        branch = _default_branch()
    if branch is None:
        for product, delta in deltas.items():
            adjust_branch_stock(product, None, delta, ledger=dict(ledger) if ledger else None,
                                enforce_stock=enforce_stock, append=append, guard=guard)
        return

    products = {p.pk: p for p in deltas}
    now = timezone.now()
    # ignore_conflicts: create only the missing rows, and survive a concurrent writer creating
    # the same (product, branch) — the get_or_create race adjust_branch_stock handles.
    BranchStock.all_objects.bulk_create(
        [BranchStock(product_id=pk, branch=branch, quantity=0) for pk in products],
        ignore_conflicts=True,
    )
    rows = list(BranchStock.all_objects.select_for_update()
                .filter(branch=branch, product_id__in=products))
    # Fresh Product.stock under the lock (see adjust_branch_stock): one query for the batch.
    fresh = dict(type(next(iter(products.values()))).all_objects
                 .filter(pk__in=products).values_list('pk', 'stock'))
    for pk, product in products.items():
        if pk in fresh:
            product.stock = fresh[pk]
    with_other_rows = set(BranchStock.objects.filter(product_id__in=products)
                          .exclude(pk__in=[r.pk for r in rows])
                          .values_list('product_id', flat=True))
    check = enforce_stock and any(d < 0 for d in deltas.values()) and negative_stock_blocked()
    shortfalls = []
    for row in rows:
        if row.product_id not in with_other_rows and (row.quantity or 0) != int(products[row.product_id].stock or 0):
            row.quantity = int(products[row.product_id].stock or 0)
    if guard is not None:
        guard({products[r.product_id]: (r.quantity or 0, -deltas[products[r.product_id]])
               for r in rows if deltas[products[r.product_id]] < 0}, branch)
    for row in rows:
        product = products[row.product_id]
        row.is_deleted = False
        if check and deltas[product] < 0 and (row.quantity or 0) + deltas[product] < 0:
            shortfalls.append((product, row.quantity or 0, -deltas[product]))
        row.quantity = (row.quantity or 0) + deltas[product]
        row.updated_at = now
    if shortfalls:
        _refuse_shortfalls(shortfalls)
    BranchStock.all_objects.bulk_update(rows, ['quantity', 'is_deleted', 'updated_at'])

    totals = dict(BranchStock.objects.filter(product_id__in=products)
                  .values_list('product_id').annotate(t=Sum('quantity')))
    changed = [pk for pk, product in products.items() if product.stock != (totals.get(pk) or 0)]
    for pk in changed:
        products[pk].stock = totals.get(pk) or 0
        products[pk].updated_at = now
    if changed:
        _write_stock_totals(type(products[changed[0]]), changed, now)

    if ledger is None:
        return
    ledger = dict(ledger)
    warehouse = ledger.pop('warehouse', None) or ensure_warehouse(branch)
    if warehouse is None:
        return
    ref = ledger.get('reference_id')
    already = set(StockLedger.objects.filter(reference_id=ref, branch=branch, product_id__in=products)
                  .values_list('product_id', flat=True)) if ref and not append else set()
    StockLedger.objects.bulk_create([
        StockLedger(
            product=product, warehouse=warehouse, branch=branch, quantity=delta,
            transaction_type=ledger.get('transaction_type', 'ADJ_ADD' if delta >= 0 else 'ADJ_SUB'),
            reference_id=ref, notes=ledger.get('notes', ''),
            **_audit_fields(product, ledger),
        )
        for product, delta in deltas.items() if product.pk not in already
    ])


def _refresh_stock(product):
    stock = type(product).all_objects.filter(pk=product.pk).values_list('stock', flat=True).first()
    if stock is not None:
        product.stock = stock


def _write_stock_totals(model, pks, now):
    """Product.stock = SUM(BranchStock.quantity), computed inside the UPDATE itself (one query,
    tenant-scoped by the ORM). Writing a total summed in Python could overwrite a movement another
    branch committed in between."""
    from apps.company.models import BranchStock
    total = (BranchStock.objects.filter(product_id=OuterRef('pk')).order_by()
             .values('product_id').annotate(t=Sum('quantity')).values('t'))
    model.all_objects.filter(pk__in=pks).update(
        stock=Coalesce(Subquery(total), Value(0)), updated_at=now)


def _apply_scalar_stock(product, delta):
    """No branch at all: move Product.stock with an in-database F() increment, so two tills
    selling the same product at once can't overwrite each other."""
    from django.utils import timezone
    type(product).all_objects.filter(pk=product.pk).update(stock=F('stock') + delta,
                                                            updated_at=timezone.now())
    _refresh_stock(product)


def _write_ledger(branch, product, delta, ledger, append=False):
    if ledger is None:
        return
    from apps.inventory.models import StockLedger

    warehouse = ledger.pop('warehouse', None) or ensure_warehouse(branch)
    if warehouse is None:
        # No branch and no warehouse at all: StockLedger.warehouse is non-nullable, so the
        # audit row can't be written, but the quantity change above still stands.
        return

    ref = ledger.get('reference_id')
    if ref and not append and StockLedger.objects.filter(
        reference_id=ref, product=product, branch=branch
    ).exists():
        return

    StockLedger.objects.create(
        product=product, warehouse=warehouse, branch=branch,
        quantity=delta,
        transaction_type=ledger.get('transaction_type', 'ADJ_ADD' if delta >= 0 else 'ADJ_SUB'),
        reference_id=ref,
        notes=ledger.get('notes', ''),
        **_audit_fields(product, ledger),
    )


def _audit_fields(product, ledger):
    """Stock Overview history columns: the product's on-hand total right after the movement
    (callers have already brought product.stock up to date), who did it, the document number
    and, where the caller knows it, the unit cost."""
    from apps.common.request_actor import get_actor
    return {
        'balance_after': int(product.stock or 0),
        'performed_by': (ledger.get('performed_by') or get_actor() or '')[:150],
        'reference_number': (ledger.get('reference_number') or '')[:100],
        'unit_cost': ledger.get('unit_cost'),
        'source_type': ledger.get('source_type') or '',
    }


def _sync_product_total(product):
    from django.utils import timezone
    from apps.company.models import BranchStock
    total = BranchStock.objects.filter(product=product).aggregate(t=Sum('quantity'))['t'] or 0
    if product.stock != total:
        product.stock = total
        _write_stock_totals(type(product), [product.pk], timezone.now())


def get_branch_quantity(product, branch):
    from apps.company.models import BranchStock
    row = BranchStock.objects.filter(product=product, branch=branch).first()
    return row.quantity if row else 0
