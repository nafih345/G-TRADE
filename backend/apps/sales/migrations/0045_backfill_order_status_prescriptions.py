# Data: give existing Sales Orders an order lifecycle status, and existing customers their
# prescription history. Additive only — no existing column is changed except the NEW
# Invoice.order_status (blank until now), no row is deleted, and re-running it adds nothing twice:
#   * ORDER documents with a blank order_status get one derived from what is already on record
#     (cancelled / delivered / their lab stage; otherwise Order Confirmed — a saved order was
#     already being worked on) plus one history line saying so.
#   * Every Order / Invoice saved with an Rx (Invoice.prescription, 0043) gets its own
#     CustomerPrescription row, unless it already has one.
#   * A customer whose only Rx is the one typed on the Customer record (Customer.prescription)
#     and who has no other prescription on record gets that one as a REGISTER record.
# Reverse: a no-op (the schema reverse of 0044 drops the column and both tables).
import datetime

from django.db import migrations

_EYE_KEYS = ('sph', 'cyl', 'axis', 'add', 'prism', 'base', 'pd', 'va')
_PLACEHOLDERS = {'-', '—', '–', 'null', 'none', 'undefined', 'n/a', 'na'}


def _val(v, n=40):
    if v is None:
        return ''
    s = ' '.join(str(v).split())
    return '' if s.lower() in _PLACEHOLDERS else s[:n]


def _eye(raw):
    raw = raw if isinstance(raw, dict) else {}
    return {k: _val(raw.get(k)) for k in _EYE_KEYS}


def _has(re, le, *pds):
    return any(re.values()) or any(le.values()) or any(_val(p) for p in pds)


def _status_for(inv):
    if (inv.status or '').upper() == 'CANCELLED':
        return 'CANCELLED'
    stage = (inv.fulfillment_status or '').strip().lower()
    if inv.delivered_at or stage.startswith('delivered'):
        return 'COMPLETED'
    return {
        'ready for delivery': 'READY_FOR_DELIVERY', 'ready for collection': 'READY_FOR_DELIVERY',
        'lens arrived': 'FULLY_RECEIVED', 'awaiting remaining lens': 'PARTIALLY_RECEIVED',
        'in lab processing': 'STOCK_ORDERED',
    }.get(stage, 'ORDER_CONFIRMED')


def forward(apps, schema_editor):
    Invoice = apps.get_model('sales', 'Invoice')
    Event = apps.get_model('sales', 'OrderStatusEvent')
    Rx = apps.get_model('sales', 'CustomerPrescription')
    Customer = apps.get_model('sales', 'Customer')
    EyeExamination = apps.get_model('sales', 'EyeExamination')

    orders = Invoice._base_manager.filter(document_type='ORDER', order_status='')
    n_orders = 0
    for inv in orders.iterator():
        status = _status_for(inv)
        Invoice._base_manager.filter(pk=inv.pk, order_status='').update(order_status=status)
        Event._base_manager.create(tenant_id=inv.tenant_id, invoice_id=inv.pk, from_status='', to_status=status,
                                   source='CREATED', note='Status set on upgrade from the order on record')
        n_orders += 1

    have = set(Rx._base_manager.exclude(invoice_id=None).values_list('invoice_id', flat=True))
    n_rx = 0
    for inv in Invoice._base_manager.filter(document_type__in=('ORDER', 'INVOICE')).exclude(status='DRAFT') \
            .exclude(prescription={}).iterator():
        if inv.pk in have or not isinstance(inv.prescription, dict):
            continue
        p = inv.prescription
        re, le = _eye(p.get('re')), _eye(p.get('le'))
        dpd = _val(p.get('distance_pd') or p.get('pd'), 20)
        npd = _val(p.get('near_pd'), 20)
        if not _has(re, le, dpd, npd):
            continue
        Rx._base_manager.create(
            tenant_id=inv.tenant_id, invoice_id=inv.pk, customer_id=inv.customer_id,
            customer_name=(inv.customer_name or '')[:150],
            source='ORDER' if inv.document_type == 'ORDER' else 'SALE',
            prescription_date=inv.invoice_date or datetime.date.today(), re=re, le=le,
            distance_pd=dpd, near_pd=npd, test_no=_val(inv.test_no, 20), branch_id=inv.branch_id,
            is_deleted=bool(inv.is_deleted),
        )
        n_rx += 1

    with_rx = set(Rx._base_manager.exclude(customer_id=None).values_list('customer_id', flat=True))
    examined = set(EyeExamination._base_manager.exclude(customer_id=None).values_list('customer_id', flat=True))
    n_reg = 0
    for c in Customer._base_manager.exclude(prescription={}).iterator():
        p = c.prescription if isinstance(c.prescription, dict) else {}
        if c.pk in with_rx or c.pk in examined or not p:
            continue
        re = _eye({'sph': p.get('sphRight'), 'cyl': p.get('cylRight'), 'axis': p.get('axisRight'), 'add': p.get('addRight')})
        le = _eye({'sph': p.get('sphLeft'), 'cyl': p.get('cylLeft'), 'axis': p.get('axisLeft'), 'add': p.get('addLeft')})
        dpd = _val(p.get('distancePD'), 20)
        if not _has(re, le, dpd):
            continue
        day = c.created_at.date() if c.created_at else datetime.date.today()
        Rx._base_manager.create(tenant_id=c.tenant_id, customer_id=c.pk, customer_name=(c.name or '')[:150],
                                source='REGISTER', prescription_date=day, re=re, le=le, distance_pd=dpd,
                                notes='From the customer record', is_deleted=bool(c.is_deleted))
        n_reg += 1
    if n_orders or n_rx or n_reg:
        print(f'\n  [sales 0045] orders given a status: {n_orders}; prescriptions from bills: {n_rx}; '
              f'from customer records: {n_reg}')


class Migration(migrations.Migration):

    dependencies = [
        ('sales', '0044_order_status_prescriptions'),
    ]

    operations = [
        migrations.RunPython(forward, migrations.RunPython.noop),
    ]
