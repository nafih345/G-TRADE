"""Bank accounts: the one Bank Account Master (Settings > Bank Master) and bank selection on payments.

A bank is an active Chart of Accounts row with account_subtype BANK, so payments and journals
point at a real ledger. Its bank-specific details (bank name, account holder, A/c no, IFSC,
branch, account type...) live in BankDetail. Finance and Accounts both read this one master:
every payment screen (vouchers, Purchase Entry, New Sale, POS, Wholesale, receipts) picks one for
a Bank / UPI / Card payment, and the posting rules debit/credit that exact ledger instead of the
generic BANK / PAYMENT_UPI role mapping.

Security
- Account numbers (and IBANs) never leave the server in full on a list / detail response: those
  carry the masked form "XXXX XXXX 1234". The full number comes only from `banks/<id>/reveal/`,
  for finance admins, and every reveal is written to the financial audit log.
- Every create / edit / (de)activation / default change is audited with masked before/after values
  (FinancialAuditLog, object_type 'bank_account'); `banks/<id>/history/` lists them.
- Only finance admins (Super Admin, Administrator, Accountant) may change the master.

Legacy banks saved before the holder / A/c no were mandatory are left as they are (nothing is
guessed) and flagged `needs_review` with the `missing_fields`, until an admin completes them.
"""
import datetime
import re
from collections import OrderedDict
from decimal import Decimal, InvalidOperation

from django.db import IntegrityError, transaction
from django.db.models import Max
from rest_framework import serializers
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import AllowAny
from rest_framework.response import Response

from .mapping import MappingError, resolve_role, save_mapping
from .models import AccountGroup, BankDetail, ChartOfAccount, FinancialAuditLog
from .permissions import FINANCE_ADMIN_ROLES, user_role

BANK_GROUP_NAME = 'Bank Accounts'
BANK_CODE_PREFIX = '1002'
CARD_ROLE = 'PAYMENT_CARD'
# The default bank is the BANK role's mapping: the ledger a bank payment posts to when no bank
# was picked, and the one every payment screen pre-selects when the user chooses Bank.
DEFAULT_ROLE = 'BANK'
UPI_ROLE = 'PAYMENT_UPI'
IFSC_RE = re.compile(r'^[A-Z]{4}0[A-Z0-9]{6}$')
# Indian bank account numbers are 9–18 digits; elsewhere allow the usual 4–34 letters / digits.
INDIAN_ACCOUNT_RE = re.compile(r'^\d{9,18}$')
GENERIC_ACCOUNT_RE = re.compile(r'^[0-9A-Za-z-]{4,34}$')
AUDIT_OBJECT = 'bank_account'

ACCOUNT_TYPES = OrderedDict([
    ('SAVINGS', 'Savings'), ('CURRENT', 'Current'), ('OD', 'Overdraft (OD)'), ('CC', 'Cash Credit (CC)'),
    ('FD', 'Fixed Deposit'), ('OTHER', 'Other'),
])
DETAIL_FIELDS = ('bank_name', 'branch_name', 'address', 'iban_number', 'vat_reg_number', 'account_number',
                 'account_holder', 'ifsc_code', 'country_code', 'country', 'account_type', 'notes')
MULTILINE_FIELDS = ('address', 'notes')
SENSITIVE_FIELDS = ('account_number', 'iban_number')
# A request carrying any of these is a real edit of the bank's identity, so the mandatory-field
# rules apply. A PATCH that only renames the ledger, renumbers it or toggles a default does not
# force a legacy bank to be completed first.
IDENTITY_FIELDS = ('bank_name', 'account_holder', 'account_number', 'ifsc_code')
COUNTRY_NAMES = {'IN': 'INDIA', 'AE': 'UAE', 'SA': 'SAUDI ARABIA', 'QA': 'QATAR', 'OM': 'OMAN', 'KW': 'KUWAIT',
                 'BH': 'BAHRAIN', 'GB': 'UNITED KINGDOM', 'US': 'USA'}


# ---------------------------------------------------------------------------
# Masking / labels (mirrored in frontend src/utils/bankAccounts.js)
# ---------------------------------------------------------------------------

def _compact(value):
    return re.sub(r'[\s-]', '', str(value or ''))


def mask_number(value):
    """'37287309223' -> 'XXXX XXXX 9223'. Only the last four characters are ever shown."""
    v = _compact(value)
    if not v:
        return ''
    return f'XXXX XXXX {v[-4:]}'


def is_india(country):
    return str(country or '').strip().upper() in ('INDIA', 'IN', 'BHARAT')


def can_view_full_account_number(user):
    return user_role(user) in FINANCE_ADMIN_ROLES


def default_country():
    try:
        from apps.company.localization import get_preference
        code = str(get_preference('country') or 'IN').upper()
    except Exception:  # noqa: BLE001 — settings unavailable: keep the historical default
        code = 'IN'
    return COUNTRY_NAMES.get(code, code)


def bank_accounts(include_inactive=False):
    qs = ChartOfAccount.objects.filter(account_subtype='BANK').select_related(
        'bank_detail', 'bank_detail__created_by', 'bank_detail__updated_by')
    if not include_inactive:
        qs = qs.filter(status='Active')
    return qs


def validate_bank_account(account):
    """Serializer-level check shared by every model that carries a bank_account FK."""
    if account is None:
        return account
    if account.account_subtype != 'BANK':
        raise serializers.ValidationError(f"'{account.name}' is not a bank account.")
    if account.status != 'Active' or account.is_deleted:
        raise serializers.ValidationError(f"Bank account '{account.name}' is inactive.")
    return account


def bank_line_kwargs(role, bank_account):
    """posting_rules._line kwargs: the chosen bank's ledger when one was picked, else the role."""
    if bank_account is not None:
        return {'account': bank_account}
    return {'role': role}


def _detail(acc):
    try:
        return acc.bank_detail
    except BankDetail.DoesNotExist:
        return None


def bank_snapshot(acc, detail=None):
    """The masked details that identify one bank account on a voucher / print / report:
    never the full account number."""
    detail = detail if detail is not None else _detail(acc)
    bank_name = (detail.bank_name if detail else '') or acc.name
    holder = detail.account_holder if detail else ''
    masked = mask_number(detail.account_number) if detail else ''
    return {
        'account_id': str(acc.pk), 'code': acc.code, 'ledger_name': acc.name,
        'bank_name': bank_name, 'account_holder': holder, 'account_number_masked': masked,
        'ifsc_code': detail.ifsc_code if detail else '', 'branch_name': detail.branch_name if detail else '',
        'account_type': ACCOUNT_TYPES.get(detail.account_type, '') if detail else '',
        'label': display_label(bank_name, holder, masked),
    }


def display_label(bank_name, holder, masked):
    """'State Bank of India – GreenSol Solutions – XXXX XXXX 1234' (empty parts dropped)."""
    return ' – '.join(p for p in (bank_name, holder, masked) if p)


def bank_snapshots(account_ids):
    """{account_id(str): snapshot} for the bank ledgers among account_ids, in one query."""
    ids = [a for a in {str(a) for a in account_ids if a}]
    if not ids:
        return {}
    out = {}
    for acc in ChartOfAccount.all_objects.filter(pk__in=ids, account_subtype='BANK').select_related('bank_detail'):
        out[str(acc.pk)] = bank_snapshot(acc)
    return out


def _role_account_id(role):
    try:
        return resolve_role(role).pk
    except MappingError:
        return None


def _card_account_id():
    return _role_account_id(CARD_ROLE)


def _defaults():
    return {'card': _card_account_id(), 'bank': _role_account_id(DEFAULT_ROLE), 'upi': _role_account_id(UPI_ROLE)}


def missing_fields(acc, detail):
    """Mandatory details a (legacy) bank still lacks. Empty = complete."""
    missing = []
    if not (detail and detail.bank_name):
        missing.append('bank_name')
    if not (detail and detail.account_holder):
        missing.append('account_holder')
    if not (detail and detail.account_number):
        missing.append('account_number')
    if detail and detail.account_number and is_india(detail.country) and not detail.ifsc_code:
        missing.append('ifsc_code')
    return missing


def _summary(acc, detail):
    """One-line description for the payment pickers:
    "SBI · GreenSol Solutions · A/c XXXX XXXX 1234 · SBIN0001234"."""
    if detail is None:
        return acc.description or ''
    parts = [detail.bank_name if detail.bank_name and detail.bank_name != acc.name else '',
             detail.account_holder,
             f"A/c {mask_number(detail.account_number)}" if detail.account_number else '', detail.ifsc_code]
    return ' · '.join(p for p in parts if p)


def _who(user):
    return getattr(user, 'username', '') if user else ''


def _row(acc, defaults=None):
    """API representation. Sensitive numbers are masked for everyone (see reveal for the full)."""
    detail = _detail(acc)
    defaults = defaults or {}
    row = {
        'id': str(acc.pk), 'code': acc.code, 'name': acc.name, 'account_name': acc.name,
        'status': acc.status, 'is_system': acc.is_system,
        'sl_no': detail.sl_no if detail else 0,
        'description': _summary(acc, detail),
        'is_default_card': defaults.get('card') == acc.pk,
        'is_default_bank': defaults.get('bank') == acc.pk,
        'is_default_upi': defaults.get('upi') == acc.pk,
    }
    for f in DETAIL_FIELDS:
        row[f] = getattr(detail, f) if detail else BankDetail._meta.get_field(f).default
    masked = mask_number(row['account_number'])
    row['has_account_number'] = bool(row['account_number'])
    row['account_number'] = masked
    row['account_number_masked'] = masked
    row['iban_number'] = mask_number(row['iban_number'])
    row['account_type_label'] = ACCOUNT_TYPES.get(row['account_type'], '')
    snap = bank_snapshot(acc, detail)
    row['display_bank_name'] = snap['bank_name']
    row['display_label'] = snap['label']
    missing = missing_fields(acc, detail)
    row['missing_fields'] = missing
    row['needs_review'] = bool(missing)
    row['opening_balance'] = str(acc.opening_balance or 0)
    row['opening_balance_date'] = acc.opening_balance_date.isoformat() if acc.opening_balance_date else None
    row['balance'] = str(acc.current_balance or 0)
    src = detail or acc
    row['created_at'] = src.created_at.isoformat() if src.created_at else None
    row['updated_at'] = src.updated_at.isoformat() if src.updated_at else None
    row['created_by'] = _who(detail.created_by) if detail and detail.created_by_id else ''
    row['updated_by'] = _who(detail.updated_by) if detail and detail.updated_by_id else ''
    return row


def _raw(acc):
    """The stored (unmasked) values, for merging a PATCH over what is saved."""
    detail = _detail(acc)
    raw = {f: (getattr(detail, f) if detail else BankDetail._meta.get_field(f).default) for f in DETAIL_FIELDS}
    raw.update({'account_name': acc.name, 'sl_no': detail.sl_no if detail else 0, 'status': acc.status})
    return raw


def _ordered(rows):
    # Sl.No first (banks without one go last, in code order).
    return sorted(rows, key=lambda r: (r['sl_no'] or 10 ** 6, r['code']))


def _next_code():
    n = 1
    while ChartOfAccount.all_objects.filter(code=f'{BANK_CODE_PREFIX}{n:02d}').exists():
        n += 1
    return f'{BANK_CODE_PREFIX}{n:02d}'


def _next_sl_no():
    return (BankDetail.objects.aggregate(m=Max('sl_no'))['m'] or 0) + 1


def _text(value, multiline=False):
    s = str(value if value is not None else '')
    return s.strip() if multiline else ' '.join(s.split())


def _keep_masked(value, stored):
    """A form that echoes the masked number back ('XXXX XXXX 1234') means 'unchanged'."""
    if stored and value and _compact(value).upper() == _compact(mask_number(stored)).upper():
        return stored
    return value


def _parse_opening(data, errors):
    """(amount, date) when the request sets an opening balance, else None."""
    if 'opening_balance' not in data or data.get('opening_balance') in (None, ''):
        return None
    try:
        amount = Decimal(str(data.get('opening_balance')).replace(',', '')).quantize(Decimal('0.01'))
    except (InvalidOperation, ValueError):
        errors['opening_balance'] = 'Opening balance must be a number.'
        return None
    raw_date = data.get('opening_balance_date')
    date = None
    if raw_date:
        try:
            date = datetime.date.fromisoformat(str(raw_date)[:10])
        except ValueError:
            errors['opening_balance_date'] = 'Opening balance date must be YYYY-MM-DD.'
    return amount, date


def _clean(data, instance=None, strict=True):
    """Validated {account_name, sl_no, detail fields..., _opening} from the request, or raises
    ValidationError. `strict` applies the mandatory-field rules (always on create)."""
    stored = _raw(instance) if instance is not None else {}
    out = {}
    for f in DETAIL_FIELDS:
        if f in data:
            out[f] = _text(data.get(f), f in MULTILINE_FIELDS)
        else:
            out[f] = stored.get(f, BankDetail._meta.get_field(f).default)
    out['ifsc_code'] = out['ifsc_code'].upper().replace(' ', '')
    out['account_number'] = _keep_masked(_compact(out['account_number']), stored.get('account_number'))
    out['iban_number'] = _keep_masked(out['iban_number'].upper().replace(' ', ''), stored.get('iban_number'))
    out['country'] = (out['country'] or default_country()).upper()
    out['account_type'] = (out['account_type'] or '').upper()

    errors = {}
    if strict:
        if not out['bank_name']:
            errors['bank_name'] = 'Bank name is required.'
        if not out['account_holder']:
            errors['account_holder'] = 'Account holder name is required.'
        if not out['account_number']:
            errors['account_number'] = 'Account number is required.'
        if out['account_number'] and is_india(out['country']) and not out['ifsc_code']:
            errors['ifsc_code'] = 'IFSC code is required for an Indian bank account.'
    if out['ifsc_code'] and not IFSC_RE.match(out['ifsc_code']):
        errors['ifsc_code'] = 'IFSC must be 11 characters: 4 letters, 0, then 6 letters/digits (e.g. SBIN0001234).'
    num = out['account_number']
    if num and num != stored.get('account_number'):
        if is_india(out['country']) and not INDIAN_ACCOUNT_RE.match(num):
            errors['account_number'] = 'An Indian bank account number is 9 to 18 digits.'
        elif not is_india(out['country']) and not GENERIC_ACCOUNT_RE.match(num):
            errors['account_number'] = 'Account number should be 4–34 letters/digits.'
    if out['account_type'] and out['account_type'] not in ACCOUNT_TYPES:
        errors['account_type'] = f"Account type must be one of: {', '.join(ACCOUNT_TYPES.values())}."
    if num and 'account_number' not in errors:
        # The same account registered twice (same number at the same / an unknown IFSC).
        clash = BankDetail.objects.filter(account_number__iexact=num).select_related('account')
        if instance is not None:
            clash = clash.exclude(account=instance)
        for other in clash:
            if not out['ifsc_code'] or not other.ifsc_code or other.ifsc_code == out['ifsc_code']:
                errors['account_number'] = (f"This account number is already registered as "
                                            f"'{other.account.name}' ({mask_number(num)}).")
                break

    # Account Name = the ledger's name. Blank -> the bank name (the usual case); a second account
    # at the same bank gets the last four digits appended so both ledgers stay distinct.
    explicit = _text(data.get('account_name') or data.get('name'))
    if explicit:
        name = explicit
    elif instance is not None:
        name = instance.name
    else:
        name = out['bank_name']
        if name and num and ChartOfAccount.all_objects.filter(name__iexact=name).exists():
            name = f"{name} {num[-4:]}"
    if not name:
        errors.setdefault('bank_name', 'Bank name is required.')
    elif ChartOfAccount.all_objects.filter(name__iexact=name).exclude(pk=getattr(instance, 'pk', None)).exists():
        errors['account_name'] = f"Another account is already named '{name}'."
    try:
        sl_no = int((data.get('sl_no') if 'sl_no' in data else stored.get('sl_no')) or 0)
    except (TypeError, ValueError):
        sl_no = 0
        errors['sl_no'] = 'Sl.No must be a whole number.'
    opening = _parse_opening(data, errors)
    if errors:
        raise serializers.ValidationError(errors)
    out['account_name'] = name
    out['sl_no'] = max(0, sl_no)
    out['_opening'] = opening
    return out


def _bank_group():
    group = AccountGroup.objects.filter(name=BANK_GROUP_NAME).first()
    return group or AccountGroup.objects.create(name=BANK_GROUP_NAME, account_type='Asset')


def _actor(user):
    return user if (user is not None and getattr(user, 'is_authenticated', False)) else None


def _apply_defaults(acc, data, user):
    # Ticking a default moves the role to this bank; unticking does nothing (some bank must
    # stay the default, so the user ticks another one instead).
    changed = []
    for flag, role in (('is_default_card', CARD_ROLE), ('is_default_bank', DEFAULT_ROLE)):
        if _truthy(data.get(flag)) and _role_account_id(role) != acc.pk:
            save_mapping(role=role, account=acc, notes='Set from Bank Master', user=user)
            changed.append(flag)
    return changed


def _truthy(v):
    return v is True or str(v).lower() in ('true', '1', 'yes', 'on')


def _apply_opening(acc, opening, user):
    """Opening balance goes through the normal accounting workflow: stored on the ledger and
    posted (or re-posted) as its OB journal against Opening Balance Equity."""
    if opening is None:
        return False
    amount, date = opening
    if amount == (acc.opening_balance or 0) and (date or acc.opening_balance_date) == acc.opening_balance_date:
        return False
    acc.opening_balance = amount
    acc.opening_balance_date = date or acc.opening_balance_date or datetime.date.today()
    acc.save(update_fields=['opening_balance', 'opening_balance_date', 'updated_at'])
    from .services import post_opening_balances
    post_opening_balances(user=_actor(user), account_ids=[acc.pk])
    return True


def _audit_view(acc):
    """What the audit log keeps about a bank: masked, never the full numbers."""
    raw = _raw(acc)
    for f in SENSITIVE_FIELDS:
        raw[f] = mask_number(raw[f])
    raw['opening_balance'] = str(acc.opening_balance or 0)
    return raw


def _audit(action, acc, summary, before=None, after=None, user=None):
    from .services import audit
    changed_before, changed_after = before, after
    if before is not None and after is not None:
        keys = [k for k in after if before.get(k) != after.get(k)]
        changed_before = {k: before.get(k) for k in keys}
        changed_after = {k: after.get(k) for k in keys}
    audit(action, AUDIT_OBJECT, acc.pk, summary, before=changed_before, after=changed_after, user=user)


def create_bank(data, user=None):
    clean = _clean(data)
    opening = clean.pop('_opening')
    actor = _actor(user)
    with transaction.atomic():
        acc = ChartOfAccount.objects.create(
            code=_next_code(), name=clean.pop('account_name'), account_group=_bank_group(),
            account_subtype='BANK', status='Active', created_by=actor, updated_by=actor,
        )
        clean['sl_no'] = clean['sl_no'] or _next_sl_no()
        BankDetail.objects.create(account=acc, created_by=actor, updated_by=actor, **clean)
        _apply_defaults(acc, data, user)
        _apply_opening(acc, opening, user)
        acc.refresh_from_db()
        _audit('BANK_ACCOUNT_CREATED', acc, f"Bank account {acc.code} {acc.name} created", after=_audit_view(acc),
               user=user)
    return acc


def update_bank(acc, data, user=None, strict=True):
    clean = _clean(data, instance=acc, strict=strict)
    opening = clean.pop('_opening')
    actor = _actor(user)
    before = _audit_view(acc)
    with transaction.atomic():
        acc.name = clean.pop('account_name')
        if 'status' in data and not acc.is_system:
            acc.status = 'Active' if str(data['status']).lower() == 'active' else 'Inactive'
        acc.updated_by = actor
        acc.save()
        detail = _detail(acc) or BankDetail(account=acc, created_by=actor)
        for k, v in clean.items():
            setattr(detail, k, v)
        detail.sl_no = detail.sl_no or _next_sl_no()
        detail.updated_by = actor
        detail.save()
        defaults = _apply_defaults(acc, data, user)
        _apply_opening(acc, opening, user)
        acc.refresh_from_db()
        after = _audit_view(acc)
        if before.get('status') != after.get('status'):
            action = 'BANK_ACCOUNT_ACTIVATED' if after['status'] == 'Active' else 'BANK_ACCOUNT_DEACTIVATED'
        elif defaults and before == after:
            action = 'BANK_ACCOUNT_DEFAULT_SET'
        else:
            action = 'BANK_ACCOUNT_UPDATED'
        if before != after or defaults:
            summary = f"Bank account {acc.code} {acc.name}: {action.replace('BANK_ACCOUNT_', '').replace('_', ' ').lower()}"
            if defaults:
                summary += f" ({', '.join(d.replace('is_', '').replace('_', ' ') for d in defaults)})"
            _audit(action, acc, summary, before=before, after=after, user=user)
    return acc


def _forbidden(request):
    if user_role(request.user) not in FINANCE_ADMIN_ROLES:
        return Response({'detail': 'Only Super Admin, Administrator or Accountant can change the bank master.'},
                        status=403)
    return None


def _error(exc):
    if isinstance(exc, serializers.ValidationError):
        return Response(exc.detail, status=400)
    if isinstance(exc, MappingError):
        return Response({'detail': str(exc)}, status=400)
    from .services import AccountingError
    if isinstance(exc, AccountingError):
        return Response({'detail': str(exc)}, status=400)
    return Response({'detail': 'Could not save the bank (code or name clash). Try again.'}, status=400)


def _save_errors():
    from .services import AccountingError
    return (serializers.ValidationError, MappingError, IntegrityError, AccountingError)


def _meta():
    return {'account_types': [{'value': k, 'label': v} for k, v in ACCOUNT_TYPES.items()],
            'default_country': default_country()}


@api_view(['GET', 'POST'])
@permission_classes([AllowAny])
def bank_accounts_view(request):
    """Active banks for the payment pickers; POST = quick-add from a payment screen."""
    if request.method == 'GET':
        defaults = _defaults()
        return Response(_ordered([_row(a, defaults) for a in bank_accounts()]))
    denied = _forbidden(request)
    if denied:
        return denied
    data = dict(request.data)
    data = {k: (v[0] if isinstance(v, list) else v) for k, v in data.items()}
    if not data.get('bank_name') and data.get('name'):
        # The old quick-add sent the bank as `name`; it is the bank name, the ledger name follows.
        data['bank_name'] = data.pop('name')
    data['ifsc_code'] = data.get('ifsc_code') or data.get('ifsc') or ''
    try:
        acc = create_bank(data, request.user)
    except _save_errors() as exc:
        return _error(exc)
    return Response(_row(acc, _defaults()), status=201)


@api_view(['GET', 'POST'])
@permission_classes([AllowAny])
def bank_master_list_view(request):
    """Settings > Bank Master: every bank (inactive too) / create one. ?meta=1 adds the form options."""
    if request.method == 'GET':
        defaults = _defaults()
        rows = _ordered([_row(a, defaults) for a in bank_accounts(include_inactive=True)])
        if request.query_params.get('meta') in ('1', 'true'):
            return Response({**_meta(), 'can_view_full': can_view_full_account_number(request.user),
                             'can_edit': can_view_full_account_number(request.user), 'results': rows})
        return Response(rows)
    denied = _forbidden(request)
    if denied:
        return denied
    try:
        acc = create_bank(request.data, request.user)
    except _save_errors() as exc:
        return _error(exc)
    return Response(_row(acc, _defaults()), status=201)


@api_view(['GET', 'PUT', 'PATCH', 'DELETE'])
@permission_classes([AllowAny])
def bank_master_detail_view(request, pk):
    acc = bank_accounts(include_inactive=True).filter(pk=pk).first()
    if acc is None:
        return Response({'detail': 'Bank not found.'}, status=404)
    if request.method == 'GET':
        return Response(_row(acc, _defaults()))
    denied = _forbidden(request)
    if denied:
        return denied
    if request.method == 'DELETE':
        # Never hard-deleted: old payments and journals keep pointing at the ledger. It just
        # stops being offered on payment screens.
        if acc.is_system:
            return Response({'detail': 'The default bank account is a system account and cannot be deactivated.'},
                            status=400)
        if _card_account_id() == acc.pk:
            return Response({'detail': 'This bank takes card payments. Make another bank the card default first.'},
                            status=400)
        if _role_account_id(DEFAULT_ROLE) == acc.pk:
            return Response({'detail': 'This is the default bank account. Make another bank the default first.'},
                            status=400)
        if acc.status != 'Inactive':
            acc.status = 'Inactive'
            acc.updated_by = _actor(request.user)
            acc.save(update_fields=['status', 'updated_at', 'updated_by'])
            _audit('BANK_ACCOUNT_DEACTIVATED', acc, f"Bank account {acc.code} {acc.name} deactivated",
                   before={'status': 'Active'}, after={'status': 'Inactive'}, user=request.user)
        return Response(_row(acc, _defaults()))
    body = request.data
    if request.method == 'PATCH':
        strict = any(f in body for f in IDENTITY_FIELDS)
        data = {**_raw(acc), **body}
    else:
        strict = True
        data = body
    try:
        update_bank(acc, data, request.user, strict=strict)
    except _save_errors() as exc:
        return _error(exc)
    acc.refresh_from_db()
    return Response(_row(acc, _defaults()))


@api_view(['GET'])
@permission_classes([AllowAny])
def bank_reveal_view(request, pk):
    """The full account number / IBAN, for finance admins only. Every reveal is audited."""
    if not can_view_full_account_number(request.user):
        return Response({'detail': 'You are not allowed to view full bank account numbers.'}, status=403)
    acc = bank_accounts(include_inactive=True).filter(pk=pk).first()
    if acc is None:
        return Response({'detail': 'Bank not found.'}, status=404)
    detail = _detail(acc)
    purpose = _text(request.query_params.get('purpose'))[:60]
    _audit('BANK_ACCOUNT_REVEALED', acc,
           f"Full account number of {acc.code} {acc.name} viewed" + (f" ({purpose})" if purpose else ''),
           user=request.user)
    res = Response({'id': str(acc.pk), 'account_number': detail.account_number if detail else '',
                    'iban_number': detail.iban_number if detail else ''})
    res['Cache-Control'] = 'no-store'
    return res


@api_view(['GET'])
@permission_classes([AllowAny])
def bank_history_view(request, pk):
    """Who created / changed / revealed this bank, newest first (values masked)."""
    if not getattr(request.user, 'is_authenticated', False):
        return Response({'detail': 'Sign in to view the bank history.'}, status=401)
    acc = bank_accounts(include_inactive=True).filter(pk=pk).first()
    if acc is None:
        return Response({'detail': 'Bank not found.'}, status=404)
    logs = FinancialAuditLog.objects.filter(object_type=AUDIT_OBJECT, object_id=str(acc.pk)).order_by('-created_at')[:200]
    return Response([{'id': str(l.pk), 'action': l.action, 'summary': l.summary, 'before': l.before, 'after': l.after,
                      'user': l.actor_name, 'at': l.created_at.isoformat()} for l in logs])
