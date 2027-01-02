"""Supplier bill dues, supplier credits and credit adjustments: one place for all three.

A supplier bill (purchasing.PurchaseInvoice) is owed:

    grand_total
      - what its own purchase_payment rule books        (paid at entry)
      - live bill-to-bill Payment Voucher allocations   (metadata['bill_allocations'])
      - live credit adjustments allocated to it          (same metadata, credit_adjustment=True)
      - live purchase returns against it settled on Credit (each a Debit Note: Dr supplier payable)

Every one of those is also a debit on the supplier's payable in the ledger, so the bill dues add
up to the payable the ledger carries for the supplier's bills.

A supplier *credit* is a debit on the supplier's payable that no bill has taken yet:

  * purchase_return — a Credit-settled purchase return beyond what its own bill still owed
                      (a return after the bill was paid, or one with no original bill);
  * voucher         — a manual Payment / Journal voucher debiting the supplier's payable by more
                      than the bills it names: a PV's "On Account" advance, or a plain PV / JV
                      against the supplier's own ledger.

A credit adjustment (post_credit_adjustment) applies credits to open bills. It is a Journal
Voucher that debits and credits the same supplier payable (net zero on the ledger, so the
supplier's balance does not move), whose metadata names both sides:

    bill_allocations   [{kind, id, number, amount}]  -> lowers those bills' dues
    credit_allocations [{kind, id, number, amount}]  -> uses up those credits

Wholesale customers' advances and credit notes (dealer_credits.py) are applied to their bills by the same voucher on
the customer's receivable, with party kind 'dealer'; a retail customer's (customer_credits.py) by one
from the account that holds the credit to the bill's receivable, with party kind 'customer'.

Reversing it puts both back. A credit that an adjustment uses cannot be undone or shrunk (its
voucher reversed, its return cancelled, a payment reversed so a return's spare credit falls back
onto its own bill) until that adjustment is reversed — check_supplier_credits().
"""
from collections import defaultdict
from decimal import Decimal

from django.db import IntegrityError, transaction
from django.db.models import Q
from rest_framework import serializers

from .models import JournalEntry
from .services import AccountingError, audit, create_journal, money

ZERO = Decimal('0.00')
CREDIT_KINDS = ('purchase_return', 'voucher', 'collection', 'receipt', 'credit_note', 'sales_return')
ADJUSTMENT_REFERENCE_TYPE = 'CREDIT_ADJUSTMENT'
# Manual journals whose supplier lines are accounted elsewhere (opening balances / entries).
_NOT_CREDIT_EVENTS = ('opening_entry', 'opening_balance')


# ---------------------------------------------------------------------------
# Building blocks
# ---------------------------------------------------------------------------

def _live_allocation_journals():
    """Live manual journals that carry bill allocations (bill-to-bill PVs and credit adjustments)."""
    return (JournalEntry.objects.filter(status='POSTED', is_reversal=False, source_module='financial',
                                        metadata__has_key='bill_allocations')
            .only('id', 'entry_number', 'date', 'created_at', 'metadata').order_by('date', 'created_at'))


def bill_settlements(bill_ids=None, kind='purchase_invoice'):
    """{bill id: {'vouchers': [(number, date, amount)], 'adjustments': [(number, date, amount)]}}."""
    wanted = {str(b) for b in bill_ids} if bill_ids is not None else None
    out = defaultdict(lambda: {'vouchers': [], 'adjustments': []})
    if wanted is not None and not wanted:
        return out
    for je in _live_allocation_journals():
        meta = je.metadata or {}
        bucket = 'adjustments' if meta.get('credit_adjustment') else 'vouchers'
        for a in meta.get('bill_allocations') or []:
            if a.get('kind') != kind or (wanted is not None and a.get('id') not in wanted):
                continue
            out[a['id']][bucket].append((meta.get('settlement_number') or je.entry_number, je.date, money(a.get('amount'))))
    return out


def return_credit_amount(ret):
    """The part of a purchase return settled on Credit (set off against the supplier)."""
    return sum((money(s.get('amount')) for s in (ret.settlements or [])
                if str(s.get('mode') or '').upper() == 'CREDIT'), ZERO)


def live_credit_returns(supplier_ids=None, bill_ids=None):
    from apps.purchasing.models import PurchaseReturn
    qs = PurchaseReturn.objects.exclude(status='CANCELLED').filter(total_amount__gt=0)
    if supplier_ids is not None:
        qs = qs.filter(supplier_id__in=list(supplier_ids))
    if bill_ids is not None:
        qs = qs.filter(original_bill_id__in=list(bill_ids))
    return [r for r in qs.order_by('return_date', 'created_at') if return_credit_amount(r) > 0]


def paid_at_entry(pi):
    """Exactly what the purchase_payment rule books for this entry (0 for credit / unpaid)."""
    from .posting_rules import build_purchase_payment
    plan = build_purchase_payment(pi)
    return plan['lines'][0]['debit'] if plan else ZERO


def bill_dues(invoices):
    """{invoice pk: breakdown} for live Purchase Entries. A breakdown has total, paid_at_entry,
    vouchers / adjustments / returns (lists of (number, date, amount)), their sums, returned_applied
    (the part of the return credits the bill could take), return_excess (the rest — a supplier
    credit), paid (everything that lowered the bill) and due (never below zero)."""
    invoices = list(invoices)
    if not invoices:
        return {}
    ids = [pi.pk for pi in invoices]
    settled = bill_settlements(ids)
    returns = defaultdict(list)
    for r in live_credit_returns(bill_ids=ids):
        returns[r.original_bill_id].append((r.return_number, r.return_date, return_credit_amount(r), r))
    out = {}
    for pi in invoices:
        total = money(pi.grand_total)
        s = settled.get(str(pi.pk)) or {'vouchers': [], 'adjustments': []}
        at_entry = paid_at_entry(pi)
        by_vouchers = sum((a for _, _, a in s['vouchers']), ZERO)
        by_adjustments = sum((a for _, _, a in s['adjustments']), ZERO)
        rets = returns.get(pi.pk, [])
        returned = sum((a for _, _, a, _ in rets), ZERO)
        room = max(total - at_entry - by_vouchers - by_adjustments, ZERO)
        applied = min(returned, room)
        out[pi.pk] = {
            'total': total, 'paid_at_entry': at_entry,
            'vouchers': s['vouchers'], 'paid_by_vouchers': by_vouchers,
            'adjustments': s['adjustments'], 'adjusted': by_adjustments,
            'returns': [(n, d, a) for n, d, a, _ in rets], 'returned': returned,
            'returned_applied': applied, 'return_excess': returned - applied,
            '_return_rows': [r for *_, r in rets],
            'paid': at_entry + by_vouchers + by_adjustments + applied,
            'due': max(total - at_entry - by_vouchers - by_adjustments - applied, ZERO),
        }
    return out


# ---------------------------------------------------------------------------
# Credits
# ---------------------------------------------------------------------------

def _payable_ids(supplier, accounts=None):
    """(own ledger id or None, control-account ids) a supplier's payable postings can sit on."""
    from .account_statement import control_account_ids
    own = supplier.ledger_account_id
    return own, control_account_ids('supplier', [own] if own else [])


def _credit_usage(supplier_id):
    """{(kind, id): amount used} by live credit adjustments of this supplier."""
    used = defaultdict(lambda: ZERO)
    for meta in (JournalEntry.objects.filter(status='POSTED', is_reversal=False, source_module='financial',
                                             metadata__credit_adjustment=True,
                                             metadata__party__id=str(supplier_id))
                 .values_list('metadata', flat=True)):
        for c in (meta or {}).get('credit_allocations') or []:
            used[(c.get('kind'), str(c.get('id')))] += money(c.get('amount'))
    return used


def _voucher_credits(supplier):
    """[(journal, amount)] — manual journals debiting this supplier's payable beyond their bills."""
    from .models import LedgerEntry
    own, control = _payable_ids(supplier)
    party_q = Q(journal_entry__metadata__party__id=str(supplier.pk))
    q = Q(account_id__in=list(control)) & party_q
    if own:
        q |= Q(account_id=own)
    net = defaultdict(lambda: ZERO)
    journals = {}
    lines = (LedgerEntry.objects.filter(q, journal_entry__status='POSTED', journal_entry__is_reversal=False,
                                        journal_entry__is_deleted=False,
                                        journal_entry__source_module__in=('', 'financial'))
             .exclude(journal_entry__source_event__in=_NOT_CREDIT_EVENTS)
             .select_related('journal_entry'))
    for le in lines:
        je = le.journal_entry
        # Filtered here, not in SQL: exclude(metadata__credit_adjustment=True) would also drop
        # every journal WITHOUT the key (NOT NULL is NULL in SQL).
        if (je.metadata or {}).get('credit_adjustment'):
            continue
        journals[je.pk] = je
        net[je.pk] += money(le.debit) - money(le.credit)
    out = []
    for pk, amount in net.items():
        je = journals[pk]
        allocated = sum((money(a.get('amount')) for a in (je.metadata or {}).get('bill_allocations') or []), ZERO)
        left = amount - allocated
        if left > 0:
            out.append((je, left))
    out.sort(key=lambda x: (x[0].date, x[0].created_at))
    return out


def _outside(branch_id, branch_ids):
    """True when a credit belongs to a branch the caller may not use. A credit with no branch
    (a head-office voucher) is supplier-level money and stays visible."""
    return branch_ids is not None and branch_id is not None and str(branch_id) not in {str(b) for b in branch_ids}


def supplier_credits(supplier, branch_ids=None, include_gone=False):
    """Credits of one supplier that can still be adjusted against its bills, oldest first:
    [{kind, id, number, date, ref, amount, used, available, narration}]."""
    from apps.purchasing.models import PurchaseInvoice
    used = _credit_usage(supplier.pk)
    rows = []

    # Purchase returns: what their bill could not take (or all of it, with no live bill).
    returns = live_credit_returns(supplier_ids=[supplier.pk])
    bill_ids = {r.original_bill_id for r in returns if r.original_bill_id}
    live_bills = {pi.pk: pi for pi in PurchaseInvoice.objects.filter(pk__in=bill_ids)
                  .exclude(status__in=('DRAFT', 'CANCELLED'))} if bill_ids else {}
    dues = bill_dues(live_bills.values())
    excess = {}
    for pk, d in dues.items():
        left = d['return_excess']
        # The excess belongs to the latest returns of the bill (the earlier ones fitted the due).
        for r in reversed(d['_return_rows']):
            if left <= 0:
                break
            take = min(left, return_credit_amount(r))
            excess[r.pk] = take
            left -= take
    for r in returns:
        credit = return_credit_amount(r)
        amount = excess.get(r.pk, ZERO) if r.original_bill_id in live_bills else credit
        if amount <= 0:
            continue
        if _outside(r.branch_id, branch_ids):
            continue
        rows.append({'kind': 'purchase_return', 'id': str(r.pk), 'number': r.return_number, 'date': r.return_date,
                     'ref': r.original_bill_number or '', 'amount': amount,
                     'narration': (f"Return against {r.original_bill_number} (bill already settled)"
                                   if r.original_bill_number else 'Return without an original bill')})

    for je, amount in _voucher_credits(supplier):
        if _outside(je.branch_id, branch_ids):
            continue
        meta = je.metadata or {}
        on_account = 'bill_allocations' in meta
        rows.append({'kind': 'voucher', 'id': str(je.pk), 'number': je.entry_number, 'date': je.date,
                     'ref': meta.get('reference') or je.source_number or '', 'amount': amount,
                     'narration': 'On account (advance) on a bill-to-bill payment' if on_account
                     else (je.narration or 'Voucher against the supplier ledger')[:200]})

    seen = set()
    for row in rows:
        key = (row['kind'], row['id'])
        seen.add(key)
        row['used'] = min(used.get(key, ZERO), row['amount'])
        row['available'] = row['amount'] - row['used']
        row['overused'] = max(used.get(key, ZERO) - row['amount'], ZERO)
    rows.sort(key=lambda r: (r['date'], r['number']))
    # Credits an adjustment still uses that no longer exist at all (their source was undone).
    rows_gone = [{'kind': k, 'id': i, 'overused': amount} for (k, i), amount in used.items()
                 if (k, i) not in seen and amount > 0]
    if include_gone:
        return rows, rows_gone
    return rows


def check_supplier_credits(supplier, action):
    """Refuse an action (raise -> its transaction rolls back) that leaves a live credit adjustment
    using more of a credit than the credit now is — e.g. reversing a payment so that a return's
    "beyond the bill" credit, already adjusted elsewhere, shrinks back onto its own bill."""
    if supplier is None:
        return
    rows, gone = supplier_credits(supplier, include_gone=True)
    bad = [r for r in rows if r['overused'] > Decimal('0.004')] + gone
    if bad:
        names = ', '.join(sorted({n for r in bad for n, _ in credit_usage_of(r['kind'], r['id'])}))[:200]
        raise AccountingError(f"{action} would undo supplier credit that {names or 'a credit adjustment'} has "
                              f"already set against bills. Reverse that adjustment first.")


def credit_usage_of(kind, source_id):
    """[(adjustment journal number, amount)] of live adjustments using this credit."""
    out = []
    for je in (JournalEntry.objects.filter(status='POSTED', is_reversal=False, source_module='financial',
                                           metadata__credit_adjustment=True)
               .only('entry_number', 'metadata')):
        for c in (je.metadata or {}).get('credit_allocations') or []:
            if c.get('kind') == kind and str(c.get('id')) == str(source_id):
                out.append((je.entry_number, money(c.get('amount'))))
    return out


# ---------------------------------------------------------------------------
# Credit adjustment
# ---------------------------------------------------------------------------

class CreditPickSerializer(serializers.Serializer):
    kind = serializers.ChoiceField(choices=CREDIT_KINDS)
    id = serializers.UUIDField()
    amount = serializers.DecimalField(max_digits=14, decimal_places=2, min_value=Decimal('0.01'))


class CreditAdjustmentSerializer(serializers.Serializer):
    party_kind = serializers.ChoiceField(choices=('supplier', 'dealer', 'customer'), required=False, default='supplier')
    party = serializers.UUIDField()
    date = serializers.DateField()
    narration = serializers.CharField(required=False, allow_blank=True, default='', max_length=500)
    idempotency_key = serializers.CharField(max_length=100)
    credits = CreditPickSerializer(many=True)
    allocations = serializers.ListField(child=serializers.DictField(), allow_empty=False)

    def validate(self, attrs):
        from .settlements import AllocationSerializer
        ser = AllocationSerializer(data=attrs['allocations'], many=True)
        ser.is_valid(raise_exception=True)
        attrs['allocations'] = ser.validated_data
        if not attrs['credits']:
            raise serializers.ValidationError('Pick the credit(s) to adjust.')
        ids = [str(a['bill']) for a in attrs['allocations']]
        if len(ids) != len(set(ids)):
            raise serializers.ValidationError('A bill appears more than once in this adjustment.')
        keys = [(c['kind'], str(c['id'])) for c in attrs['credits']]
        if len(keys) != len(set(keys)):
            raise serializers.ValidationError('A credit appears more than once in this adjustment.')
        billed = sum((a['amount'] for a in attrs['allocations']), ZERO)
        credited = sum((c['amount'] for c in attrs['credits']), ZERO)
        if billed != credited:
            raise serializers.ValidationError(
                f"The bills take ₹{billed:,.2f} but the credits picked total ₹{credited:,.2f}. They must match.")
        return attrs


def post_credit_adjustment(data, user=None, branch=None, branch_ids=None):
    """Apply a supplier's credits / a wholesale customer's advances to their open bills.
    Returns (journal, created)."""
    from . import customer_credits, dealer_credits
    from .settlements import _checked_bills, _party_models, _party_row, dealer_receivable, supplier_payable

    key = data['idempotency_key'].strip()[:100]
    existing = JournalEntry.all_objects.filter(idempotency_key=key).first()
    if existing:
        return existing, False
    kind = data.get('party_kind') or 'supplier'
    dealer, customer = kind == 'dealer', kind != 'supplier'
    model = _party_models()[kind]
    party = model.objects.filter(pk=data['party']).first()
    if party is None:
        raise AccountingError(f"That {'customer' if customer else 'supplier'} was not found.")
    who = _party_row(kind, party)
    word = 'advance' if customer else 'credit'

    with transaction.atomic():
        # One adjustment / payment of this party at a time: dues and credits are recomputed
        # under the lock, so two screens cannot spend the same credit or overpay a bill.
        model.objects.select_for_update().filter(pk=party.pk).first()
        again = JournalEntry.all_objects.filter(idempotency_key=key).first()
        if again:  # the same save finished while this one waited for the lock
            return again, False
        bills = _checked_bills(kind, party.pk, data, branch_ids)
        if dealer and dealer_credits.held_bill_ids([b['id'] for b in bills.values() if b['kind'] == dealer_credits.INVOICE_KIND]):
            raise AccountingError('One of the selected bills is waiting for delivery and is not in Accounts yet. '
                                  'Mark it Delivered first.')
        credits = {'dealer': dealer_credits.dealer_credits, 'customer': customer_credits.customer_credits}.get(
            kind, supplier_credits)
        available = {(c['kind'], c['id']): c for c in credits(party, branch_ids=branch_ids)}
        if kind == 'customer':  # each credit's own account: Customer Advances or the receivable
            sources_at = customer_credits.credit_accounts([c['id'] for c in data['credits']])
        else:
            sources_at = defaultdict(lambda: dealer_receivable(party) if dealer else supplier_payable(party))
        # What uses the credit up / what settles the bill: a receivable is debited / credited,
        # a payable the other way round.
        use, settle = ('debit', 'credit') if customer else ('credit', 'debit')
        lines, bill_allocs, credit_allocs = [], [], []
        for c in data['credits']:
            credit = available.get((c['kind'], str(c['id'])))
            if credit is None or credit['available'] <= 0:
                raise AccountingError(f'One of the picked {word}s is no longer available (already adjusted, '
                                      f'reversed or cancelled). Reload the {word}s.')
            if c['amount'] > credit['available']:
                raise AccountingError(f"₹{c['amount']:,.2f} from {credit['number']} is more than its available "
                                      f"{word} ₹{credit['available']:,.2f}.")
            credit_allocs.append({'kind': c['kind'], 'id': str(c['id']), 'number': credit['number'],
                                  'amount': str(c['amount'])})
            lines.append({'account': sources_at[str(c['id'])], 'debit': ZERO, 'credit': ZERO, use: c['amount'],
                          'memo': f"{'Credit note' if c['kind'] in (dealer_credits.NOTE_KIND, customer_credits.NOTE_KIND) else word.capitalize() + ' from'} "
                                  f"{credit['number']} adjusted"[:255]})
        sources = ', '.join(c['number'] for c in credit_allocs)
        for a in data['allocations']:
            bill = bills[str(a['bill'])]
            bill_allocs.append({'kind': bill['kind'], 'id': bill['id'], 'number': bill['number'],
                                'amount': str(a['amount'])})
            lines.append({'account': bill['account_id'], 'debit': ZERO, 'credit': ZERO, settle: a['amount'],
                          'memo': ' · '.join(x for x in (f"Adjusted against {bill['number']}"
                                                         + (f" (bill {bill['ref']})" if bill['ref'] else ''),
                                                         a.get('narration') or '') if x)[:255]})
        total = sum((a['amount'] for a in data['allocations']), ZERO)
        narration = (data.get('narration') or '').strip() or \
            f"{word.capitalize()} adjustment — {who['name']}: {sources} against {', '.join(b['number'] for b in bill_allocs)}"
        try:
            entry = create_journal(
                lines=lines, date=data['date'], voucher_type_code='JV', narration=narration[:500],
                source_module='financial', source_event='voucher', source_number=who['name'][:80],
                reference_type=ADJUSTMENT_REFERENCE_TYPE, user=user, idempotency_key=key, branch=branch,
                metadata={'credit_adjustment': True, 'bill_allocations': bill_allocs, 'credit_allocations': credit_allocs,
                          'party': {'kind': kind, 'id': str(party.pk), 'name': who['name'], 'code': who['code'] or ''}},
            )
        except IntegrityError:  # same key saved concurrently
            return JournalEntry.all_objects.get(idempotency_key=key), False
        dealer_credits.move_bills_paid(bill_allocs, 1)
    audit('CREDIT_ADJUSTED', 'journal', entry.pk,
          f"{entry.entry_number} {'customer' if customer else 'supplier'} {who['name']}: ₹{total} of {sources} adjusted against "
          f"{', '.join(b['number'] for b in bill_allocs)}", user=user,
          after={'bill_allocations': bill_allocs, 'credit_allocations': credit_allocs})
    return entry, True


def serialize_credit(row):
    return {**row, 'date': row['date'].isoformat() if row['date'] else None,
            'amount': str(row['amount']), 'used': str(row['used']), 'available': str(row['available'])}
