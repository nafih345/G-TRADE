"""Purchase-side accounting reconciliation report: READ ONLY, it never writes.

    python manage.py accounting purchase-audit [--supplier SUP-1001]

Run it on a production database (or a copy) before correcting any historical record. Every
finding names the documents / journals involved and the safe correction; nothing is changed
automatically. The checks:

  journals          missing / stale / mismatched journals of Purchase Entries, entry payments,
                    purchase returns and POs (integration.reconcile_source: the posting rules
                    re-run against the live journal — "mismatched" covers a wrong account);
  duplicates        more than one live journal for one source document;
  unbalanced        posted journals whose debits and credits differ (never forced to balance);
  allocations       Payment Voucher / adjustment allocations naming a bill that is cancelled,
                    deleted or belongs to another supplier;
  overpaid_bills    bills whose payments + adjustments exceed the bill;
  return_supplier   purchase returns whose supplier differs from their original bill's;
  unattributed      manual vouchers on the shared Sundry Creditors control account with no party
                    (they lower the control account but no supplier's statement shows them);
  supplier_balances Supplier Outstanding vs its AP sub-ledger (purchasing.supplier_balances);
  credits           supplier credits not yet adjusted against bills (information).
"""
from collections import defaultdict
from decimal import Decimal

from django.db import transaction
from django.db.models import Count, Sum

from .models import JournalEntry, LedgerEntry

ZERO = Decimal('0.00')
PURCHASE_SOURCES = ('purchasing.purchase_invoice', 'purchasing.purchase_payment', 'purchasing.purchase_return',
                    'purchasing.purchase_order')


def _s(v):
    return str(v) if v is not None else None


def audit_purchases(supplier_code=None, limit=200):
    """The report. Runs in a transaction that is always rolled back: even a lazy default (an
    account mapping seeded on first use while a posting rule is re-run) is never kept."""
    with transaction.atomic():
        try:
            return _audit(supplier_code, limit)
        finally:
            transaction.set_rollback(True)


def _audit(supplier_code, limit):
    from apps.purchasing.models import PurchaseInvoice, PurchaseReturn, Supplier
    from apps.purchasing.supplier_balances import reconcile as supplier_reconcile
    from .account_statement import control_account_ids
    from .integration import reconcile_source
    from .supplier_credits import bill_dues, supplier_credits

    suppliers = Supplier.all_objects.filter(is_deleted=False)
    if supplier_code:
        suppliers = suppliers.filter(supplier_code=supplier_code)
    supplier_ids = set(suppliers.values_list('pk', flat=True))
    out = {}

    # 1. Journals vs documents (posting rules re-run, read only).
    out['journals'] = []
    for key in PURCHASE_SOURCES:
        r = reconcile_source(key, limit=limit)
        out['journals'].append({k: r[k] for k in ('source_key', 'label', 'documents', 'posted', 'missing', 'stale',
                                                  'mismatched', 'errors', 'historical_unposted', 'start_date')})

    # 2. Duplicate live journals for one source document.
    out['duplicates'] = [
        {'source': f"{d['source_module']}.{d['source_event']}", 'reference_id': _s(d['reference_id']), 'count': d['n']}
        for d in JournalEntry.objects.filter(status='POSTED', is_reversal=False, is_deleted=False,
                                             reference_id__isnull=False, source_module='purchasing')
        .values('source_module', 'source_event', 'reference_id').annotate(n=Count('id')).filter(n__gt=1)[:limit]]

    # 3. Unbalanced posted journals (any module: the trial balance depends on all of them).
    out['unbalanced'] = [
        {'entry': r['entry_number'], 'status': r['status'], 'source': f"{r['source_module']}.{r['source_event']}",
         'debit': _s(r['dr']), 'credit': _s(r['cr']), 'confirmed_opening': bool((r['metadata'] or {}).get('unbalanced'))}
        for r in JournalEntry.objects.filter(status__in=JournalEntry.LEDGER_STATUSES, is_deleted=False)
        .values('id', 'entry_number', 'status', 'source_module', 'source_event', 'metadata')
        .annotate(dr=Sum('lines__debit'), cr=Sum('lines__credit')).exclude(dr=None)
        if r['dr'] != r['cr']][:limit]

    # 4. Allocations naming a dead bill or another supplier's bill.
    bills = {str(pi.pk): pi for pi in PurchaseInvoice.all_objects.all().only(
        'id', 'invoice_number', 'supplier_id', 'status', 'is_deleted', 'grand_total')}
    out['allocations'] = []
    for je in JournalEntry.objects.filter(status='POSTED', is_reversal=False, source_module='financial',
                                          metadata__has_key='bill_allocations').order_by('date'):
        meta = je.metadata or {}
        party = (meta.get('party') or {}).get('id')
        for a in meta.get('bill_allocations') or []:
            if a.get('kind') != 'purchase_invoice':
                continue
            pi = bills.get(str(a.get('id')))
            problem = ('bill not found' if pi is None else
                       'bill deleted' if pi.is_deleted else
                       f'bill {pi.status.lower()}' if pi.status in ('DRAFT', 'CANCELLED') else
                       'bill belongs to another supplier' if party and str(pi.supplier_id) != str(party) else None)
            if problem:
                out['allocations'].append({'entry': je.entry_number, 'date': je.date, 'bill': a.get('number'),
                                           'amount': a.get('amount'), 'problem': problem,
                                           'fix': 'Reverse the voucher and post it again against the right bill.'})

    # 5. Overpaid bills (before the due is floored at zero).
    live = [pi for pi in PurchaseInvoice.objects.exclude(status__in=('DRAFT', 'CANCELLED'))
            .filter(supplier_id__in=supplier_ids, grand_total__gt=0)]
    dues = bill_dues(live)
    out['overpaid_bills'] = []
    for pi in live:
        d = dues[pi.pk]
        over = d['paid_at_entry'] + d['paid_by_vouchers'] + d['adjusted'] - d['total']
        if over > 0:
            out['overpaid_bills'].append({'bill': pi.invoice_number, 'total': _s(d['total']), 'overpaid_by': _s(over),
                                          'vouchers': [n for n, _, _ in d['vouchers']],
                                          'adjustments': [n for n, _, _ in d['adjustments']]})

    # 6. Returns whose supplier is not their bill's supplier.
    out['return_supplier'] = [
        {'return': r.return_number, 'bill': r.original_bill_number, 'return_supplier': _s(r.supplier_id),
         'bill_supplier': _s(r.original_bill.supplier_id),
         'fix': 'Cancel the return (stock and journal are reversed) and enter it again against the right bill.'}
        for r in PurchaseReturn.all_objects.filter(original_bill__isnull=False, is_deleted=False)
        .exclude(status='CANCELLED').select_related('original_bill')
        if r.original_bill.supplier_id != r.supplier_id][:limit]

    # 7. Manual vouchers on the control account with no party.
    control = control_account_ids('supplier')
    rows = (LedgerEntry.objects.filter(account_id__in=list(control), journal_entry__status='POSTED',
                                       journal_entry__is_reversal=False, journal_entry__is_deleted=False,
                                       journal_entry__source_module__in=('', 'financial'))
            .exclude(journal_entry__source_event__in=('opening_entry', 'opening_balance', 'party_opening'))
            .exclude(journal_entry__metadata__has_key='party')
            .select_related('journal_entry', 'account').order_by('journal_entry__date'))
    out['unattributed'] = [
        {'entry': le.journal_entry.entry_number, 'date': le.journal_entry.date, 'account': le.account.code,
         'debit': _s(le.debit), 'credit': _s(le.credit), 'narration': le.journal_entry.narration[:120],
         'fix': "Correct the voucher (Transaction Report → Edit) onto the supplier's own ledger, "
                'or settle it bill-to-bill, so the supplier statement shows it.'}
        for le in rows[:limit]]

    # 8. Supplier Outstanding vs ledger (dry run of `accounting supplier-balances`).
    out['supplier_balances'] = supplier_reconcile(supplier_code, commit=False)

    # 9. Credits still to adjust (information, not an error).
    credits = []
    for s in suppliers.order_by('supplier_code'):
        for c in supplier_credits(s):
            if c['available'] > 0:
                credits.append({'supplier': s.supplier_code, 'name': s.name, 'kind': c['kind'], 'number': c['number'],
                                'date': c['date'], 'available': _s(c['available'])})
    out['credits'] = credits

    problems = defaultdict(int)
    for j in out['journals']:
        for k in ('missing', 'stale', 'mismatched', 'errors'):
            problems[f"journals.{k}"] += len(j[k])
    for k in ('duplicates', 'unbalanced', 'allocations', 'overpaid_bills', 'return_supplier', 'unattributed',
              'supplier_balances'):
        problems[k] = len(out[k])
    out['summary'] = {'problems': dict(problems), 'total_problems': sum(problems.values()),
                      'credits_to_adjust': len(credits)}
    return out
