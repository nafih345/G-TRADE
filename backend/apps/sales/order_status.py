"""Order lifecycle status of a Sales / Lens Order (Invoice.order_status) and its history.

    DRAFT -> ORDER_CONFIRMED -> STOCK_ORDERED -> PARTIALLY_RECEIVED -> FULLY_RECEIVED
          -> READY_FOR_DELIVERY -> COMPLETED          (CANCELLED from anywhere)

Staff move it by hand (Confirm Order, Update Order Status). The system moves it forward on its
own when the lens is ordered from a supplier / received / stocked (purchasing.lens_orders
.sync_sales_order), when the order is billed (converted to an Invoice) or delivered, and when it
is cancelled. Automatic moves are forward only, so they never undo a later manual stage.

Every change writes an OrderStatusEvent row (insert-only): that is "View Order History".
The status is written with .update(), so it is never a bill edit (no journal re-queue, no edit
approval) — the same rule lens_orders uses for fulfillment_status.

This axis is separate from Invoice.status (payment) and Invoice.fulfillment_status (the lab
stage label staff pick in the Orders Update dialog).
"""
from django.db import transaction
from django.utils import timezone

DRAFT = 'DRAFT'
ORDER_CONFIRMED = 'ORDER_CONFIRMED'
STOCK_ORDERED = 'STOCK_ORDERED'
PARTIALLY_RECEIVED = 'PARTIALLY_RECEIVED'
FULLY_RECEIVED = 'FULLY_RECEIVED'
READY_FOR_DELIVERY = 'READY_FOR_DELIVERY'
COMPLETED = 'COMPLETED'
CANCELLED = 'CANCELLED'

ORDER_STATUSES = [
    (DRAFT, 'Draft'),
    (ORDER_CONFIRMED, 'Order Confirmed'),
    (STOCK_ORDERED, 'Stock Ordered'),
    (PARTIALLY_RECEIVED, 'Partially Received'),
    (FULLY_RECEIVED, 'Fully Received'),
    (READY_FOR_DELIVERY, 'Ready for Delivery'),
    (COMPLETED, 'Completed'),
    (CANCELLED, 'Cancelled'),
]
LABELS = dict(ORDER_STATUSES)
KEYS = [k for k, _ in ORDER_STATUSES]
RANK = {k: i for i, k in enumerate(KEYS[:-1])}  # CANCELLED has no rank: it is terminal
TERMINAL = {COMPLETED, CANCELLED}

# Lab stage labels (Invoice.fulfillment_status) that imply a lifecycle status.
_STAGE_TO_STATUS = {
    'ready for delivery': READY_FOR_DELIVERY,
    'ready for collection': READY_FOR_DELIVERY,
    'delivered': COMPLETED,
}


def label(status):
    return LABELS.get(status or '', '')


def normalize(value):
    """'Order Confirmed' / 'order_confirmed' / 'ORDER_CONFIRMED' -> 'ORDER_CONFIRMED'; '' if unknown."""
    raw = str(value or '').strip()
    if not raw:
        return ''
    key = raw.upper().replace(' ', '_').replace('-', '_')
    if key in LABELS:
        return key
    for k, text in ORDER_STATUSES:
        if text.lower() == raw.lower():
            return k
    if key == 'CONFIRMED':
        return ORDER_CONFIRMED
    return ''


def is_order(invoice):
    """A document that has an order lifecycle: an ORDER, or an Invoice that was an order."""
    return (invoice.document_type or '').upper() == 'ORDER' or bool(invoice.order_status)


def _write(invoice, to_status, *, source, note='', actor=''):
    from .models import Invoice, OrderStatusEvent

    from_status = invoice.order_status or ''
    if from_status == to_status:
        return False
    Invoice.all_objects.filter(pk=invoice.pk).update(order_status=to_status, updated_at=timezone.now())
    invoice.order_status = to_status
    OrderStatusEvent.all_objects.create(
        tenant_id=getattr(invoice, 'tenant_id', None),
        invoice_id=invoice.pk, from_status=from_status, to_status=to_status,
        source=source, note=str(note or '')[:255], actor=str(actor or '')[:150],
    )
    return True


def record_created(invoice, status=DRAFT, *, actor='', note='Order saved'):
    """A new order: its first status and the history's first line."""
    if invoice.order_status:
        return False
    return _write(invoice, status, source='CREATED', note=note, actor=actor)


def advance(invoice, target, *, note='', actor=''):
    """Automatic forward-only move. Never leaves COMPLETED / CANCELLED and never moves back.
    Returns True when the status changed."""
    target = normalize(target)
    if not target:
        return False
    current = invoice.order_status or ''
    if current in TERMINAL:
        return False
    if target == CANCELLED:
        return _write(invoice, CANCELLED, source='AUTO', note=note, actor=actor)
    if current and RANK.get(target, -1) <= RANK.get(current, -1):
        return False
    return _write(invoice, target, source='AUTO', note=note, actor=actor)


def set_status(invoice, target, *, note='', actor=''):
    """Manual change from the Orders screens (any status, recorded with who and why)."""
    target = normalize(target)
    if not target:
        raise ValueError('Unknown order status.')
    return _write(invoice, target, source='MANUAL', note=note, actor=actor)


def status_for_stage(stage):
    """The lifecycle status a lab stage label implies ('' when it implies none)."""
    s = str(stage or '').strip().lower()
    if s.startswith('delivered'):
        return COMPLETED
    return _STAGE_TO_STATUS.get(s, '')


def sync_after_save(invoice, *, created=False, previous=None, actor=''):
    """Called by InvoiceViewSet after a create / update / convert (inside its transaction).

    `previous`: (document_type, status, fulfillment_status, delivered_at) before the change."""
    doc_type = (invoice.document_type or '').upper()
    if created:
        if doc_type == 'ORDER':
            record_created(invoice, DRAFT, actor=actor)
        return
    prev_type, prev_status, prev_stage, prev_delivered = previous or ('', '', '', None)
    prev_type = (prev_type or '').upper()
    with transaction.atomic():
        if doc_type == 'ORDER' and not invoice.order_status:
            # Quotation -> Order (an accepted estimate), or an older order touched for the first time.
            record_created(invoice, ORDER_CONFIRMED, actor=actor,
                           note='Converted to order' if prev_type == 'QUOTATION' else 'Order on record')
        if not is_order(invoice):
            return
        if (invoice.status or '').upper() == 'CANCELLED' and (prev_status or '').upper() != 'CANCELLED':
            advance(invoice, CANCELLED, note='Order cancelled', actor=actor)
            return
        if prev_type == 'ORDER' and doc_type == 'INVOICE':
            advance(invoice, COMPLETED, note='Billed — converted to invoice', actor=actor)
            return
        if invoice.delivered_at and not prev_delivered:
            advance(invoice, COMPLETED, note='Delivered', actor=actor)
            return
        stage = invoice.fulfillment_status or ''
        if stage != (prev_stage or ''):
            implied = status_for_stage(stage)
            if implied:
                advance(invoice, implied, note=f'Stage: {stage}', actor=actor)
