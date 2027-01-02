"""Wholesale customer (Dealer) advances that can be applied to bills.

An advance is money on the customer's receivable that no bill has taken yet:

  * voucher    — an opening advance (party_openings.py), or a manual Receipt / Journal Voucher that
                 credits the customer's ledger by more than the bills it names;
  * collection — a receipt kept On Account, or one whose wholesale bill was cancelled afterwards
                 (the money stays on the customer's account).

Money given back or charged by a manual voucher on the customer's ledger (a refund) uses up the
advances, oldest first, so it can't also be applied to a bill.

supplier_credits.post_credit_adjustment applies them: one Journal Voucher debiting and crediting the
same receivable. The customer's balance doesn't move (the advance lowered it when it came in); the
bills' paid / due figures and the advances' available amounts do. Reversing the voucher undoes it,
and check_dealer_credits() / guard_adjusted_invoice() refuse anything that would pull an applied
advance, or the bill it paid, out from under it.
"""
from collections import defaultdict
from decimal import Decimal

from django.db.models import Q
from django.utils import timezone

from .models import LedgerEntry
from .services import AccountingError, money
from .supplier_credits import _credit_usage, _outside, bill_settlements, credit_usage_of

ZERO = Decimal('0.00')
INVOICE_KIND = 'wholesale_invoice'
_NOT_ADVANCE_EVENTS = ('opening_entry', 'opening_balance')
_CANCELLED = ('cancelled', 'canceled', 'void')


def _voucher_rows(dealer):
    """(advances [(journal, amount)], total taken back) from manual vouchers on the receivable."""
    from .account_statement import control_account_ids
    from .party_openings import ADVANCE, SOURCE_EVENT, info_of
    own = dealer.ledger_account_id
    q = Q(account_id__in=list(control_account_ids('dealer', [own] if own else [])),
          journal_entry__metadata__party__id=str(dealer.pk))
    if own:
        q |= Q(account_id=own)
    net, journals = defaultdict(lambda: ZERO), {}
    for le in (LedgerEntry.objects.filter(q, journal_entry__status='POSTED', journal_entry__is_reversal=False,
                                          journal_entry__is_deleted=False,
                                          journal_entry__source_module__in=('', 'financial'))
               .exclude(journal_entry__source_event__in=_NOT_ADVANCE_EVENTS).select_related('journal_entry')):
        je = le.journal_entry
        if (je.metadata or {}).get('credit_adjustment'):
            continue
        if je.source_event == SOURCE_EVENT and info_of(je).get('balance_type') != ADVANCE:
            continue  # an opening receivable is a bill
        journals[je.pk] = je
        net[je.pk] += money(le.credit) - money(le.debit)
    advances, taken_back = [], ZERO
    for pk, amount in net.items():
        left = amount - sum((money(a.get('amount')) for a in (journals[pk].metadata or {}).get('bill_allocations') or []), ZERO)
        if left > 0:
            advances.append((journals[pk], left))
        elif amount < 0:
            taken_back -= amount
    return advances, taken_back


def _collections(dealer):
    """[(collection, its cancelled bill's number or '')] holding money no bill has."""
    from apps.sales.models import WholesaleInvoice, WholesalePaymentCollection
    from .accounting_catalog import is_credit_method
    rows = [c for c in WholesalePaymentCollection.objects.filter(dealer_id=dealer.pk)
            if money(c.amount_paid) > 0 and not is_credit_method(c.payment_method)]
    numbers = {c.invoice_number for c in rows if c.invoice_number}
    cancelled = {n for n, status in WholesaleInvoice.objects.filter(invoice_number__in=numbers)
                 .values_list('invoice_number', 'status') if (status or '').strip().lower() in _CANCELLED} if numbers else set()
    return [(c, c.invoice_number or '') for c in rows if not c.invoice_number or c.invoice_number in cancelled]


def finish_rows(party_id, rows, taken_back, branch_ids=None):
    """Advance rows with what is used / available, oldest first, and the used ones that no longer
    exist: (rows, gone). `taken_back` (refunds) uses the advances up, oldest first."""
    used = _credit_usage(party_id)
    rows.sort(key=lambda r: (r['date'], r['number']))
    seen = set()
    for row in rows:
        key = (row['kind'], row['id'])
        seen.add(key)
        mine = used.get(key, ZERO)
        row['overused'] = max(mine - row['amount'], ZERO)
        left = max(row['amount'] - mine, ZERO)
        refund = min(left, taken_back)
        taken_back -= refund
        row['used'], row['available'] = row['amount'] - left + refund, left - refund
    gone = [{'kind': k, 'id': i, 'overused': amount} for (k, i), amount in used.items()
            if (k, i) not in seen and amount > 0]
    # Branch filter last: refunds are matched against every advance, whoever is looking.
    rows = [{k: v for k, v in r.items() if k != '_branch'} for r in rows if not _outside(r['_branch'], branch_ids)]
    return rows, gone


def refuse_overused(rows, gone, action):
    bad = [r for r in rows if r['overused'] > Decimal('0.004')] + gone
    if bad:
        names = ', '.join(sorted({n for r in bad for n, _ in credit_usage_of(r['kind'], r['id'])}))[:200]
        raise AccountingError(f"{action} would undo an advance that {names or 'an adjustment'} has already applied "
                              f"to bills. Reverse that adjustment first.")


def dealer_credits(dealer, branch_ids=None, include_gone=False):
    """Advances of one wholesale customer, oldest first, in supplier_credits()' shape."""
    vouchers, taken_back = _voucher_rows(dealer)
    rows = []
    for je, amount in vouchers:
        meta = je.metadata or {}
        opening = bool(meta.get('party_opening'))
        rows.append({'kind': 'voucher', 'id': str(je.pk), 'number': je.entry_number, 'date': je.date,
                     'ref': meta.get('reference') or (meta.get('party_opening') or {}).get('ref_no') or '',
                     'amount': amount, '_branch': je.branch_id,
                     'narration': (je.narration or ('Opening advance' if opening else 'Voucher against the customer ledger'))[:200]})
    for c, bill in _collections(dealer):
        rows.append({'kind': 'collection', 'id': str(c.pk), 'number': c.receipt_number, 'date': c.payment_date,
                     'ref': bill, 'amount': money(c.amount_paid), '_branch': c.branch_id,
                     'narration': f'Received against {bill} (bill cancelled)' if bill
                     else ' · '.join(x for x in ('On account', c.payment_method, c.reference_note) if x)[:200]})
    rows, gone = finish_rows(dealer.pk, rows, taken_back, branch_ids)
    return (rows, gone) if include_gone else rows


def check_dealer_credits(dealer, action):
    """Refuse an action (raise -> its transaction rolls back) that leaves an adjustment using more
    of an advance than there now is."""
    if dealer is not None:
        rows, gone = dealer_credits(dealer, include_gone=True)
        refuse_overused(rows, gone, action)


def open_dealer_bills(dealer, branch_ids=None):
    """Open bills an advance can go on: not those held until delivery, which aren't on the books."""
    from .settlements import open_bills
    bills = open_bills('dealer', party_ids=[dealer.pk], branch_ids=branch_ids).get(dealer.pk, [])
    held = held_bill_ids([b['id'] for b in bills if b['kind'] == INVOICE_KIND])
    return [b for b in bills if b['id'] not in held]


def held_bill_ids(bill_ids):
    from apps.sales.models import WholesaleInvoice
    if not bill_ids:
        return set()
    return {str(pk) for pk in WholesaleInvoice.objects.filter(pk__in=bill_ids, is_posted_to_accounts=False)
            .values_list('pk', flat=True)}


def shift_wholesale_paid(invoice_id, delta):
    """Move a wholesale bill's paid / due / status. update(): only the running totals change, the
    invoice's own posting is untouched."""
    from apps.sales.models import WholesaleInvoice
    inv = WholesaleInvoice.all_objects.select_for_update().get(pk=invoice_id)
    paid = max(money(inv.paid_amount) + delta, ZERO)
    due = max(money(inv.grand_total) - paid, ZERO)
    WholesaleInvoice.all_objects.filter(pk=inv.pk).update(
        paid_amount=paid, due_amount=due, status='Paid' if due <= 0 else 'Partial', updated_at=timezone.now())


def move_bills_paid(allocations, sign):
    """An adjustment posted (+1) / reversed (-1): move Total Paid on its wholesale and retail bills.
    Opening and supplier bills need nothing, their dues are read from the live vouchers."""
    for a in allocations or []:
        if a.get('kind') == INVOICE_KIND:
            shift_wholesale_paid(a['id'], sign * money(a.get('amount')))
        elif a.get('kind') == 'invoice':
            from apps.sales.views import _shift_invoice_paid
            _shift_invoice_paid(a['id'], sign * money(a.get('amount')))


def invoice_adjustments(invoice_id, kind=INVOICE_KIND):
    """[(adjustment number, date, amount)] of advances applied to one bill."""
    got = bill_settlements([invoice_id], kind=kind).get(str(invoice_id))
    return got['adjustments'] if got else []


def guard_adjusted_invoice(old, *, billing, total=None, party_id=None, kind=INVOICE_KIND):
    """Refuse a change that leaves an applied advance with nowhere to sit: the bill cancelled,
    drafted or deleted, moved to another customer, or cut below the advance. Returns the amount
    applied (0 when there is none)."""
    rows = invoice_adjustments(old.pk, kind)
    if not rows:
        return ZERO
    applied = sum((a for _, _, a in rows), ZERO)
    names = ', '.join(sorted({n for n, _, _ in rows}))
    why = None
    if not billing:
        why = 'it can’t be cancelled, drafted or deleted'
    elif party_id is not None and str(party_id) != str(old.dealer_id if kind == INVOICE_KIND else old.customer_id):
        why = 'its customer can’t be changed'
    elif total is not None and money(total) < applied:
        why = f'its total can’t go below {applied:,.2f}'
    if why:
        raise AccountingError(f"An advance of {applied:,.2f} was applied to {old.invoice_number} by {names}, so {why}. "
                              f"Reverse that adjustment first.")
    return applied
