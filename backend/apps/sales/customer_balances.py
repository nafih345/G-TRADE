"""Sales → Reports → Customer Sales Ledger & Balances, and Reports → Customers Of Sales.

One row per customer: what they were billed in the chosen dates (Tax Invoices and Orders — a
quotation isn't a sale, a cancelled bill never happened) and what they owe right now. The owed
figures always cover every open bill the customer has, whatever the dates, because a balance
from last month is still owed today. Outstanding is read from the bills themselves
(net − paid, paid = every receipt), not Customer.outstanding_balance, which nothing keeps current.

Two queries whatever the customer count: the bills in range, and every bill still open.
"""
from collections import OrderedDict
from datetime import date
from decimal import Decimal

from django.db.models import F

from .models import is_real_customer_name

SALE_TYPES = ('INVOICE', 'ORDER')
_CENT = Decimal('0.01')
_FIELDS = ('id', 'customer_id', 'customer_name', 'customer__name', 'customer__patient_code', 'customer__phone',
           'document_type', 'invoice_date', 'net_amount', 'paid_amount', 'discount_amount')


def _money(value):
    return str(Decimal(str(value or 0)).quantize(_CENT))


def _parse_date(value):
    try:
        return date.fromisoformat(str(value or '').strip()[:10])
    except ValueError:
        return None


def _key_and_identity(row):
    if row['customer_id']:
        name = row['customer_name'] if is_real_customer_name(row['customer_name']) else row['customer__name']
        return str(row['customer_id']), {
            'customer_id': str(row['customer_id']), 'name': name or row['customer__name'] or '',
            'code': row['customer__patient_code'] or '', 'phone': row['customer__phone'] or ''}
    name = row['customer_name'] if is_real_customer_name(row['customer_name']) else ''
    name = (name or 'Walk-in Customer').strip()
    return f'name:{name.lower()}', {'customer_id': '', 'name': name, 'code': '', 'phone': ''}


def build_customer_balances(base_qs, params):
    sales = base_qs.filter(document_type__in=SALE_TYPES).exclude(status='CANCELLED')
    in_range = sales
    start, end = _parse_date(params.get('date_from')), _parse_date(params.get('date_to'))
    if start:
        in_range = in_range.filter(invoice_date__gte=start)
    if end:
        in_range = in_range.filter(invoice_date__lte=end)
    open_bills = sales.filter(net_amount__gt=F('paid_amount'))

    zero = Decimal('0')
    rows = OrderedDict()

    def row_for(r):
        key, identity = _key_and_identity(r)
        if key not in rows:
            rows[key] = {**identity, 'bills': 0, 'invoices': 0, 'orders': 0, 'billed': zero, 'discount': zero,
                         'paid': zero, 'invoice_due': zero, 'order_balance': zero, 'open_bills': 0,
                         'last_bill_date': ''}
        return rows[key]

    for r in in_range.order_by('-invoice_date').values(*_FIELDS):
        row = row_for(r)
        row['bills'] += 1
        row['invoices' if r['document_type'] == 'INVOICE' else 'orders'] += 1
        row['billed'] += r['net_amount'] or zero
        row['discount'] += r['discount_amount'] or zero
        row['paid'] += min(r['paid_amount'] or zero, r['net_amount'] or zero)
        day = r['invoice_date'].isoformat() if r['invoice_date'] else ''
        if day > row['last_bill_date']:
            row['last_bill_date'] = day

    for r in open_bills.values(*_FIELDS):
        due = max((r['net_amount'] or zero) - (r['paid_amount'] or zero), zero)
        if due <= 0:
            continue
        row = row_for(r)
        row['open_bills'] += 1
        row['invoice_due' if r['document_type'] == 'INVOICE' else 'order_balance'] += due

    out = []
    for row in rows.values():
        outstanding = row['invoice_due'] + row['order_balance']
        out.append({**row, 'billed': _money(row['billed']), 'discount': _money(row['discount']),
                    'paid': _money(row['paid']), 'invoice_due': _money(row['invoice_due']),
                    'order_balance': _money(row['order_balance']), 'outstanding': _money(outstanding)})
    out.sort(key=lambda r: (-Decimal(r['outstanding']), -Decimal(r['billed']), r['name'].lower()))
    return out
