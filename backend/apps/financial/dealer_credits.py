"""Wholesale customer (Dealer) advances and credit notes that can be applied to bills.

An advance is money on the customer's receivable that no bill has taken yet:

  * voucher    — an opening advance (party_openings.py), or a manual Receipt / Journal Voucher that
                 credits the customer's ledger by more than the bills it names;
  * collection — a receipt kept On Account, or one whose wholesale bill was cancelled afterwards
                 (the money stays on the customer's account);
  * credit_note — a credit note / return (sales.WholesaleReturn) beyond what its own bill still owed:
                 a note on a paid bill, or the whole note once that bill is cancelled or gone. What
                 the bill could take already lowers its due (settlements.open_bills).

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

from .models import JournalEntry, LedgerEntry
from .services import AccountingError, money
from .supplier_credits import _credit_usage, _outside, bill_settlements, credit_usage_of

ZERO = Decimal('0.00')
INVOICE_KIND = 'wholesale_invoice'
NOTE_KIND = 'credit_note'
_NOT_ADVANCE_EVENTS = ('opening_entry', 'opening_balance')
_CANCELLED = ('cancelled', 'canceled', 'void')
_NOT_BILLED = (*_CANCELLED, 'draft')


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


def note_credits(ret):
    """True when a wholesale return credits the customer (a replacement moves no money)."""
    return 'replace' not in (ret.action_taken or '').lower() and money(ret.return_amount) > 0


def billed_invoices(numbers):
    """{invoice number: WholesaleInvoice} of the live bills among these numbers."""
    from apps.sales.models import WholesaleInvoice
    return {i.invoice_number: i for i in WholesaleInvoice.objects.filter(invoice_number__in=set(numbers))
            if (i.status or '').strip().lower() not in _NOT_BILLED and money(i.grand_total) > 0}


def note_room(number, exclude=None, lock=False):
    """(bill, credited, left): what the credit notes on a wholesale bill come to, and what it can
    still take. A cancelled, draft or unknown bill takes nothing; bill is None when there is none."""
    from apps.sales.models import WholesaleInvoice, WholesaleReturn
    bills = WholesaleInvoice.objects.select_for_update() if lock else WholesaleInvoice.objects
    bill = bills.filter(invoice_number=number).first() if number else None
    if bill is None:
        return None, ZERO, ZERO
    credited = sum((money(r.return_amount) for r in WholesaleReturn.objects.filter(invoice_number=number).exclude(pk=exclude)
                    if note_credits(r)), ZERO)
    live = (bill.status or '').strip().lower() not in _NOT_BILLED
    return bill, credited, max(money(bill.grand_total) - credited, ZERO) if live else ZERO


def guard_note_size(ret, old=None):
    """Refuse a credit note that takes its bill's notes above the bill's total. Runs inside the
    save's transaction and holds the bill, so two notes saved together can't both fit. An older
    note that is already too large can still be corrected downwards, or have its reason changed."""
    amount = money(ret.return_amount) if note_credits(ret) else ZERO
    if old is not None and old.invoice_number == ret.invoice_number:
        if amount <= (money(old.return_amount) if note_credits(old) else ZERO):
            return
    if not amount:
        return
    bill, credited, left = note_room(ret.invoice_number, exclude=ret.pk, lock=True)
    if bill is None:
        raise AccountingError(f"Bill {ret.invoice_number} was not found, so a credit note can't be made against it.")
    if (bill.status or '').strip().lower() in _NOT_BILLED:
        raise AccountingError(f"Bill {bill.invoice_number} is {bill.status.strip().lower()}, so a credit note can't be made against it.")
    if amount > left:
        already = f" and {credited:,.2f} is already credited" if credited else ''
        raise AccountingError(f"A credit note can't be larger than its bill: {bill.invoice_number} is "
                              f"{money(bill.grand_total):,.2f}{already}, so at most {left:,.2f} can be credited.")


def guard_bill_covers_notes(old, total):
    """Refuse cutting a bill below the credit notes already made against it."""
    if money(total) < money(old.grand_total):
        credited = note_room(old.invoice_number)[1]
        if money(total) < credited:
            raise AccountingError(f"Credit notes of {credited:,.2f} were made against {old.invoice_number}, so its total "
                                  f"can't go below that. Change or void the credit note first.")


def _credit_notes(dealer):
    """[(credit note, amount its own bill could not take, that bill is live)]."""
    from apps.sales.models import WholesaleReturn
    mine = [r for r in WholesaleReturn.objects.filter(dealer_id=dealer.pk) if note_credits(r)]
    if not mine:
        return []
    bills = billed_invoices(r.invoice_number for r in mine)
    on_bill = defaultdict(list)
    for r in WholesaleReturn.objects.filter(invoice_number__in=list(bills)).order_by('return_date', 'created_at'):
        if note_credits(r):
            on_bill[r.invoice_number].append(r)
    spare = {}
    for number, notes in on_bill.items():
        room = max(money(bills[number].grand_total) - money(bills[number].paid_amount), ZERO)
        for r in notes:  # the earlier notes went on the bill first
            taken = min(money(r.return_amount), room)
            room -= taken
            spare[r.pk] = money(r.return_amount) - taken
    rows = [(r, spare.get(r.pk, money(r.return_amount)), r.invoice_number in bills) for r in mine]
    return [row for row in rows if row[1] > 0]


def _booked_notes(note_ids):
    """Ids of the credit notes whose journal is live."""
    if not note_ids:
        return set()
    return {str(i) for i in JournalEntry.objects.filter(
        source_module='sales', source_event='wholesale_return', status='POSTED', is_reversal=False,
        reference_id__in=[str(n) for n in note_ids]).values_list('reference_id', flat=True)}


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
        raise AccountingError(f"{action} would undo an advance or credit that {names or 'an adjustment'} has already applied "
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
    notes = _credit_notes(dealer)
    # The check after a change (include_gone) runs before the books catch up on commit, so it goes
    # by the notes alone; only what is on the books can be picked.
    booked = None if include_gone else _booked_notes([r.pk for r, _, _ in notes])
    for r, amount, billed in notes:
        if booked is not None and str(r.pk) not in booked:
            continue
        rows.append({'kind': NOTE_KIND, 'id': str(r.pk), 'number': r.return_number, 'date': r.return_date,
                     'ref': r.invoice_number, 'amount': amount, '_branch': r.branch_id,
                     'narration': f"{r.action_taken or 'Credit note'} on {r.invoice_number} "
                                  f"({'beyond what the bill still owed' if billed else 'the bill is cancelled'})"[:200]})
    rows, gone = finish_rows(dealer.pk, rows, taken_back, branch_ids)
    return (rows, gone) if include_gone else rows


def check_dealer_credits(dealer, action):
    """Refuse an action (raise -> its transaction rolls back) that leaves an adjustment using more
    of an advance than there now is."""
    if dealer is not None and _credit_usage(dealer.pk):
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
        raise AccountingError(f"An advance or credit of {applied:,.2f} was applied to {old.invoice_number} by {names}, so {why}. "
                              f"Reverse that adjustment first.")
    return applied
