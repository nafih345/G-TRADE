"""Stock Statement (Reports → Purchases & Inventory Hub → Stock Statement): product-wise or
warehouse-wise, with Opening Stock as the starting position — never as a purchase.

Everything is read from the stock ledger (one signed StockLedger row per movement), so each
column is a real movement:

  opening    — Opening Stock loads (Inventory → Opening Stock, Opening Entries: source_type
               OPENING_STOCK) at their own unit cost: opening qty, unit cost, value;
  imported   — stock loaded by the Excel product import (EXCEL_IMPORT);
  purchased  — every other stock-in (Purchase Entries, POs received directly);
  sold       — stock-out on sales (retail / wholesale);
  purchase / sales returns, adjustments (manual +/−), transfers (net, between warehouses/branches).

Period view: `brought_forward` = the ledger total before the From date (opening stock included),
the movement columns cover the period, `closing` = brought forward + period net. `available` is
the live on-hand quantity (BranchStock for a branch, else Product.stock); a row whose ledger total
does not equal it is flagged `unreconciled` with the difference (stock typed before the ledger
existed, e.g. a product saved with a stock figure) — shown, never hidden.
"""
from collections import OrderedDict
from decimal import Decimal

from django.db.models import Q, Sum

from .movement_report import _money, _parse_date

ZERO = Decimal('0')
COLUMNS = ('opening', 'imported', 'purchased', 'sold', 'purchase_returns', 'sales_returns', 'adjust_in',
           'adjust_out', 'transfer_net')


def classify(row):
    """The statement column a ledger row belongs to."""
    source = (row.source_type or '').upper()
    qty = int(row.quantity or 0)
    if row.transaction_type == 'TRANSFER':
        return 'transfer_net'
    if source == 'OPENING_STOCK':
        return 'opening'
    if source == 'EXCEL_IMPORT':
        return 'imported'
    if source == 'SALES_RETURN':
        return 'sales_returns'
    if source == 'PURCHASE_RETURN':
        return 'purchase_returns'
    if source == 'MANUAL_ADJUSTMENT' or row.transaction_type in ('ADJ_ADD', 'ADJ_SUB'):
        return 'adjust_in' if qty > 0 else 'adjust_out'
    if qty > 0:
        return 'purchased' if row.transaction_type == 'IN' else 'adjust_in'
    return 'sold' if row.transaction_type == 'OUT' else 'adjust_out'


def _open_order_qty(product_ids, branch=None):
    """Units on Purchase Orders not yet received (Draft / Sent): ordered, not stock."""
    from apps.purchasing.models import PurchaseOrderItem
    qs = PurchaseOrderItem.objects.filter(product_id__in=product_ids, purchase_order__status__in=('DRAFT', 'SENT'))
    if branch is not None:
        qs = qs.filter(Q(purchase_order__branch=branch) | Q(purchase_order__branch__isnull=True))
    return {r['product_id']: int(r['q'] or 0) for r in qs.values('product_id').annotate(q=Sum('quantity'))}


def build_stock_statement(ledger_qs, params, show_cost=False, branch=None):
    from apps.products.models import Product

    group = (params.get('group_by') or 'product').lower()
    start, end = _parse_date(params.get('date_from')), _parse_date(params.get('date_to'))
    search = (params.get('search') or '').strip()
    supplier = (params.get('supplier') or '').strip().lower()
    entry = (params.get('entry') or '').strip()

    qs = ledger_qs
    if end:
        qs = qs.filter(created_at__date__lte=end)
    if search:
        qs = qs.filter(Q(product__name__icontains=search) | Q(product__sku__icontains=search)
                       | Q(product__barcode__icontains=search))
    if entry:
        # Products that came in on that Purchase Entry / Opening batch (then their whole statement).
        ids = ledger_qs.filter(reference_number__icontains=entry).values('product_id')
        qs = qs.filter(product_id__in=ids)
    rows = qs.select_related('product', 'warehouse').order_by('created_at')

    out = OrderedDict()
    for r in rows:
        if r.product_id is None:
            continue
        key = (r.product_id, r.warehouse_id) if group == 'warehouse' else (r.product_id, None)
        it = out.get(key)
        if it is None:
            p = r.product
            it = out[key] = {
                'product_id': str(p.pk), 'name': p.name or '', 'sku': p.sku or '', 'barcode': p.barcode or '',
                'supplier': getattr(p, 'supplier_name', '') or '',
                'warehouse': (r.warehouse.name if group == 'warehouse' and r.warehouse_id else ''),
                'warehouse_id': str(r.warehouse_id) if group == 'warehouse' and r.warehouse_id else None,
                'brought_forward': 0, 'opening_total': 0, **dict.fromkeys(COLUMNS, 0),
                '_open_value': ZERO, '_open_qty_cost': 0, 'last_purchase_entry': '', 'opening_refs': set(),
                '_cost': Decimal(str(p.cost_price or 0)), '_stock': int(p.stock or 0),
            }
        qty = int(r.quantity or 0)
        col = classify(r)
        if col == 'opening':
            it['opening_total'] += qty
            # Opening value at the cost typed on the load (whenever it was loaded).
            if r.unit_cost is not None:
                it['_open_value'] += Decimal(str(r.unit_cost)) * qty
                it['_open_qty_cost'] += qty
            if r.reference_number:
                it['opening_refs'].add(r.reference_number)
        day = r.created_at.date() if r.created_at else None
        if start and day and day < start:
            it['brought_forward'] += qty
            continue
        if col == 'transfer_net':
            it['transfer_net'] += qty
        elif col in ('opening', 'imported', 'purchased', 'sales_returns', 'adjust_in'):
            it[col] += abs(qty) if col != 'opening' else qty
        else:
            it[col] += abs(qty)
        if col == 'purchased' and r.reference_number:
            it['last_purchase_entry'] = r.reference_number

    if group != 'warehouse' and not entry:
        # Products holding stock with no ledger movement at all (stock typed on the product before
        # the ledger existed): listed so the statement reconciles to the shelf, flagged below.
        extra = Product.objects.exclude(stock=0).exclude(pk__in={k[0] for k in out})
        if search:
            extra = extra.filter(Q(name__icontains=search) | Q(sku__icontains=search) | Q(barcode__icontains=search))
        for p in extra.only('pk', 'name', 'sku', 'barcode', 'cost_price', 'stock', 'supplier_name'):
            out[(p.pk, None)] = {
                'product_id': str(p.pk), 'name': p.name or '', 'sku': p.sku or '', 'barcode': p.barcode or '',
                'supplier': p.supplier_name or '', 'warehouse': '', 'warehouse_id': None,
                'brought_forward': 0, 'opening_total': 0, **dict.fromkeys(COLUMNS, 0),
                '_open_value': ZERO, '_open_qty_cost': 0, 'last_purchase_entry': '', 'opening_refs': set(),
                '_cost': Decimal(str(p.cost_price or 0)), '_stock': int(p.stock or 0),
            }

    product_ids = list({k[0] for k in out})
    # Supplier name: the product's own, else the supplier of its last Purchase Entry line.
    from apps.purchasing.models import PurchaseInvoiceItem
    last_supplier = {}
    for pid, name in (PurchaseInvoiceItem.objects.filter(product_id__in=product_ids)
                      .exclude(purchase_invoice__status='CANCELLED')
                      .order_by('purchase_invoice__purchase_date', 'purchase_invoice__created_at')
                      .values_list('product_id', 'purchase_invoice__supplier__name')):
        if name:
            last_supplier[pid] = name
    ordered = _open_order_qty(product_ids, branch)
    live = {}
    if branch is not None:
        from apps.company.models import BranchStock
        live = dict(BranchStock.objects.filter(branch=branch, product_id__in=product_ids)
                    .values_list('product_id', 'quantity'))

    items, totals = [], {'opening_value': ZERO, 'stock_value': ZERO, 'available': 0, 'opening': 0, 'unreconciled': 0}
    for (pid, wid), it in out.items():
        if supplier and supplier not in (it['supplier'] or last_supplier.get(pid, '')).lower():
            continue
        it['supplier'] = it['supplier'] or last_supplier.get(pid, '')
        open_qty_cost, open_value = it.pop('_open_qty_cost'), it.pop('_open_value')
        cost, stock = it.pop('_cost'), it.pop('_stock')
        it['opening_refs'] = sorted(it['opening_refs'])
        period_net = (it['opening'] + it['imported'] + it['purchased'] + it['sales_returns'] + it['adjust_in']
                      - it['sold'] - it['purchase_returns'] - it['adjust_out'] + it['transfer_net'])
        it['closing'] = it['brought_forward'] + period_net
        it['ordered'] = ordered.get(pid, 0) if wid is None else None
        it['received'] = it['purchased']
        if group == 'warehouse':
            it['available'] = it['closing']
            it['unreconciled'] = None
        else:
            available = int(live.get(pid, 0)) if branch is not None else stock
            it['available'] = available
            diff = available - it['closing'] if not end or end >= _today() else 0
            it['unreconciled'] = diff or None
            if diff:
                totals['unreconciled'] += 1
        totals['available'] += it['available']
        totals['opening'] += it['opening']
        if show_cost:
            unit_open = (open_value / open_qty_cost) if open_qty_cost else None
            it['opening_unit_cost'] = _money(unit_open) if unit_open is not None else None
            it['opening_value'] = _money(open_value)
            it['unit_cost'] = _money(cost)
            it['stock_value'] = _money(cost * max(it['available'], 0))
            totals['opening_value'] += open_value
            totals['stock_value'] += cost * max(it['available'], 0)
        items.append(it)
    items.sort(key=lambda x: (x['name'].lower(), x['warehouse']))
    summary = {'products': len({i['product_id'] for i in items}), 'rows': len(items),
               'opening_qty': totals['opening'], 'available': totals['available'],
               'unreconciled_rows': totals['unreconciled']}
    if show_cost:
        summary.update({'opening_value': _money(totals['opening_value']), 'stock_value': _money(totals['stock_value'])})
    return {'group_by': group, 'items': items, 'summary': summary, 'can_view_cost': show_cost,
            'date_from': start.isoformat() if start else None, 'date_to': end.isoformat() if end else None}


def _today():
    from django.utils import timezone
    return timezone.localdate()
