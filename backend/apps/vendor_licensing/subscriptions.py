"""Windows Local subscriptions on the vendor cloud: the Create Subscription wizard, payments,
installations (pre-registered and customer requests), drafts, vendor settings, expiry reminders and
the subscription dashboard. Built ON the licence authority in service.py: a subscription IS a
ClientLicense (Subscription ID = lic_id) and every key is signed by service._sign, so the Windows
Local activation format and its offline verification are unchanged.

Rules
* Amounts are computed here (payment_amounts), never trusted from the browser.
* A paid subscription whose payment is still PENDING is not generated unless an administrator
  approves a TRIAL or an EXCEPTION with a reason (audited PAYMENT_EXCEPTION_APPROVED).
* Changes of dates or terms away from the plan's defaults need a reason and are audited
  (EXPIRY_OVERRIDDEN / TERMS_OVERRIDDEN) next to the licence's own LICENCE_CREATED record.
* Nothing is deleted: expired subscriptions, released installations, rejected requests, refunded
  payments and discarded drafts all stay on record.
"""

from __future__ import annotations

import datetime as dt
import re
import time
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

from django.db import transaction
from django.db.models import Q
from django.utils import timezone

from . import service, tokens
from .models import (ClientLicense, ExpiryReminder, LicenseAuditEvent, LicensedClient, LicenseInstallation,
                     LicensePlan, SubscriptionDraft, SubscriptionPayment, VendorLicensingSettings)
from .service import LicenceError, _actor, audit

CENT = Decimal('0.01')
PAYMENT_STATUSES = tuple(k for k, _ in SubscriptionPayment.STATUSES)
PAYMENT_METHODS = tuple(k for k, _ in SubscriptionPayment.METHODS)
PAYMENT_KINDS = tuple(k for k, _ in SubscriptionPayment.KINDS)
OPEN_PAYMENT = (SubscriptionPayment.PENDING, SubscriptionPayment.PARTIAL)
EXCEPTION_KINDS = ('TRIAL', 'EXCEPTION')
DEFAULT_TIERS = [{'key': 'STANDARD', 'label': 'Standard'}, {'key': 'PROFESSIONAL', 'label': 'Professional'},
                 {'key': 'ENTERPRISE', 'label': 'Enterprise'}]
DEFAULT_REMINDER_DAYS = [30, 15, 7, 1]


# ---- settings -------------------------------------------------------------------------------------

def get_settings() -> VendorLicensingSettings:
    row, _ = VendorLicensingSettings.objects.get_or_create(
        pk=1, defaults={'tiers': DEFAULT_TIERS, 'reminder_days': DEFAULT_REMINDER_DAYS})
    if not row.tiers:
        row.tiers = DEFAULT_TIERS
    if not row.reminder_days:
        row.reminder_days = DEFAULT_REMINDER_DAYS
    return row


def settings_data(row=None) -> dict:
    row = row or get_settings()
    return {'tiers': row.tiers, 'reminder_days': row.reminder_days, 'default_grace_days': row.default_grace_days,
            'email_reminders': row.email_reminders, 'updated_at': row.updated_at, 'updated_by': row.updated_by}


def update_settings(data: dict, *, actor, ip='') -> dict:
    row = get_settings()
    before = settings_data(row)
    if 'tiers' in data:
        tiers, seen = [], set()
        for t in data.get('tiers') or []:
            key = str((t or {}).get('key') or '').strip().upper()
            label = str((t or {}).get('label') or '').strip() or key.title()
            if not re.fullmatch(r'[A-Z][A-Z0-9_]{1,19}', key):
                raise LicenceError(f'Edition code "{key}" must be 2-20 letters, digits or _ (e.g. PROFESSIONAL).',
                                   field='tiers')
            if key in seen:
                raise LicenceError(f'Edition "{key}" is listed twice.', field='tiers')
            seen.add(key)
            tiers.append({'key': key, 'label': label[:40]})
        if not tiers:
            raise LicenceError('Keep at least one customer edition.', field='tiers')
        in_use = set(LicensePlan.objects.filter(is_active=True).exclude(tier='').values_list('tier', flat=True))
        missing = sorted(in_use - seen)
        if missing:
            raise LicenceError(f'Active plans use {", ".join(missing)}; change those plans first.', field='tiers')
        row.tiers = tiers
    if 'reminder_days' in data:
        try:
            days = sorted({int(d) for d in (data.get('reminder_days') or [])}, reverse=True)
        except (TypeError, ValueError):
            raise LicenceError('Reminder days must be whole numbers.', field='reminder_days')
        if not days or len(days) > 6 or any(d < 1 or d > 365 for d in days):
            raise LicenceError('Give 1 to 6 reminder days between 1 and 365.', field='reminder_days')
        row.reminder_days = days
    if 'default_grace_days' in data:
        try:
            grace = int(data.get('default_grace_days'))
        except (TypeError, ValueError):
            grace = -1
        if not 0 <= grace <= 90:
            raise LicenceError('Grace period: 0 to 90 days.', field='default_grace_days')
        row.default_grace_days = grace
    if 'email_reminders' in data:
        row.email_reminders = str(data.get('email_reminders')).lower() in ('1', 'true', 'yes')
    row.updated_by = _actor(actor)
    row.save()
    after = settings_data(row)
    changes = {k: {'from': before[k], 'to': after[k]} for k in ('tiers', 'reminder_days', 'default_grace_days',
                                                                 'email_reminders') if before[k] != after[k]}
    if changes:
        audit('SETTINGS_UPDATED', _actor(actor), ip=ip, changes=changes)
    return after


# ---- payments -------------------------------------------------------------------------------------

def _dec(value, field, default='0') -> Decimal:
    if value in (None, ''):
        value = default
    try:
        out = Decimal(str(value))
    except (InvalidOperation, ValueError):
        raise LicenceError('Enter an amount such as 1500.00.', field=field)
    if not out.is_finite():
        raise LicenceError('Enter an amount such as 1500.00.', field=field)
    return out.quantize(CENT, rounding=ROUND_HALF_UP)


def payment_amounts(price, discount=0, tax_percent=0, tax_inclusive=False) -> dict:
    """Plan price - discount = taxable value; tax added on top (exclusive) or contained in it
    (inclusive). Rounded to cents, half up. Mirrored for display by frontend licenceApi.paymentAmounts."""
    price = _dec(price, 'plan_price')
    discount = _dec(discount, 'discount')
    rate = _dec(tax_percent, 'tax_percent')
    if price < 0:
        raise LicenceError('The price cannot be negative.', field='plan_price')
    if discount < 0 or discount > price:
        raise LicenceError('The discount must be between 0 and the plan price.', field='discount')
    if rate < 0 or rate > 100:
        raise LicenceError('Tax must be between 0 and 100 %.', field='tax_percent')
    taxable = price - discount
    if tax_inclusive:
        tax = (taxable * rate / (Decimal(100) + rate)).quantize(CENT, rounding=ROUND_HALF_UP) if rate else Decimal('0.00')
        total = taxable
    else:
        tax = (taxable * rate / Decimal(100)).quantize(CENT, rounding=ROUND_HALF_UP)
        total = taxable + tax
    return {'plan_price': price, 'discount': discount, 'taxable': taxable, 'tax_percent': rate,
            'tax_inclusive': bool(tax_inclusive), 'tax_amount': tax, 'total': total}


def clean_payment(data: dict | None, *, defaults: dict, today=None) -> dict:
    """Validated payment for a subscription: amounts from the server, status rules applied.
    `defaults` = the plan's price / currency / tax (used for anything not sent)."""
    today = today or timezone.localdate()
    data = dict(data or {})
    amounts = payment_amounts(
        data.get('plan_price', defaults.get('price', 0)), data.get('discount', 0),
        data.get('tax_percent', defaults.get('tax_percent', 0)),
        data['tax_inclusive'] if 'tax_inclusive' in data else defaults.get('tax_inclusive', False))
    total = amounts['total']
    status = str(data.get('status') or '').upper() or (
        SubscriptionPayment.COMPLIMENTARY if total == 0 else SubscriptionPayment.PENDING)
    if status not in PAYMENT_STATUSES:
        raise LicenceError(f'Payment status must be one of {", ".join(PAYMENT_STATUSES)}.', field='status')
    if total == 0 and status == SubscriptionPayment.PENDING:
        status = SubscriptionPayment.COMPLIMENTARY  # nothing to collect
    method = str(data.get('method') or '').upper()
    if method and method not in PAYMENT_METHODS:
        raise LicenceError(f'Payment method must be one of {", ".join(PAYMENT_METHODS)}.', field='method')
    paid_on = data.get('paid_on') or None
    if isinstance(paid_on, str):
        try:
            paid_on = dt.date.fromisoformat(paid_on)
        except ValueError:
            raise LicenceError('Enter a valid payment date.', field='paid_on')
    if status == SubscriptionPayment.PAID:
        amount = _dec(data.get('amount_paid'), 'amount_paid', default=str(total))
        if amount != total:
            raise LicenceError(f'Paid means the full {total}; use Partially paid for {amount}.', field='amount_paid')
    elif status == SubscriptionPayment.PARTIAL:
        amount = _dec(data.get('amount_paid'), 'amount_paid')
        if not 0 < amount < total:
            raise LicenceError(f'A partial payment is more than 0 and less than {total}.', field='amount_paid')
    elif status == SubscriptionPayment.REFUNDED:
        amount = _dec(data.get('amount_paid'), 'amount_paid', default=str(total))
        if not 0 <= amount <= total:
            raise LicenceError(f'The refunded amount is between 0 and {total}.', field='amount_paid')
    else:
        amount = Decimal('0.00')
    if status in (SubscriptionPayment.PAID, SubscriptionPayment.PARTIAL, SubscriptionPayment.REFUNDED):
        if not method:
            raise LicenceError('Choose the payment method.', field='method')
        paid_on = paid_on or today
        if paid_on > today + dt.timedelta(days=1):
            raise LicenceError('The payment date is in the future.', field='paid_on')
    currency = str(data.get('currency') or defaults.get('currency') or 'INR').upper()
    if not re.fullmatch(r'[A-Z]{3}', currency):
        raise LicenceError('Use a 3-letter currency code such as INR.', field='currency')
    kind = str(data.get('kind') or 'INITIAL').upper()
    if kind not in PAYMENT_KINDS:
        raise LicenceError('Unknown payment type.', field='kind')
    return {**amounts, 'status': status, 'amount_paid': amount, 'method': method, 'paid_on': paid_on,
            'reference': str(data.get('reference') or '')[:120], 'notes': str(data.get('notes') or '')[:2000],
            'currency': currency, 'tax_label': str(data.get('tax_label', defaults.get('tax_label', '')) or '')[:20],
            'kind': kind}


def clean_exception(raw) -> dict | None:
    if not raw:
        return None
    kind = str((raw or {}).get('kind') or '').upper()
    reason = str((raw or {}).get('reason') or '').strip()
    if kind not in EXCEPTION_KINDS:
        raise LicenceError('Approve the unpaid subscription as a Trial or an Exception.', field='payment_exception')
    if len(reason) < 3:
        raise LicenceError('Give the reason for activating before payment (kept in the audit history).',
                           field='payment_exception')
    return {'kind': kind, 'reason': reason[:1000]}


def payment_gate(payment: dict, exception: dict | None):
    """A paid subscription with nothing received is not activated without an explicit approval."""
    if payment['status'] == SubscriptionPayment.PENDING and payment['total'] > 0 and not exception:
        raise LicenceError(f'Payment of {payment["currency"]} {payment["total"]} is pending. Record the payment, '
                           'or approve a trial / exception with a reason, before generating the licence.',
                           field='payment', code='payment_pending')


def _refresh_payment_status(lic: ClientLicense):
    latest = lic.payments.order_by('-created_at').first()
    status = latest.status if latest else ''
    if lic.payment_status != status:
        ClientLicense.objects.filter(pk=lic.pk).update(payment_status=status)
        lic.payment_status = status


def record_payment(lic: ClientLicense, payment: dict, *, actor, ip='', exception=None) -> SubscriptionPayment:
    row = SubscriptionPayment.objects.create(
        licence=lic, client=lic.client, kind=payment['kind'], currency=payment['currency'],
        plan_price=payment['plan_price'], discount=payment['discount'], tax_label=payment['tax_label'],
        tax_percent=payment['tax_percent'], tax_inclusive=payment['tax_inclusive'], tax_amount=payment['tax_amount'],
        total=payment['total'], amount_paid=payment['amount_paid'], status=payment['status'],
        method=payment['method'], reference=payment['reference'], paid_on=payment['paid_on'], notes=payment['notes'],
        exception_kind=(exception or {}).get('kind', ''), exception_reason=(exception or {}).get('reason', ''),
        created_by=_actor(actor), updated_by=_actor(actor))
    _refresh_payment_status(lic)
    audit('PAYMENT_RECORDED', _actor(actor), licence=lic, ip=ip, payment_id=str(row.pk), kind=row.kind,
          status=row.status, total=row.total, amount_paid=row.amount_paid, currency=row.currency,
          method=row.method, reference=row.reference)
    if exception:
        audit('PAYMENT_EXCEPTION_APPROVED', _actor(actor), licence=lic, ip=ip, reason=exception['reason'],
              kind=exception['kind'], payment_id=str(row.pk), total=row.total, currency=row.currency)
    return row


PAYMENT_EDITABLE = ('status', 'amount_paid', 'method', 'reference', 'paid_on', 'notes')


def update_payment(row: SubscriptionPayment, data: dict, *, actor, ip='') -> SubscriptionPayment:
    """Record what happened later (paid, part paid, refunded, corrected reference). Amounts that
    were charged stay as they were; a different charge is a new payment record."""
    reason = str(data.get('reason') or '').strip()
    merged = {'plan_price': row.plan_price, 'discount': row.discount, 'tax_percent': row.tax_percent,
              'tax_inclusive': row.tax_inclusive, 'currency': row.currency, 'tax_label': row.tax_label,
              'kind': row.kind, 'status': row.status, 'amount_paid': row.amount_paid, 'method': row.method,
              'reference': row.reference, 'paid_on': row.paid_on, 'notes': row.notes}
    for key in PAYMENT_EDITABLE:
        if key in data:
            merged[key] = data[key]
    if 'amount_paid' not in data and merged['status'] != row.status:
        merged['amount_paid'] = None   # let the new status choose its default
    clean = clean_payment(merged, defaults={})
    if row.status == SubscriptionPayment.REFUNDED and clean['status'] != SubscriptionPayment.REFUNDED:
        raise LicenceError('A refunded payment stays refunded; record a new payment instead.', field='status')
    if clean['status'] == SubscriptionPayment.REFUNDED and len(reason) < 3:
        raise LicenceError('Give the reason for the refund.', field='reason')
    changes = {}
    for key in PAYMENT_EDITABLE:
        old, new = getattr(row, key), clean[key]
        if old != new:
            changes[key] = {'from': old, 'to': new}
            setattr(row, key, new)
    if not changes:
        raise LicenceError('Nothing would change.')
    row.updated_by = _actor(actor)
    row.save()
    _refresh_payment_status(row.licence)
    audit('PAYMENT_UPDATED', _actor(actor), licence=row.licence, ip=ip, reason=reason, payment_id=str(row.pk),
          changes=service._jsonable(changes))
    return row


def payment_dict(row: SubscriptionPayment) -> dict:
    return {'id': str(row.pk), 'licence_id': str(row.licence_id), 'lic_id': row.licence.lic_id,
            'client_id': str(row.client_id), 'client_name': row.client.name, 'client_code': row.client.client_code,
            'kind': row.kind, 'currency': row.currency, 'plan_price': row.plan_price, 'discount': row.discount,
            'tax_label': row.tax_label, 'tax_percent': row.tax_percent, 'tax_inclusive': row.tax_inclusive,
            'tax_amount': row.tax_amount, 'total': row.total, 'amount_paid': row.amount_paid,
            'balance': (row.total - row.amount_paid) if row.status in OPEN_PAYMENT else Decimal('0.00'),
            'status': row.status, 'method': row.method, 'reference': row.reference, 'paid_on': row.paid_on,
            'notes': row.notes, 'exception_kind': row.exception_kind, 'exception_reason': row.exception_reason,
            'created_at': row.created_at, 'created_by': row.created_by, 'updated_at': row.updated_at,
            'updated_by': row.updated_by}


def plan_payment_defaults(plan: LicensePlan) -> dict:
    return {'price': plan.price, 'currency': plan.currency, 'tax_percent': plan.tax_percent,
            'tax_inclusive': plan.tax_inclusive, 'tax_label': plan.tax_label}


# ---- clients from Cloud Client Management ---------------------------------------------------------

def _tenant_gstin(tenant) -> str:
    from apps.common import tenancy
    from apps.company.models import Company
    with tenancy.unscoped():
        company = Company.objects.filter(tenant_id=tenant.pk).exclude(gstin__isnull=True).exclude(gstin='').first()
    return (company.gstin if company else '') or ''


def _tenant_status(tenant) -> str:
    try:
        from apps.common.superadmin_serializers import subscription_state
        return subscription_state(tenant)
    except Exception:  # pragma: no cover - display only
        return ''


def tenant_profile(tenant) -> dict:
    return {'kind': 'tenant', 'id': f'tenant:{tenant.pk}', 'tenant_id': tenant.pk, 'client_id': None,
            'client_code': tenant.code, 'name': tenant.name, 'owner_name': tenant.owner_name or '',
            'contact_person': tenant.owner_name or '', 'email': tenant.contact_email or '',
            'phone': tenant.contact_phone or '', 'address': tenant.address or '', 'gstin': _tenant_gstin(tenant),
            'country': tenant.country or '', 'registered_on': tenant.created_at,
            'source': 'Cloud workspace', 'subscription_status': _tenant_status(tenant) or 'NONE',
            'current_subscription': None}


def client_profile(client: LicensedClient, today=None) -> dict:
    lic = service.current_licence(client, today)
    return {'kind': 'client', 'id': f'client:{client.pk}', 'client_id': str(client.pk), 'tenant_id': client.source_tenant_id,
            'client_code': client.client_code, 'name': client.name, 'owner_name': client.owner_name,
            'contact_person': client.contact_person or client.owner_name, 'email': client.email,
            'phone': client.phone, 'address': client.address, 'gstin': client.gstin, 'country': client.country,
            'registered_on': client.created_at, 'source': 'Windows Local client',
            'subscription_status': service.subscription_status(lic, today),
            'current_subscription': ({'id': str(lic.pk), 'lic_id': lic.lic_id, 'plan': (lic.plan_snapshot or {}).get('name'),
                                      'expires_on': lic.expires_on, 'lifetime': lic.is_lifetime} if lic else None)}


def client_picker(search='', limit=30) -> list:
    """Existing clients for the wizard's "Select Existing Client": Windows Local clients first, then
    Cloud Client Management workspaces that have no Windows Local client yet (choosing one creates
    it once, from the workspace's details)."""
    from apps.common import tenancy
    from apps.common.models import Tenant
    q = (search or '').strip()
    clients = LicensedClient.objects.filter(edition=tokens.WINDOWS_LOCAL).prefetch_related('licences')
    if q:
        clients = clients.filter(Q(name__icontains=q) | Q(client_code__icontains=q) | Q(email__icontains=q)
                                 | Q(owner_name__icontains=q) | Q(phone__icontains=q) | Q(gstin__icontains=q))
    today = timezone.localdate()
    out = [client_profile(c, today) for c in clients.order_by('name')[:limit]]
    with tenancy.unscoped():
        tenants = Tenant.objects.exclude(pk=tenancy.DEFAULT_TENANT_ID).filter(windows_licence_clients__isnull=True)
        if q:
            tenants = tenants.filter(Q(name__icontains=q) | Q(code__icontains=q) | Q(contact_email__icontains=q)
                                     | Q(owner_name__icontains=q) | Q(contact_phone__icontains=q))
        out += [tenant_profile(t) for t in tenants.order_by('name')[:max(0, limit - len(out))]]
    return out


def client_from_tenant(tenant, actor) -> LicensedClient:
    """The Windows Local client for a Cloud Client Management record: reused if it exists, else made
    once from the workspace's details (never a second record for the same business)."""
    existing = LicensedClient.objects.filter(source_tenant=tenant, edition=tokens.WINDOWS_LOCAL).first()
    if existing:
        return existing
    return service.create_client(
        edition=tokens.WINDOWS_LOCAL, name=tenant.name, actor=actor, owner_name=tenant.owner_name,
        contact_person=tenant.owner_name, email=tenant.contact_email, phone=tenant.contact_phone,
        country=tenant.country, address=tenant.address, gstin=_tenant_gstin(tenant), source_tenant=tenant)


# ---- the Create Subscription wizard -----------------------------------------------------------------

def _date(value, field):
    if value in (None, ''):
        return None
    if isinstance(value, dt.date):
        return value
    try:
        return dt.date.fromisoformat(str(value))
    except ValueError:
        raise LicenceError('Enter a valid date.', field=field)


def _overrides(raw) -> dict | None:
    if not raw:
        return None
    from .serializers import TermsSerializer
    ser = TermsSerializer(data=raw)
    if not ser.is_valid():
        field, msgs = next(iter(ser.errors.items()))
        raise LicenceError(f'{field}: {" ".join(str(m) for m in msgs)}', field=field)
    return dict(ser.validated_data) or None


def plan_for_subscription(plan_id) -> LicensePlan:
    plan = LicensePlan.objects.filter(pk=plan_id).first()
    if plan is None:
        raise LicenceError('Choose a plan.', field='plan_id')
    if plan.edition != tokens.WINDOWS_LOCAL:
        raise LicenceError(f'"{plan.name}" is a Cloud Edition plan; choose a Windows Local plan.', field='plan_id')
    if not plan.is_active:
        raise LicenceError(f'The plan "{plan.name}" is deactivated.', field='plan_id')
    return plan


def proposal(data: dict) -> dict:
    """Everything the wizard's review step shows, computed by the server: final terms (plan
    defaults + this client's overrides), expiry, and the payment amounts. Raises LicenceError."""
    plan = plan_for_subscription(data.get('plan_id'))
    starts_on = _date(data.get('starts_on'), 'starts_on') or timezone.localdate()
    base = service.terms_from_plan(plan, starts_on)
    overrides = _overrides(data.get('terms'))
    trial = data.get('trial') or {}
    is_trial = bool(trial.get('enabled'))
    if is_trial:
        try:
            trial_days = int(trial.get('days') or plan.trial_days or 0)
        except (TypeError, ValueError):
            trial_days = 0
        if not 1 <= trial_days <= 365:
            raise LicenceError('A trial lasts 1 to 365 days.', field='trial')
        overrides = {**(overrides or {}), 'expires_on': starts_on + dt.timedelta(days=trial_days)}
    terms = service.apply_overrides(base, overrides)
    payment = clean_payment(data.get('payment'), defaults=plan_payment_defaults(plan))
    if plan.billing_cycle == tokens.FREE and payment['total'] > 0:
        raise LicenceError('A Free plan has nothing to charge; set the price to 0 or choose a paid plan.',
                           field='payment')
    changes = service.diff_terms(base, terms) if overrides else []
    return {'plan': plan, 'starts_on': starts_on, 'base': base, 'terms': terms, 'overrides': overrides,
            'changes': changes, 'payment': payment, 'is_trial': is_trial,
            'expiry_overridden': bool(overrides and overrides.get('expires_on'))
                                  and terms['expires_on'] != base['expires_on']}


def proposal_json(p: dict) -> dict:
    t = p['terms']
    return service._jsonable({
        'plan': {'id': str(p['plan'].pk), 'name': p['plan'].name, 'code': p['plan'].code, 'tier': p['plan'].tier},
        'starts_on': p['starts_on'], 'expires_on': t['expires_on'], 'lifetime': t['expires_on'] is None,
        'computed_expires_on': p['base']['expires_on'], 'expiry_overridden': p['expiry_overridden'],
        'period': service.period_text(t['billing_cycle'], t['duration'], t.get('duration_days')),
        'billing_cycle': t['billing_cycle'], 'duration': t['duration'], 'duration_days': t.get('duration_days') or 0,
        'tier': t.get('tier') or '', 'limits': t['limits'], 'modules': t['modules'],
        'settings_features': t['settings_features'], 'features': t.get('features') or {},
        'grace_days': t['grace_days'], 'changes': p['changes'], 'payment': p['payment'], 'trial': p['is_trial'],
        'requires_payment_exception': (p['payment']['status'] == SubscriptionPayment.PENDING
                                       and p['payment']['total'] > 0 and not p['is_trial']),
    })


def resolve_client(data: dict, actor) -> LicensedClient:
    from apps.common.models import Tenant
    from apps.common.tenancy import DEFAULT_TENANT_ID
    if data.get('client_id'):
        client = LicensedClient.objects.filter(pk=data['client_id']).first()
        if client is None:
            raise LicenceError('The selected client no longer exists.', field='client')
        if client.edition != tokens.WINDOWS_LOCAL:
            raise LicenceError('That is a Cloud Edition client; choose its Cloud Client Management record instead.',
                               field='client')
        return client
    if data.get('cloud_tenant_id'):
        try:
            tid = int(data['cloud_tenant_id'])
        except (TypeError, ValueError):
            raise LicenceError('Choose a client.', field='client')
        if tid == DEFAULT_TENANT_ID:
            raise LicenceError('The platform account itself is not licensed.', field='client')
        tenant = Tenant.objects.filter(pk=tid).first()
        if tenant is None:
            raise LicenceError('The selected client no longer exists.', field='client')
        return client_from_tenant(tenant, actor)
    raise LicenceError('Select an existing client.', field='client')


def create_subscription(data: dict, *, actor, ip='') -> dict:
    """The wizard's "Generate License": client -> plan / dates / trial -> limits -> modules ->
    installation -> payment -> one signed licence, its payment record and the audit trail."""
    p = proposal(data)
    plan, terms = p['plan'], p['terms']
    exception = clean_exception(data.get('payment_exception'))
    trial_reason = ''
    if p['is_trial']:
        trial_reason = (str((data.get('trial') or {}).get('reason') or '').strip()
                        or f'Trial until {terms["expires_on"]}')
        exception = exception or {'kind': 'TRIAL', 'reason': trial_reason}
    elif exception and exception['kind'] == 'TRIAL':
        raise LicenceError('Switch on the trial (with its days) to approve a trial.', field='payment_exception')
    payment_gate(p['payment'], exception)
    if p['payment']['status'] != SubscriptionPayment.PENDING:
        exception = None  # nothing to except
    override_reason = str(data.get('override_reason') or '').strip()
    other_changes = [c for c in p['changes'] if c['field'] != 'expires_on']
    if other_changes or (p['expiry_overridden'] and not p['is_trial']):
        if len(override_reason) < 3:
            raise LicenceError('Give the reason for changing this client\'s dates or terms from the plan (kept in the '
                               'audit history).', field='override_reason')
    inst = data.get('installation') or {}
    try:
        install = tokens.parse_installation(str(inst.get('code') or ''))
    except ValueError as exc:
        raise LicenceError(str(exc), field='installation')
    meta = {'name': str(inst.get('name') or '').strip(), 'device_name': str(inst.get('device_name') or '').strip(),
            'installed_on': _date(inst.get('installed_on'), 'installed_on')}
    if meta['installed_on'] and meta['installed_on'] > timezone.localdate() + dt.timedelta(days=1):
        raise LicenceError('The installation date is in the future.', field='installed_on')
    draft = None
    if data.get('draft_id'):
        draft = SubscriptionDraft.objects.filter(pk=data['draft_id'], status=SubscriptionDraft.DRAFT).first()
    with transaction.atomic():
        client = resolve_client(data, actor)
        lic = service.issue(client=client, plan=plan, starts_on=p['starts_on'], actor=actor, install=install, ip=ip,
                            overrides=p['overrides'], install_meta=meta, is_trial=p['is_trial'],
                            exclusive_install=True)
        if p['expiry_overridden']:
            audit('EXPIRY_OVERRIDDEN', _actor(actor), licence=lic, ip=ip, reason=override_reason or trial_reason,
                  computed=p['base']['expires_on'], chosen=terms['expires_on'], trial=p['is_trial'])
        if other_changes:
            audit('TERMS_OVERRIDDEN', _actor(actor), licence=lic, ip=ip, reason=override_reason,
                  changes=service._jsonable(other_changes))
        payment = record_payment(lic, {**p['payment'], 'kind': 'INITIAL'}, actor=actor, ip=ip, exception=exception)
        if draft is not None:
            draft.status, draft.licence, draft.client, draft.updated_by = (SubscriptionDraft.CONVERTED, lic, client,
                                                                           _actor(actor))
            draft.save()
    return {'licence': lic, 'payment': payment}


# ---- payments on renew / upgrade / changes ----------------------------------------------------------

def charge_for_action(lic: ClientLicense, raw_payment, raw_exception, *, kind, plan=None):
    """(payment, exception) for a renewal / plan change that sends payment details, else (None, None).
    Pending money for a paid action needs an approved exception (payment_gate)."""
    if not raw_payment:
        return None, None
    plan = plan or lic.plan
    payment = clean_payment({**raw_payment, 'kind': kind}, defaults=plan_payment_defaults(plan))
    exception = clean_exception(raw_exception)
    if exception and exception['kind'] == 'TRIAL':
        raise LicenceError('A trial applies to a new subscription; approve this as an Exception.',
                           field='payment_exception')
    payment_gate(payment, exception)
    return payment, (exception if payment['status'] == SubscriptionPayment.PENDING else None)


def change_terms(lic: ClientLicense, overrides: dict, *, actor, confirm=False, reason='', ip=''):
    """Change Edition / Modules / Features / User / Branch / Installation limits of a Windows Local
    subscription (same plan, same expiry). Preview first; confirmed = re-signed, audited."""
    service._editable(lic)
    if lic.edition != tokens.WINDOWS_LOCAL:
        raise LicenceError('Cloud licences follow their plan; change the plan instead.')
    if not overrides:
        raise LicenceError('Change at least one term.')
    overrides = {k: v for k, v in overrides.items() if k != 'expires_on'}
    new = service.apply_overrides(dict(service.terms_of(lic)), overrides)
    if confirm and len((reason or '').strip()) < 3:
        raise LicenceError('Give a reason (it is kept in the audit history).', field='reason')
    limit = new['limits'].get('installations', 1) if 'installations' in new['limits'] else lic.installation_limit()
    used = installation_count(lic)
    out = service._apply_change(lic, new, 'TERMS_CHANGED', actor=actor, confirm=confirm, reason=reason, ip=ip)
    if limit is not None and used > limit:
        out['preview']['warnings'].append(f'{used} installations are registered; the new limit is {limit}. Nothing '
                                          'is released; new installations are refused until within the limit.')
    return out


# ---- installations --------------------------------------------------------------------------------

def installation_count(lic: ClientLicense) -> int:
    extra = lic.installations.filter(status=LicenseInstallation.APPROVED, is_primary=False).count()
    return (1 if lic.install_id else 0) + extra


def installations_of(lic: ClientLicense) -> list:
    out = []
    if lic.install_id:
        out.append({'id': None, 'primary': True, 'install_id': lic.install_id, 'name': lic.install_name,
                    'device_name': lic.install_device, 'installed_on': lic.installed_on, 'status': 'APPROVED',
                    'source': 'PRIMARY', 'hardware_bound': bool(lic.install_fp), 'activated_at': lic.activated_at,
                    'last_checkin_at': lic.last_checkin_at, 'revision': lic.revision, 'key_available': True})
    for inst in lic.installations.filter(is_primary=False).exclude(status__in=(LicenseInstallation.PENDING,
                                                                              LicenseInstallation.REJECTED)):
        out.append(installation_dict(inst))
    return out


def installation_dict(inst: LicenseInstallation) -> dict:
    return {'id': str(inst.pk), 'primary': inst.is_primary, 'install_id': inst.install_id, 'name': inst.name,
            'device_name': inst.device_name, 'installed_on': inst.installed_on, 'status': inst.status,
            'source': inst.source, 'hardware_bound': bool(inst.install_fp), 'activated_at': inst.activated_at,
            'last_checkin_at': inst.last_checkin_at, 'revision': inst.revision,
            'key_available': bool(inst.key_token) and inst.status == LicenseInstallation.APPROVED,
            'licence_id': str(inst.licence_id) if inst.licence_id else None,
            'lic_id': inst.licence.lic_id if inst.licence_id else None,
            'client_id': str(inst.client_id) if inst.client_id else None,
            'client_name': inst.client.name if inst.client_id else None,
            'client_code': inst.client.client_code if inst.client_id else None,
            'requester_business': inst.requester_business, 'requester_email': inst.requester_email,
            'requester_phone': inst.requester_phone, 'requester_reference': inst.requester_reference,
            'message': inst.message, 'created_at': inst.created_at, 'decided_at': inst.decided_at,
            'decided_by': inst.decided_by, 'decision_reason': inst.decision_reason}


def _meta(raw) -> dict:
    raw = raw or {}
    installed_on = _date(raw.get('installed_on'), 'installed_on')
    if installed_on and installed_on > timezone.localdate() + dt.timedelta(days=1):
        raise LicenceError('The installation date is in the future.', field='installed_on')
    return {'name': str(raw.get('name') or '').strip()[:120], 'device_name': str(raw.get('device_name') or '').strip()[:120],
            'installed_on': installed_on}


def _check_room(lic: ClientLicense):
    limit = lic.installation_limit()
    used = installation_count(lic)
    if limit is not None and used >= limit:
        raise LicenceError(f'Subscription {lic.lic_id} allows {limit} installation{"s" if limit != 1 else ""} and '
                           f'{used} {"is" if used == 1 else "are"} registered. Increase the installation limit '
                           '(Change terms) or release one first.', field='installation', code='installation_limit',
                           status=409)


def add_installation(lic: ClientLicense, *, install: dict, meta=None, actor, ip='', source=None,
                     request_row: LicenseInstallation | None = None):
    """Register an installation on a subscription. No primary binding yet = it becomes the primary
    one (service.bind_installation). Otherwise an additional installation within the limit, with its
    own signed key. Returns (kind, licence, installation_row_or_None)."""
    service._editable(lic)
    if lic.edition != tokens.WINDOWS_LOCAL:
        raise LicenceError('Only Windows Local subscriptions have installations.')
    install_id = (install or {}).get('install_id')
    if not install_id:
        raise LicenceError('Enter the Installation ID or installation request code.', field='installation')
    meta = meta if isinstance(meta, dict) and 'installed_on' in meta else _meta(meta)
    if not lic.install_id:
        lic = service.bind_installation(lic, install=install, actor=actor, ip=ip, meta=meta, exclusive_install=True)
        if request_row is not None:
            request_row.is_primary = True
        return 'PRIMARY', lic, request_row
    if install_id == lic.install_id or lic.installations.filter(status=LicenseInstallation.APPROVED,
                                                                install_id=install_id).exists():
        raise LicenceError('This installation is already registered on the subscription.', field='installation')
    service.check_install_free(install_id, lic.client, exclude_licence=lic)
    _check_room(lic)
    service._require_signing()
    with transaction.atomic():
        lic = ClientLicense.objects.select_for_update().get(pk=lic.pk)
        _check_room(lic)
        row = request_row or LicenseInstallation(source=source or LicenseInstallation.PRE_REGISTERED,
                                                 created_by=_actor(actor))
        row.licence, row.client, row.status = lic, lic.client, LicenseInstallation.APPROVED
        row.install_id, row.install_fp = install_id, install.get('fp') or row.install_fp or {}
        row.name = meta['name'] or row.name
        row.device_name = meta['device_name'] or row.device_name
        row.installed_on = meta['installed_on'] or row.installed_on
        row.decided_at, row.decided_by = timezone.now(), _actor(actor)
        row.save()
        service._sign_installation(lic, row)
        audit('INSTALLATION_ADDED', _actor(actor), licence=lic, ip=ip, install_id=install_id, installation=str(row.pk),
              source=row.source, revision=lic.revision, machine=bool(row.install_fp))
    return 'ADDITIONAL', lic, row


def release_installation(row: LicenseInstallation, *, reason, actor, ip=''):
    """Take an additional installation off the subscription: its key is no longer served at check-in
    and the slot is free again. (A key already copied keeps working offline until the subscription
    is re-signed and that PC checks in, or the subscription ends; revoke the subscription for an
    immediate stop everywhere.)"""
    reason = service._reason(reason)
    if row.status != LicenseInstallation.APPROVED or row.is_primary:
        raise LicenceError('Only an approved additional installation can be released.')
    row.status, row.decision_reason = LicenseInstallation.RELEASED, reason
    row.decided_at, row.decided_by = timezone.now(), _actor(actor)
    row.save(update_fields=['status', 'decision_reason', 'decided_at', 'decided_by', 'updated_at'])
    audit('INSTALLATION_RELEASED', _actor(actor), licence=row.licence, ip=ip, reason=reason, install_id=row.install_id,
          installation=str(row.pk))
    return row


def submit_request(body: dict, ip='') -> tuple[int, dict]:
    """Public: a customer's installation request (the GTR1 request code from their Licence Details
    page, plus who they are). Never reveals anything about other clients."""
    try:
        install = tokens.parse_installation(str(body.get('request_code') or ''))
    except ValueError as exc:
        return 400, {'error': str(exc), 'field': 'request_code'}
    if not install['install_id']:
        return 400, {'error': 'Paste the installation request code from your Licence Details page.',
                     'field': 'request_code'}
    business = str(body.get('business_name') or '').strip()[:150]
    email = str(body.get('email') or '').strip()[:254]
    if not business:
        return 400, {'error': 'Enter your business name.', 'field': 'business_name'}
    if not email or not re.fullmatch(r'[^@\s]+@[^@\s]+\.[^@\s]+', email):
        return 400, {'error': 'Enter a valid e-mail address.', 'field': 'email'}
    reference = str(body.get('reference') or '').strip().upper()[:40]
    if LicenseInstallation.objects.filter(install_id=install['install_id'], status=LicenseInstallation.APPROVED).exists() \
            or ClientLicense.objects.filter(install_id=install['install_id']).exclude(status=tokens.REVOKED).exists():
        return 409, {'error': 'This installation is already registered. Ask your vendor for your licence key.'}
    client = None
    if reference:
        client = (LicensedClient.objects.filter(client_code=reference).first()
                  or getattr(ClientLicense.objects.filter(lic_id=reference).select_related('client').first(), 'client', None))
    fields = {'requester_business': business, 'requester_email': email,
              'requester_phone': str(body.get('phone') or '').strip()[:20], 'requester_reference': reference,
              'message': str(body.get('message') or '').strip()[:2000], 'request_code': str(body.get('request_code'))[:4000],
              'name': str(body.get('installation_name') or '').strip()[:120],
              'device_name': str(body.get('device_name') or '').strip()[:120], 'install_fp': install.get('fp') or {},
              'ip': (ip or '')[:64]}
    with transaction.atomic():
        row = (LicenseInstallation.objects.select_for_update()
               .filter(install_id=install['install_id'], status=LicenseInstallation.PENDING).first())
        if row is None:
            row = LicenseInstallation(install_id=install['install_id'], source=LicenseInstallation.CUSTOMER_REQUEST,
                                      status=LicenseInstallation.PENDING, created_by='customer')
        for k, v in fields.items():
            setattr(row, k, v)
        if client is not None and client.edition == tokens.WINDOWS_LOCAL:
            row.client = client
        row.save()
        audit('INSTALLATION_REQUESTED', 'customer', client=row.client, ip=ip, install_id=row.install_id,
              installation=str(row.pk), business=business, reference=reference, matched=row.client_id is not None)
    return 201, {'request_id': str(row.pk), 'status': row.status,
                 'message': 'Your installation request was received. Your vendor will send your licence key.'}


def approve_request(row: LicenseInstallation, lic: ClientLicense, *, meta=None, actor, ip=''):
    if row.status != LicenseInstallation.PENDING:
        raise LicenceError('This request was already decided.')
    if row.client_id and row.client_id != lic.client_id:
        raise LicenceError(f'The request names client {row.client.client_code}; choose one of that client\'s '
                           'subscriptions.', field='licence_id')
    install = {'install_id': row.install_id, 'fp': row.install_fp or {}}
    meta = _meta({'name': (meta or {}).get('name') or row.name, 'device_name': (meta or {}).get('device_name') or row.device_name,
                  'installed_on': (meta or {}).get('installed_on')})
    with transaction.atomic():
        row = LicenseInstallation.objects.select_for_update().get(pk=row.pk)
        kind, lic, _ = add_installation(lic, install=install, meta=meta, actor=actor, ip=ip, request_row=row)
        if kind == 'PRIMARY':
            row.licence, row.client, row.status, row.is_primary = lic, lic.client, LicenseInstallation.APPROVED, True
            row.name, row.device_name = meta['name'] or row.name, meta['device_name'] or row.device_name
            row.installed_on = meta['installed_on'] or row.installed_on
            row.decided_at, row.decided_by = timezone.now(), _actor(actor)
            row.save()
        audit('INSTALLATION_REQUEST_APPROVED', _actor(actor), licence=lic, ip=ip, install_id=row.install_id,
              installation=str(row.pk), as_=kind)
    return kind, lic, row


def reject_request(row: LicenseInstallation, *, reason, actor, ip=''):
    reason = service._reason(reason)
    if row.status != LicenseInstallation.PENDING:
        raise LicenceError('This request was already decided.')
    row.status, row.decision_reason = LicenseInstallation.REJECTED, reason
    row.decided_at, row.decided_by = timezone.now(), _actor(actor)
    row.save(update_fields=['status', 'decision_reason', 'decided_at', 'decided_by', 'updated_at'])
    audit('INSTALLATION_REQUEST_REJECTED', _actor(actor), client=row.client, ip=ip, reason=reason,
          install_id=row.install_id, installation=str(row.pk))
    return row


# ---- drafts ---------------------------------------------------------------------------------------

def save_draft(data: dict, *, actor, draft: SubscriptionDraft | None = None, ip='') -> SubscriptionDraft:
    if draft is not None and draft.status != SubscriptionDraft.DRAFT:
        raise LicenceError('This draft was already used or discarded.')
    if not isinstance(data, dict):
        raise LicenceError('Nothing to save.')
    import json
    if len(json.dumps(data, default=str)) > 200_000:
        raise LicenceError('The draft is too large.')
    client = None
    if data.get('client_id'):
        client = LicensedClient.objects.filter(pk=data['client_id']).first()
    title = str(data.get('title') or (data.get('client_snapshot') or {}).get('name') or 'Untitled subscription')[:200]
    if draft is None:
        draft = SubscriptionDraft(created_by=_actor(actor))
    draft.data, draft.client, draft.title, draft.updated_by = data, client, title, _actor(actor)
    draft.save()
    audit('DRAFT_SAVED', _actor(actor), client=client, ip=ip, draft=str(draft.pk), title=title)
    return draft


def discard_draft(draft: SubscriptionDraft, *, actor, ip=''):
    if draft.status != SubscriptionDraft.DRAFT:
        raise LicenceError('This draft was already used or discarded.')
    draft.status, draft.updated_by = SubscriptionDraft.DISCARDED, _actor(actor)
    draft.save(update_fields=['status', 'updated_by', 'updated_at'])
    audit('DRAFT_DISCARDED', _actor(actor), client=draft.client, ip=ip, draft=str(draft.pk))


def draft_dict(d: SubscriptionDraft, with_data=False) -> dict:
    out = {'id': str(d.pk), 'title': d.title, 'status': d.status, 'client_id': str(d.client_id) if d.client_id else None,
           'licence_id': str(d.licence_id) if d.licence_id else None, 'created_at': d.created_at,
           'created_by': d.created_by, 'updated_at': d.updated_at, 'updated_by': d.updated_by}
    if with_data:
        out['data'] = d.data
    return out


# ---- expiry & reminders ---------------------------------------------------------------------------

_last_cycle = {'at': 0.0}
CYCLE_THROTTLE_SECONDS = 600


def _send_reminder_email(lic: ClientLicense, kind: str, days: int) -> tuple[str, str]:
    from django.conf import settings
    from django.core.mail import send_mail
    if not lic.client.email:
        return 'SKIPPED', 'client has no e-mail address'
    backend = getattr(settings, 'EMAIL_BACKEND', '') or ''
    host = getattr(settings, 'EMAIL_HOST', '') or ''
    # Django's default is SMTP on localhost, i.e. nothing configured. The test runner's in-memory
    # backend counts as configured.
    if 'locmem' not in backend and (host in ('', 'localhost', '127.0.0.1') or 'smtp' not in backend):
        return 'SKIPPED', 'outgoing e-mail is not configured on the server'
    plan = (lic.plan_snapshot or {}).get('name', '')
    if kind == ExpiryReminder.UPCOMING:
        subject = f'Your G OPTICALS subscription {lic.lic_id} expires on {lic.expires_on:%d %b %Y}'
        body = (f'Dear {lic.client.name},\n\nYour G OPTICALS {plan} subscription ({lic.lic_id}) expires in {days} '
                f'day{"s" if days != 1 else ""}, on {lic.expires_on:%d %b %Y}. Please contact us to renew it.\n')
    elif kind == ExpiryReminder.EXPIRED:
        subject = f'Your G OPTICALS subscription {lic.lic_id} has expired'
        body = (f'Dear {lic.client.name},\n\nYour G OPTICALS {plan} subscription ({lic.lic_id}) expired on '
                f'{lic.expires_on:%d %b %Y}. Your data is safe. Please contact us to renew it.\n')
    else:
        subject = f'Your G OPTICALS subscription {lic.lic_id}: grace period ended'
        body = (f'Dear {lic.client.name},\n\nThe grace period of your G OPTICALS subscription ({lic.lic_id}) has ended; '
                'the application is now read-only. Your data is safe. Please contact us to renew it.\n')
    try:
        send_mail(subject, body, None, [lic.client.email], fail_silently=False)
        return 'SENT', ''
    except Exception as exc:  # recorded, never raised: reminders must not break the dashboard
        return 'FAILED', str(exc)[:300]


def run_expiry_cycle(today=None, *, force=False, email=None) -> dict:
    """Record expiry notices (upcoming at each configured reminder day, expired, grace ended) once
    per licence / expiry date, audit them, and e-mail the client when switched on. Statuses are
    derived from the dates (ClientLicense.effective_status), so nothing else needs updating and
    nothing is deleted. Lifetime / no-expiry subscriptions are never included."""
    if not force and time.monotonic() - _last_cycle['at'] < CYCLE_THROTTLE_SECONDS and _last_cycle['at']:
        return {'skipped': True}
    _last_cycle['at'] = time.monotonic()
    cfg = get_settings()
    today = today or timezone.localdate()
    send = cfg.email_reminders if email is None else bool(email)
    thresholds = sorted({int(d) for d in cfg.reminder_days or DEFAULT_REMINDER_DAYS})
    made = {'UPCOMING': 0, 'EXPIRED': 0, 'GRACE_ENDED': 0, 'emails': {'SENT': 0, 'SKIPPED': 0, 'FAILED': 0}}
    qs = ClientLicense.objects.filter(status=tokens.ACTIVE, expires_on__isnull=False).select_related('client')
    for lic in qs:
        days = (lic.expires_on - today).days
        notices = []
        if days >= 0:
            due = [t for t in thresholds if days <= t]
            if due:
                notices.append((ExpiryReminder.UPCOMING, min(due)))
        else:
            notices.append((ExpiryReminder.EXPIRED, 0))
            if -days > (lic.grace_days or 0):
                notices.append((ExpiryReminder.GRACE_ENDED, lic.grace_days or 0))
        for kind, threshold in notices:
            reminder, created = ExpiryReminder.objects.get_or_create(
                licence=lic, kind=kind, threshold_days=threshold, expires_on=lic.expires_on)
            if not created:
                continue
            made[kind] += 1
            action = {ExpiryReminder.UPCOMING: 'EXPIRY_REMINDER', ExpiryReminder.EXPIRED: 'LICENCE_EXPIRED',
                      ExpiryReminder.GRACE_ENDED: 'GRACE_PERIOD_ENDED'}[kind]
            if send:
                status, detail = _send_reminder_email(lic, kind, max(days, 0))
            else:
                status, detail = 'SKIPPED', 'e-mail reminders are switched off'
            reminder.email_status, reminder.detail = status, detail
            reminder.save(update_fields=['email_status', 'detail'])
            made['emails'][status] += 1
            audit(action, 'system', licence=lic, expires_on=lic.expires_on, days_left=days, threshold=threshold,
                  email=status)
    return made


def reminder_dict(r: ExpiryReminder) -> dict:
    return {'id': r.pk, 'lic_id': r.licence.lic_id, 'licence_id': str(r.licence_id), 'client_name': r.licence.client.name,
            'kind': r.kind, 'threshold_days': r.threshold_days, 'expires_on': r.expires_on,
            'email_status': r.email_status, 'detail': r.detail, 'created_at': r.created_at}


# ---- dashboard ------------------------------------------------------------------------------------

def _add(bucket: dict, currency: str, amount):
    bucket[currency] = (bucket.get(currency) or Decimal('0.00')) + Decimal(amount)


def dashboard(today=None) -> dict:
    today = today or timezone.localdate()
    run_expiry_cycle(today)
    cfg = get_settings()
    window = max(cfg.reminder_days or DEFAULT_REMINDER_DAYS)
    lics = list(ClientLicense.objects.filter(edition=tokens.WINDOWS_LOCAL).select_related('client'))
    counts = {k: 0 for k in ('active', 'trial', 'free', 'paid_active', 'expired', 'in_grace', 'suspended', 'revoked',
                             'lifetime', 'upcoming', 'pending_activation')}
    expiring, grace = [], []
    for lic in lics:
        st = lic.effective_status(today)
        if st == tokens.ACTIVE:
            counts['active'] += 1
            if lic.is_trial:
                counts['trial'] += 1
            elif lic.billing_cycle == tokens.FREE:
                counts['free'] += 1
            else:
                counts['paid_active'] += 1
            if lic.is_lifetime:
                counts['lifetime'] += 1
            if lic.activation_status() != 'ACTIVATED':
                counts['pending_activation'] += 1
            if not lic.is_lifetime and (lic.expires_on - today).days <= window:
                expiring.append(lic)
        elif st == 'EXPIRED':
            counts['expired'] += 1
            if (today - lic.expires_on).days <= (lic.grace_days or 0):
                counts['in_grace'] += 1
                grace.append(lic)
        elif st == tokens.SUSPENDED:
            counts['suspended'] += 1
        elif st == tokens.REVOKED:
            counts['revoked'] += 1
        elif st == 'PENDING':
            counts['upcoming'] += 1
    payments = SubscriptionPayment.objects.filter(licence__edition=tokens.WINDOWS_LOCAL)
    pending_due, month, year = {}, {}, {}
    pending_count = 0
    for row in payments.only('status', 'total', 'amount_paid', 'currency', 'paid_on'):
        if row.status in OPEN_PAYMENT:
            pending_count += 1
            _add(pending_due, row.currency, row.total - row.amount_paid)
        if row.paid_on and row.status in (SubscriptionPayment.PAID, SubscriptionPayment.PARTIAL, SubscriptionPayment.REFUNDED):
            sign = -1 if row.status == SubscriptionPayment.REFUNDED else 1
            if row.paid_on.year == today.year:
                _add(year, row.currency, sign * row.amount_paid)
                if row.paid_on.month == today.month:
                    _add(month, row.currency, sign * row.amount_paid)

    def lic_row(lic):
        return {'id': str(lic.pk), 'lic_id': lic.lic_id, 'client_name': lic.client.name, 'client_id': str(lic.client_id),
                'plan': (lic.plan_snapshot or {}).get('name', ''), 'expires_on': lic.expires_on,
                'days_left': (lic.expires_on - today).days, 'payment_status': lic.payment_status, 'trial': lic.is_trial}

    expiring.sort(key=lambda lic: lic.expires_on)
    grace.sort(key=lambda lic: lic.expires_on)
    return service._jsonable({
        'today': today, 'reminder_days': cfg.reminder_days,
        'clients_total': LicensedClient.objects.filter(edition=tokens.WINDOWS_LOCAL).count(),
        'licences_total': len(lics), 'counts': counts,
        'pending_installation_requests': LicenseInstallation.objects.filter(status=LicenseInstallation.PENDING).count(),
        'pending_payments': {'count': pending_count, 'due': pending_due},
        'revenue': {'month': month, 'year': year, 'month_label': f'{today:%B %Y}', 'year_label': str(today.year)},
        'expiring': [lic_row(lic) for lic in expiring[:50]], 'in_grace': [lic_row(lic) for lic in grace[:50]],
        'recent_reminders': [reminder_dict(r) for r in ExpiryReminder.objects.select_related('licence__client')[:20]],
        'drafts': SubscriptionDraft.objects.filter(status=SubscriptionDraft.DRAFT).count(),
    })


# ---- client profile -------------------------------------------------------------------------------

HISTORY_ACTIONS = ('LICENCE_CREATED', 'RENEWED', 'PLAN_UPGRADED', 'PLAN_DOWNGRADED', 'PLAN_CHANGED', 'TERMS_CHANGED',
                   'LICENCE_SUSPENDED', 'LICENCE_REACTIVATED', 'LICENCE_REVOKED', 'KEY_REPLACED', 'INSTALLATION_BOUND',
                   'INSTALLATION_ADDED', 'INSTALLATION_RELEASED', 'EXPIRY_OVERRIDDEN', 'TERMS_OVERRIDDEN',
                   'START_DATE_CHANGED', 'LICENCE_EXPIRED', 'PAYMENT_EXCEPTION_APPROVED')


def client_extras(client: LicensedClient) -> dict:
    lic_ids = list(client.licences.values_list('pk', flat=True))
    events = (LicenseAuditEvent.objects.filter(Q(licence_id__in=lic_ids) | Q(client=client))
              .filter(action__in=HISTORY_ACTIONS + ('CLIENT_CREATED', 'CLIENT_UPDATED'))
              .select_related('licence')[:300])
    payments = client.payments.select_related('licence', 'client')
    installs = []
    for lic in client.licences.all():
        for row in installations_of(lic):
            installs.append({**row, 'lic_id': lic.lic_id, 'licence_id': str(lic.pk),
                             'subscription_status': lic.effective_status()})
    requests = [installation_dict(r) for r in client.installations.filter(
        status__in=(LicenseInstallation.PENDING, LicenseInstallation.REJECTED)).select_related('licence', 'client')]
    return service._jsonable({
        'contact_person': client.contact_person, 'gstin': client.gstin,
        'source_tenant_id': client.source_tenant_id,
        'payments': [payment_dict(p) for p in payments],
        'installations': installs, 'installation_requests': requests,
        'history': [{'id': e.pk, 'created_at': e.created_at, 'action': e.action, 'actor': e.actor, 'reason': e.reason,
                     'lic_id': e.licence.lic_id if e.licence_id else None, 'details': e.details} for e in events],
    })
