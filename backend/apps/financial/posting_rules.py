"""Posting rules: one builder per operational source document.

A builder looks at a document and returns the journal it should have on the books right now —
a plan whose lines name *roles* (resolved to accounts by mapping.resolve_role) — or None when
the document must not be on the books (draft, quotation, order, cancelled, deleted, zero).
Builders never write anything; integration.book_source() compares the plan with what is
posted and reverses / re-posts through the JournalPostingService.

Amounts are Decimal and rounded to the paisa. Every plan balances by construction; the
service re-checks it anyway.
"""
from decimal import Decimal

from django.utils import timezone

from .accounting_catalog import payment_role, is_credit_method
from .services import money
from .banks import bank_line_kwargs
from .party_ledgers import party_account

ZERO = Decimal('0.00')


def _date(value):
    if value is None:
        return timezone.localdate()
    if hasattr(value, 'date') and callable(value.date):
        return timezone.localtime(value).date() if timezone.is_aware(value) else value.date()
    return value


def _line(role=None, debit=ZERO, credit=ZERO, memo='', account=None):
    return {'role': role, 'account': account, 'debit': money(debit), 'credit': money(credit), 'memo': memo}


def _allocate(total, weights):
    """Split `total` across {key: weight} proportionally; rounding residue goes to the
    largest bucket so the parts always sum to exactly `total`."""
    total = money(total)
    weights = {k: Decimal(str(w)) for k, w in weights.items() if Decimal(str(w)) > 0}
    if not weights:
        return {}
    wsum = sum(weights.values())
    parts = {k: money(total * w / wsum) for k, w in weights.items()}
    biggest = max(weights, key=lambda k: weights[k])
    parts[biggest] += total - sum(parts.values())
    return parts


# ---------------------------------------------------------------------------
# Retail / optical invoices (sales.Invoice)
# ---------------------------------------------------------------------------

def invoice_is_wholesale(inv):
    return bool(getattr(inv, 'is_wholesale', False)) or ('WHOLESALE' in str(inv.invoice_number or '').upper())


def invoice_is_live(inv):
    return (not inv.is_deleted and (inv.document_type or 'INVOICE') == 'INVOICE'
            and inv.status not in ('DRAFT', 'CANCELLED'))


def _line_revenue(it):
    """A bill line's revenue before discounts and without tax: what its revenue account is
    credited with (the discounts are debited to Discount Allowed, the tax credited to GST).

    Lines saved since discounts were recorded (discount_amount set) give it exactly, so a service
    line books its own Rs 200 even when other lines carry tax or discounts. Older lines keep the
    old weight (their net subtotal) — re-booking an old bill on a payment update must not move
    its revenue between accounts; `manage.py sales_discount_reconciliation` reports those bills."""
    if getattr(it, 'discount_amount', None) is None:
        return money(it.subtotal)
    return (money(it.subtotal) - money(it.tax_amount) + money(it.discount_amount)
            + money(getattr(it, 'bill_discount_share', None) or 0))


def build_sales_invoice(inv, previous=None):
    if not invoice_is_live(inv):
        return None
    receivable = money(inv.net_amount) or money(inv.total_amount)
    if receivable <= 0:
        return None
    tax, discount = money(inv.tax_amount), money(inv.discount_amount)
    revenue = receivable + discount - tax
    if revenue < 0:  # nonsensical split (tax/discount larger than the sale) — book it all as revenue
        tax, discount, revenue = ZERO, ZERO, receivable

    wholesale = invoice_is_wholesale(inv)
    items = list(inv.items.all().select_related('product'))
    product_role = 'WHOLESALE_SALES' if wholesale else 'RETAIL_SALES'
    weights = {}
    for it in items:
        role = 'SERVICE_REVENUE' if (it.item_type or '').upper() == 'SERVICE' else product_role
        weights[role] = weights.get(role, Decimal('0')) + max(_line_revenue(it), ZERO)
    split = _allocate(revenue, weights) or {product_role: revenue}

    receivable_role = 'WHOLESALE_RECEIVABLE' if wholesale else 'RETAIL_RECEIVABLE'
    lines = [_line(receivable_role, debit=receivable, memo='Invoice total due')]
    if discount > 0:
        lines.append(_line('DISCOUNT_ALLOWED', debit=discount, memo='Bill discount'))
    for role, amount in split.items():
        lines.append(_line(role, credit=amount, memo='Service revenue' if role == 'SERVICE_REVENUE' else 'Sales revenue'))
    if tax > 0:
        lines.append(_line('GST_OUTPUT', credit=tax, memo='Output GST'))

    # Cost of goods sold for stocked lines, at the cost recorded the first time this invoice
    # was booked (so editing an old bill doesn't re-cost it at today's purchase price).
    # Costed per stock unit actually issued — the same count the stock deduction uses, so a lens
    # pair sold against pair-counted stock costs one pair, not two lenses' worth.
    from apps.sales.lens_units import stock_units_by_product
    prior_costs = ((previous.metadata or {}).get('unit_costs') or {}) if previous else {}
    stocked = [it for it in items
               if it.product_id and (it.item_type or '').upper() != 'SERVICE' and (it.quantity or 0) > 0]
    products = {it.product_id: it.product for it in stocked}
    unit_costs, cogs = {}, ZERO
    for pk, units in stock_units_by_product(stocked).items():
        key = str(pk)
        cost = Decimal(str(prior_costs[key])) if key in prior_costs else money(getattr(products[pk], 'cost_price', 0))
        unit_costs[key] = str(cost)
        cogs += money(cost * units)
    if cogs > 0:
        lines.append(_line('COGS', debit=cogs, memo='Cost of goods sold'))
        lines.append(_line('INVENTORY', credit=cogs, memo='Stock issued on sale'))

    return {
        'date': _date(inv.invoice_date), 'branch': inv.branch, 'voucher_type_code': 'SV',
        'source_number': inv.invoice_number, 'reference_type': 'WHOLESALE' if wholesale else 'SALE',
        'narration': f"Sales Invoice {inv.invoice_number} — {inv.customer_name or 'customer'}",
        'metadata': {'unit_costs': unit_costs, 'valuation': 'LAST_PURCHASE_COST'},
        'lines': lines,
    }


def _previous_payment_method(previous):
    """The pay mode the receipt's journal being replaced was booked under ('' if unknown)."""
    if previous is None:
        return ''
    meta = getattr(previous, 'metadata', None) or {}
    if meta.get('method'):
        return str(meta['method'])
    for ln in previous.lines.all():   # journals booked before metadata carried the method
        memo = ln.memo or ''
        if ln.debit > 0 and memo and not memo.startswith(('Settles', 'Advance', 'Refund')):
            return memo
    return ''


def build_sales_payment(pay, previous=None):
    status = (pay.status or '').upper()
    amount = money(pay.amount)
    if pay.is_deleted or amount == 0 or status in ('CANCELLED', 'VOID', 'VOIDED', 'FAILED', 'REVERSED'):
        return None
    inv = pay.invoice if pay.invoice_id else None
    if inv is not None and inv.is_deleted:
        inv = None
    if inv is not None and invoice_is_live(inv):
        counter_role = 'WHOLESALE_RECEIVABLE' if invoice_is_wholesale(inv) else 'RETAIL_RECEIVABLE'
        counter_memo = f"Settles {inv.invoice_number}"
    else:
        # Money against an order / quotation (or unattached) is an advance until invoiced.
        counter_role = 'CUSTOMER_ADVANCES'
        counter_memo = f"Advance{' on ' + inv.invoice_number if inv else ''}"
    money_side = bank_line_kwargs(payment_role(pay.method), pay.bank_account if pay.bank_account_id else None)
    who = pay.customer_name or (inv.customer_name if inv else '') or 'customer'
    is_receipt = amount > 0
    if is_receipt:
        lines = [_line(debit=amount, memo=pay.method or 'Cash', **money_side),
                 _line(counter_role, credit=amount, memo=counter_memo)]
        narration = f"Receipt {pay.receipt_no or ''} from {who}"
    else:  # refund
        amount = -amount
        lines = [_line(counter_role, debit=amount, memo=f"Refund — {counter_memo}"),
                 _line(credit=amount, memo=pay.method or 'Cash', **money_side)]
        narration = f"Refund {pay.receipt_no or ''} to {who}"
    # Re-posted under another pay mode (Payment History correction): say so in the narration, so
    # the Customer Ledger / Cash Book / Bank Book show why the receipt moved accounts.
    old_method = _previous_payment_method(previous)
    if old_method and old_method != (pay.method or 'Cash'):
        narration += f" — Payment Method Corrected: {old_method} → {pay.method or 'Cash'}"
    return {
        'date': _date(pay.payment_date), 'branch': pay.branch, 'voucher_type_code': 'RV' if is_receipt else 'PV',
        'source_number': pay.receipt_no or '', 'reference_type': 'PAYMENT_RECEIPT',
        'narration': ' '.join(narration.split()), 'lines': lines,
        'metadata': {'method': pay.method or 'Cash'},
    }


def build_eye_test_fee(exam, previous=None):
    """An eye test fee collected at the test (sales.EyeExamination, fee_status PAID): money in
    via Cash or GPay (UPI) — GPay into the picked bank — booked straight to service revenue. Free tests take nothing, and a
    deferred (PENDING / BILLED) fee reaches the books as a service line on the sale bill instead
    — so only PAID posts here; switching away from PAID (or deleting the exam) reverses it."""
    amount = money(exam.fee_paid_amount)
    if exam.is_deleted or (exam.fee_status or '').upper() != 'PAID' or amount <= 0:
        return None
    upi = (exam.fee_payment_mode or '').upper() == 'UPI'
    who = exam.patient_name or 'patient'
    return {
        # EyeExamination.branch is a free-text label, not a Branch row.
        'date': _date(exam.examination_date), 'branch': getattr(exam, 'branch_ref', None), 'voucher_type_code': 'RV',
        'source_number': f"EYE-{exam.test_no}" if exam.test_no else '', 'reference_type': 'EYE_TEST',
        'narration': f"Eye test fee — Test No {exam.test_no or '—'} — {who}",
        'lines': [
            _line(debit=amount, memo='GPay (UPI)' if upi else 'Cash',
                  **(bank_line_kwargs('PAYMENT_UPI', exam.fee_bank_account if exam.fee_bank_account_id else None)
                     if upi else {'role': 'CASH'})),
            # 'Service revenue' memo = the Ledger's "services & eye tests" flag.
            _line('SERVICE_REVENUE', credit=amount, memo='Service revenue'),
        ],
    }


# ---------------------------------------------------------------------------
# Wholesale (sales.WholesaleInvoice / WholesalePaymentCollection / WholesaleReturn)
# ---------------------------------------------------------------------------

def _dealer_receivable(dealer):
    """Line kwargs for a dealer's receivable: its own AR sub-ledger, else the control role."""
    acc = party_account(dealer)
    return {'account': acc} if acc is not None else {'role': 'WHOLESALE_RECEIVABLE'}


def _wholesale_tax(inv):
    summary = (inv.details or {}).get('summary') or {}
    return money(summary.get('totalGst') or summary.get('total_gst') or summary.get('taxAmount') or 0)


def build_wholesale_invoice(inv, previous=None):
    status = (inv.status or '').strip().lower()
    total = money(inv.grand_total)
    if inv.is_deleted or status in ('cancelled', 'canceled', 'draft', 'void') or total <= 0:
        return None
    # Wholesale Order Status: a bill held until delivery (or voided as undelivered) books nothing;
    # once delivered it is booked on the delivery day (sales.wholesale_delivery).
    if not getattr(inv, 'is_posted_to_accounts', True):
        return None
    tax = min(_wholesale_tax(inv), total)
    dealer = getattr(inv.dealer, 'business_name', '') if inv.dealer_id else ''
    day = getattr(inv, 'delivered_on', None) if getattr(inv, 'delivery_status', None) == 'DELIVERED' else None
    return {
        'date': _date(day or inv.invoice_date), 'branch': inv.branch, 'voucher_type_code': 'SV',
        'source_number': inv.invoice_number, 'reference_type': 'WHOLESALE',
        'narration': f"Wholesale Invoice {inv.invoice_number} — {dealer}".strip(' —'),
        'lines': [
            _line(debit=total, memo='Dealer invoice total', **_dealer_receivable(inv.dealer if inv.dealer_id else None)),
            _line('WHOLESALE_SALES', credit=total - tax, memo='Wholesale revenue'),
            _line('GST_OUTPUT', credit=tax, memo='Output GST'),
        ],
    }


def build_wholesale_collection(col, previous=None):
    amount = money(col.amount_paid)
    if col.is_deleted or amount <= 0 or is_credit_method(col.payment_method):
        return None
    dealer = getattr(col.dealer, 'business_name', '') if col.dealer_id else ''
    return {
        'date': _date(col.payment_date), 'branch': col.branch, 'voucher_type_code': 'RV',
        'source_number': col.receipt_number, 'reference_type': 'WHOLESALE_COLLECTION',
        'narration': f"Wholesale collection {col.receipt_number} — {dealer}".strip(' —'),
        'lines': [
            _line(debit=amount, memo=col.payment_method or '',
                  **bank_line_kwargs(payment_role(col.payment_method), col.bank_account if col.bank_account_id else None)),
            _line(credit=amount, memo=f"Settles {col.invoice_number}" if col.invoice_number else 'On account',
                  **_dealer_receivable(col.dealer if col.dealer_id else None)),
        ],
    }


def build_wholesale_return(ret, previous=None):
    from apps.sales.models import WholesaleInvoice
    amount = money(ret.return_amount)
    action = (ret.action_taken or '').lower()
    if ret.is_deleted or amount <= 0 or 'replace' in action:
        return None  # a like-for-like replacement moves no money
    tax_share = ZERO
    original = WholesaleInvoice.objects.filter(invoice_number=ret.invoice_number).first()
    if original and money(original.grand_total) > 0:
        tax_share = min(money(_wholesale_tax(original) * min(amount, money(original.grand_total)) / money(original.grand_total)), amount)
    return {
        'date': _date(ret.return_date), 'branch': ret.branch, 'voucher_type_code': 'JV',
        'source_number': ret.return_number, 'reference_type': 'WHOLESALE_RETURN',
        'narration': f"Wholesale {ret.action_taken or 'return'} {ret.return_number} against {ret.invoice_number}",
        'lines': [
            _line('SALES_RETURNS', debit=amount - tax_share, memo=ret.reason or 'Sales return'),
            _line('GST_OUTPUT', debit=tax_share, memo='Output GST reversed'),
            _line(credit=amount, memo='Credit note to dealer', **_dealer_receivable(ret.dealer if ret.dealer_id else None)),
        ],
    }


# ---------------------------------------------------------------------------
# Sales Return / Purchase Return (sales.SalesReturn / purchasing.PurchaseReturn)
# ---------------------------------------------------------------------------

_RETURN_MODE_MEMOS = {'CASH': 'Cash', 'GPAY': 'GPay (UPI)', 'BANK': 'Bank Transfer'}
_RETURN_MODE_ROLES = {'CASH': 'CASH', 'GPAY': 'PAYMENT_UPI', 'BANK': 'BANK'}


def _return_is_live(ret):
    return not ret.is_deleted and ret.status != 'CANCELLED'


def _return_settlement_lines(ret, *, money_debit, credit_kwargs, credit_memo):
    """One line per settlement row: money rows hit Cash or the picked bank's ledger (so they show
    in the Cash Book / that Bank Book), Credit rows hit the party's receivable / payable.
    money_debit: True when money comes IN (purchase return), False when it goes out (sales return)."""
    from .models import ChartOfAccount
    lines = []
    for s in ret.settlements or []:
        amount = money(s.get('amount'))
        if amount <= 0:
            continue
        mode = str(s.get('mode') or '').upper()
        if mode == 'CREDIT':
            kwargs, memo = credit_kwargs, credit_memo
        else:
            bank = ChartOfAccount.all_objects.filter(pk=s['bank_account']).first() if s.get('bank_account') else None
            kwargs = bank_line_kwargs(_RETURN_MODE_ROLES.get(mode, 'CASH'), bank)
            memo = _RETURN_MODE_MEMOS.get(mode, mode.title() or 'Cash')
            if s.get('reference'):
                memo = f"{memo} {s['reference']}"
        if money_debit:
            lines.append(_line(debit=amount, memo=memo, **kwargs))
        else:
            lines.append(_line(credit=amount, memo=memo, **kwargs))
    return lines


def _return_reason_memo(ret, default):
    from apps.inventory.returns_catalog import REASON_LABELS
    reasons = sorted({REASON_LABELS.get(i.return_reason_category, i.return_reason_category) for i in ret.items.all()})
    return f"{default}: {', '.join(reasons)}"[:255] if reasons else default


def build_sales_return(ret, previous=None):
    """Customer return: the sale's revenue and output tax are reversed (Dr Sales returns + GST
    output), the money goes back out of Cash / the selected bank — or stays on the customer's
    account as a credit (Cr Customer receivable). The restocked goods come back into Inventory at
    the cost recorded on the return (Dr Inventory / Cr COGS)."""
    total = money(ret.total_amount)
    if not _return_is_live(ret) or total <= 0:
        return None
    tax = min(money(ret.tax_amount), total)
    who = ret.customer_name or 'customer'
    lines = [_line('SALES_RETURNS', debit=total - tax, memo=_return_reason_memo(ret, 'Sales return'))]
    if tax > 0:
        lines.append(_line('GST_OUTPUT', debit=tax, memo='Output GST reversed'))
    lines += _return_settlement_lines(ret, money_debit=False, credit_kwargs={'role': 'RETAIL_RECEIVABLE'},
                                      credit_memo=f"Credit note to {who}")
    cost = ZERO
    for it in ret.items.all():
        if it.product_id and it.stock_qty:
            cost += money(money(it.unit_cost) * it.stock_qty)
    if cost > 0:
        lines.append(_line('INVENTORY', debit=cost, memo='Returned goods back in stock'))
        lines.append(_line('COGS', credit=cost, memo='Cost of goods returned'))
    against = f" against {ret.original_invoice_number}" if ret.original_invoice_number else ''
    return {
        'date': _date(ret.return_date), 'branch': ret.branch, 'voucher_type_code': 'CN',
        'source_number': ret.return_number, 'reference_type': 'SALES_RETURN',
        'narration': f"Sales Return {ret.return_number}{against} — {who}",
        'lines': lines,
    }


def build_purchase_return(ret, previous=None):
    """Goods sent back to a supplier: the value comes back into Cash / the selected bank, or is set
    off against what we owe them (Dr Supplier payable); the goods leave stock at the return value
    (Cr Purchase returns — Inventory by default) and the input tax claimed on them is reversed."""
    total = money(ret.total_amount)
    if not _return_is_live(ret) or total <= 0:
        return None
    tax = min(money(ret.tax_amount), total)
    supplier = ret.supplier if ret.supplier_id else None
    name = getattr(supplier, 'name', '') or 'supplier'
    lines = _return_settlement_lines(ret, money_debit=True, credit_kwargs=_payable(supplier),
                                     credit_memo=f"Debit note to {name}")
    lines.append(_line('PURCHASE_RETURNS', credit=total - tax, memo=_return_reason_memo(ret, 'Purchase return')))
    if tax > 0:
        lines.append(_line('GST_INPUT', credit=tax, memo='Input tax credit reversed'))
    against = f" against {ret.original_bill_number}" if ret.original_bill_number else ''
    return {
        'date': _date(ret.return_date), 'branch': ret.branch, 'voucher_type_code': 'DN',
        'source_number': ret.return_number, 'reference_type': 'PURCHASE_RETURN',
        'narration': f"Purchase Return {ret.return_number}{against} — {name}",
        'lines': lines,
    }


# ---------------------------------------------------------------------------
# Purchasing (purchasing.PurchaseInvoice / PurchaseOrder)
# ---------------------------------------------------------------------------

def _payable(supplier):
    acc = party_account(supplier)
    return {'account': acc} if acc is not None else {'role': 'SUPPLIER_PAYABLE'}


def _purchase_tax(pi):
    if pi.gst_type == 'NO_GST':
        return money(pi.vat_amount)
    parts = sum((money(getattr(pi, f)) for f in ('cgst_amount', 'sgst_amount', 'igst_amount', 'cess_amount', 'vat_amount')), ZERO)
    return parts if parts > 0 else money(pi.tax_amount)


def purchase_invoice_is_live(pi):
    return not pi.is_deleted and pi.status not in ('DRAFT', 'CANCELLED')


def build_purchase_invoice(pi, previous=None):
    total = money(pi.grand_total)
    if not purchase_invoice_is_live(pi) or total <= 0:
        return None
    tax = min(_purchase_tax(pi), total)
    round_off = money(pi.round_off)
    inventory = total - tax - round_off
    if inventory <= 0:
        inventory, tax, round_off = total, ZERO, ZERO
    payable = _payable(pi.supplier)
    lines = [_line('INVENTORY', debit=inventory, memo='Stock received at cost (incl. charges, net of discount)')]
    if tax > 0:
        lines.append(_line('GST_INPUT', debit=tax, memo='Input tax credit'))
    if round_off > 0:
        lines.append(_line('ROUND_OFF', debit=round_off, memo='Round off'))
    elif round_off < 0:
        lines.append(_line('ROUND_OFF', credit=-round_off, memo='Round off'))
    lines.append(_line(credit=total, memo='Supplier bill', **payable))
    return {
        'date': _date(pi.purchase_date), 'branch': pi.branch, 'voucher_type_code': 'PU',
        'source_number': pi.invoice_number, 'reference_type': 'PURCHASE_ENTRY',
        'narration': f"Purchase Entry {pi.invoice_number}"
                     f"{' (supplier bill ' + pi.supplier_invoice_number + ')' if pi.supplier_invoice_number else ''}"
                     f" — {getattr(pi.supplier, 'name', '')}",
        'lines': lines,
    }


def build_purchase_payment(pi, previous=None):
    total = money(pi.grand_total)
    if not purchase_invoice_is_live(pi) or total <= 0 or pi.payment_method == 'CREDIT':
        return None
    if pi.payment_method == 'CASH' and getattr(pi, 'payment_status', '') == 'UNPAID':
        return None  # cash still owed to the supplier — the payable stays open
    paid = money(pi.paid_amount)
    if pi.purchase_type == 'CASH' and paid <= 0:
        paid = total  # a cash purchase is settled at the counter by definition
    paid = min(paid, total)
    if paid <= 0:
        return None
    return {
        'date': _date(pi.purchase_date), 'branch': pi.branch, 'voucher_type_code': 'PV',
        'source_number': pi.invoice_number, 'reference_type': 'PURCHASE_PAYMENT',
        'narration': f"Payment for Purchase Entry {pi.invoice_number} — {getattr(pi.supplier, 'name', '')}",
        'lines': [
            _line(debit=paid, memo='Supplier paid', **_payable(pi.supplier)),
            _line(credit=paid, memo=pi.payment_method or '',
                  **bank_line_kwargs(payment_role(pi.payment_method), pi.bank_account if pi.bank_account_id else None)),
        ],
    }


def purchase_payable(pi):
    """What this Purchase Entry leaves owing to its supplier on the books: the payable credit of
    build_purchase_invoice minus the payable debit of build_purchase_payment. Computed from the
    same rules that post the journals (not read from the ledger), so it is also right while
    auto-posting is off or the entry predates the accounting go-live date. 0 for a draft,
    cancelled or deleted entry."""
    acc = party_account(pi.supplier) if pi.supplier_id else None
    due = ZERO
    for plan in (build_purchase_invoice(pi), build_purchase_payment(pi)):
        for line in (plan or {}).get('lines', []):
            on_payable = line['role'] == 'SUPPLIER_PAYABLE' or (
                acc is not None and line['account'] is not None and line['account'].pk == acc.pk)
            if on_payable:
                due += line['credit'] - line['debit']
    return money(due)


def build_purchase_order(po, previous=None):
    """A PO is a commitment, not a transaction. It is booked only when it was received
    *directly* (its own receive moved stock — StockLedger rows reference it). A PO flipped to
    RECEIVED by "mark converted" has its stock and liability booked by the Purchase Entry."""
    from apps.inventory.models import StockLedger
    total = money(po.net_amount) or money(po.total_amount)
    if po.is_deleted or po.status != 'RECEIVED' or total <= 0:
        return None
    if not StockLedger.all_objects.filter(reference_id=po.id, is_deleted=False).exists():
        return None
    tax = min(money(po.tax_amount), total)
    lines = [_line('INVENTORY', debit=total - tax, memo='Goods received on PO')]
    if tax > 0:
        lines.append(_line('GST_INPUT', debit=tax, memo='Input tax credit'))
    lines.append(_line(credit=total, memo='Supplier liability', **_payable(po.supplier)))
    return {
        'date': _date(po.order_date), 'branch': po.branch, 'voucher_type_code': 'PU',
        'source_number': po.order_number, 'reference_type': 'PURCHASE',
        'narration': f"Goods received on Purchase Order {po.order_number}", 'lines': lines,
    }


# ---------------------------------------------------------------------------
# Inventory (products.Product opening stock / inventory.StockAdjustment)
# ---------------------------------------------------------------------------

def build_product_opening_stock(product, previous=None):
    """Opening stock typed on a new product (Add New Product / Add Multiple Items) is stock
    the books never bought: Dr Inventory / Cr Opening balance equity at cost. The quantity and
    cost of the first booking are kept, so later sales, purchases (which refresh cost_price)
    and archiving don't re-value it. Purchase Entry creates products with opening_stock 0 —
    their stock is booked by the purchase. Excel imports (bulk insert, no signals) are not
    auto-posted: an import is the opening load, entered once via opening balances."""
    if getattr(product, 'stock_source', '') == 'OPENING_STOCK' and previous is None:
        return None  # booked with its Opening Stock batch (build_opening_stock_batch)
    meta = (previous.metadata or {}) if previous else {}
    qty = int(meta['qty']) if 'qty' in meta else int(product.opening_stock or 0)
    unit_cost = Decimal(str(meta['unit_cost'])) if 'unit_cost' in meta else money(product.cost_price)
    value = money(unit_cost * qty)
    if qty <= 0 or value <= 0:
        return None
    return {
        'date': _date(product.created_at), 'branch': None, 'voucher_type_code': 'OB',
        'source_number': (product.sku or '')[:80], 'reference_type': 'OPENING_STOCK',
        'narration': f"Opening stock {qty} × {product.name} ({product.sku})"[:500],
        'metadata': {'qty': qty, 'unit_cost': str(unit_cost), 'valuation': 'LAST_PURCHASE_COST'},
        'lines': [
            _line('INVENTORY', debit=value, memo=f"{qty} × {product.name} opening stock"),
            _line('OPENING_EQUITY', credit=value, memo='Opening stock introduced'),
        ],
    }


def build_opening_stock_batch(batch, previous=None):
    """Inventory → Opening Stock: the legacy stock a new shop brings in, one entry for the whole
    save — Dr Inventory / Cr Opening balance equity at the cost typed per item. The batch's
    totals are what the entry says now: an edit that changes them makes the engine reverse and
    re-post. A DRAFT has posted nothing yet."""
    value = money(batch.total_value)
    if batch.is_deleted or value <= 0 or getattr(batch, 'status', 'POSTED') == 'DRAFT':
        return None
    return {
        'date': getattr(batch, 'entry_date', None) or _date(batch.created_at), 'branch': None, 'voucher_type_code': 'OB',
        'source_number': batch.batch_number, 'reference_type': 'OPENING_STOCK',
        'narration': f"Opening stock {batch.batch_number}: {batch.product_count} items, "
                     f"{batch.total_quantity} units"[:500],
        'metadata': {'qty': batch.total_quantity, 'items': batch.product_count, 'method': batch.method},
        'lines': [
            _line('INVENTORY', debit=value, memo=f"Opening stock {batch.batch_number}"),
            _line('OPENING_EQUITY', credit=value, memo='Opening stock introduced'),
        ],
    }


WHOLESALE_SALE_PREFIX = 'wholesale pos sale'
# sales.wholesale_delivery reasons (kept as literals: posting rules never import the sales app).
WHOLESALE_PENDING_DELIVERY_PREFIX = 'wholesale invoice - pending delivery'
WHOLESALE_DELIVERY_CANCELLED_PREFIX = 'wholesale delivery cancelled'


def build_branch_transfer_event(event, previous=None):
    """P1 Task 7. Goods in Transit works as the inter-branch clearing account: dispatch moves the
    value out of the sender's Inventory, receive (or a cancel's return) moves it into Inventory
    of the branch the goods arrive at. Company-wide it nets to zero once nothing is in transit."""
    value = money(event.value or 0)
    if event.is_deleted or value <= 0:
        return None
    number = event.reference_number or ''
    if event.kind == 'DISPATCH':
        lines = [_line('GOODS_IN_TRANSIT', debit=value, memo=f"Transfer {number} dispatched"),
                 _line('INVENTORY', credit=value, memo=f"Transfer {number} out")]
    else:
        lines = [_line('INVENTORY', debit=value, memo=f"Transfer {number} {'received' if event.kind == 'RECEIVE' else 'returned'}"),
                 _line('GOODS_IN_TRANSIT', credit=value, memo=f"Transfer {number} {event.kind.lower()}")]
    return {
        'date': _date(event.performed_at), 'branch': event.branch, 'voucher_type_code': 'IA',
        'source_number': number[:80], 'reference_type': 'BRANCH_TRANSFER',
        'narration': f"Branch transfer {number}: {event.get_kind_display()}"[:500],
        'metadata': {'transfer': str(event.transfer_id), 'kind': event.kind, 'valuation': 'DISPATCH_COST'},
        'lines': lines,
    }


def build_stock_adjustment(adj, previous=None):
    if adj.is_deleted or (adj.quantity or 0) <= 0:
        return None
    prior = (previous.metadata or {}).get('unit_cost') if previous else None
    unit_cost = Decimal(str(prior)) if prior is not None else money(getattr(adj.product, 'cost_price', 0))
    value = money(unit_cost * adj.quantity)
    if value <= 0:
        return None
    reason = (adj.reason or '').strip()
    meta = {'unit_cost': str(unit_cost), 'valuation': 'LAST_PURCHASE_COST'}
    name = getattr(adj.product, 'name', 'product')
    # The Wholesale POS takes sold stock out through a SUB adjustment — that is cost of goods
    # sold, not a loss — and a cancel / return / edit puts it back with an ADD "… reversal".
    is_sale = reason.lower().startswith(WHOLESALE_SALE_PREFIX)
    entry_date = adj.created_at
    # Wholesale Order Status (sales.wholesale_delivery): stock taken by a bill held until delivery
    # books nothing until that bill is DELIVERED — then it is COGS, dated the delivery day. A bill
    # cancelled as undelivered never posted, so putting its stock back books nothing either.
    low = reason.lower()
    if low.startswith(WHOLESALE_DELIVERY_CANCELLED_PREFIX):
        return None
    if low.startswith(WHOLESALE_PENDING_DELIVERY_PREFIX):
        from django.apps import apps as django_apps
        WholesaleInvoice = django_apps.get_model('sales', 'WholesaleInvoice')
        inv = (WholesaleInvoice.all_objects.filter(invoice_number=adj.reference)
               .only('delivery_status', 'delivered_on').first()) if adj.reference else None
        if inv is None or inv.delivery_status != 'DELIVERED':
            return None
        is_sale = True
        entry_date = inv.delivered_on or adj.created_at
    if adj.adjustment_type == 'ADD':
        lines = [_line('INVENTORY', debit=value, memo=f"{adj.quantity} × {name} added"),
                 _line('COGS' if is_sale else 'STOCK_GAIN', credit=value, memo=reason or 'Stock adjustment')]
    else:
        lines = [_line('COGS' if is_sale else 'STOCK_LOSS', debit=value, memo=reason or 'Stock adjustment'),
                 _line('INVENTORY', credit=value, memo=f"{adj.quantity} × {name} removed")]
    return {
        'date': _date(entry_date), 'branch': adj.branch, 'voucher_type_code': 'IA',
        'source_number': reason[:80], 'reference_type': 'STOCK_ADJUSTMENT',
        'narration': f"Stock adjustment ({adj.adjustment_type}) {adj.quantity} × {name}: {reason}"[:500],
        'metadata': meta, 'lines': lines,
    }
