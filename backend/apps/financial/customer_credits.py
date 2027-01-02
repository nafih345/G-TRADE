"""Retail customer (sales.Customer) advances and credit notes that can be applied to later bills.

An advance is a receipt (sales.Payment) kept On Account, or one whose bill was cancelled afterwards.
posting_rules books both to Customer Advances, not to the receivable, so applying one
(supplier_credits.post_credit_adjustment) is a Journal Voucher: Dr Customer Advances / Cr the bill's
receivable. No money moves; the bill's Total Paid goes up as with any later receipt. Money on a live
order is that order's own advance and isn't offered here.

A credit note is the Credit part of a Sales Return. It credited the receivable, but unlike a wholesale
one it lowers no bill by itself: a retail bill's due is its net less Total Paid. So all of it is free
until applied, to the bill it came from or to any other.

An unattached refund (a negative receipt) uses up both, oldest first.
"""
from decimal import Decimal

from .dealer_credits import _credit_usage, finish_rows, invoice_adjustments, refuse_overused
from .models import JournalEntry
from .services import money
from .supplier_credits import return_credit_amount

ZERO = Decimal('0.00')
INVOICE_KIND = 'invoice'
CREDIT_KIND = 'receipt'
NOTE_KIND = 'sales_return'


def _free_receipts(customer_id):
    """Live receipts of the customer that no live bill or order holds."""
    from apps.sales.models import Payment
    from apps.sales.payment_corrections import is_live
    return [p for p in Payment.objects.filter(customer_id=customer_id).select_related('invoice')
            if is_live(p) and (p.invoice_id is None or p.invoice.is_deleted
                               or (p.invoice.status or '').upper() == 'CANCELLED')]


def _credit_returns(customer_id):
    """[(live Sales Return, its Credit part)]."""
    from apps.sales.models import SalesReturn
    rows = [(r, return_credit_amount(r)) for r in
            SalesReturn.objects.filter(customer_id=customer_id).exclude(status='CANCELLED')]
    return [row for row in rows if row[1] > 0]


def credit_accounts(source_ids):
    """{receipt / sales return id: the customer account its live journal credited}. One that is not on
    the books has none."""
    from .account_statement import control_account_ids
    from .mapping import resolve_role
    accounts = control_account_ids('customer')
    advances = accounts - {resolve_role('RETAIL_RECEIVABLE').pk}
    out = {}
    for je in JournalEntry.objects.filter(source_module='sales', source_event__in=('payment', 'sales_return'),
                                          status='POSTED', is_reversal=False, reference_id__in=[str(i) for i in source_ids]) \
            .prefetch_related('lines'):
        allowed = advances if je.source_event == 'payment' else accounts
        line = next((l for l in je.lines.all() if l.credit > 0 and l.account_id in allowed), None)
        if line is not None:
            out[str(je.reference_id)] = line.account_id
    return out


def customer_credits(customer, branch_ids=None, include_gone=False):
    """Advances and credit notes of one retail customer, oldest first, in supplier_credits()' shape."""
    rows, taken_back = [], ZERO
    receipts, returns = _free_receipts(customer.pk), _credit_returns(customer.pk)
    # The check after a change (include_gone) runs before the books catch up on commit, so it goes
    # by the documents alone; only what is on the books can be picked.
    booked = None if include_gone else credit_accounts([p.pk for p in receipts] + [r.pk for r, _ in returns])
    for p in receipts:
        amount = money(p.amount)
        if amount <= 0:
            taken_back -= amount
            continue
        if booked is not None and str(p.pk) not in booked:
            continue
        bill = p.invoice.invoice_number if p.invoice_id else ''
        rows.append({'kind': CREDIT_KIND, 'id': str(p.pk), 'number': p.receipt_no or 'Receipt', 'date': p.payment_date,
                     'ref': bill, 'amount': amount, '_branch': p.branch_id,
                     'narration': f'Received against {bill} (cancelled)' if bill
                     else ' · '.join(x for x in ('On account', p.method, p.notes) if x)[:200]})
    for r, amount in returns:
        if booked is not None and str(r.pk) not in booked:
            continue
        bill = r.original_invoice_number
        rows.append({'kind': NOTE_KIND, 'id': str(r.pk), 'number': r.return_number, 'date': r.return_date,
                     'ref': bill, 'amount': amount, '_branch': r.branch_id,
                     'narration': f'Credit note for goods returned from {bill}' if bill else 'Credit note for returned goods'})
    rows, gone = finish_rows(customer.pk, rows, taken_back, branch_ids)
    return (rows, gone) if include_gone else rows


def check_customer_credits(customer, action):
    """Refuse an action (raise -> its transaction rolls back) that pulls an applied advance away."""
    if customer is not None and (used := _credit_usage(customer.pk)):
        rows, gone = customer_credits(customer, include_gone=True)
        held = sum((money(p.amount) for p in _free_receipts(customer.pk)), ZERO) \
            + sum((amount for _, amount in _credit_returns(customer.pk)), ZERO)
        if sum(used.values(), ZERO) > max(held, ZERO):
            # A refund of more than what is left unapplied: no single receipt is short, the total is.
            gone = gone + [{'kind': k, 'id': i} for (k, i), amount in used.items() if amount > 0]
        refuse_overused(rows, gone, action)


def applied_advances(invoice_id):
    """[(adjustment number, date, amount)] of advances applied to one retail bill."""
    return invoice_adjustments(invoice_id, INVOICE_KIND)


def applied_total(invoice_id):
    return sum((a for _, _, a in applied_advances(invoice_id)), ZERO)
