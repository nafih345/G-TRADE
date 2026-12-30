"""Wholesale Reports -> Order Report: GET /api/sales/wholesale/orders/report/.

Works on the same rows, filters and status views as the Wholesale Orders list, so an order the list
shows is always in the report. Dates are the order date (business day).

Money is kept in separate columns that never mix:
    order_value       net value of the orders, cancelled / undelivered ones left out
    cancelled_value   net value of the cancelled / undelivered orders
    billed_value      grand total of the live invoices that bill them (each invoice once, even when
                      it bills several orders). An order alone is never sales.
    paid, credited    received on / credited (returns, credit notes) against those invoices
    outstanding       still due on them, from the same source as the dealer's receivables
                      (financial.settlements.open_bills)
    unposted_value    the part of billed_value still held out of Accounts until delivery
"""
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

from .wholesale_orders import ORDER_CANCELLED, _invoice_bills, canonical_status, line_units, order_view

ZERO = Decimal('0')
PAGE_SIZE, MAX_PAGE_SIZE = 50, 500
MONEY_KEYS = ('gross', 'discount', 'tax', 'order_value', 'cancelled_value')
BILL_KEYS = ('billed_value', 'paid', 'credited', 'outstanding', 'unposted_value')


def _dec(value):
    try:
        out = Decimal(str(value if value not in (None, '') else 0))
        return out if out.is_finite() else ZERO
    except (InvalidOperation, ValueError):
        return ZERO


def _money(value):
    return _dec(value).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP)


def _line(item):
    """One order line's amounts, as computeLineTotals() in the POS works them out."""
    qty = _dec(item.get('qty'))
    gross = _dec(item.get('rate')) * qty
    if item.get('discountMode') == 'FIXED':
        discount = min(_dec(item.get('discountAmount')), gross)
    else:
        discount = gross * _dec(item.get('discount')) / 100
    taxable = max(ZERO, gross - discount)
    tax = taxable * _dec(item.get('gst')) / 100
    service = str(item.get('itemType') or 'PRODUCT').upper() == 'SERVICE'
    return {'code': item.get('code') or item.get('barcode') or '', 'name': item.get('name') or '',
            'brand': item.get('brand') or '', 'color': item.get('color') or '', 'size': item.get('size') or '',
            'qty': str(qty.normalize() if qty else 0), 'units': 0 if service else line_units(item),
            'rate': _money(item.get('rate')), 'gross': _money(gross), 'discount': _money(discount),
            'tax': _money(tax), 'net': _money(taxable + tax), '_key': str(item.get('id') or item.get('code') or item.get('name') or '')}


def _items(order):
    return [i for i in ((order.details or {}).get('items') or []) if isinstance(i, dict)]


def _cancellation(order):
    """When / by whom it was cancelled; blank for orders closed before the history was kept."""
    if order_view(order.status) != 'cancelled':
        return {'cancelled_at': None, 'cancelled_by': '', 'cancel_reason': ''}
    last = next((h for h in reversed((order.details or {}).get('statusHistory') or [])
                 if isinstance(h, dict) and h.get('to') in (ORDER_CANCELLED, 'UNDELIVERED')), {})
    inv = order.invoice
    return {'cancelled_at': last.get('at') or (inv.delivery_updated_at if inv else None),
            'cancelled_by': last.get('by') or (inv.delivery_updated_by if inv else ''),
            'cancel_reason': (inv.delivery_note if inv else '') or last.get('note') or ''}


def _dues(invoices):
    """{invoice id: still due}; an invoice that is settled is not in it."""
    from apps.financial.settlements import open_bills
    ids = [i.pk for i in invoices]
    if not ids:
        return {}
    return {b['id']: b['due'] for bills in open_bills('dealer', bill_ids=ids).values() for b in bills
            if b['kind'] == 'wholesale_invoice'}


def _bucket(**labels):
    return {**labels, 'orders': 0, 'units': 0, **{k: ZERO for k in MONEY_KEYS + BILL_KEYS}}


def _matches_product(items, text):
    return any(text in str(i.get(k) or '').lower() for i in items for k in ('name', 'code', 'sku', 'barcode', 'brand', 'modelNo'))


def _int(value, default, top):
    try:
        return max(1, min(int(value), top))
    except (TypeError, ValueError):
        return default


def build_order_report(qs, params):
    product = (params.get('product') or '').strip().lower()
    orders = [o for o in qs if not product or _matches_product(_items(o), product)]
    live = {o.invoice_id: o.invoice for o in orders if o.invoice_id and _invoice_bills(o.invoice)}
    dues = _dues(live.values())

    totals = _bucket()
    customers, days, statuses, products, rows, seen = {}, {}, {}, {}, [], set()
    for o in orders:
        items = _items(o)
        lines = [_line(i) for i in items]
        summary = (o.details or {}).get('summary') or {}
        amount = {key: _money(summary[name]) if summary.get(name) is not None else sum((ln[key] for ln in lines), ZERO)
                  for key, name in (('gross', 'subtotal'), ('discount', 'totalDiscount'), ('tax', 'totalGst'))}
        net, units, view = _money(o.total_amount), sum(ln['units'] for ln in lines), order_view(o.status)
        amount['cancelled_value' if view == 'cancelled' else 'order_value'] = net

        inv = live.get(o.invoice_id)
        bill = {}
        if inv is not None:
            grand, paid, due = _money(inv.grand_total), _money(inv.paid_amount), _money(dues.get(str(inv.pk)))
            bill = {'billed_value': grand, 'paid': paid, 'outstanding': due,
                    'credited': max(ZERO, grand - paid - due),
                    'unposted_value': ZERO if inv.is_posted_to_accounts else grand}
        counted = bill if inv is not None and inv.pk not in seen else {}
        seen.add(o.invoice_id)

        status = canonical_status(o.status)
        for bucket in (
            totals,
            customers.setdefault(o.dealer_id, _bucket(dealer=str(o.dealer_id), dealer_name=o.dealer.business_name,
                                                      dealer_code=o.dealer.dealer_code)),
            days.setdefault(o.order_date, _bucket(date=o.order_date)),
            statuses.setdefault((view, status), _bucket(view=view, status=status)),
        ):
            bucket['orders'] += 1
            bucket['units'] += units
            for key, value in {**amount, **counted}.items():
                bucket[key] += value

        if view != 'cancelled':  # goods actually ordered
            mine = set()
            for ln in lines:
                p = products.setdefault(ln['_key'], {**{k: ln[k] for k in ('code', 'name', 'brand', 'color', 'size')},
                                                     'orders': 0, 'units': 0, 'pending_units': 0, 'billed_units': 0,
                                                     'gross': ZERO, 'discount': ZERO, 'tax': ZERO, 'order_value': ZERO})
                p['orders'] += ln['_key'] not in mine
                mine.add(ln['_key'])
                p['units'] += ln['units']
                if view in ('pending', 'billed'):
                    p[f'{view}_units'] += ln['units']
                for key, source in (('gross', 'gross'), ('discount', 'discount'), ('tax', 'tax'), ('order_value', 'net')):
                    p[key] += ln[source]

        rows.append((o, {
            'id': str(o.pk), 'order_number': o.order_number, 'order_date': o.order_date, 'dealer': str(o.dealer_id),
            'dealer_name': o.dealer.business_name, 'dealer_code': o.dealer.dealer_code, 'status': status,
            'status_view': view, 'units': units, 'net': net,
            **{k: amount[k] for k in ('gross', 'discount', 'tax')},
            'invoice_number': o.invoice.invoice_number if o.invoice_id else '', 'billed_at': o.billed_at,
            'delivery_status': o.invoice.delivery_status if o.invoice_id else None,
            **{k: bill.get(k, ZERO) for k in ('billed_value', 'paid', 'outstanding')},
            'items': [{k: v for k, v in ln.items() if k != '_key'} for ln in lines],
        }))

    size = _int(params.get('page_size'), PAGE_SIZE, MAX_PAGE_SIZE)
    page = _int(params.get('page'), 1, 10 ** 6)
    by_value = lambda b: (-b['order_value'], str(b.get('dealer_name') or b.get('name') or ''))  # noqa: E731
    return {
        'count': len(rows), 'page': page, 'page_size': size,
        'results': [{**row, **_cancellation(o)} for o, row in rows[(page - 1) * size:page * size]],
        'totals': totals,
        'by_status': [statuses[k] for k in sorted(statuses)],
        'by_customer': sorted(customers.values(), key=by_value),
        'by_date': [days[k] for k in sorted(days, reverse=True)],
        'by_product': sorted(products.values(), key=by_value),
    }
