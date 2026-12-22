"""Financial / Accounts → Mini Chart of Accounts: a simple screen over the EXISTING Chart of Accounts.

There is no second account table and no second ledger. Every account here is a ChartOfAccount row
(same AccountGroup, same parent_account hierarchy, same serializer validation), so it is usable
wherever a posting account is asked for: Opening Entries, vouchers, the General Ledger, Trial
Balance, P&L, Balance Sheet and Statements.

What this layer adds
--------------------
* Automatic codes per type: AST-001, LIA-001, EQT-001, INC-001, EXP-001 (next free number). Only
  Super Admin / Administrator (FINANCE_OVERRIDE_ROLES) may type their own code.
* Group (heading) accounts (`is_group`): "Furniture" holding "Office Furniture" etc. A group never
  takes postings (services.resolve_account refuses it) and carries no opening balance. When a
  sub-account is put under an ordinary ledger that has never been used, that ledger becomes a group
  (audited). A ledger that already has postings stays a ledger (like the 2001 control account
  with its AP- sub-ledgers) — it is only hidden from the posting pickers.
* Balances come from posted ledger lines only (POSTED + REVERSED journals, the reversal journals
  included, so a reversed entry nets to zero). Drafts never count. A parent's figures are its own
  lines plus every descendant's, each line counted once.
* Creating an account never posts anything. The optional opening balance is stored on the account
  (ChartOfAccount.opening_balance, normal-balance sign) as a "to be posted" figure; Opening Entries
  books it — with all of that module's duplicate guards.
"""
import re
from collections import defaultdict
from decimal import Decimal

from django.db import IntegrityError, transaction
from django.db.models import Q, Sum
from rest_framework import serializers as drf_serializers

from .models import AccountGroup, ChartOfAccount, FinancialAuditLog, JournalEntry, OpeningEntryLine
from .permissions import FINANCE_OVERRIDE_ROLES, user_role
from .reports import posted_lines
from .services import AccountingError, audit, money

ZERO = Decimal('0.00')
TYPES = ('Asset', 'Liability', 'Equity', 'Income', 'Expense')
PREFIX = {'Asset': 'AST', 'Liability': 'LIA', 'Equity': 'EQT', 'Income': 'INC', 'Expense': 'EXP'}
# Where a top-level account goes when no group is chosen (existing default group names, so the
# P&L / Balance Sheet bucket them exactly like the seeded accounts).
DEFAULT_GROUPS = {'Asset': 'Current Assets', 'Liability': 'Current Liabilities', 'Equity': 'Capital Account',
                  'Income': 'Other Income', 'Expense': 'Indirect Expenses'}
# Classifications offered on the simple form. Bank ledgers come from the Bank Master (holder /
# A/c no. are mandatory there); receivable / payable / inventory / tax heads belong to the
# posting roles and party sub-ledgers, so they are not created here.
SUBTYPES = {
    'Asset': [('FIXED_ASSET', 'Fixed Asset'), ('CASH', 'Cash'), ('OTHER_ASSET', 'Other Asset')],
    'Liability': [('OTHER_LIABILITY', 'Liability')],
    'Equity': [('EQUITY', 'Equity / Capital')],
    'Income': [('REVENUE', 'Revenue'), ('OTHER_INCOME', 'Other Income')],
    'Expense': [('EXPENSE', 'Expense')],
}
OPENING_EVENTS = ('opening_entry', 'opening_balance')


class MiniAccountError(AccountingError):
    pass


def can_edit_code(user):
    return user_role(user) in FINANCE_OVERRIDE_ROLES


def side_of(account_type):
    return 'Debit' if account_type in ('Asset', 'Expense') else 'Credit'


# ---------------------------------------------------------------------------
# Codes and groups
# ---------------------------------------------------------------------------

def next_code(account_type):
    """Next free <PREFIX>-NNN code for the type (soft-deleted codes stay taken)."""
    prefix = PREFIX.get(account_type)
    if prefix is None:
        raise MiniAccountError('Choose the account type (Asset, Liability, Equity, Income or Expense).')
    rx = re.compile(rf'^{prefix}-(\d+)$', re.I)
    taken = {c.upper() for c in ChartOfAccount.all_objects.values_list('code', flat=True) if c}
    n = max((int(m.group(1)) for c in taken if (m := rx.match(c))), default=0) + 1
    while f"{prefix}-{n:03d}" in taken:
        n += 1
    return f"{prefix}-{n:03d}"


def resolve_group(account_type, group_id=None, group_name=None, parent=None):
    """The AccountGroup a new / moved account goes in: the parent's group, else the chosen group,
    else a group typed by name (created when new), else the type's default group."""
    if parent is not None:
        return parent.account_group
    if group_id:
        group = AccountGroup.objects.filter(pk=group_id).first()
        if group is None:
            raise MiniAccountError('The selected group was not found.')
        if group.account_type != account_type:
            raise MiniAccountError(f"Group '{group.name}' holds {group.account_type} accounts, not {account_type}.")
        return group
    name = (group_name or '').strip() or DEFAULT_GROUPS[account_type]
    group = AccountGroup.objects.filter(name__iexact=name).first()
    if group is not None:
        if group.account_type != account_type:
            raise MiniAccountError(f"Group '{group.name}' already exists for {group.account_type} accounts.")
        return group
    return AccountGroup.objects.create(name=name[:100], account_type=account_type)


def _default_subtype(account_type, group, parent, requested):
    allowed = {k for k, _ in SUBTYPES.get(account_type, [])}
    if requested:
        if requested not in allowed:
            raise MiniAccountError(f"'{requested}' is not a classification for {account_type} accounts here.")
        return requested
    if parent is not None and parent.account_subtype:
        return parent.account_subtype
    if account_type == 'Asset':
        return 'FIXED_ASSET' if 'fixed' in (group.name or '').lower() else 'OTHER_ASSET'
    return {'Liability': 'OTHER_LIABILITY', 'Equity': 'EQUITY', 'Income': 'OTHER_INCOME',
            'Expense': 'EXPENSE'}[account_type]


# ---------------------------------------------------------------------------
# Hierarchy and balances
# ---------------------------------------------------------------------------

def _accounts():
    return list(ChartOfAccount.objects.select_related('account_group', 'parent_account', 'created_by', 'updated_by')
                .order_by('code'))


def _children_map(accounts):
    children = defaultdict(list)
    ids = {a.pk for a in accounts}
    for a in accounts:
        if a.parent_account_id in ids:
            children[a.parent_account_id].append(a)
    return children


def descendants(root_id, children):
    out, stack = [], [root_id]
    seen = set()
    while stack:
        pk = stack.pop()
        if pk in seen:
            continue
        seen.add(pk)
        out.append(pk)
        stack.extend(c.pk for c in children.get(pk, ()))
    return out


def _sums(qs):
    return {r['account']: (r['dr'] or ZERO, r['cr'] or ZERO)
            for r in qs.values('account').annotate(dr=Sum('debit'), cr=Sum('credit'))}


def _opening_q():
    return (Q(journal_entry__source_module='financial', journal_entry__source_event__in=OPENING_EVENTS)
            | Q(journal_entry__voucher_type__code='OB'))


def balances(branch_ids=None):
    """({account_id: (dr, cr)} all posted lines, {account_id: (dr, cr)} posted opening lines)."""
    lines = posted_lines(branch=branch_ids)
    return _sums(lines), _sums(lines.filter(_opening_q()))


def _amount_side(net_dr):
    net = money(net_dr)
    return {'amount': str(abs(net)), 'side': 'Debit' if net > 0 else 'Credit' if net < 0 else ''}


def typed_opening(acc):
    """The account's typed (not yet posted) opening balance as {amount, side}."""
    amt = money(acc.opening_balance or 0)
    normal = side_of(acc.account_type)
    if amt == 0:
        return {'amount': '0.00', 'side': ''}
    other = 'Credit' if normal == 'Debit' else 'Debit'
    return {'amount': str(abs(amt)), 'side': normal if amt > 0 else other}


def _is_postable(acc, children):
    if acc.is_group or acc.status != 'Active' or acc.is_deleted:
        return False
    # A user ledger that has sub-accounts is used as a heading; control accounts (system) keep
    # their own postings (e.g. 2001 with its AP- supplier sub-ledgers).
    return acc.is_system or not any(c.status == 'Active' for c in children.get(acc.pk, ()))


def account_row(acc, children, totals, openings, level=0, path=''):
    ids = descendants(acc.pk, children)
    dr = sum((totals.get(i, (ZERO, ZERO))[0] for i in ids), ZERO)
    cr = sum((totals.get(i, (ZERO, ZERO))[1] for i in ids), ZERO)
    o_dr = sum((openings.get(i, (ZERO, ZERO))[0] for i in ids), ZERO)
    o_cr = sum((openings.get(i, (ZERO, ZERO))[1] for i in ids), ZERO)
    own_dr, own_cr = totals.get(acc.pk, (ZERO, ZERO))
    kids = children.get(acc.pk, ())
    posted_open = _amount_side(o_dr - o_cr)
    typed = typed_opening(acc)
    opening_posted = (o_dr - o_cr) != 0
    if opening_posted:
        opening = {**posted_open, 'posted': True}
    else:
        opening = {**typed, 'posted': False}
    balance = _amount_side(dr - cr)
    normal = side_of(acc.account_type)
    return {
        'id': str(acc.pk), 'code': acc.code, 'name': acc.name, 'account_type': acc.account_type,
        'group_id': str(acc.account_group_id) if acc.account_group_id else None,
        'group_name': acc.account_group.name if acc.account_group_id else '',
        'parent_id': str(acc.parent_account_id) if acc.parent_account_id else None,
        'parent_name': acc.parent_account.name if acc.parent_account_id else '',
        'parent_code': acc.parent_account.code if acc.parent_account_id else '',
        'level': level, 'path': path or acc.name, 'description': acc.description or '',
        'account_subtype': acc.account_subtype or '', 'status': acc.status, 'is_group': acc.is_group,
        'is_system': acc.is_system, 'children_count': len(kids),
        'active_children': sum(1 for c in kids if c.status == 'Active'),
        'postable': _is_postable(acc, children), 'normal_balance': normal,
        'opening_balance': opening['amount'], 'balance_type': opening['side'] or normal,
        'opening_posted': opening['posted'], 'typed_opening': typed,
        'total_debit': str(money(dr)), 'total_credit': str(money(cr)),
        'own_debit': str(money(own_dr)), 'own_credit': str(money(own_cr)),
        'current_balance': balance['amount'], 'current_side': balance['side'],
        # Asset / Expense normally debit, Liability / Equity / Income normally credit.
        'unusual_balance': bool(balance['side']) and balance['side'] != normal,
        'has_postings': (own_dr or own_cr) != 0,
        'created_at': acc.created_at.isoformat() if acc.created_at else None,
        'updated_at': acc.updated_at.isoformat() if acc.updated_at else None,
    }


def list_rows(params=None, branch_ids=None):
    """Mini Chart rows in tree order (type → group → parent → child). Filters: search, account_type,
    parent (that account and everything under it), group, status, postable=1 (posting pickers)."""
    p = params or {}
    accounts = _accounts()
    children = _children_map(accounts)
    totals, openings = balances(branch_ids)
    by_id = {a.pk: a for a in accounts}
    roots = [a for a in accounts if a.parent_account_id not in by_id]
    roots.sort(key=lambda a: (TYPES.index(a.account_type) if a.account_type in TYPES else 9,
                              a.account_group.name.lower() if a.account_group_id else '', a.code))
    ordered = []

    def walk(a, level, path, seen):
        if a.pk in seen:
            return
        label = f"{path} › {a.name}" if path else a.name
        ordered.append((a, level, label))
        for c in sorted(children.get(a.pk, ()), key=lambda x: x.code):
            walk(c, level + 1, label, seen | {a.pk})

    for r in roots:
        walk(r, 0, '', frozenset())

    keep = None
    if p.get('parent'):
        root = next((a for a in accounts if str(a.pk) == str(p['parent'])), None)
        keep = set(descendants(root.pk, children)) if root else set()
    search = (p.get('search') or '').strip().lower()
    rows = []
    for a, level, label in ordered:
        if keep is not None and a.pk not in keep:
            continue
        if p.get('account_type') and a.account_type.lower() != str(p['account_type']).lower():
            continue
        if p.get('group') and str(a.account_group_id) != str(p['group']):
            continue
        if p.get('status') and a.status.lower() != str(p['status']).lower():
            continue
        if p.get('postable') in ('1', 'true', True) and not _is_postable(a, children):
            continue
        if search and not any(search in (x or '').lower() for x in (
                a.code, a.name, a.description, label, a.account_group.name if a.account_group_id else '')):
            continue
        rows.append(account_row(a, children, totals, openings, level, label))
    return rows


# ---------------------------------------------------------------------------
# Account details + transaction history
# ---------------------------------------------------------------------------

def _user_label(u):
    if u is None:
        return ''
    full = f"{getattr(u, 'first_name', '') or ''} {getattr(u, 'last_name', '') or ''}".strip()
    return full or getattr(u, 'username', '') or ''


def account_detail(acc, date_from=None, date_to=None, branch_ids=None):
    from .account_statement import statement_table, summary_cards
    accounts = _accounts()
    children = _children_map(accounts)
    totals, openings = balances(branch_ids)
    acc = next((a for a in accounts if a.pk == acc.pk), acc)
    ids = descendants(acc.pk, children)
    row = account_row(acc, children, totals, openings)

    ancestors, node, seen = [], acc.parent_account, set()
    while node is not None and node.pk not in seen:
        seen.add(node.pk)
        ancestors.insert(0, {'id': str(node.pk), 'code': node.code, 'name': node.name})
        node = node.parent_account

    table = statement_table(Q(account_id__in=ids), date_from, date_to, branch_ids, own_ids=set(ids),
                            show_account=len(ids) > 1)

    opening_lines = (OpeningEntryLine.objects.filter(Q(account_id__in=ids) | Q(contra_account_id__in=ids),
                                                     entry__is_deleted=False)
                     .select_related('entry', 'entry__journal', 'account', 'contra_account')
                     .order_by('-entry__opening_date', 'position'))
    related_openings = []
    for l in opening_lines[:200]:
        e = l.entry
        on_contra = l.contra_account_id in ids and l.account_id not in ids
        line_acc = l.contra_account if on_contra else l.account
        related_openings.append({
            'entry_id': str(e.pk), 'number': e.number, 'kind': e.kind, 'status': e.status,
            'opening_date': e.opening_date.isoformat() if e.opening_date else None,
            'journal_number': e.journal.entry_number if getattr(e, 'journal_id', None) else '',
            'account': f"{line_acc.code} {line_acc.name}" if line_acc else '',
            'category': l.category, 'sub_type': l.sub_type,
            'debit': '0.00' if on_contra else str(money(l.debit)),
            'credit': str(money(l.accumulated_depreciation or 0)) if on_contra else str(money(l.credit)),
            # Only a POSTED entry is on the books; drafts / reversed entries are listed, never totalled.
            'affects_balance': e.status == 'POSTED',
        })

    history = [{'action': h.action, 'summary': h.summary, 'by': h.actor_name, 'at': h.created_at.isoformat(),
                'before': h.before, 'after': h.after}
               for h in FinancialAuditLog.objects.filter(object_type='account', object_id=str(acc.pk))
               .order_by('-created_at')[:50]]

    return {
        'account': {**row, 'ancestors': ancestors,
                    'created_by': _user_label(acc.created_by), 'updated_by': _user_label(acc.updated_by),
                    'sub_accounts': [{'id': str(c.pk), 'code': c.code, 'name': c.name, 'status': c.status,
                                      'is_group': c.is_group} for c in sorted(children.get(acc.pk, ()), key=lambda x: x.code)]},
        'period': {'from': date_from.isoformat() if date_from else None, 'to': date_to.isoformat() if date_to else None},
        'summary': summary_cards(table),
        'transactions': {'columns': table['columns'], 'rows': table['rows'], 'footer': table['footer'],
                         'truncated': table['truncated'], 'count': table['count']},
        'related_opening_entries': related_openings,
        'history': history,
    }


# ---------------------------------------------------------------------------
# Create / edit / activate
# ---------------------------------------------------------------------------

def _parent(value):
    if not value:
        return None
    try:
        parent = ChartOfAccount.objects.select_related('account_group').filter(pk=value).first()
    except Exception:  # noqa: BLE001 — malformed id
        parent = None
    if parent is None:
        raise MiniAccountError('The selected parent account was not found.')
    if parent.status != 'Active':
        raise MiniAccountError(f"Parent account {parent.code} {parent.name} is inactive.")
    return parent


def _signed_opening(amount, balance_type, account_type):
    """Typed opening as stored on ChartOfAccount.opening_balance (positive = normal side)."""
    if amount in (None, ''):
        return ZERO
    try:
        amt = money(Decimal(str(amount)))
    except Exception:  # noqa: BLE001
        raise MiniAccountError('Opening balance must be a number.')
    if amt < 0:
        raise MiniAccountError('Enter the opening balance as a positive amount and choose Debit or Credit.')
    side = (balance_type or side_of(account_type)).strip().capitalize()
    if side not in ('Debit', 'Credit'):
        raise MiniAccountError('Balance type must be Debit or Credit.')
    return amt if side == side_of(account_type) else -amt


def _posted_opening_exists(acc):
    if OpeningEntryLine.objects.filter(Q(account=acc) | Q(contra_account=acc), entry__status='POSTED',
                                       entry__is_deleted=False).exists():
        return True
    return JournalEntry.objects.filter(source_module='financial', source_event='opening_balance', reference_id=acc.pk,
                                       status='POSTED', is_reversal=False).exists()


def _can_become_group(acc):
    from .mapping import accounts_in_active_mappings
    return not (acc.is_group or acc.is_system or acc.pk in accounts_in_active_mappings()
                or acc.ledger_entries.exists() or money(acc.opening_balance or 0) != 0
                or OpeningEntryLine.objects.filter(Q(account=acc) | Q(contra_account=acc)).exists())


def _promote_parent(parent, user):
    """An unused ordinary ledger that receives a sub-account becomes a group (heading)."""
    if parent is None or not _can_become_group(parent):
        return False
    ChartOfAccount.objects.filter(pk=parent.pk).update(is_group=True)
    audit('ACCOUNT_CHANGED', 'account', parent.pk, f"{parent.code} - {parent.name} became a group account",
          before={'is_group': 'False'}, after={'is_group': 'True'}, user=user)
    return True


def _serializer_errors(exc):
    detail = exc.detail if isinstance(exc.detail, dict) else {'error': exc.detail}
    flat = {k: (str(v[0]) if isinstance(v, list) and v else str(v)) for k, v in detail.items()}
    flat.setdefault('error', next(iter(flat.values()), 'Invalid account.'))
    return flat


class MiniValidationError(MiniAccountError):
    def __init__(self, fields):
        self.fields = fields
        super().__init__(fields.get('error') or 'Invalid account.')


def _snapshot(acc):
    from .serializers import ChartOfAccountSerializer
    return {k: str(v) for k, v in ChartOfAccountSerializer(acc).data.items()}


def create_account(data, user=None):
    """Create one account from the Mini form. Returns (account, {'parent_became_group': bool})."""
    from .serializers import ChartOfAccountSerializer
    account_type = str(data.get('account_type') or '').strip().capitalize()
    if account_type not in TYPES:
        raise MiniAccountError('Choose the account type (Asset, Liability, Equity, Income or Expense).')
    parent = _parent(data.get('parent_account'))
    if parent is not None and parent.account_type != account_type:
        raise MiniAccountError(f"{parent.name} is a {parent.account_type} account; a sub-account must have the same type.")
    is_group = bool(data.get('is_group'))
    group = resolve_group(account_type, data.get('account_group'), data.get('group_name'), parent)
    opening = _signed_opening(data.get('opening_balance'), data.get('balance_type'), account_type)
    status = 'Inactive' if str(data.get('status') or '').lower() == 'inactive' else 'Active'
    typed_code = str(data.get('code') or '').strip()
    custom = bool(typed_code) and can_edit_code(user)
    payload = {
        'name': data.get('name'), 'account_group': group.pk, 'parent_account': parent.pk if parent else None,
        'account_subtype': _default_subtype(account_type, group, parent, (data.get('account_subtype') or '').strip()),
        'opening_balance': str(opening), 'status': status, 'is_group': is_group,
        'description': (data.get('description') or '').strip(),
    }
    for attempt in range(5):
        payload['code'] = typed_code if custom else next_code(account_type)
        ser = ChartOfAccountSerializer(data=payload)
        try:
            ser.is_valid(raise_exception=True)
        except drf_serializers.ValidationError as exc:
            raise MiniValidationError(_serializer_errors(exc))
        try:
            with transaction.atomic():
                acc = ser.save(created_by=user if getattr(user, 'is_authenticated', False) else None)
                promoted = _promote_parent(parent, user)
        except IntegrityError:
            if custom or attempt == 4:   # a parallel save took the code / name
                raise MiniAccountError('That account code or name was just taken. Please save again.')
            continue
        audit('ACCOUNT_CREATED', 'account', acc.pk, f"{acc.code} - {acc.name} (Mini Chart of Accounts)",
              after=_snapshot(acc), user=user)
        return acc, {'parent_became_group': promoted}
    raise MiniAccountError('Could not allocate an account code.')


def update_account(acc, data, user=None):
    from .serializers import ChartOfAccountSerializer
    payload = {}
    for key in ('name', 'description', 'status', 'is_group'):
        if key in data:
            payload[key] = data[key]
    if 'status' in payload:
        payload['status'] = 'Inactive' if str(payload['status']).lower() == 'inactive' else 'Active'
        if payload['status'] == 'Inactive' and acc.status == 'Active':
            _check_can_deactivate(acc)
    new_code = str(data.get('code') or '').strip()
    if new_code and new_code != acc.code:
        if not can_edit_code(user):
            raise MiniAccountError('Only a Super Admin or Administrator can change an account code.')
        payload['code'] = new_code
    account_type = str(data.get('account_type') or acc.account_type).strip().capitalize()
    parent = acc.parent_account
    if 'parent_account' in data:
        parent = _parent(data.get('parent_account'))
        payload['parent_account'] = parent.pk if parent else None
    if parent is not None and parent.account_type != account_type:
        raise MiniAccountError(f"{parent.name} is a {parent.account_type} account; a sub-account must have the same type.")
    if 'parent_account' in data or 'account_group' in data or 'group_name' in data or account_type != acc.account_type:
        group = resolve_group(account_type, data.get('account_group'), data.get('group_name'), parent)
        payload['account_group'] = group.pk
    if 'account_subtype' in data and data['account_subtype']:
        payload['account_subtype'] = _default_subtype(account_type, acc.account_group, parent, data['account_subtype'])
    if 'opening_balance' in data or 'balance_type' in data:
        opening = _signed_opening(data.get('opening_balance'), data.get('balance_type'), account_type)
        if opening != money(acc.opening_balance or 0):
            if _posted_opening_exists(acc):
                raise MiniAccountError('This opening balance is already posted. Correct it with an Opening Adjustment '
                                       'in Opening Entries.')
            payload['opening_balance'] = str(opening)
    before = _snapshot(acc)
    ser = ChartOfAccountSerializer(acc, data=payload, partial=True)
    try:
        ser.is_valid(raise_exception=True)
    except drf_serializers.ValidationError as exc:
        raise MiniValidationError(_serializer_errors(exc))
    try:
        with transaction.atomic():
            acc = ser.save(updated_by=user if getattr(user, 'is_authenticated', False) else None)
            promoted = _promote_parent(parent, user) if 'parent_account' in data else False
    except IntegrityError:
        raise MiniAccountError('That account code or name is already taken.')
    after = _snapshot(acc)
    changed = {k for k in after if before.get(k) != after.get(k) and k not in ('updated_at', 'updated_by')}
    if changed:
        audit('ACCOUNT_CHANGED', 'account', acc.pk, f"{acc.code} - {acc.name}: {', '.join(sorted(changed))}"[:255],
              before={k: before.get(k) for k in changed}, after={k: after.get(k) for k in changed}, user=user)
    return acc, {'parent_became_group': promoted}


def _check_can_deactivate(acc):
    active_kids = ChartOfAccount.objects.filter(parent_account=acc, status='Active').count()
    if active_kids:
        raise MiniAccountError(f"{acc.name} has {active_kids} active sub-account(s). Deactivate them first.")


def set_status(acc, active, user=None):
    """Activate / deactivate. Postings and history stay; an inactive account only stops taking new
    postings and leaves the pickers. System / mapped accounts are refused by the serializer."""
    from .serializers import ChartOfAccountSerializer
    target = 'Active' if active else 'Inactive'
    if acc.status == target:
        return acc
    if not active:
        _check_can_deactivate(acc)
    ser = ChartOfAccountSerializer(acc, data={'status': target}, partial=True)
    try:
        ser.is_valid(raise_exception=True)
    except drf_serializers.ValidationError as exc:
        raise MiniValidationError(_serializer_errors(exc))
    acc = ser.save(updated_by=user if getattr(user, 'is_authenticated', False) else None)
    audit('ACCOUNT_ACTIVATED' if active else 'ACCOUNT_DEACTIVATED', 'account', acc.pk, f"{acc.code} - {acc.name}",
          before={'status': 'Inactive' if active else 'Active'}, after={'status': target}, user=user)
    return acc


def options(user=None):
    groups = defaultdict(list)
    for g in AccountGroup.objects.all().order_by('name'):
        groups[g.account_type].append({'id': str(g.pk), 'name': g.name})
    return {
        'types': [{'value': t, 'label': t, 'normal_balance': side_of(t), 'prefix': PREFIX[t],
                   'default_group': DEFAULT_GROUPS[t], 'next_code': next_code(t),
                   'groups': groups.get(t, []), 'subtypes': [{'value': k, 'label': v} for k, v in SUBTYPES[t]]}
                  for t in TYPES],
        'can_edit_code': can_edit_code(user),
    }
