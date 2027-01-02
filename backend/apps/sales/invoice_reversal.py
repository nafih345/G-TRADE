"""Convert Invoice to Order: undo an invoice that should have stayed a customer order.

    GET  /api/sales/invoices/<id>/convert-to-order/   what would happen, or why it can't
    POST /api/sales/invoices/<id>/convert-to-order/   {reason, goods_in_shop}

This is not a relabelling. In ONE transaction:

  invoice     stays on file with its number, lines and amounts, status CANCELLED, locked for good
  accounting  its sales journal (revenue, tax, discount, COGS, receivable) is reversed by the
              central engine; both entries remain in the books
  stock       exactly the units its lines hold (what every sale, edit and void works from) go back
              to its branch; the invoice is then cancelled, so they can't be returned twice
  order       a new ORDER row takes the lines, prescription, notes and - when it is free - the
              original order number
  lenses      Lens PO pieces bought for this customer move with the order, so received lenses are
              reserved for them again. Lenses wrongly taken from another customer's order simply
              return to the shelf, where that customer's reservation (derived from *their* pieces)
              covers them again; nothing is ever moved between customers
  payments    receipts are kept as they are (number, date, mode, bank) and re-attached to the
              order: their journals are re-posted from Receivable to Customer Advances
  audit       an InvoiceOrderReversal row, order history events and a financial audit entry

Any failure - a posting error included - rolls the whole thing back.

Refused, never worked around: returns against the bill, refunds, vouchers, cheques, reconciled
receipts, closed accounting periods, an unclear customer.
"""
from collections import Counter, defaultdict
from decimal import Decimal

from django.db import transaction
from django.utils import timezone
from rest_framework import exceptions, serializers

from . import order_status as lifecycle
from .models import (
    CustomerPrescription, Invoice, InvoiceItem, InvoiceOrderReversal, Payment, SalesReturn,
    derive_payment_status, is_real_customer_name,
)
from .payment_corrections import Conflict, is_live, mode_key, money

LABEL = 'Converted Back to Order'
CONFIRM = ('Are you sure you want to convert this invoice back into a customer order? The invoice will be '
           'reversed through the approved accounting and stock workflow, and the order will be restored.')


def history_note(reason):
    return f'Invoice converted back to Order – Reason: {reason}'


def _delivered(invoice):
    return bool(invoice.delivered_at) or (invoice.fulfillment_status or '').strip().lower().startswith('delivered')


def _receipts(invoice):
    return [p for p in Payment.objects.filter(invoice_id=invoice.pk).select_related('bank_account')
            .order_by('payment_date', 'created_at') if is_live(p)]


def _pieces(invoice):
    from apps.purchasing.lens_orders import live_pieces
    return list(live_pieces().filter(sales_order_id=invoice.pk).select_related('item__product', 'item__order__supplier'))


def _entry(event, pk):
    from apps.financial.services import live_entry
    return live_entry('sales', event, pk)


def reversal_of(invoice):
    return InvoiceOrderReversal.objects.filter(invoice_id=invoice.pk).first()


def refuse_if_reversed(invoice):
    """A converted invoice is history: it can't be edited, billed, delivered or deleted again."""
    rev = reversal_of(invoice)
    if rev is not None:
        raise Conflict({'detail': f'Invoice {rev.invoice_number} was converted back to order {rev.restored_order_number} '
                                  f'and is kept for the record only. Work on the order instead.',
                        'code': 'invoice_reversed', 'restored_order': str(rev.restored_order_id)})


def held_stock(invoice):
    """[(product_id, branch_id, units)] this invoice holds out of stock: its lines, the same figure
    every deduction, edit and void works from. (Not the stock ledger: edits made before migration
    0050 did not always write their movement there.)"""
    from .lens_units import stock_units_by_product
    return [(pid, invoice.branch_id, int(n)) for pid, n in stock_units_by_product(invoice.items.all()).items() if n > 0]


def blockers(invoice):
    """[{code, detail}] - every reason this invoice can't be converted ([] when it can)."""
    from apps.financial.services import closed_period_for
    out = []

    def no(code, detail):
        out.append({'code': code, 'detail': detail})

    rev = reversal_of(invoice)
    if rev is not None:
        no('already_reversed', f'Already converted back to order {rev.restored_order_number} on '
                               f'{timezone.localtime(rev.created_at):%d-%m-%Y %H:%M} by {rev.converted_by_name or "staff"}.')
        return out
    if invoice.is_deleted or (invoice.document_type or '').upper() != 'INVOICE':
        no('not_invoice', 'Only a sales invoice can be converted back to an order.')
        return out
    if (invoice.status or '').upper() in ('DRAFT', 'CANCELLED'):
        no('not_posted', f'This invoice is {invoice.get_status_display()}; there is nothing to reverse.')
        return out

    if not is_real_customer_name(invoice.customer_name) and not (
            invoice.customer_id and is_real_customer_name(invoice.customer.name)):
        no('customer_unknown', 'This invoice does not say which customer it is for. Correct it by hand: '
                               'set the customer on the invoice first.')
    for p in _pieces(invoice):
        if p.customer_id and p.customer_id != invoice.customer_id:
            no('customer_mismatch', f'Lens PO {p.item.order.po_number} was raised for {p.customer_name or "another customer"}, '
                                    f'not for {invoice.customer_name or "this customer"}. Correct the customer by hand first.')
            break
    for r in SalesReturn.objects.filter(original_invoice_id=invoice.pk).exclude(status='CANCELLED')[:5]:
        no('has_return', f'Sales return {r.return_number} was made against this invoice. Cancel it first in Sales → Sales Return.')

    from apps.financial.customer_credits import applied_advances
    for number, _day, amount in applied_advances(invoice.pk)[:5]:
        no('advance_applied', f"{amount} of the customer's advance was applied to this invoice by {number}. "
                              'Reverse that voucher in Accounts first.')

    period = closed_period_for(invoice.invoice_date)
    if period:
        no('period_closed', f"The invoice date is in the closed accounting period '{period.name}'. An authorised user must "
                            're-open it in Accounts, or use Sales → Sales Return instead.')
    for p in _receipts(invoice):
        ref = p.receipt_no or 'A receipt'
        if money(p.amount) < 0:
            no('refunded', f'A refund ({ref}, {money(-p.amount)}) was already paid out on this invoice. Use Sales → Sales Return.')
            continue
        if (p.notes or '').startswith('Receipt Voucher'):
            no('voucher', f'{ref} belongs to a Receipt Voucher. Reverse that voucher in Accounts first.')
            continue
        if mode_key(p.method) == 'cheque':
            no('cheque', f'{ref} was paid by cheque. Settle or reverse it in Accounts → Cheque Register first.')
            continue
        entry = _entry('payment', p.pk)
        if entry is not None and entry.pending_bank_settlements.filter(status='SETTLED').exists():
            no('reconciled', f'{ref} is reconciled with a bank settlement. Un-settle it in Bank Book first.')
        elif closed_period_for(p.payment_date) and not period:
            no('period_closed', f'{ref} is dated in a closed accounting period ({p.payment_date:%d-%m-%Y}).')
    return out


def _permission_problem(user):
    from apps.deletions.permissions import has_permission
    if not has_permission(user, 'void_posted'):
        return ('You do not have permission to reverse a posted invoice. Ask a manager '
                '(Administration → Delete Management → Void Posted).')
    return ''


def preview(invoice, user):
    from apps.products.models import Product
    problems = blockers(invoice)
    denied = _permission_problem(user)
    held = held_stock(invoice) if not problems else []
    names = dict(Product.all_objects.filter(pk__in=[h[0] for h in held]).values_list('pk', 'name'))
    receipts = _receipts(invoice)
    received = sum((money(p.amount) for p in receipts), Decimal('0'))
    paid, net = money(invoice.paid_amount), money(invoice.net_amount)
    pieces = _pieces(invoice)
    pos = Counter(p.item.order.po_number for p in pieces)
    delivered = _delivered(invoice)
    effects = [f'Invoice {invoice.invoice_number} stays on file, marked "{LABEL}". It can no longer be edited.']
    if held:
        effects.append('Back into stock: ' + ', '.join(f'{n} × {names.get(pid, "item")}' for pid, _b, n in held) + '.')
    effects.append('The sales entry is reversed in the accounts (sales, tax, cost of goods, customer receivable).')
    if pos:
        effects.append(f'Lens purchase order {", ".join(sorted(pos))} stays linked to the order; its received lenses are '
                       'reserved for this customer again.')
    if receipts:
        payment_note = (f'{len(receipts)} payment(s) totalling {received} are kept with their receipt numbers and become an '
                        f'advance on the order. No money is refunded. Balance on the order: {max(net - paid, Decimal("0"))}.')
    elif paid > 0:
        payment_note = f'{paid} recorded as paid (without a receipt) is carried to the order as its advance.'
    else:
        payment_note = 'No payment has been received on this invoice.'
    rev = reversal_of(invoice)
    return {
        'id': str(invoice.pk), 'invoice_number': invoice.invoice_number, 'customer_name': invoice.customer_name,
        'original_order_number': invoice.source_order_number, 'net_amount': str(net), 'paid_amount': str(paid),
        'eligible': not problems and not denied, 'blockers': problems, 'permission': denied,
        'was_order': lifecycle.is_order(invoice), 'lens_purchase_orders': sorted(pos),
        'delivered': delivered, 'effects': effects, 'payment_note': payment_note,
        'paid_without_receipt': str(paid - received) if paid != received else '0.00',
        'confirm': CONFIRM, 'updated_at': invoice.updated_at.isoformat(),
        'reversal': reversal_row(rev) if rev else None,
    }


def reversal_row(rev):
    return {
        'id': str(rev.pk), 'label': LABEL, 'invoice': str(rev.invoice_id), 'invoice_number': rev.invoice_number,
        'restored_order': str(rev.restored_order_id), 'restored_order_number': rev.restored_order_number,
        'original_order_number': rev.original_order_number, 'customer_name': rev.customer_name,
        'reason': rev.reason, 'text': history_note(rev.reason), 'converted_by': rev.converted_by_name,
        'converted_at': rev.created_at.isoformat(), 'invoice_amount': str(rev.invoice_amount),
        'paid_amount': str(rev.paid_amount), 'statuses_before': rev.statuses_before, 'statuses_after': rev.statuses_after,
        'stock_restored': rev.stock_restored, 'payments': rev.payments, 'accounting': rev.accounting,
        'lens_orders': rev.lens_orders,
    }


def _copy(row, skip=(), **changes):
    data = {f.attname: getattr(row, f.attname) for f in row._meta.concrete_fields
            if f.name not in ('id', 'created_at', 'updated_at', *skip)}
    data.update(changes)
    return type(row)(**data)


def _book(source_key, event, pk, user):
    """Re-post one document now, inside our transaction. A document with a live entry is always
    brought up to date, even one dated before the automatic-posting start date."""
    from apps.financial.integration import book_source
    from apps.financial.services import AccountingError
    before = _entry(event, pk)
    try:
        book_source(source_key, pk, user=user, force=before is not None, cascade=False)
    except AccountingError as exc:
        raise Conflict({'detail': f'The accounts could not be updated, so nothing was changed: {exc}',
                        'code': 'posting_failed'})
    after = _entry(event, pk)
    reversal = ''
    if before is not None and (after is None or after.pk != before.pk):
        before.refresh_from_db()
        reversal = before.reversed_entry.entry_number if before.reversed_entry_id else ''
    return (before.entry_number if before else ''), reversal, (after.entry_number if after else '')


@transaction.atomic
def convert_to_order(request, invoice_id, data, *, free_number):
    """Reverse the invoice and restore its order. free_number(wanted) -> an unused order number
    (the wanted one when nobody has it). Returns (invoice, order, reversal)."""
    from apps.authentication.edit_permissions import complete, require_clearance
    from apps.common.request_actor import actor_from_request
    from apps.company.models import Branch
    from apps.financial.services import audit
    from apps.inventory.stock_utils import adjust_branch_stock_many
    from apps.products.models import Product
    from apps.purchasing.lens_allocation import free_for_orders
    from apps.purchasing.lens_orders import (
        STAGE_PENDING_PURCHASE, is_lens_line, live_pieces, sync_sales_order,
    )
    from .eye_test_fees import sync_invoice_eye_test_fees
    from .prescriptions import sync_invoice_prescription

    user = request.user
    denied = _permission_problem(user)
    if denied:
        raise exceptions.PermissionDenied(denied)
    invoice = Invoice.all_objects.select_for_update().filter(pk=invoice_id).first()
    if invoice is None or invoice.is_deleted:
        raise exceptions.NotFound('Invoice not found.')
    list(Payment.all_objects.select_for_update().filter(invoice_id=invoice.pk).values_list('pk'))
    approval = require_clearance(request, 'sales', invoice.pk, invoice.invoice_number,
                                 invoice.created_by_id, invoice.created_at)
    problems = blockers(invoice)
    if problems:
        raise Conflict({'detail': ' '.join(b['detail'] for b in problems), 'code': problems[0]['code'], 'blockers': problems})
    expected = data.get('expected_updated_at')
    if expected and expected != invoice.updated_at.isoformat():
        raise Conflict({'detail': 'This invoice was changed by someone else. Reload it and try again.', 'code': 'stale'})
    reason = ' '.join(str(data.get('reason') or '').split())[:500]
    if len(reason) < 3:
        raise serializers.ValidationError({'reason': 'Give the reason for converting this invoice back to an order.'})
    delivered = _delivered(invoice)
    if delivered and data.get('goods_in_shop') is not True:
        raise Conflict({'detail': 'This invoice is marked delivered. It can only go back to an order if the goods are in '
                                  'the shop: confirm that, or use Sales → Sales Return for goods the customer brings back.',
                        'code': 'delivered'})
    actor = actor_from_request(request) or getattr(user, 'username', '') or ''
    before = {'status': invoice.status, 'fulfillment_status': invoice.fulfillment_status or '',
              'order_status': invoice.order_status or '',
              'delivered_at': invoice.delivered_at.isoformat() if invoice.delivered_at else None}
    number, note = invoice.invoice_number, history_note(reason)
    net, paid = money(invoice.net_amount), money(invoice.paid_amount)
    held, receipts = held_stock(invoice), _receipts(invoice)

    # 1. The order: the same customer, lines, prescription, notes and dates.
    order = _copy(
        invoice, document_type='ORDER', invoice_number=free_number(invoice.source_order_number),
        status=derive_payment_status(net, paid), order_status='', source_order_number='',
        fulfillment_status='Order Received', delivered_at=None, created_by_id=getattr(user, 'pk', None))
    order.save(force_insert=True)
    # It keeps its place in the queue for shelf stock: it is as old as the sale it corrects.
    Invoice.all_objects.filter(pk=order.pk).update(created_at=invoice.created_at)
    lines = {}
    for item in invoice.items.all():
        lines[item.pk] = _copy(item, invoice_id=order.pk)
    InvoiceItem.objects.bulk_create(lines.values())

    # 2. The invoice: cancelled, nothing owed or paid on it any more (the record keeps the figures).
    invoice.status, invoice.paid_amount = 'CANCELLED', Decimal('0')
    invoice.updated_by_id = getattr(user, 'pk', None)
    invoice.save(update_fields=['status', 'paid_amount', 'updated_by', 'updated_at'])

    # 3. Stock back to where it left from.
    products = Product.all_objects.in_bulk([h[0] for h in held])
    by_branch = defaultdict(dict)
    for pid, bid, units in held:
        if pid in products:
            by_branch[bid][products[pid]] = units
    restored = []
    for bid, deltas in by_branch.items():
        branch = (Branch.all_objects.filter(pk=bid).first() if bid else None) or invoice.branch or Branch.get_default()
        adjust_branch_stock_many(deltas, branch, append=True, ledger={
            'transaction_type': 'IN', 'reference_id': invoice.pk, 'reference_number': number,
            'notes': f'Invoice {number} converted back to order {order.invoice_number}'})
        restored += [{'product': str(p.pk), 'name': p.name, 'branch': branch.name if branch else '', 'quantity': n}
                     for p, n in deltas.items()]

    # 4. This customer's own lenses follow the order.
    pieces = _pieces(invoice)
    lens_orders = {}
    for p in pieces:
        po = p.item.order
        row = lens_orders.setdefault(po.pk, {'po_number': po.po_number, 'eyes': [], 'pieces': 0,
                                             'supplier': po.supplier.name if po.supplier_id else ''})
        row['pieces'] += 1
        row['eyes'].append(p.eye)
        p.sales_order_id = order.pk
        p.sales_order_item = lines.get(p.sales_order_item_id)
        p.save(update_fields=['sales_order', 'sales_order_item', 'updated_at'])

    # 5. Eye test fee, prescription record.
    sync_invoice_eye_test_fees(invoice, released=True)
    sync_invoice_eye_test_fees(order)
    CustomerPrescription.all_objects.filter(invoice_id=invoice.pk).update(invoice_id=order.pk)
    sync_invoice_prescription(order)

    # 6. Receipts become the order's advance; then the books, inside this transaction.
    payments = []
    for p in receipts:
        p.invoice = order
        p.save()
    old, reversed_by, still = _book('sales.invoice', 'invoice', invoice.pk, user)
    if still:
        raise Conflict({'detail': 'The sales entry could not be reversed, so nothing was changed.', 'code': 'posting_failed'})
    accounting = {'entry': old, 'reversal': reversed_by}
    for p in receipts:
        was, rev_no, now = _book('sales.payment', 'payment', p.pk, user)
        payments.append({'payment': str(p.pk), 'receipt_no': p.receipt_no or '', 'method': p.method or 'Cash',
                         'amount': str(money(p.amount)), 'date': p.payment_date.isoformat(), 'action': 'MOVED_TO_ORDER_ADVANCE',
                         'old_entry': was, 'reversal_entry': rev_no, 'new_entry': now})

    # 7. Statuses and history. A lens with no stock of its own waits for a purchase.
    if invoice.order_status:
        lifecycle.set_status(invoice, lifecycle.CANCELLED, note=note, actor=actor)
    lifecycle.record_created(order, lifecycle.ORDER_CONFIRMED, actor=actor, note=f'{note} ({number})')
    lens_ids = {it.product_id for it in lines.values() if it.product_id and is_lens_line(it)}
    bought = set(live_pieces().filter(sales_order_id=order.pk).values_list('item__product_id', flat=True))
    covered, _ = free_for_orders(lens_ids - bought)
    if any((order.pk, pid) not in covered for pid in lens_ids - bought):
        Invoice.all_objects.filter(pk=order.pk).update(fulfillment_status=STAGE_PENDING_PURCHASE)
    if pieces:
        sync_sales_order(order, None)
    order = Invoice.objects.get(pk=order.pk)

    reversal = InvoiceOrderReversal.objects.create(
        invoice=invoice, restored_order=order, invoice_number=number, restored_order_number=order.invoice_number,
        original_order_number=invoice.source_order_number, customer_id=invoice.customer_id,
        customer_name=invoice.customer_name or '', reason=reason, converted_by_name=str(actor)[:150],
        created_by_id=getattr(user, 'pk', None), invoice_amount=net, paid_amount=paid, statuses_before=before,
        statuses_after={'invoice': LABEL, 'status': invoice.status, 'order_status': order.order_status,
                        'fulfillment_status': order.fulfillment_status or '', 'payment_status': order.status},
        goods_confirmed_in_shop=delivered, stock_restored=restored, payments=payments, accounting=accounting,
        lens_orders=list(lens_orders.values()))
    audit('INVOICE_CONVERTED_TO_ORDER', 'sales.invoice', invoice.pk,
          f'Invoice {number} converted back to order {order.invoice_number}: {reason}',
          before={**before, 'net_amount': str(net), 'paid_amount': str(paid)},
          after={'restored_order': order.invoice_number, 'accounting': accounting, 'payments': payments,
                 'stock_restored': restored}, user=user)
    complete(approval)
    return invoice, order, reversal
