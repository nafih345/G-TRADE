"""Inventory reports (Reports → Purchases & Inventory Hub): stock movement, daily usage and damaged
stock for a date range, read straight from the stock ledger (every quantity change writes a signed
StockLedger row), so the figures are the real movements, never an estimate.

* items  — per product: received (+), issued / sold (−), net, stock on hand now and, for users who
           may see cost, its value at cost price.
* days   — per day: units sold and received, the "daily usage" view.
* damaged — stock written off by a Subtract adjustment whose reason says damaged / broken / expired.

A transfer between two warehouses of one branch moves nothing on the branch's total, so it is
left out of received / issued.
"""
from collections import OrderedDict
from datetime import date
from decimal import Decimal

from django.db.models import Q

from .models import StockAdjustment, StockLedger

_CENT = Decimal('0.01')
DAMAGE_WORDS = ('damag', 'broken', 'break', 'scratch', 'defect', 'expired', 'expiry', 'write off', 'write-off', 'writeoff')
SOURCE_LABELS = {'OPENING_STOCK': 'Opening Stock', 'EXCEL_IMPORT': 'Excel Import', 'PURCHASE': 'Purchase',
                 'MANUAL_ADJUSTMENT': 'Adjustment', 'SALES_RETURN': 'Sales Return', 'PURCHASE_RETURN': 'Purchase Return'}


def _money(value):
    return str(Decimal(str(value or 0)).quantize(_CENT))


def _parse_date(value):
    try:
        return date.fromisoformat(str(value or '').strip()[:10])
    except ValueError:
        return None


def _in_range(qs, params, field='created_at'):
    start, end = _parse_date(params.get('date_from')), _parse_date(params.get('date_to'))
    if start:
        qs = qs.filter(**{f'{field}__date__gte': start})
    if end:
        qs = qs.filter(**{f'{field}__date__lte': end})
    return qs


def _damage_q():
    q = Q()
    for word in DAMAGE_WORDS:
        q |= Q(reason__icontains=word)
    return q


def build_movement_report(ledger_qs, adjustment_qs, params, show_cost=False):
    from django.utils import timezone

    ledger = _in_range(ledger_qs, params).exclude(transaction_type='TRANSFER').select_related(
        'product__category').order_by('created_at')
    items = OrderedDict()
    days = OrderedDict()
    for row in ledger:
        product = row.product
        if product is None:
            continue
        qty = int(row.quantity or 0)
        item = items.get(product.pk)
        if item is None:
            item = items[product.pk] = {
                'product_id': str(product.pk), 'name': product.name or '', 'code': product.sku or '',
                'barcode': product.barcode or '',
                'category': (product.category.name if product.category_id and product.category else '')
                or getattr(product, 'category_name', '') or '',
                'opening': 0, 'received': 0, 'sold': 0, 'returned_in': 0, 'returned_out': 0, 'adjusted_in': 0, 'adjusted_out': 0,
                'stock': int(product.stock or 0), '_cost': Decimal(str(product.cost_price or 0)),
            }
        source = (row.source_type or '').upper()
        if source == 'OPENING_STOCK' and qty < 0:
            key = 'opening'  # an Opening Stock edit that lowered the opening quantity
        elif qty > 0:
            # Opening Stock is the starting position, never a purchase: its own column.
            key = 'returned_in' if source == 'SALES_RETURN' else 'opening' if source == 'OPENING_STOCK' else 'received' if (
                row.transaction_type == 'IN' or source in ('PURCHASE', 'OPENING_STOCK', 'EXCEL_IMPORT')) else 'adjusted_in'
        else:
            key = 'returned_out' if source == 'PURCHASE_RETURN' else 'sold' if row.transaction_type == 'OUT' else 'adjusted_out'
        item[key] += qty if key == 'opening' else abs(qty)

        day = timezone.localtime(row.created_at).date().isoformat() if row.created_at else ''
        d = days.get(day)
        if d is None:
            d = days[day] = {'date': day, 'movements': 0, 'units_in': 0, 'units_out': 0, 'units_sold': 0,
                             'sold_value': Decimal('0')}
        d['movements'] += 1
        if qty > 0:
            d['units_in'] += qty
        else:
            d['units_out'] += -qty
            if key == 'sold':
                d['units_sold'] += -qty
                d['sold_value'] += item['_cost'] * -qty

    item_rows = []
    for item in items.values():
        cost = item.pop('_cost')
        units_in = item['opening'] + item['received'] + item['returned_in'] + item['adjusted_in']
        units_out = item['sold'] + item['returned_out'] + item['adjusted_out']
        item.update({'units_in': units_in, 'units_out': units_out, 'net': units_in - units_out})
        if show_cost:
            item.update({'unit_cost': _money(cost), 'stock_value': _money(cost * max(item['stock'], 0)),
                         'sold_cost': _money(cost * item['sold'])})
        item_rows.append(item)
    item_rows.sort(key=lambda r: (-(r['units_in'] + r['units_out']), r['name'].lower()))

    day_rows = []
    for d in sorted(days.values(), key=lambda r: r['date'], reverse=True):
        value = d.pop('sold_value')
        if show_cost:
            d['sold_cost'] = _money(value)
        day_rows.append(d)

    damaged = []
    adjustments = _in_range(adjustment_qs, params).filter(adjustment_type='SUB').filter(_damage_q()) \
        .select_related('product').order_by('-created_at')
    for adj in adjustments:
        product = adj.product
        row = {
            'id': str(adj.pk), 'number': adj.adjustment_number or '',
            'date': timezone.localtime(adj.created_at).date().isoformat() if adj.created_at else '',
            'name': product.name if product else '', 'code': (product.sku or '') if product else '',
            'qty': int(adj.quantity or 0), 'reason': adj.reason or '',
        }
        if show_cost and product is not None:
            row['value'] = _money(Decimal(str(product.cost_price or 0)) * int(adj.quantity or 0))
        damaged.append(row)

    return {'items': item_rows, 'days': day_rows, 'damaged': damaged, 'can_view_cost': show_cost}
