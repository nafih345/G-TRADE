"""Retail bill arithmetic: Service Master tax settings, line amounts, the bill-level discount.

The server's copy of the rules New Sale uses (frontend mirror: src/utils/billMath.js — keep the two
in step; both have tests on the same figures). InvoiceViewSet runs every New Sale save through
`compute_bill`, so the stored lines, the header totals and the journal built from them always
agree, whatever the browser sent.

Rules
- A line: gross = qty x price; its own discount comes off gross; then its share of the bill-level
  discount (coupon / overall discount) comes off too, so tax is charged on the discounted base.
  Exclusive tax: tax = base x rate, total = base + tax. Inclusive tax (a price that already
  contains the tax): total = base, tax = base - base / (1 + rate).
- The bill-level discount is split over the lines in proportion to each line's amount after its
  own discount; rounding residue goes to the largest line, so the shares add up exactly.
- Every figure is rounded half-up to 2 places per line; the header totals are sums of the lines.
- A Service Master service is taxed only when its Tax Applicable switch is ON (default OFF, 0%).
"""
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

ZERO = Decimal('0.00')
CENT = Decimal('0.01')
HUNDRED = Decimal('100')

TAX_EXCLUSIVE = 'EXCLUSIVE'
TAX_INCLUSIVE = 'INCLUSIVE'
TAX_TYPES = (TAX_EXCLUSIVE, TAX_INCLUSIVE)


def dec(value, default=ZERO):
    """Decimal from any number-ish value ('', None, 'abc' -> default). Floats go through str()."""
    if value is None or value == '':
        return default
    if isinstance(value, Decimal):
        return value
    try:
        return Decimal(str(value).strip())
    except (InvalidOperation, ValueError, TypeError):
        return default


def money(value):
    return dec(value).quantize(CENT, rounding=ROUND_HALF_UP)


def service_tax_config(service):
    """(applicable, rate, tax_type) a Service Master row bills at. OFF -> 0%, whatever is stored."""
    if service is None:
        return False, ZERO, TAX_EXCLUSIVE
    applicable = bool(getattr(service, 'tax_applicable', False))
    rate = dec(getattr(service, 'tax_percentage', 0)) if applicable else ZERO
    tax_type = str(getattr(service, 'tax_type', '') or TAX_EXCLUSIVE).upper()
    if tax_type not in TAX_TYPES:
        tax_type = TAX_EXCLUSIVE
    if rate <= 0:
        return False, ZERO, TAX_EXCLUSIVE
    return True, rate, tax_type


def line_amounts(qty, price, discount=ZERO, rate=ZERO, inclusive=False, bill_share=ZERO):
    """One bill line. `discount` is the line's own (Rs) discount, `bill_share` its part of the
    bill-level discount. Discounts never take a line below zero."""
    qty, price, rate = dec(qty), dec(price), max(dec(rate), ZERO)
    gross = money(qty * price)
    disc = min(max(money(discount), ZERO), max(gross, ZERO))
    after_line = gross - disc
    share = min(max(money(bill_share), ZERO), max(after_line, ZERO))
    base = after_line - share
    if inclusive and rate > 0:
        taxable = money(base * HUNDRED / (HUNDRED + rate))
        tax = base - taxable
        total = base
    else:
        taxable = base
        tax = money(base * rate / HUNDRED)
        total = base + tax
    return {'gross': gross, 'discount': disc, 'bill_share': share, 'taxable': taxable,
            'tax': tax, 'total': total, 'rate': rate, 'inclusive': bool(inclusive and rate > 0)}


def allocate(total, weights):
    """Split `total` over `weights` (a list) in proportion; residue to the largest weight."""
    total = money(total)
    weights = [max(dec(w), ZERO) for w in weights]
    wsum = sum(weights, ZERO)
    if total <= 0 or wsum <= 0:
        return [ZERO for _ in weights]
    parts = [money(total * w / wsum) for w in weights]
    biggest = max(range(len(weights)), key=lambda i: weights[i])
    parts[biggest] += total - sum(parts, ZERO)
    return parts


def compute_bill(lines, bill_discount=ZERO):
    """`lines`: dicts with qty, price, discount, rate, inclusive. Returns (line results, totals).
    The bill-level discount is capped at what the lines leave after their own discounts."""
    first = [line_amounts(l.get('qty'), l.get('price'), l.get('discount'), l.get('rate'), l.get('inclusive'))
             for l in lines]
    room = sum((r['gross'] - r['discount'] for r in first), ZERO)
    bill_discount = min(max(money(bill_discount), ZERO), max(room, ZERO))
    shares = allocate(bill_discount, [r['gross'] - r['discount'] for r in first])
    out = [line_amounts(l.get('qty'), l.get('price'), l.get('discount'), l.get('rate'), l.get('inclusive'), share)
           for l, share in zip(lines, shares)]
    totals = {
        'gross': sum((r['gross'] for r in out), ZERO),
        'line_discount': sum((r['discount'] for r in out), ZERO),
        'bill_discount': sum((r['bill_share'] for r in out), ZERO),
        'taxable': sum((r['taxable'] for r in out), ZERO),
        'tax': sum((r['tax'] for r in out), ZERO),
        'net': sum((r['total'] for r in out), ZERO),
    }
    totals['discount'] = totals['line_discount'] + totals['bill_discount']
    return out, totals
