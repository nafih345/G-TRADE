"""Invoice payment history, payment-method corrections and extra payments.

No second payment system: every payment is a `sales.Payment` receipt linked to its bill
(BILLING = taken at the counter while billing, blank source = collected later). This module only

  * lists a bill's receipts with a per-mode summary (`payment_history`),
  * corrects one receipt in place (`correct_payment`) — pay mode, bank, reference, date and, for
    finance roles, the amount — writing a `PaymentCorrection` audit row, and
  * records one or more receipts collected now, possibly split over several modes
    (`add_payments`).

Accounting: a receipt books Dr Cash / Bank (the picked bank ledger, else the mode's role mapping)
and Cr Receivable (or Customer Advances on an order). Correcting it re-runs the central engine
(`apps.financial.integration.book_source`) INSIDE the correction's transaction: the stale journal
is reversed (dated on its own date while that period is open) and the corrected one posted. A
posting error rolls the whole correction back, so the receipt, the bill's Total Paid, the audit
row and the ledger can never disagree. Nothing is deleted; both journals stay visible.
"""
from datetime import date as date_cls
from decimal import Decimal, InvalidOperation

from django.db import transaction
from django.utils import timezone
from django.utils.dateparse import parse_date
from rest_framework import exceptions, serializers

from .models import Invoice, Payment, PaymentCorrection

CENT = Decimal('0.01')

# Correctable pay modes: key -> the exact Payment.method label New Sale / POS write. A label must
# match exactly, or a later New Sale edit (_sync_billing_receipts) would void and re-issue it.
MODE_LABELS = {'cash': 'Cash', 'card': 'Card', 'upi': 'UPI', 'bank': 'Bank Transfer'}
BANK_MODES = ('card', 'upi', 'bank')
MODE_ALIASES = {
    'cash': 'cash', 'card': 'card', 'credit card': 'card', 'debit card': 'card',
    'upi': 'upi', 'gpay': 'upi', 'google pay': 'upi', 'phonepe': 'upi', 'paytm': 'upi',
    'bank': 'bank', 'bank transfer': 'bank', 'neft': 'bank', 'rtgs': 'bank', 'imps': 'bank',
}
VOID_STATUSES = ('CANCELLED', 'VOID', 'VOIDED', 'FAILED', 'REVERSED')
AMOUNT_EDIT_ROLES = {'SUPER_ADMIN', 'ADMINISTRATOR', 'ACCOUNTANT'}


class Conflict(exceptions.APIException):
    status_code = 409
    default_code = 'payment_conflict'


def money(value):
    return Decimal(str(value or 0)).quantize(CENT)


def mode_key(method):
    """'cash' / 'card' / 'upi' / 'bank' for a Payment.method label, 'cheque' / 'other' otherwise."""
    text = (method or '').strip().lower()
    if not text or 'cash' in text:
        return 'cash'
    if 'cheque' in text or 'check' in text:
        return 'cheque'
    if any(w in text for w in ('upi', 'gpay', 'phonepe', 'paytm')):
        return 'upi'
    if any(w in text for w in ('bank', 'transfer', 'neft', 'rtgs', 'imps')):
        return 'bank'
    if 'card' in text:
        return 'card'
    return 'other'


def parse_mode(value):
    key = MODE_ALIASES.get(str(value or '').strip().lower())
    if key is None:
        raise serializers.ValidationError({'method': 'Choose Cash, Card, UPI or Bank Transfer.'})
    return key


def is_live(payment):
    return not payment.is_deleted and (payment.status or '').upper() not in VOID_STATUSES


def _user_role(user):
    from apps.financial.permissions import user_role
    return user_role(user) if user is not None and getattr(user, 'is_authenticated', False) else ''


def can_edit_amount(user):
    from apps.common.permissions import is_platform_admin
    return _user_role(user) in AMOUNT_EDIT_ROLES or bool(user and getattr(user, 'is_superuser', False)) \
        or (user is not None and getattr(user, 'is_authenticated', False) and is_platform_admin(user))


def _bank_name(acc):
    if acc is None:
        return ''
    try:
        detail = acc.bank_detail
    except Exception:
        detail = None
    return ((detail.bank_name if detail else '') or acc.name or '')[:200]


def _resolve_bank(value, key, field='bank_account'):
    """The validated bank ledger for a Card / UPI / Bank amount (required), None for cash."""
    from apps.financial.banks import validate_bank_account
    from apps.financial.models import ChartOfAccount
    from .views import _is_uuid
    if key not in BANK_MODES:
        return None
    acc = ChartOfAccount.objects.filter(pk=value).first() if value and _is_uuid(value) else None
    if acc is None:
        raise serializers.ValidationError({field: f'Select the bank account the {MODE_LABELS[key]} payment was deposited into.'})
    try:
        return validate_bank_account(acc)
    except serializers.ValidationError as exc:
        raise serializers.ValidationError({field: exc.detail})


def _parse_amount(value, field='amount'):
    try:
        amount = Decimal(str(value)).quantize(CENT)
    except (InvalidOperation, TypeError, ValueError):
        raise serializers.ValidationError({field: 'Enter a valid amount.'})
    if amount <= 0:
        raise serializers.ValidationError({field: 'The amount must be more than zero.'})
    return amount


def _parse_date(value, field='payment_date'):
    if isinstance(value, date_cls):
        parsed = value
    else:
        parsed = parse_date(str(value or '').strip()[:10]) if value else None
    if parsed is None:
        raise serializers.ValidationError({field: 'Enter a valid payment date (YYYY-MM-DD).'})
    if parsed > timezone.localdate():
        raise serializers.ValidationError({field: 'A payment date cannot be in the future.'})
    return parsed


def _check_open_period(day, field='payment_date'):
    from apps.financial.services import closed_period_for
    period = closed_period_for(day)
    if period:
        raise Conflict({
            'detail': f"{day:%d %b %Y} falls in the closed accounting period '{period.name}'. "
                      f"Re-open the period in Accounts, or record the correction in an open period.",
            'code': 'period_closed', 'field': field,
        })


def _live_journal(payment):
    from apps.financial.services import live_entry
    return live_entry('sales', 'payment', payment.pk)


def _blockers(payment):
    """Why this receipt cannot be corrected here ('' when it can)."""
    if not is_live(payment):
        return 'This payment was cancelled; it can no longer be corrected.'
    if mode_key(payment.method) == 'cheque':
        return 'Cheque receipts are corrected from Accounts → Cheque Register (or by reversing the voucher).'
    if (payment.notes or '').startswith('Receipt Voucher'):
        return 'This receipt belongs to an Accounts Receipt Voucher. Correct it from Accounts → Receipt Voucher.'
    entry = _live_journal(payment)
    if entry is not None and entry.pending_bank_settlements.filter(status='SETTLED').exists():
        return 'This payment is reconciled with a bank settlement. Un-settle it in Bank Book first.'
    return ''


def _receipt_kind(payment, invoice):
    if payment.source == 'BILLING':
        # An order (or an invoice converted from one — it keeps its order lifecycle) took it at booking.
        was_order = (invoice.document_type or '').upper() == 'ORDER' or bool(invoice.order_status)
        return 'Advance at booking' if was_order else 'Paid at billing'
    return 'Balance payment'


def _receipt_row(payment, invoice, entries, correction_counts):
    entry = entries.get(str(payment.pk))
    live = is_live(payment)
    blocker = _blockers(payment) if live else 'This payment was cancelled.'
    return {
        'id': str(payment.pk),
        'receipt_no': payment.receipt_no or '',
        'payment_date': payment.payment_date.isoformat() if payment.payment_date else None,
        'method': payment.method or 'Cash',
        'mode': mode_key(payment.method),
        'amount': str(money(payment.amount)),
        'bank_account': str(payment.bank_account_id) if payment.bank_account_id else None,
        'bank_account_name': _bank_name(payment.bank_account) if payment.bank_account_id else '',
        'reference_no': payment.reference_no or '',
        'notes': payment.notes or '',
        'source': payment.source or '',
        'kind': _receipt_kind(payment, invoice),
        'status': 'Cancelled' if not live else (payment.status or 'Completed'),
        'is_live': live,
        'journal_entry': entry.entry_number if entry else '',
        'corrections': correction_counts.get(payment.pk, 0),
        'editable': not blocker,
        'not_editable_reason': blocker,
        'updated_at': payment.updated_at.isoformat() if payment.updated_at else None,
        'created_at': payment.created_at.isoformat() if payment.created_at else None,
    }


def payment_history(invoice, user=None, include_cancelled=False):
    """The bill's receipts (oldest first) and its payment summary."""
    from django.db.models import Count
    from apps.authentication.edit_permissions import can_edit_directly
    from apps.financial.models import JournalEntry

    qs = Payment.all_objects.filter(invoice_id=invoice.pk).select_related('bank_account', 'bank_account__bank_detail') \
        .order_by('payment_date', 'created_at')
    payments = [p for p in qs if include_cancelled or is_live(p)]
    entries = {str(e.reference_id): e for e in JournalEntry.objects.filter(
        source_module='sales', source_event='payment', status='POSTED', is_reversal=False,
        reference_id__in=[str(p.pk) for p in payments])}
    counts = dict(PaymentCorrection.objects.filter(payment__in=[p.pk for p in payments])
                  .values_list('payment').annotate(n=Count('id')))
    rows = [_receipt_row(p, invoice, entries, counts) for p in payments]

    by_mode = {k: Decimal('0') for k in ('cash', 'card', 'upi', 'bank', 'cheque', 'other')}
    received = advance = Decimal('0')
    count = 0
    for p in payments:
        if not is_live(p):
            continue
        amt = money(p.amount)
        by_mode[mode_key(p.method)] += amt
        received += amt
        count += 1
        if p.source == 'BILLING':
            advance += amt
    from apps.financial.customer_credits import applied_total
    applied = money(applied_total(invoice.pk))
    net = money(invoice.net_amount)
    paid = money(invoice.paid_amount)
    direct = bool(user is not None and getattr(user, 'is_authenticated', False) and can_edit_directly(user, 'sales'))
    return {
        'invoice': {
            'id': str(invoice.pk), 'invoice_number': invoice.invoice_number,
            'document_type': invoice.document_type, 'customer_name': invoice.customer_name or '',
            'invoice_date': invoice.invoice_date.isoformat() if invoice.invoice_date else None,
            'net_amount': str(net), 'paid_amount': str(paid),
            'balance_due': str(max(net - paid, Decimal('0'))), 'status': invoice.status,
        },
        'payments': rows,
        'summary': {
            'invoice_total': str(net),
            'total_paid': str(paid),
            'total_received': str(received),
            'advance_paid': str(advance),
            'balance_due': str(max(net - paid, Decimal('0'))),
            'payment_count': count,
            'cash': str(by_mode['cash']), 'card': str(by_mode['card']), 'upi': str(by_mode['upi']),
            'bank': str(by_mode['bank']), 'other': str(by_mode['cheque'] + by_mode['other']),
            # Total Paid recorded on older bills without a matching receipt (before receipts were
            # kept per payment). Shown, never guessed into a pay mode.
            'without_receipt': str(paid - received - applied) if paid != received + applied else '0.00',
            # Money from the customer's earlier advance, applied by a Journal Voucher.
            'advance_applied': str(applied),
        },
        'permissions': {
            'can_view_history': True,
            # Method / bank / reference / date: the Sales Direct Edit switch, or an approved
            # edit request for this bill (checked again on save).
            'can_edit_method': True,
            'can_edit_date': True,
            'edit_needs_approval': not direct,
            'can_edit_amount': can_edit_amount(user),
            'can_add_payment': (invoice.document_type or '').upper() != 'QUOTATION'
                               and (invoice.status or '').upper() != 'CANCELLED',
            'can_view_audit': True,
        },
    }


def correction_rows(payment_ids):
    out = []
    for c in PaymentCorrection.objects.filter(payment_id__in=payment_ids).order_by('-created_at'):
        out.append({
            'id': str(c.pk), 'payment': str(c.payment_id), 'receipt_no': c.receipt_no,
            'changed_fields': c.changed_fields,
            'old_method': c.old_method, 'new_method': c.new_method,
            'old_bank_name': c.old_bank_name, 'new_bank_name': c.new_bank_name,
            'old_reference': c.old_reference, 'new_reference': c.new_reference,
            'old_amount': str(c.old_amount), 'new_amount': str(c.new_amount),
            'old_payment_date': c.old_payment_date.isoformat(), 'new_payment_date': c.new_payment_date.isoformat(),
            'reason': c.reason, 'corrected_by': c.corrected_by_name,
            'corrected_at': c.created_at.isoformat(),
            'old_entry_number': c.old_entry_number, 'reversal_entry_number': c.reversal_entry_number,
            'new_entry_number': c.new_entry_number,
        })
    return out


def _derived_method_label(invoice_id):
    """'Cash + UPI' style label of the bill's live receipts, None when it has none."""
    keys = []
    for p in Payment.objects.filter(invoice_id=invoice_id).order_by('payment_date', 'created_at'):
        if not is_live(p):
            continue
        k = mode_key(p.method)
        label = MODE_LABELS.get(k) or (p.method or '').strip() or 'Cash'
        if label not in keys:
            keys.append(label)
    return ' + '.join(keys)[:50] if keys else None


def _refresh_invoice_label(invoice_id):
    label = _derived_method_label(invoice_id)
    if label:
        Invoice.all_objects.filter(pk=invoice_id).update(payment_method=label)


def _book_now(payment, user):
    """Post the receipt's corrected journal inside the caller's transaction. A failure raises,
    which rolls the correction back (instead of queueing a PostingFailure after commit)."""
    from apps.financial.integration import book_source
    from apps.financial.services import AccountingError
    try:
        return book_source('sales.payment', payment.pk, user=user, cascade=False)
    except AccountingError as exc:
        raise Conflict({'detail': f'The accounts could not be updated, so nothing was changed: {exc}',
                        'code': 'posting_failed'})


@transaction.atomic
def correct_payment(request, payment_id, data):
    """Correct one saved receipt in place. Returns (payment, correction or None)."""
    from apps.authentication.edit_permissions import require_clearance, complete
    from apps.financial.services import audit
    from .views import _shift_invoice_paid, keep_receipt_advance, lock_receipt_customer

    payment = Payment.all_objects.select_for_update().filter(pk=payment_id).first()
    if payment is None or payment.is_deleted:
        raise exceptions.NotFound('Payment not found.')
    invoice = Invoice.all_objects.select_for_update().filter(pk=payment.invoice_id).first() if payment.invoice_id else None
    if invoice is None or invoice.is_deleted:
        raise Conflict({'detail': 'This payment is not linked to a bill.', 'code': 'no_invoice'})
    approval = require_clearance(request, 'sales', invoice.pk, invoice.invoice_number or '',
                                 invoice.created_by_id, invoice.created_at)

    blocker = _blockers(payment)
    if blocker:
        raise Conflict({'detail': blocker, 'code': 'not_correctable'})

    # Someone else changed this receipt after the screen loaded it: refuse rather than overwrite.
    expected = data.get('expected_updated_at')
    if expected and payment.updated_at and expected != payment.updated_at.isoformat():
        raise Conflict({'detail': 'This payment was changed by someone else. Reload the payment history and try again.',
                        'code': 'stale'})

    old = {
        'method': payment.method or 'Cash', 'bank': payment.bank_account, 'reference': payment.reference_no or '',
        'amount': money(payment.amount), 'date': payment.payment_date,
    }
    key = parse_mode(data.get('method', payment.method or 'Cash'))
    method = MODE_LABELS[key]
    bank = _resolve_bank(data.get('bank_account', payment.bank_account_id), key)
    reference = str(data.get('reference_no', payment.reference_no) or '').strip() if key in BANK_MODES else ''
    if len(reference) > 80:
        raise serializers.ValidationError({'reference_no': 'The reference is longer than 80 characters.'})
    day = _parse_date(data['payment_date']) if data.get('payment_date') else old['date']
    amount = _parse_amount(data['amount']) if data.get('amount') not in (None, '') else old['amount']
    reason = str(data.get('reason') or '').strip()[:500]

    changed = []
    if method != old['method']:
        changed.append('method')
    if (bank.pk if bank else None) != (old['bank'].pk if old['bank'] else None):
        changed.append('bank_account')
    if reference != old['reference']:
        changed.append('reference_no')
    if day != old['date']:
        changed.append('payment_date')
    if amount != old['amount']:
        changed.append('amount')
    if not changed:
        complete(approval)
        return payment, None

    if 'amount' in changed:
        if not can_edit_amount(request.user):
            raise exceptions.PermissionDenied('Only an Administrator or Accountant can change a payment amount. '
                                              'Correct the pay mode only, or ask them to change the amount.')
        others = money(invoice.paid_amount) - old['amount']
        if others + amount > money(invoice.net_amount) + CENT:
            raise serializers.ValidationError({'amount': f'Total Paid would become {others + amount}, more than the '
                                                         f'bill total {money(invoice.net_amount)}.'})
    if ('amount' in changed or 'payment_date' in changed) and not reason:
        raise serializers.ValidationError({'reason': 'Give the reason for changing the amount or date.'})
    _check_open_period(day)

    before_entry = _live_journal(payment)
    payment.method = method
    payment.bank_account = bank
    payment.reference_no = reference
    payment.payment_date = day
    payment.amount = amount
    user = request.user if getattr(request.user, 'is_authenticated', False) else None
    if user is not None:
        payment.updated_by = user
    owner = lock_receipt_customer(payment)
    payment.save()
    keep_receipt_advance(owner, f"Changing {payment.receipt_no or 'this receipt'}")

    if 'amount' in changed:
        # Every live receipt (BILLING or later) is inside the bill's Total Paid.
        _shift_invoice_paid(invoice.pk, amount - old['amount'])
    _refresh_invoice_label(invoice.pk)

    _book_now(payment, user)
    after_entry = _live_journal(payment)
    reversal = ''
    if before_entry is not None and (after_entry is None or after_entry.pk != before_entry.pk):
        before_entry.refresh_from_db()
        reversal = before_entry.reversed_entry.entry_number if before_entry.reversed_entry_id else ''

    correction = PaymentCorrection.objects.create(
        payment=payment, invoice=invoice, receipt_no=payment.receipt_no or '',
        old_method=old['method'], new_method=method,
        old_bank_account=old['bank'], new_bank_account=bank,
        old_bank_name=_bank_name(old['bank']), new_bank_name=_bank_name(bank),
        old_reference=old['reference'], new_reference=reference,
        old_amount=old['amount'], new_amount=amount,
        old_payment_date=old['date'], new_payment_date=day,
        changed_fields=changed, reason=reason,
        corrected_by_name=(getattr(user, 'username', '') or '')[:150] if user else 'system',
        old_entry_number=before_entry.entry_number if before_entry else '',
        reversal_entry_number=reversal,
        new_entry_number=after_entry.entry_number if after_entry else '',
        created_by=user,
    )
    audit('PAYMENT_CORRECTED', 'sales.payment', payment.pk,
          f"Receipt {payment.receipt_no or payment.pk} on {invoice.invoice_number}: "
          f"{old['method']} ₹{old['amount']} → {method} ₹{amount}",
          before={'method': old['method'], 'amount': str(old['amount']), 'payment_date': old['date'].isoformat(),
                  'bank_account': str(old['bank'].pk) if old['bank'] else None, 'reference_no': old['reference']},
          after={'method': method, 'amount': str(amount), 'payment_date': day.isoformat(),
                 'bank_account': str(bank.pk) if bank else None, 'reference_no': reference, 'reason': reason},
          user=user)
    complete(approval)
    return payment, correction


@transaction.atomic
def add_payments(request, invoice_id, data):
    """Record money collected now against a bill: one receipt per line (split over modes allowed).
    `payments`: [{method, amount, bank_account?, reference_no?, payment_date?}]; optional
    `total` must equal their sum. Retries are answered by the Idempotency-Key middleware."""
    from .views import _shift_invoice_paid

    invoice = Invoice.all_objects.select_for_update().filter(pk=invoice_id).first()
    if invoice is None or invoice.is_deleted:
        raise exceptions.NotFound('Bill not found.')
    doc_type = (invoice.document_type or '').upper()
    if doc_type == 'QUOTATION':
        raise Conflict({'detail': 'A quotation takes no payments. Convert it to an order or invoice first.',
                        'code': 'quotation'})
    if (invoice.status or '').upper() == 'CANCELLED':
        raise Conflict({'detail': 'This bill is cancelled.', 'code': 'cancelled'})

    raw = data.get('payments')
    if not isinstance(raw, list) or not raw:
        raise serializers.ValidationError({'payments': 'Enter at least one payment.'})
    lines = []
    for i, entry in enumerate(raw):
        if not isinstance(entry, dict):
            raise serializers.ValidationError({'payments': 'Each payment needs a method and an amount.'})
        if entry.get('amount') in (None, '', 0, '0'):
            continue
        key = parse_mode(entry.get('method'))
        amount = _parse_amount(entry.get('amount'), field=f'payments[{i}].amount')
        bank = _resolve_bank(entry.get('bank_account'), key, field=f'payments[{i}].bank_account')
        ref = str(entry.get('reference_no') or '').strip() if key in BANK_MODES else ''
        if len(ref) > 80:
            raise serializers.ValidationError({f'payments[{i}].reference_no': 'The reference is longer than 80 characters.'})
        day = _parse_date(entry.get('payment_date')) if entry.get('payment_date') else timezone.localdate()
        _check_open_period(day)
        lines.append((key, amount, bank, ref, day))
    if not lines:
        raise serializers.ValidationError({'payments': 'Enter at least one amount.'})

    total = sum((l[1] for l in lines), Decimal('0'))
    if data.get('total') not in (None, ''):
        try:
            stated = Decimal(str(data.get('total'))).quantize(CENT)
        except (InvalidOperation, TypeError, ValueError):
            raise serializers.ValidationError({'total': 'Enter a valid total.'})
        if stated != total:
            raise serializers.ValidationError({'total': f'The methods add up to {total}, not {stated}.'})
    balance = money(invoice.net_amount) - money(invoice.paid_amount)
    if total > balance + CENT:
        raise serializers.ValidationError({'payments': f'Receiving {total} is more than the balance due '
                                                       f'{max(balance, Decimal("0"))}.'})

    user = request.user if getattr(request.user, 'is_authenticated', False) else None
    customer = invoice.customer
    name = invoice.customer_name or (customer.name if customer else '') or 'Walk-in Customer'
    created = []
    stamp = timezone.now().strftime('%y%m%d%H%M%S')
    for n, (key, amount, bank, ref, day) in enumerate(lines, start=1):
        receipt_no = f"RCP-{invoice.invoice_number}-{key.upper()}-{stamp}{n}"
        if len(receipt_no) > 50 or Payment.all_objects.filter(receipt_no=receipt_no).exists():
            import uuid
            receipt_no = f"RCP-{uuid.uuid4().hex[:10].upper()}"
        created.append(Payment.objects.create(
            invoice=invoice, customer=customer, customer_name=name, amount=amount,
            method=MODE_LABELS[key], bank_account=bank, reference_no=ref, receipt_no=receipt_no,
            payment_date=day, status='Completed', branch=invoice.branch, source='',
            created_by=user, updated_by=user,
        ))
    # Blank source = collected later: it raises Total Paid on top of the billing split.
    _shift_invoice_paid(invoice.pk, total)
    _refresh_invoice_label(invoice.pk)
    return created
