"""Opening balance of one wholesale customer (Dealer) or supplier, entered on its own form.

Accounts → Opening Entries records a whole business's starting position in one entry per branch.
This module is the per-party version: typed while creating the customer / supplier, or added to an
existing one later. It keeps no table of its own: the record IS its journal (source
financial.party_opening, reference_id = the party, details in metadata['party_opening']), so the
ledger, the statements and this record can never disagree. The unique index on live source journals
(uniq_live_journal_per_source) lets a party have at most one live opening balance.

What is booked
--------------
  customer RECEIVABLE  OB  Dr customer ledger       / Cr Opening balance equity
                       + when some of it was already received: an RV settling that much of it
                         (Dr Cash/Bank / Cr customer ledger), linked both ways
  customer ADVANCE     RV  Dr Cash / Bank           / Cr customer ledger
  supplier PAYABLE     OB  Dr Opening balance equity / Cr supplier ledger   (never a receipt)
  supplier ADVANCE     PV  Dr supplier ledger       / Cr Cash / Bank
  either ADVANCE whose money is already inside the opening cash / bank figure (payment method
  OPENING): OB against Opening balance equity, because a voucher would count that cash twice.

A receivable / payable is an open bill (opening_entries.opening_bill_lines adds it), so Outstanding,
the party ledger and the Receipt / Payment Voucher "Bill to Bill" screens treat it like any bill. A
advance is a credit (supplier_credits.py / dealer_credits.py) that can be adjusted against later bills.

Changing one reverses its journal and posts a new one; nothing is edited or deleted. It is refused
while another voucher has settled it. Every step is written to the Financial audit log.
"""
import datetime
from decimal import Decimal
from types import SimpleNamespace

from django.db import transaction
from django.db.models import Sum
from django.utils import timezone

from .models import ChartOfAccount, FinancialAuditLog, JournalEntry, LedgerEntry, OpeningEntryLine
from .services import AccountingError, audit, create_journal, live_entry, money, reverse_entry

ZERO = Decimal('0.00')
SOURCE_MODULE, SOURCE_EVENT = 'financial', 'party_opening'
RECEIPT_KEY = 'party_opening_receipt'  # on an RV made from a receivable: the opening journal's id
AUDIT_TYPE = 'party_opening'
KINDS = ('dealer', 'supplier')
OWED, ADVANCE = {'dealer': 'RECEIVABLE', 'supplier': 'PAYABLE'}, 'ADVANCE'
OPENING_METHOD = 'OPENING'
# A cheque needs its own details: take it on the Receipt / Payment Voucher screen instead.
METHODS = ('Cash', 'Bank Transfer', 'UPI', 'Card')
TYPE_LABELS = {'RECEIVABLE': 'Receivable', 'PAYABLE': 'Payable', 'ADVANCE': 'Advance'}


class PartyOpeningError(AccountingError):
    pass


class PartyOpeningConflict(PartyOpeningError):
    """The opening balance changed since the screen loaded it."""


# ---------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------

def _model(kind):
    from .settlements import _party_models
    if kind not in KINDS:
        raise PartyOpeningError("Opening balances are kept for a 'dealer' (wholesale customer) or a 'supplier'.")
    return _party_models()[kind]


def _party(kind, pk, lock=False):
    qs = _model(kind).objects.filter(pk=pk)
    party = (qs.select_for_update() if lock else qs).first()
    if party is None or getattr(party, 'is_deleted', False):
        raise PartyOpeningError('That customer was not found.' if kind == 'dealer' else 'That supplier was not found.')
    return party


def _ledger(kind, party):
    from .settlements import dealer_receivable, supplier_payable
    return dealer_receivable(party) if kind == 'dealer' else supplier_payable(party)


def info_of(je):
    return (je.metadata or {}).get('party_opening') or {}


def live_journals(kind=None, party_ids=None, bill_ids=None, branch_ids=None):
    qs = JournalEntry.objects.filter(source_module=SOURCE_MODULE, source_event=SOURCE_EVENT, status='POSTED',
                                     is_reversal=False, is_deleted=False)
    if kind:
        qs = qs.filter(metadata__party__kind=kind)
    if party_ids is not None:
        qs = qs.filter(reference_id__in=[str(p) for p in party_ids])
    if bill_ids is not None:
        qs = qs.filter(pk__in=bill_ids)
    if branch_ids is not None:
        qs = qs.filter(branch_id__in=[str(b) for b in branch_ids])
    return qs


def _party_line(je, kind):
    """The journal line on the party's own side (the other one is equity or cash / bank)."""
    account_id = info_of(je).get('ledger_account')
    return next((l for l in je.lines.all() if str(l.account_id) == str(account_id)), None)


def bill_lines(kind, party_ids=None, bill_ids=None, lock=False, branch_ids=None):
    """Live receivable / payable openings in the shape of an OpeningEntryLine, for
    opening_entries.opening_bill_lines. Their id as a bill is the journal's id."""
    if kind not in KINDS:
        return []
    qs = live_journals(kind, party_ids, bill_ids, branch_ids).filter(
        metadata__party_opening__balance_type=OWED[kind])
    if lock:
        list(qs.select_for_update())
    out = []
    for je in qs.prefetch_related('lines__account__account_group', 'lines__account__parent_account'):
        line = _party_line(je, kind)
        if line is None:
            continue
        party = je.metadata['party']
        out.append(SimpleNamespace(
            pk=je.pk, category='PAYABLE' if kind == 'supplier' else 'RECEIVABLE', party_kind=kind,
            party_id=party['id'], party_name=party['name'], debit=line.debit, credit=line.credit,
            bill_amount=None, bill_reference=je.entry_number, bill_date=je.date, due_date=None,
            account=line.account, position=1, entry_id=je.pk,
            entry=SimpleNamespace(number=je.entry_number, opening_date=je.date, created_at=je.created_at,
                                  branch_id=je.branch_id)))
    return out


def advances(kind, branch_ids=None):
    """{party pk: advance still unused} from live opening advances, net of what credit adjustments
    applied to bills."""
    if kind not in KINDS:
        return {}
    used = {}
    for meta in JournalEntry.objects.filter(status='POSTED', is_reversal=False, source_module='financial',
                                            metadata__credit_adjustment=True).values_list('metadata', flat=True):
        for c in (meta or {}).get('credit_allocations') or []:
            used[str(c.get('id'))] = used.get(str(c.get('id')), ZERO) + money(c.get('amount'))
    out = {}
    for je in live_journals(kind, branch_ids=branch_ids).filter(metadata__party_opening__balance_type=ADVANCE):
        left = money(je.total_amount) - used.get(str(je.pk), ZERO)
        if left > 0:
            out[je.reference_id] = left
    return out


def _touched(je):
    """(opening id, amount) pairs a voucher settles (an opening bill) or uses up (an opening advance)."""
    for key in ('bill_allocations', 'credit_allocations'):
        for a in (je.metadata or {}).get(key) or []:
            yield str(a.get('id')), money(a.get('amount'))


def _allocating(je_id):
    """[(journal, amount)] of the live vouchers that settled this opening bill / used this advance."""
    out = []
    for je in JournalEntry.objects.filter(status='POSTED', is_reversal=False, source_module='financial',
                                          metadata__has_key='bill_allocations').order_by('created_at'):
        amount = sum((a for i, a in _touched(je) if i == str(je_id)), ZERO)
        if amount:
            out.append((je, amount))
    return out


def _is_own_receipt(voucher, je):
    return (voucher.metadata or {}).get(RECEIPT_KEY) == str(je.pk)


def serialize(je, settled_by=None):
    """One live opening balance, with the vouchers that settled it."""
    info, party = info_of(je), (je.metadata or {}).get('party') or {}
    owed = info.get('balance_type') != ADVANCE
    vouchers = _allocating(je.pk) if settled_by is None else settled_by
    amount = money(je.total_amount)
    settled = sum((a for _, a in vouchers), ZERO)
    others = [v.entry_number for v, _ in vouchers if not _is_own_receipt(v, je)]
    code = je.voucher_type.code if je.voucher_type_id else ''
    return {
        'id': str(je.pk), 'entry_number': je.entry_number, 'voucher_type': code, 'party': party,
        'balance_type': info.get('balance_type', ''), 'balance_label': TYPE_LABELS.get(info.get('balance_type'), ''),
        'amount': str(amount), 'date': je.date.isoformat(), 'narration': info.get('narration', ''),
        'payment_method': info.get('payment_method', ''), 'bank_account': info.get('bank_account'),
        'ref_no': info.get('ref_no', ''), 'received': info.get('received') if any(_is_own_receipt(v, je) for v, _ in vouchers) else None,
        'settled': str(settled), 'due': str(amount - settled if owed else ZERO),
        'unused': str(ZERO if owed else amount - settled),
        'vouchers': ([{'id': str(je.pk), 'number': je.entry_number, 'type': code, 'amount': str(amount),
                       'date': je.date.isoformat(), 'automatic': True}] if code in ('RV', 'PV') else [])
        + [{'id': str(v.pk), 'number': v.entry_number, 'type': v.voucher_type.code if v.voucher_type_id else '',
            'amount': str(a), 'date': v.date.isoformat(), 'automatic': _is_own_receipt(v, je)} for v, a in vouchers],
        'locked_by': others,
    }


def list_openings(kind):
    settled = {}
    for v in JournalEntry.objects.filter(status='POSTED', is_reversal=False, source_module='financial',
                                         metadata__has_key='bill_allocations').select_related('voucher_type'):
        for opening_id, amount in _touched(v):
            settled.setdefault(opening_id, []).append((v, amount))
    return [serialize(je, settled.get(str(je.pk), [])) for je in
            live_journals(kind).select_related('voucher_type').order_by('date', 'created_at')]


def detail(kind, party_pk):
    party = _party(kind, party_pk)
    je = live_entry(SOURCE_MODULE, SOURCE_EVENT, party.pk)
    other = opening_entry_line(kind, party.pk)
    legacy = None if je else legacy_opening(kind, party)
    return {
        'kind': kind, 'party': str(party.pk), 'current': serialize(je) if je else None,
        'opening_entry': ({'number': other.entry.number, 'amount': str(other.debit or other.credit)} if other else None),
        'legacy': legacy and {**legacy['payload'], 'posted_as': legacy['journal'].entry_number if legacy['journal'] else ''},
        'history': [{'action': a.action, 'summary': a.summary, 'actor': a.actor_name, 'at': a.created_at.isoformat()}
                    for a in FinancialAuditLog.objects.filter(object_type=AUDIT_TYPE, object_id=str(party.pk))
                    .order_by('-created_at')[:20]],
    }


def opening_entry_line(kind, party_pk):
    """This party's row in a posted Opening Entry (Accounts → Opening Entries), if any."""
    return OpeningEntryLine.objects.filter(entry__status='POSTED', entry__is_deleted=False, party_kind=kind,
                                           party_id=str(party_pk)).select_related('entry').first()


def legacy_opening(kind, party):
    """An opening balance recorded the old way: a figure typed on the party / its ledger head, either
    never posted or posted by "Post opening balances" (an OB journal the bill screens cannot see)."""
    acc = party.ledger_account if party.ledger_account_id else None
    typed = money(acc.opening_balance) if acc is not None else ZERO
    journal = live_entry('financial', 'opening_balance', acc.pk) if acc is not None else None
    if journal is not None:
        line = journal.lines.filter(account=acc).first()
        typed = (line.debit - line.credit) * (1 if kind == 'dealer' else -1) if line else typed
    elif not typed and kind == 'dealer':
        typed = money(party.opening_balance)
    if not typed:
        return None
    date = journal.date if journal else ((acc.opening_balance_date if acc is not None else None)
                                         or timezone.localtime(party.created_at).date())
    return {'journal': journal, 'typed': typed, 'payload': {
        'balance_type': OWED[kind] if typed > 0 else ADVANCE, 'amount': str(abs(typed)), 'date': date.isoformat(),
        'payment_method': OPENING_METHOD if typed < 0 else '',
        'narration': journal.narration if journal else ''}}


# ---------------------------------------------------------------------------
# Input
# ---------------------------------------------------------------------------

def _amount(value, label):
    try:
        amount = money(str(value if value not in (None, '') else 0).replace(',', ''))
    except AccountingError:
        raise PartyOpeningError(f'{label} is not a number.')
    if amount < 0:
        raise PartyOpeningError(f'{label} cannot be negative. Choose the balance type instead.')
    if amount >= Decimal('10000000000'):  # Dealer / Supplier balances hold 10 digits
        raise PartyOpeningError(f'{label} is too large.')
    return amount


def _day(value, label):
    try:
        day = value if isinstance(value, datetime.date) else datetime.date.fromisoformat(str(value or '')[:10])
    except ValueError:
        raise PartyOpeningError(f'{label} must be a date (YYYY-MM-DD).')
    if day > timezone.localdate():
        raise PartyOpeningError(f'{label} cannot be in the future.')
    return day


def _pay(data, prefix, label):
    """Validated {method, bank_account, ref_no}: anything but Cash names its bank ledger."""
    from .settlements import _bank
    method = str(data.get(f'{prefix}method') or '').strip()
    if method not in METHODS:
        raise PartyOpeningError(f"{label}: choose the payment method ({', '.join(METHODS)}).")
    bank = str(data.get('bank_account') or '') if method != 'Cash' else ''
    if method != 'Cash' and not bank:
        raise PartyOpeningError(f'{label}: select the bank account for the {method} payment.')
    try:
        _bank({'method': method, 'bank_account': bank})
    except (ValueError, TypeError) as exc:
        raise PartyOpeningError(str(getattr(exc, 'messages', [exc])[0]))
    return {'payment_method': method, 'bank_account': bank or None, 'ref_no': str(data.get('ref_no') or '').strip()[:60]}


def parse(kind, data):
    """What the form sent, checked. Amount 0 / blank = no opening balance (returns None)."""
    if not isinstance(data, dict):
        raise PartyOpeningError('The opening balance must be an object.')
    amount = _amount(data.get('amount'), 'Opening balance')
    if not amount:
        return None
    btype = str(data.get('balance_type') or '').upper()
    if btype not in (OWED[kind], ADVANCE):
        raise PartyOpeningError(f"Balance type must be {TYPE_LABELS[OWED[kind]]} or Advance.")
    out = {'balance_type': btype, 'amount': str(amount), 'date': _day(data.get('date'), 'Opening balance date').isoformat(),
           'narration': str(data.get('narration') or '').strip()[:500], 'payment_method': '', 'bank_account': None,
           'ref_no': '', 'received': None}
    if btype == ADVANCE:
        if str(data.get('payment_method') or '').upper() == OPENING_METHOD:
            out['payment_method'] = OPENING_METHOD
        else:
            out.update(_pay(data, 'payment_', 'Advance'))
    elif kind == 'dealer':
        received = _amount(data.get('received_amount'), 'Amount received')
        if received > amount:
            raise PartyOpeningError('The amount received is more than the opening balance.')
        if received:
            out['received'] = {'amount': str(received), 'date': _day(data.get('received_date') or timezone.localdate(),
                                                                     'Receipt date').isoformat(),
                               **_pay(data, 'payment_', 'Amount received')}
            if out['received']['date'] < out['date']:
                raise PartyOpeningError('The receipt date is before the opening balance date.')
    return out


# ---------------------------------------------------------------------------
# Writing
# ---------------------------------------------------------------------------

def _ledger_balance(party, kind):
    """What the party's own ledger says it owes / is owed (None when it has no ledger of its own)."""
    if not party.ledger_account_id:
        return None
    agg = LedgerEntry.objects.filter(account_id=party.ledger_account_id, journal_entry__is_deleted=False,
                                     journal_entry__status__in=JournalEntry.LEDGER_STATUSES).aggregate(
        dr=Sum('debit'), cr=Sum('credit'))
    net = money(agg['dr']) - money(agg['cr'])
    return net if kind == 'dealer' else -net


def _signed(info):
    return money(info['amount']) * (-1 if info['balance_type'] == ADVANCE else 1) if info else ZERO


def _undo(kind, je, user, reason):
    """Reverse a live opening and the receipts it generated. Refused once other vouchers used it."""
    vouchers = _allocating(je.pk)
    others = [v.entry_number for v, _ in vouchers if not _is_own_receipt(v, je)]
    if others:
        raise PartyOpeningError(f"{je.entry_number} has already been {'used' if info_of(je).get('balance_type') == ADVANCE else 'settled'} by {', '.join(others[:5])}. "
                                f"Reverse {'that voucher' if len(others) == 1 else 'those vouchers'} first.")
    from .settlements import _check_credit_parties, on_voucher_reversed
    for v, _ in reversed(vouchers):
        reverse_entry(v, user=user, reason=reason)
        on_voucher_reversed(v)
    return lambda: (reverse_entry(je, user=user, reason=reason), _check_credit_parties(je))


def _post(kind, party, info, user, branch, replaces):
    from .accounting_catalog import payment_role
    from .mapping import resolve_role
    from .settlements import _bank, _party_row
    row = _party_row(kind, party)
    ledger, amount = _ledger(kind, party), money(info['amount'])
    label = f"Opening balance ({TYPE_LABELS[info['balance_type']].lower()})"
    cash = info['balance_type'] == ADVANCE and info['payment_method'] != OPENING_METHOD
    if cash:
        contra = _bank({'method': info['payment_method'], 'bank_account': info['bank_account']}) \
            or resolve_role(payment_role(info['payment_method']))
        code = 'RV' if kind == 'dealer' else 'PV'
        memo = ' '.join(x for x in (info['payment_method'], info['ref_no']) if x)
    else:
        contra, code, memo = resolve_role('OPENING_EQUITY'), 'OB', f"{label} — {row['name']}"
    # Owed by a customer, or paid ahead to a supplier: the party's ledger is debited.
    party_debit = (kind == 'dealer') == (info['balance_type'] != ADVANCE)
    party_line = {'account': ledger, 'debit': amount if party_debit else ZERO, 'credit': ZERO if party_debit else amount,
                  'memo': f"{label} — {row['name']}"}
    contra_line = {'account': contra, 'debit': ZERO if party_debit else amount, 'credit': amount if party_debit else ZERO,
                   'memo': memo}
    return create_journal(
        lines=[party_line, contra_line] if party_debit else [contra_line, party_line],
        date=info['date'], voucher_type_code=code, narration=info['narration'] or f"{label} — {row['name']}",
        source_module=SOURCE_MODULE, source_event=SOURCE_EVENT, reference_id=party.pk, source_number=row['name'][:80],
        reference_type={'RV': 'RECEIPT_VOUCHER', 'PV': 'PAYMENT_VOUCHER'}.get(code, 'PARTY_OPENING'),
        branch=branch, user=user,
        metadata={'party': {'kind': kind, 'id': str(party.pk), 'name': row['name'], 'code': row['code'] or ''},
                  'party_opening': {**info, 'ledger_account': str(ledger.pk), **({'replaces': replaces} if replaces else {})}})


def _post_receipt(party, je, info, user, branch):
    """The Receipt Voucher for the part of a receivable already received: an ordinary bill-to-bill
    receipt against this opening bill, tagged with the opening it came from."""
    from .settlements import SettlementInputSerializer, _settle_receipt
    got = info['received']
    ser = SettlementInputSerializer(data={
        'party_kind': 'dealer', 'party': str(party.pk), 'date': got['date'], 'idempotency_key': f'party-opening:{je.pk}',
        'narration': info['narration'] or f'Received against opening balance {je.entry_number} — {party.business_name}',
        'allocations': [{'bill': str(je.pk), 'amount': got['amount']}],
        'payments': [{'method': got['payment_method'], 'amount': got['amount'], 'bank_account': got['bank_account'],
                      'ref_no': got['ref_no']}]})
    ser.is_valid(raise_exception=True)
    number, _ = _settle_receipt(ser.validated_data, user, branch=branch)
    receipt = JournalEntry.objects.get(status='POSTED', is_reversal=False, metadata__settlement_number=number)
    receipt.metadata = {**receipt.metadata, RECEIPT_KEY: str(je.pk), 'reference': je.entry_number}
    receipt.save(update_fields=['metadata', 'updated_at'])
    return receipt


def save(kind, party_pk, data, user=None, branch=None, reason='', check_date=None):
    """Make the party's opening balance exactly `data` (amount 0 = none). Returns its detail().

    Saving the same thing twice changes nothing, so a double click or a retry is safe. `expected`
    in data (the journal id the screen loaded, blank = none) refuses to overwrite someone else's
    change. `check_date(date)` applies the caller's voucher back-dating rule to cash vouchers."""
    with transaction.atomic():
        party = _party(kind, party_pk, lock=True)
        info = parse(kind, data)
        current = live_entry(SOURCE_MODULE, SOURCE_EVENT, party.pk, lock=True)
        before = info_of(current) if current else None
        if before and before.get('received') and not any(_is_own_receipt(v, current) for v, _ in _allocating(current.pk)):
            before = {**before, 'received': None}  # its receipt was reversed on its own since
        keys = ('balance_type', 'amount', 'date', 'payment_method', 'bank_account', 'ref_no', 'received')
        same_money = bool(info and before) and all(info[k] == before.get(k) for k in keys)
        if (not info and not current and not legacy_opening(kind, party)) or (
                same_money and info['narration'] == before.get('narration', '')):
            return detail(kind, party.pk)
        if 'expected' in data and str(data.get('expected') or '') != (str(current.pk) if current else ''):
            raise PartyOpeningConflict('This opening balance was changed by someone else. Reload it and try again.')
        if same_money:  # only the words changed: no figure moves, so nothing is reversed
            current.narration = info['narration'] or f"Opening balance — {current.metadata['party']['name']}"
            current.metadata = {**current.metadata, 'party_opening': {**before, 'narration': info['narration']}}
            current.save(update_fields=['narration', 'metadata', 'updated_at'])
            audit('PARTY_OPENING_NARRATION', AUDIT_TYPE, party.pk, f"{current.entry_number}: narration corrected",
                  before={'narration': before.get('narration', '')}, after={'narration': info['narration']}, user=user)
            return detail(kind, party.pk)
        entered = opening_entry_line(kind, party.pk)
        if entered and info:
            raise PartyOpeningError(f"{entered.party_name} already has an opening balance in {entered.entry.number} "
                                    f"(Accounts → Opening Entries). Correct it there with an Opening Adjustment.")
        if check_date and info:
            if info['balance_type'] == ADVANCE and info['payment_method'] != OPENING_METHOD:
                check_date(datetime.date.fromisoformat(info['date']))
            if info['received']:
                check_date(datetime.date.fromisoformat(info['received']['date']))

        reason = (reason or '').strip()[:200] or 'Opening balance corrected'
        legacy = None if current else legacy_opening(kind, party)
        undo = _undo(kind, current, user, reason) if current else None
        party.refresh_from_db()  # reversing its receipts moved the balance
        ledger_before, held = _ledger_balance(party, kind), money(party.outstanding_balance)
        if undo:
            undo()
        if legacy and legacy['journal']:
            reverse_entry(legacy['journal'], user=user, reason='Moved to the party opening balance')
        if legacy and party.ledger_account_id:
            # Cleared so "Post opening balances" cannot book it a second time (audited below).
            ChartOfAccount.objects.filter(pk=party.ledger_account_id).update(opening_balance=0)
        je = _post(kind, party, info, user, branch or (current.branch if current else None),
                   current.entry_number if current else None) if info else None

        # The running balance the customer / supplier screens show follows the ledger. When the two
        # agreed before (allowing for a typed figure only one of them held) they agree after.
        moved = _signed(info) - _signed(before)
        if ledger_before is None:
            balance = held + moved
        else:
            ledger_after = _ledger_balance(party, kind)
            in_step = {ledger_before}
            if legacy:
                in_step.add(ledger_before - legacy['typed'] if legacy['journal'] else ledger_before + legacy['typed'])
            balance = ledger_after if held in in_step else held + ledger_after - ledger_before
        changes = {'outstanding_balance': balance}
        if kind == 'dealer':
            changes['opening_balance'] = _signed(info)
        _model(kind).objects.filter(pk=party.pk).update(**changes)
        receipt = _post_receipt(party, je, info, user, branch or je.branch) if info and info['received'] else None

        action = 'PARTY_OPENING_REMOVED' if not info else 'PARTY_OPENING_CHANGED' if before or legacy else 'PARTY_OPENING_CREATED'
        name = party.business_name if kind == 'dealer' else party.name
        text = (f"{TYPE_LABELS[info['balance_type']]} {info['amount']} posted as {je.entry_number}"
                + (f", receipt {receipt.entry_number}" if receipt else '')) if info else 'opening balance removed'
        old = current.entry_number if current else (legacy['journal'].entry_number if legacy and legacy['journal'] else '')
        audit(action, AUDIT_TYPE, party.pk, f"{name}: {text}" + (f" (reversed {old}: {reason})" if old else ''),
              before=before or (legacy and legacy['payload']), after=info, user=user)
    return detail(kind, party.pk)


def save_with_party(request, kind, party):
    """The `opening` object sent with a new customer / supplier, posted in the same transaction as
    the party itself: either both are saved or neither is."""
    from rest_framework.exceptions import PermissionDenied, ValidationError
    from .permissions import FINANCE_ADMIN_ROLES, user_role
    from .services import error_text
    from .views import _check_voucher_date, _request_branch, require_all_branches
    data = request.data.get('opening') if hasattr(request.data, 'get') else None
    if not data:
        return
    try:
        if parse(kind, data) is None:
            return
        if user_role(request.user) not in FINANCE_ADMIN_ROLES:
            raise PermissionDenied('Only an Administrator or Accountant can enter an opening balance. '
                                   'Leave it blank and ask them to add it.')
        require_all_branches(request)
        save(kind, party.pk, {k: v for k, v in data.items() if k != 'expected'}, user=request.user,
             branch=_request_branch(request), check_date=lambda d: _check_voucher_date(d, request.user))
    except AccountingError as exc:
        raise ValidationError({'opening': [error_text(exc)]})
    party.refresh_from_db()


def refuse_direct_reversal(entry):
    """Why a generic reverse / correct may not touch this journal ('' = it may)."""
    if entry.source_event != SOURCE_EVENT or entry.is_reversal:
        return ''
    where = 'Wholesale → Dealers' if ((entry.metadata or {}).get('party') or {}).get('kind') == 'dealer' else 'Purchases → Suppliers'
    return (f"{entry.entry_number} is the opening balance of {entry.source_number}. Change or remove it from "
            f"{where} → Opening Balance so the balance and its vouchers stay together.")


# ---------------------------------------------------------------------------
# Audit and reconciliation of existing records
# ---------------------------------------------------------------------------

ISSUES = {
    'not_posted': 'Opening balance typed but never posted to the ledger',
    'not_a_bill': 'Posted to the ledger, but invisible to Outstanding and to Receipt / Payment Vouchers',
    'missing_voucher': 'Advance booked without a Receipt / Payment Voucher',
    'duplicate_opening': 'More than one live opening balance for the same party',
    'duplicate_voucher': 'Vouchers settle more than the opening balance',
    'wrong_ledger': "Opening balance sits on an account that is not this party's ledger",
    'unbalanced': 'Opening journal debits and credits differ',
}


def audit_openings():
    """Read-only check of every customer / supplier opening balance, old and new."""
    issues, checked = [], 0
    allocated = {}
    for number, meta in JournalEntry.objects.filter(status='POSTED', is_reversal=False, source_module='financial',
                                                    metadata__has_key='bill_allocations').values_list('entry_number', 'metadata'):
        for a in (meta or {}).get('bill_allocations') or []:
            if a.get('kind') == 'opening_balance':
                allocated.setdefault(str(a.get('id')), []).append((number, money(a.get('amount'))))

    for kind in KINDS:
        name_attr, code_attr = ('business_name', 'dealer_code') if kind == 'dealer' else ('name', 'supplier_code')
        live = {je.reference_id: je for je in live_journals(kind).prefetch_related('lines')}
        entered = {}
        for l in OpeningEntryLine.objects.filter(entry__status='POSTED', entry__is_deleted=False, party_kind=kind) \
                .select_related('entry', 'account'):
            entered.setdefault(l.party_id, []).append(l)
        for party in _model(kind).objects.select_related('ledger_account__account_group').order_by(code_attr):
            je, rows = live.get(party.pk), entered.get(str(party.pk), [])
            legacy = None
            # After a move the dealer's own opening_balance field repeats the posted figure.
            if je is None or (party.ledger_account_id and party.ledger_account.opening_balance):
                legacy = legacy_opening(kind, party)
            if not (je or rows or legacy):
                continue
            checked += 1

            def add(issue, detail_, amount, fix=''):
                issues.append({'issue': issue, 'label': ISSUES[issue], 'kind': kind, 'party': str(party.pk),
                               'code': getattr(party, code_attr) or '', 'name': getattr(party, name_attr),
                               'detail': detail_, 'amount': str(amount), 'fixable': bool(fix), 'fix': fix})

            posted = bool(legacy and legacy['journal'])
            if (bool(je) + bool(rows) + posted) > 1:
                numbers = ([je.entry_number] if je else []) + [l.entry.number for l in rows[:3]] + \
                    ([legacy['journal'].entry_number] if posted else [])
                add('duplicate_opening', ', '.join(numbers), sum((l.debit + l.credit for l in rows), ZERO)
                    + (money(je.total_amount) if je else ZERO) + (abs(legacy['typed']) if posted else ZERO))
            elif legacy and not je and not rows:
                if posted:
                    add('not_a_bill', legacy['journal'].entry_number, abs(legacy['typed']),
                        'Reverse it and post the same amount and date as a party opening balance.')
                else:
                    add('not_posted', f"Typed {legacy['typed']}", abs(legacy['typed']),
                        'Post it to the party ledger against Opening Balance Equity.')
                if legacy['typed'] < 0:
                    add('missing_voucher', 'If the money is not already in your opening cash / bank, open the party and '
                        'choose how it was paid: the voucher is then generated.', abs(legacy['typed']))
            expected = _ledger(kind, party).pk
            for l in rows:
                if l.account_id != expected:
                    add('wrong_ledger', f"{l.entry.number} on {l.account.code if l.account_id else 'no account'}", l.debit + l.credit)
                over = sum((a for _, a in allocated.get(str(l.pk), [])), ZERO) - (l.debit + l.credit)
                if over > 0:
                    add('duplicate_voucher', ', '.join(n for n, _ in allocated[str(l.pk)]), over)
            if je:
                line = _party_line(je, kind)
                if line is None or line.account_id != expected:
                    add('wrong_ledger', je.entry_number, je.total_amount)
                if sum((l.debit - l.credit for l in je.lines.all()), ZERO):
                    add('unbalanced', je.entry_number, je.total_amount)
                over = sum((a for _, a in allocated.get(str(je.pk), [])), ZERO) - money(je.total_amount)
                if over > 0:
                    add('duplicate_voucher', ', '.join(n for n, _ in allocated[str(je.pk)]), over)
    return {'checked': checked, 'issues': issues, 'fixable': sum(i['fixable'] for i in issues)}


def reconcile(user=None):
    """Bring every fixable old record onto this module: the same amount and date, by reversal and
    re-posting. One transaction per party, so one refusal does not undo the others."""
    results = []
    for issue in audit_openings()['issues']:
        if not issue['fixable']:
            continue
        row = {k: issue[k] for k in ('kind', 'party', 'code', 'name', 'issue', 'amount')}
        try:
            payload = legacy_opening(issue['kind'], _party(issue['kind'], issue['party']))['payload']
            done = save(issue['kind'], issue['party'], payload, user=user, reason='Opening balance reconciliation')
            row.update(outcome='fixed', entry=done['current']['entry_number'])
        except AccountingError as exc:
            row.update(outcome='failed', error='; '.join(str(x) for x in exc.messages))
        results.append(row)
    return results
