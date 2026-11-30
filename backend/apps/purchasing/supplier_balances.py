"""Supplier Outstanding vs the supplier's AP sub-ledger.

Supplier.outstanding_balance is the figure the supplier screens show. Purchase Entry create /
edit / cancel move it by exactly what the entry's purchase journals leave on the payable
(posting_rules.purchase_payable); bill-to-bill Payment Vouchers and purchase-return credit
settlements move it by their own amounts. For a supplier whose whole history is on the books it
therefore equals the AP sub-ledger balance.

Until 2026-11-25 every Purchase Entry edit added the entry's balance again (a cached supplier row
overwrote the reversal), so installations that edited credit entries carry inflated figures.
reconcile() lists them against the ledger and, with commit=True, sets the figure to the ledger
balance — but only for a supplier whose ledger is complete: it has its own sub-ledger, any typed
opening balance has been posted, every live entry of it is on the books and nothing of it is in
the posting-failure queue. Otherwise the ledger is not the whole truth and the supplier is left
alone (reported as skipped, with the reason).

    python manage.py accounting supplier-balances [--supplier SUP-1001] [--commit]
"""
from decimal import Decimal

from django.db import transaction
from django.db.models import Sum

from .models import PurchaseInvoice, Supplier


def ledger_balance(supplier):
    """Credit-normal balance of the supplier's own AP sub-ledger; None without one."""
    from apps.financial.models import JournalEntry, LedgerEntry
    if not supplier.ledger_account_id:
        return None
    agg = LedgerEntry.objects.filter(account_id=supplier.ledger_account_id,
                                     journal_entry__status__in=JournalEntry.LEDGER_STATUSES,
                                     journal_entry__is_deleted=False).aggregate(dr=Sum('debit'), cr=Sum('credit'))
    return ((agg['cr'] or Decimal('0')) - (agg['dr'] or Decimal('0'))).quantize(Decimal('0.01'))


def _incomplete_reasons(supplier):
    """Why this supplier's ledger cannot be taken as its whole balance ([] = it can)."""
    from apps.financial.models import JournalEntry, PostingFailure
    from apps.financial.posting_rules import purchase_payable
    from apps.financial.services import live_entry
    reasons = []
    acc = supplier.ledger_account
    if acc is None:
        return ['no own AP sub-ledger (postings sit on the control account)']
    if acc.opening_balance and not live_entry('financial', 'opening_balance', acc.pk):
        reasons.append(f'typed opening balance {acc.opening_balance} not posted')
    entries = list(PurchaseInvoice.objects.filter(supplier=supplier).exclude(status__in=('DRAFT', 'CANCELLED')))
    booked = set(JournalEntry.objects.filter(source_module='purchasing', source_event='purchase_invoice',
                                             status='POSTED', is_reversal=False,
                                             reference_id__in=[e.pk for e in entries]).values_list('reference_id', flat=True))
    unbooked = [e.invoice_number for e in entries if e.pk not in booked and purchase_payable(e)]
    if unbooked:
        reasons.append(f'{len(unbooked)} entr(y/ies) not on the books (e.g. {unbooked[0]})')
    if PostingFailure.objects.filter(status='OPEN', reference_id__in=[e.pk for e in entries]).exists():
        reasons.append('open posting failure(s)')
    return reasons


def reconcile(supplier_code=None, commit=False):
    """Rows for every supplier whose Outstanding differs from its AP sub-ledger. Dry run unless
    commit; a commit only touches suppliers with action 'set', each guarded on the figure it read."""
    qs = Supplier.objects.select_related('ledger_account').order_by('supplier_code')
    if supplier_code:
        qs = qs.filter(supplier_code=supplier_code)
    rows = []
    for s in qs:
        ledger = ledger_balance(s)
        field = (s.outstanding_balance or Decimal('0')).quantize(Decimal('0.01'))
        if ledger is not None and ledger == field:
            continue
        reasons = _incomplete_reasons(s)
        row = {'supplier': s.supplier_code, 'name': s.name, 'outstanding': str(field),
               'ledger': None if ledger is None else str(ledger),
               'difference': None if ledger is None else str(field - ledger),
               'action': 'skip' if reasons else 'set', 'reasons': reasons, 'applied': False}
        if commit and not reasons:
            with transaction.atomic():
                row['applied'] = bool(Supplier.all_objects.filter(pk=s.pk, outstanding_balance=s.outstanding_balance)
                                      .update(outstanding_balance=ledger))
        rows.append(row)
    return rows
