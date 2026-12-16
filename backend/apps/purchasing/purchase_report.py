"""Purchase reports (Reports → Purchases & Inventory Hub, Purchase → Purchase Order Reports): every
Purchase Entry in a date range, unpaged, with its supplier, Cash / Credit type, the items on it,
discount, what was paid and how, and the bill total. Tax is carried only as one figure for the
dedicated tax reports; the plain views leave it out.

Built in three queries whatever the row count (bills + supplier/bank, lines + product/category).
"""
from datetime import date
from decimal import Decimal

from django.db.models import Prefetch, Q

from .models import PurchaseInvoiceItem

_CENT = Decimal('0.01')
METHOD_LABELS = {'CASH': 'Cash', 'BANK': 'Bank', 'UPI': 'UPI', 'CARD': 'Card', 'CREDIT': 'Credit'}


def _money(value):
    return str(Decimal(str(value or 0)).quantize(_CENT))


def _qty(value):
    value = Decimal(str(value or 0))
    return str(int(value)) if value == value.to_integral_value() else str(value.quantize(_CENT))


def _parse_date(value):
    try:
        return date.fromisoformat(str(value or '').strip()[:10])
    except ValueError:
        return None


def _kind(product):
    from apps.sales.views import _classify_words

    if product is None:
        return 'OTHER'
    category = (product.category.name if product.category_id and product.category else '') \
        or getattr(product, 'category_name', '') or ''
    return _classify_words(category) or _classify_words(product.name) or 'OTHER'


def purchase_report_queryset(base_qs, params):
    qs = base_qs.prefetch_related(None).select_related('supplier', 'bank_account').prefetch_related(
        Prefetch('items', queryset=PurchaseInvoiceItem.objects.select_related('product__category')),
    ).order_by('-purchase_date', '-created_at')
    start, end = _parse_date(params.get('date_from')), _parse_date(params.get('date_to'))
    if start:
        qs = qs.filter(purchase_date__gte=start)
    if end:
        qs = qs.filter(purchase_date__lte=end)
    status = (params.get('status') or '').strip().upper()
    if status and status != 'ALL':
        qs = qs.filter(status=status)
    supplier = (params.get('supplier') or '').strip()
    if supplier:
        qs = qs.filter(Q(supplier__name__icontains=supplier) | Q(supplier__supplier_code__icontains=supplier)
                       | Q(supplier_id__in=_uuid_or_none(supplier)))
    entry = (params.get('entry') or '').strip()
    if entry:
        qs = qs.filter(Q(invoice_number__icontains=entry) | Q(supplier_invoice_number__icontains=entry))
    product = (params.get('product') or '').strip()
    if product:
        qs = qs.filter(Q(items__product__name__icontains=product) | Q(items__product__sku__icontains=product)
                       | Q(items__product__barcode__icontains=product) | Q(items__barcode__icontains=product)).distinct()
    search = (params.get('search') or '').strip()
    if search:
        qs = qs.filter(Q(invoice_number__icontains=search) | Q(supplier_invoice_number__icontains=search)
                       | Q(supplier__name__icontains=search) | Q(supplier__supplier_code__icontains=search)
                       | Q(items__product__name__icontains=search) | Q(items__product__sku__icontains=search)
                       | Q(items__barcode__icontains=search)).distinct()
    return qs


def _uuid_or_none(value):
    import uuid
    try:
        return [uuid.UUID(value)]
    except ValueError:
        return []


RECEIPT_STATUS = {'CONFIRMED': 'Received', 'DRAFT': 'Not received (draft)', 'CANCELLED': 'Cancelled'}


def build_purchase_report(invoices, payment_status=''):
    from apps.financial.supplier_credits import bill_dues
    invoices = list(invoices)
    # The same dues the Payment Voucher's due bills and the Supplier Outstanding report use.
    dues = bill_dues([inv for inv in invoices if inv.status not in ('CANCELLED', 'DRAFT') and not inv.is_deleted])
    payment_status = (payment_status or '').strip().upper()
    rows = []
    for inv in invoices:
        lines = []
        for it in inv.items.all():
            product = it.product if it.product_id else None
            qty = Decimal(str(it.quantity or 0))
            rate = Decimal(str(it.purchase_rate or 0))
            lines.append({
                'id': str(it.pk),
                'kind': _kind(product),
                'name': (product.name if product else '') or it.barcode or 'Item',
                'code': (product.sku or '') if product else '',
                'barcode': it.barcode or ((product.barcode or '') if product else ''),
                'category': (product.category.name if product and product.category_id and product.category else ''),
                'qty': _qty(qty),
                'free_qty': _qty(it.free_quantity),
                'rate': _money(rate),
                'discount': _money(it.discount_amount),
                'value': _money(qty * rate - Decimal(str(it.discount_amount or 0))),
            })
        method = (inv.payment_method or 'CASH').upper()
        total = Decimal(str(inv.grand_total or 0))
        d = dues.get(inv.pk)
        # A draft entry is not received nor on the books, a cancelled one is void: neither is owed.
        on_books = d is not None
        if on_books:
            paid_at_entry, paid_later = d['paid_at_entry'], d['paid_by_vouchers']
            later = [(n, dt.isoformat(), a) for n, dt, a in d['vouchers']]
            adjusted, returned = d['adjusted'], d['returned_applied']
            adjustments = [(n, dt.isoformat(), a) for n, dt, a in d['adjustments']]
            return_refs = [(n, dt.isoformat() if dt else '', a) for n, dt, a in d['returns']]
            paid, outstanding = d['paid'], d['due']
        else:
            paid_at_entry, paid_later, adjusted, returned = Decimal('0'), Decimal('0'), Decimal('0'), Decimal('0')
            later, adjustments, return_refs = [], [], []
            paid, outstanding = Decimal('0'), Decimal('0')
        status_pay = inv.status if not on_books else (
            'PAID' if outstanding <= 0 else 'PARTIAL' if paid > 0 else 'UNPAID')
        if payment_status and payment_status != 'ALL' and status_pay != payment_status:
            continue
        rows.append({
            'id': str(inv.pk),
            'invoice_number': inv.invoice_number,
            'supplier_invoice_number': inv.supplier_invoice_number or '',
            'supplier': inv.supplier.name if inv.supplier_id and inv.supplier else '',
            'supplier_id': str(inv.supplier_id) if inv.supplier_id else None,
            'supplier_code': (inv.supplier.supplier_code or '') if inv.supplier_id and inv.supplier else '',
            'receipt_status': RECEIPT_STATUS.get(inv.status, inv.status.title()),
            'date': inv.purchase_date.isoformat() if inv.purchase_date else '',
            'created_at': inv.created_at.isoformat() if inv.created_at else '',
            'document_type': 'Credit Purchase' if (inv.purchase_type or '').upper() == 'CREDIT' else 'Cash Purchase',
            'status': inv.status,
            'lines': lines,
            'item_count': len(lines),
            'qty': _qty(sum((Decimal(l['qty']) for l in lines), Decimal('0'))),
            'gross': _money(inv.gross_amount),
            'discount': _money(inv.discount_amount),
            'tax': _money(inv.tax_amount),
            'other_charges': _money(Decimal(str(inv.other_charges or 0)) + Decimal(str(inv.round_off or 0))),
            'total': _money(total),
            'paid': _money(paid),
            'paid_at_entry': _money(paid_at_entry),
            'paid_by_vouchers': _money(paid_later),
            'payment_refs': [{'number': n, 'date': dt, 'amount': _money(a)} for n, dt, a in later],
            'adjusted_by_credit': _money(adjusted),
            'adjustment_refs': [{'number': n, 'date': dt, 'amount': _money(a)} for n, dt, a in adjustments],
            'returned_on_credit': _money(returned),
            'return_refs': [{'number': n, 'date': dt, 'amount': _money(a)} for n, dt, a in return_refs],
            'balance': _money(outstanding),
            'payment_status': status_pay,
            'payment_mode': 'Credit' if paid <= 0 and method == 'CREDIT' else METHOD_LABELS.get(method, method.title()),
            'bank': inv.bank_account.name if inv.bank_account_id and inv.bank_account else '',
        })
    return rows
