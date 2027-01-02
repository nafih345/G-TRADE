"""One policy per document type: how to find it (through its own viewset, so tenant and branch
scoping are exactly the screen's), what state it is in, what depends on it, and how to remove it.

States
  DRAFT     never posted, holds nothing            -> delete
  UNPOSTED  saved but not on the books / in stock  -> delete (reservations released)
  POSTED    on the books or in stock               -> void / cancel / reverse (never a hard delete)
  VOIDED    already cancelled / voided             -> delete (clears it from the lists; history kept)

A dependency with blocking=True stops every action until it is dealt with in its own screen
(a return against the bill, a voucher that settled it, a lens order raised from it…). Non-blocking
dependencies are listed in the confirmation so the user sees what the action will also change.

Every removal is a soft delete (BaseUUIDModel keeps the row) except draft journals and saved
report configurations, which never carried business effects.
"""
from decimal import Decimal

from django.db.models import Q
from django.http import Http404
from django.utils.module_loading import import_string

DRAFT, UNPOSTED, POSTED, VOIDED = 'DRAFT', 'UNPOSTED', 'POSTED', 'VOIDED'
STATE_LABELS = {DRAFT: 'Draft', UNPOSTED: 'Unposted', POSTED: 'Posted', VOIDED: 'Voided / Cancelled'}
DELETE, VOID, REVERSE = 'delete', 'void', 'reverse'
ACTION_LABELS = {DELETE: 'Delete', VOID: 'Void / Cancel', REVERSE: 'Reverse'}


class PolicyError(Exception):
    """A refusal discovered while performing the action (rolls the whole action back)."""


def dep(kind, detail, blocking, hint=''):
    return {'kind': kind, 'detail': detail, 'blocking': bool(blocking), 'hint': hint}


def money(value):
    try:
        return f"{Decimal(str(value or 0)):.2f}"
    except Exception:  # pragma: no cover - defensive
        return '0.00'


def _err_text(exc):
    detail = getattr(exc, 'detail', None)
    if detail is None and getattr(exc, 'args', None):
        detail = exc.args[0]
    if isinstance(detail, dict):
        detail = detail.get('detail') or next(iter(detail.values()), '')
    if isinstance(detail, (list, tuple)):
        detail = detail[0] if detail else ''
    return str(detail or exc)


class Policy:
    key = ''
    aliases = ()
    label = ''
    module = ''
    api_path = ''          # the document's own endpoint: module / role access is checked against it
    viewset_path = ''
    party_label = 'Customer'

    # ---- lookup -------------------------------------------------------------------------------
    def viewset(self, request, pk=None):
        vs = import_string(self.viewset_path)()
        vs.request = request
        vs.format_kwarg = None
        vs.args = ()
        vs.kwargs = {'pk': str(pk)} if pk is not None else {}
        vs.action = 'destroy'
        vs.headers = {}
        return vs

    def queryset(self, request):
        return self.viewset(request).get_queryset()

    def get(self, request, pk):
        try:
            obj = self.queryset(request).filter(pk=pk).first()
        except (ValueError, TypeError, Exception) as exc:  # malformed id
            if isinstance(exc, Http404):
                raise
            obj = None
        if obj is None:
            raise Http404('Record not found.')
        return obj

    def lock(self, obj):
        """The same row, re-read under a row lock (None when it has been removed meanwhile)."""
        return type(obj)._default_manager.select_for_update().filter(pk=obj.pk).first()

    # ---- description --------------------------------------------------------------------------
    def label_for(self, obj):
        return self.label

    def describe(self, obj):
        return {'number': str(obj.pk), 'party': '', 'date': None, 'amount': None, 'status': ''}

    def state(self, obj):
        return UNPOSTED

    def actions(self, obj, state):
        return {DRAFT: [DELETE], UNPOSTED: [DELETE], POSTED: [VOID], VOIDED: [DELETE]}.get(state, [])

    def dependencies(self, obj, state, request=None):
        return []

    def effects(self, obj, state, action):
        if action == DELETE:
            return ['The record is removed from every list and report. Its details stay in the delete audit history.']
        return []

    # ---- action -------------------------------------------------------------------------------
    def perform(self, obj, action, ctx):
        if action == DELETE:
            obj.delete()
            return {'new_status': 'DELETED', 'removed': True}
        raise PolicyError(f'{ACTION_LABELS.get(action, action)} is not available for this document.')


# =============================================================================================
# Sales (retail): Invoice / Order / Quotation share one table
# =============================================================================================
class RetailDocumentPolicy(Policy):
    key = 'sales.document'
    aliases = ('sales.invoice', 'sales.order', 'sales.quotation')
    label = 'Sales Invoice'
    module = 'sales'
    api_path = '/api/sales/invoices/'
    viewset_path = 'apps.sales.views.InvoiceViewSet'
    LABELS = {'INVOICE': 'Sales Invoice', 'ORDER': 'Sales Order', 'QUOTATION': 'Quotation'}
    SERVICE_LABELS = {'INVOICE': 'Service Invoice', 'ORDER': 'Service Order', 'QUOTATION': 'Service Quotation'}

    @staticmethod
    def _doc_type(obj):
        return (obj.document_type or 'INVOICE').upper()

    def label_for(self, obj):
        dt = self._doc_type(obj)
        kinds = {str(k or '').upper() for k in obj.items.values_list('item_type', flat=True)}
        if kinds and kinds <= {'SERVICE', 'EYE_TEST_FEE'}:
            return self.SERVICE_LABELS.get(dt, 'Service Invoice')
        return self.LABELS.get(dt, 'Sales Invoice')

    def describe(self, obj):
        return {'number': obj.invoice_number or str(obj.pk), 'party': obj.customer_name or '',
                'date': obj.invoice_date, 'amount': money(obj.net_amount), 'status': obj.status or ''}

    @staticmethod
    def _live_receipts(obj):
        from apps.sales.models import Payment
        from apps.sales.views import VOID_RECEIPT_STATUSES
        return [p for p in Payment.objects.filter(invoice_id=obj.pk)
                if (p.status or '').upper() not in VOID_RECEIPT_STATUSES]

    @staticmethod
    def _is_voucher_receipt(p):
        return (p.notes or '').startswith('Receipt Voucher')

    def _commits_stock(self, obj):
        return self._doc_type(obj) == 'INVOICE' and (obj.status or '').upper() not in ('DRAFT', 'CANCELLED')

    def state(self, obj):
        status = (obj.status or '').upper()
        if status == 'CANCELLED':
            return VOIDED
        dt = self._doc_type(obj)
        if dt == 'INVOICE':
            return DRAFT if status == 'DRAFT' else POSTED
        if self._live_receipts(obj):
            return POSTED  # an order / quotation with money received is on the books
        return DRAFT if (dt == 'QUOTATION' or status == 'DRAFT') else UNPOSTED

    def dependencies(self, obj, state, request=None):
        from apps.purchasing.models import LensPurchaseOrderPiece
        from apps.sales.models import EyeExamination, SalesReturn
        deps = []
        if state == VOIDED:
            from apps.sales.models import InvoiceOrderReversal
            rev = InvoiceOrderReversal.objects.filter(invoice_id=obj.pk).first()
            if rev is not None:
                deps.append(dep('Converted Back to Order', rev.restored_order_number, True,
                                'This invoice was reversed into that order and is kept as its audit history.'))
            return deps
        for r in SalesReturn.objects.filter(original_invoice_id=obj.pk).exclude(status='CANCELLED')[:20]:
            deps.append(dep('Sales Return', f'{r.return_number} ({money(r.total_amount)})', True,
                            'Cancel this return first in Sales → Sales Return.'))
        from apps.financial.customer_credits import applied_advances
        for number, _day, amount in applied_advances(obj.pk)[:20]:
            deps.append(dep('Advance applied', f'{number} ({money(amount)})', True,
                            'Reverse that adjustment voucher in Accounts first.'))
        receipts = self._live_receipts(obj)
        for p in receipts:
            if self._is_voucher_receipt(p):
                deps.append(dep('Receipt Voucher', f'{p.receipt_no or p.pk} ({money(p.amount)})', True,
                                'This bill was settled by a receipt voucher. Reverse the voucher in Accounts first.'))
        others = [p for p in receipts if not self._is_voucher_receipt(p)]
        if others:
            total = sum((Decimal(str(p.amount or 0)) for p in others), Decimal('0'))
            deps.append(dep('Receipts', f'{len(others)} receipt(s) totalling {money(total)}', False,
                            'They are cancelled with this document and their journal entries reversed (refund).'))
        lpos = (LensPurchaseOrderPiece.objects.filter(sales_order_id=obj.pk)
                .exclude(item__order__status='CANCELLED')
                .values_list('item__order__po_number', 'item__order__status').distinct())
        for number, st in lpos[:20]:
            deps.append(dep('Lens Purchase Order', f'{number} ({str(st).replace("_", " ").title()})', True,
                            'Cancel the lens purchase order in Purchase → Lens Orders first.'))
        fees = list(EyeExamination.objects.filter(fee_invoice_id=obj.pk).values_list('test_no', flat=True))
        if fees:
            deps.append(dep('Eye test fee', ', '.join(f'Test {t}' for t in fees if t) or f'{len(fees)} fee(s)', False,
                            'The fee goes back to pending, ready for the next bill.'))
        return deps

    def effects(self, obj, state, action):
        from apps.sales.lens_units import stock_units_by_product
        out = []
        dt = self._doc_type(obj)
        if action == VOID:
            out.append(f'The {self.label_for(obj).lower()} is marked CANCELLED. The record and its number are kept.')
            if self._commits_stock(obj):
                units = stock_units_by_product(obj.items.all())
                if units:
                    out.append(f'{sum(units.values())} unit(s) of {len(units)} product(s) go back into stock.')
                out.append('The sales journal is reversed; the original entry and its reversal both stay in the books.')
        else:
            out.extend(super().effects(obj, state, action))
        if dt == 'ORDER' and state != VOIDED:
            out.append('Any frame stock reserved for this order is released.')
        return out

    def _cancel_receipts(self, obj):
        from apps.sales.views import _void_receipt
        for p in self._live_receipts(obj):
            if self._is_voucher_receipt(p):
                raise PolicyError(f'Receipt {p.receipt_no} came from a receipt voucher — reverse that voucher first.')
            _void_receipt(p)

    def _close_order(self, obj, ctx):
        from apps.sales import order_status
        if obj.order_status and obj.order_status not in order_status.TERMINAL:
            order_status.advance(obj, order_status.CANCELLED, note=ctx.reason or 'Deleted', actor=ctx.actor)

    def perform(self, obj, action, ctx):
        from apps.sales.eye_test_fees import sync_invoice_eye_test_fees
        if action == VOID:
            held = {}
            if self._commits_stock(obj):
                from apps.sales.lens_units import stock_units_by_product
                held = stock_units_by_product(obj.items.all())
            obj.status = 'CANCELLED'
            obj.save(update_fields=['status', 'updated_at'])
            if held:
                from apps.company.models import Branch
                from apps.inventory.stock_utils import adjust_branch_stock_many
                from apps.products.models import Product
                products = Product.all_objects.in_bulk(list(held))
                adjust_branch_stock_many(
                    {products[pk]: qty for pk, qty in held.items() if pk in products and qty},
                    obj.branch or Branch.get_default(), append=True,
                    ledger={'transaction_type': 'IN', 'reference_id': obj.pk,
                            'notes': f'Invoice {obj.invoice_number} voided - stock returned',
                            'reference_number': obj.invoice_number})
            self._cancel_receipts(obj)
            sync_invoice_eye_test_fees(obj, released=True)
            self._close_order(obj, ctx)
            return {'new_status': 'CANCELLED', 'removed': False}
        if action == DELETE:
            self._cancel_receipts(obj)
            sync_invoice_eye_test_fees(obj, released=True)
            self._close_order(obj, ctx)
            obj.delete()
            return {'new_status': 'DELETED', 'removed': True}
        return super().perform(obj, action, ctx)


class SalesReceiptPolicy(Policy):
    key = 'sales.payment'
    label = 'Payment Receipt'
    module = 'sales'
    api_path = '/api/sales/payments/'
    viewset_path = 'apps.sales.views.PaymentViewSet'

    def describe(self, obj):
        return {'number': obj.receipt_no or str(obj.pk), 'party': obj.customer_name or '', 'date': obj.payment_date,
                'amount': money(obj.amount), 'status': obj.status or ''}

    def state(self, obj):
        from apps.sales.views import VOID_RECEIPT_STATUSES
        return VOIDED if (obj.status or '').upper() in VOID_RECEIPT_STATUSES else POSTED

    def actions(self, obj, state):
        return [VOID] if state == POSTED else [DELETE]

    def dependencies(self, obj, state, request=None):
        from apps.sales.views import BILLING_SOURCE
        deps = []
        if obj.source == BILLING_SOURCE:
            number = obj.invoice.invoice_number if obj.invoice_id and obj.invoice else 'its bill'
            deps.append(dep('Billing payment', f'Taken at billing on {number}', True,
                            'Change the payment on the bill itself (edit it in New Sale) instead.'))
        if (obj.notes or '').startswith('Receipt Voucher'):
            deps.append(dep('Receipt Voucher', obj.notes.split(' · ')[0], True,
                            'Reverse the receipt voucher in Accounts instead.'))
        from apps.financial.supplier_credits import credit_usage_of
        for number, amount in credit_usage_of('receipt', obj.pk)[:20]:
            deps.append(dep('Advance applied', f'{number} ({money(amount)})', True,
                            'This money is already applied to a bill. Reverse that adjustment voucher first.'))
        return deps

    def effects(self, obj, state, action):
        if action == VOID:
            return ['The receipt is cancelled and its journal entry reversed; the bill’s Total Paid goes down.']
        return super().effects(obj, state, action)

    def perform(self, obj, action, ctx):
        if action in (VOID, DELETE):
            from apps.sales.views import _later_receipt_share, _shift_invoice_paid, _void_receipt
            invoice_id, amount = _later_receipt_share(obj)
            _void_receipt(obj)
            _shift_invoice_paid(invoice_id, -amount)
            return {'new_status': 'CANCELLED', 'removed': True}
        return super().perform(obj, action, ctx)


# =============================================================================================
# Wholesale Distribution
# =============================================================================================
class WholesaleInvoicePolicy(Policy):
    key = 'wholesale.invoice'
    label = 'Wholesale Invoice'
    module = 'wholesale'
    api_path = '/api/sales/wholesale/invoices/'
    viewset_path = 'apps.sales.views.WholesaleInvoiceViewSet'
    party_label = 'Dealer'

    def describe(self, obj):
        return {'number': obj.invoice_number, 'party': getattr(obj.dealer, 'business_name', '') or '',
                'date': obj.invoice_date, 'amount': money(obj.grand_total), 'status': obj.status or ''}

    def state(self, obj):
        status = (obj.status or '').strip().lower()
        if status == 'draft':
            return DRAFT
        if status in ('cancelled', 'canceled', 'void') or obj.delivery_status == 'UNDELIVERED':
            return VOIDED
        return POSTED

    def dependencies(self, obj, state, request=None):
        from apps.sales.models import WholesalePaymentCollection, WholesaleReturn
        deps = []
        if state == VOIDED:
            return deps
        for r in WholesaleReturn.objects.filter(invoice_number=obj.invoice_number)[:20]:
            deps.append(dep('Wholesale Return', f'{r.return_number} ({money(r.return_amount)})', True,
                            'Void the wholesale return first.'))
        for c in WholesalePaymentCollection.objects.filter(invoice_number=obj.invoice_number)[:20]:
            deps.append(dep('Payment Collection', f'{c.receipt_number} ({money(c.amount_paid)})', True,
                            'Remove or reallocate the dealer collection first.'))
        from apps.financial.dealer_credits import invoice_adjustments
        for number, _day, amount in invoice_adjustments(obj.pk)[:20]:
            deps.append(dep('Advance applied', f'{number} ({money(amount)})', True,
                            'Reverse that adjustment voucher first.'))
        order = (obj.details or {}).get('linkedOrder')
        if isinstance(order, dict) and order.get('number'):
            deps.append(dep('Wholesale Order', str(order.get('number')), False,
                            'The order re-opens as Confirmed and reserves its stock again.'))
        return deps

    def effects(self, obj, state, action):
        if action == VOID:
            return ['The invoice is marked Cancelled. The record and its number are kept.',
                    'Every unit it took out of stock goes back to the branch it came from.',
                    'Its sales journal is reversed; the original entry and its reversal stay in the books.']
        return super().effects(obj, state, action)

    def perform(self, obj, action, ctx):
        from apps.sales.wholesale_orders import _invoice_bills
        vs = self.viewset(ctx.request, obj.pk)
        if action == VOID:
            was = _invoice_bills(obj)
            obj.status = 'Cancelled'
            obj.save(update_fields=['status', 'updated_at'])
            vs._sync_stock(obj, was_billing=was)
            return {'new_status': 'Cancelled', 'removed': False}
        if action == DELETE:
            if obj.delivery_status == 'UNDELIVERED':
                obj.delete()       # voided as undelivered: its stock is already back
            else:
                vs.perform_destroy(obj)
            return {'new_status': 'DELETED', 'removed': True}
        return super().perform(obj, action, ctx)


class WholesaleOrderPolicy(Policy):
    key = 'wholesale.order'
    label = 'Wholesale Order'
    module = 'wholesale'
    api_path = '/api/sales/wholesale/orders/'
    viewset_path = 'apps.sales.views.WholesaleOrderViewSet'
    party_label = 'Dealer'

    def describe(self, obj):
        return {'number': obj.order_number, 'party': getattr(obj.dealer, 'business_name', '') or '',
                'date': obj.order_date, 'amount': money(getattr(obj, 'grand_total', None) or getattr(obj, 'total_amount', 0)),
                'status': obj.status or ''}

    def state(self, obj):
        status = (obj.status or '').upper()
        if status in ('CANCELLED', 'UNDELIVERED'):
            return VOIDED
        if status == 'BILLED':
            return POSTED
        if status == 'CONFIRMED':
            return UNPOSTED
        return DRAFT

    def actions(self, obj, state):
        return [] if state == POSTED else [DELETE]

    def dependencies(self, obj, state, request=None):
        deps = []
        if state == POSTED:
            billed = obj.invoice.invoice_number if obj.invoice_id and obj.invoice else 'an invoice'
            deps.append(dep('Wholesale Invoice', billed, True,
                            'This order is billed. Void that wholesale invoice first; the order then re-opens.'))
        n = obj.challans.count()
        if n:
            deps.append(dep('Delivery Challans', f'{n} challan(s)', False, 'Kept for the delivery record.'))
        return deps

    def effects(self, obj, state, action):
        out = super().effects(obj, state, action)
        if state == UNPOSTED:
            out.append('The stock this order reserved is released.')
        return out

    def perform(self, obj, action, ctx):
        if action == DELETE:
            if (obj.status or '').upper() == 'UNDELIVERED':
                obj.delete()
            else:
                self.viewset(ctx.request, obj.pk).perform_destroy(obj)
            return {'new_status': 'DELETED', 'removed': True}
        return super().perform(obj, action, ctx)


class WholesaleQuotationPolicy(Policy):
    key = 'wholesale.quotation'
    label = 'Wholesale Quotation'
    module = 'wholesale'
    api_path = '/api/sales/wholesale/quotations/'
    viewset_path = 'apps.sales.views.WholesaleQuotationViewSet'
    party_label = 'Dealer'

    def describe(self, obj):
        return {'number': obj.quotation_number, 'party': getattr(obj.dealer, 'business_name', '') or '',
                'date': obj.date, 'amount': money(getattr(obj, 'grand_total', None) or getattr(obj, 'total_amount', 0)),
                'status': obj.status or ''}

    def state(self, obj):
        status = (obj.status or '').upper()
        if status == 'CANCELLED':
            return VOIDED
        if status.startswith('CONVERTED'):
            return UNPOSTED
        return DRAFT

    def dependencies(self, obj, state, request=None):
        if (obj.status or '').upper().startswith('CONVERTED'):
            return [dep('Converted', obj.status.replace('_', ' ').title(), False,
                        'The order / sale made from it keeps its own copy and is not affected.')]
        return []


class WholesaleReturnPolicy(Policy):
    key = 'wholesale.return'
    label = 'Wholesale Return'
    module = 'wholesale'
    api_path = '/api/sales/wholesale/returns/'
    viewset_path = 'apps.sales.views.WholesaleReturnViewSet'
    party_label = 'Dealer'

    def describe(self, obj):
        return {'number': obj.return_number, 'party': getattr(obj.dealer, 'business_name', '') or '',
                'date': obj.return_date, 'amount': money(obj.return_amount), 'status': obj.action_taken or ''}

    def state(self, obj):
        return POSTED

    def dependencies(self, obj, state, request=None):
        from apps.financial.supplier_credits import credit_usage_of
        return [dep('Credit applied', f'{number} ({money(amount)})', True, 'Reverse that adjustment voucher first.')
                for number, amount in credit_usage_of('credit_note', obj.pk)[:20]]

    def effects(self, obj, state, action):
        return ['The return is voided and its credit note journal reversed (the reversal stays in the books).',
                'Stock is not changed by this action — adjust it in Stock Overview if the goods did come back.']

    def perform(self, obj, action, ctx):
        if action == VOID:
            from apps.sales.views import keeping_applied_advances
            with keeping_applied_advances(obj, obj.return_number, 'Voiding'):
                obj.delete()   # soft delete: the posting rule reverses the credit note of a deleted return
            return {'new_status': 'VOIDED', 'removed': True}
        return super().perform(obj, action, ctx)


# =============================================================================================
# Sales / Purchase returns (apps.inventory.returns): cancel = stock and books put back
# =============================================================================================
class _ReturnPolicy(Policy):
    module = ''

    def kind(self):
        raise NotImplementedError

    def state(self, obj):
        return VOIDED if obj.status == 'CANCELLED' else POSTED

    def effects(self, obj, state, action):
        if action == VOID:
            return ['The return is cancelled: its stock movement is undone and its credit / debit note reversed.',
                    'The record and its number are kept with the cancellation reason.']
        return super().effects(obj, state, action)

    def perform(self, obj, action, ctx):
        if action == VOID:
            from apps.inventory.returns import cancel_return
            cancel_return(self.kind(), obj.pk, reason=ctx.reason or 'Cancelled', request=ctx.request)
            return {'new_status': 'CANCELLED', 'removed': False}
        return super().perform(obj, action, ctx)


class SalesReturnPolicy(_ReturnPolicy):
    key = 'sales.return'
    label = 'Sales Return'
    module = 'sales'
    api_path = '/api/sales/returns/'
    viewset_path = 'apps.inventory.returns.SalesReturnViewSet'

    def kind(self):
        from apps.inventory.returns import SalesKind
        return SalesKind

    def dependencies(self, obj, state, request=None):
        from apps.financial.supplier_credits import credit_usage_of
        return [dep('Credit applied', f'{number} ({money(amount)})', True, 'Reverse that adjustment voucher first.')
                for number, amount in credit_usage_of('sales_return', obj.pk)[:20]]

    def describe(self, obj):
        return {'number': obj.return_number, 'party': obj.customer_name or '', 'date': obj.return_date,
                'amount': money(obj.total_amount), 'status': obj.status}


class PurchaseReturnPolicy(_ReturnPolicy):
    key = 'purchase.return'
    label = 'Purchase Return'
    module = 'purchase'
    api_path = '/api/purchase/returns/'
    viewset_path = 'apps.inventory.returns.PurchaseReturnViewSet'
    party_label = 'Supplier'

    def kind(self):
        from apps.inventory.returns import PurchaseKind
        return PurchaseKind

    def describe(self, obj):
        return {'number': obj.return_number, 'party': getattr(obj.supplier, 'name', '') or '',
                'date': obj.return_date, 'amount': money(obj.total_amount), 'status': obj.status}


# =============================================================================================
# Purchase
# =============================================================================================
class PurchaseOrderPolicy(Policy):
    key = 'purchase.order'
    label = 'Purchase Order'
    module = 'purchase'
    api_path = '/api/purchase/orders/'
    viewset_path = 'apps.purchasing.views.PurchaseOrderViewSet'
    party_label = 'Supplier'

    def describe(self, obj):
        return {'number': obj.order_number, 'party': getattr(obj.supplier, 'name', '') or '',
                'date': obj.order_date, 'amount': money(obj.net_amount), 'status': obj.status}

    def state(self, obj):
        return {'DRAFT': DRAFT, 'SENT': UNPOSTED, 'RECEIVED': POSTED, 'CANCELLED': VOIDED}.get(obj.status, UNPOSTED)

    def actions(self, obj, state):
        return [] if state == POSTED else [DELETE]

    def dependencies(self, obj, state, request=None):
        from apps.purchasing.models import PurchaseInvoice
        deps = []
        if state == POSTED:
            deps.append(dep('Goods received', 'The ordered goods are in stock', True,
                            'Send unwanted goods back with a Purchase Return instead.'))
        for pi in (PurchaseInvoice.objects.filter(purchase_order_ref=obj.order_number)
                   .exclude(status='CANCELLED')[:20]):
            deps.append(dep('Purchase Entry', pi.invoice_number, True,
                            'A purchase entry was made from this order. Void that entry first.'))
        return deps


class PurchaseEntryPolicy(Policy):
    key = 'purchase.invoice'
    aliases = ('purchase.entry',)
    label = 'Purchase Entry'
    module = 'purchase'
    api_path = '/api/purchase/invoices/'
    viewset_path = 'apps.purchasing.views.PurchaseInvoiceViewSet'
    party_label = 'Supplier'

    def describe(self, obj):
        number = obj.invoice_number
        if obj.supplier_invoice_number:
            number = f'{number} (Supplier bill {obj.supplier_invoice_number})'
        return {'number': number, 'party': getattr(obj.supplier, 'name', '') or '', 'date': obj.purchase_date,
                'amount': money(obj.grand_total), 'status': obj.status}

    def state(self, obj):
        return {'DRAFT': DRAFT, 'CANCELLED': VOIDED}.get(obj.status, POSTED)

    def _shortfalls(self, obj, request):
        """[(product name, on hand, to remove)] the void would take below zero."""
        from apps.company.models import BranchStock
        from apps.products.models import Product
        received = self.viewset(request, obj.pk)._received_stock(obj)
        out = []
        products = Product.all_objects.in_bulk([pid for (_b, pid) in received])
        for (branch_id, pid), units in received.items():
            if units <= 0 or pid not in products:
                continue
            if branch_id:
                have = BranchStock.objects.filter(product_id=pid, branch_id=branch_id).values_list('quantity', flat=True).first()
                have = int(have if have is not None else products[pid].stock or 0)
            else:
                have = int(products[pid].stock or 0)
            if have < units:
                out.append((products[pid].name, have, units))
        return out

    def dependencies(self, obj, state, request=None):
        from apps.financial.settlements import supplier_settled_by_vouchers
        from apps.purchasing.models import LensPurchaseOrder, PurchaseReturn
        deps = []
        if state == VOIDED:
            return deps
        for r in PurchaseReturn.objects.filter(original_bill_id=obj.pk).exclude(status='CANCELLED')[:20]:
            deps.append(dep('Purchase Return', f'{r.return_number} ({money(r.total_amount)})', True,
                            'Cancel this purchase return first.'))
        settled = supplier_settled_by_vouchers([str(obj.pk)]).get(str(obj.pk))
        if settled:
            deps.append(dep('Payment Voucher', f'{money(settled)} paid against this bill', True,
                            'Reverse the payment voucher(s) that settled this bill in Accounts first.'))
        for po in LensPurchaseOrder.objects.filter(purchase_invoice_id=obj.pk).exclude(status='CANCELLED')[:20]:
            deps.append(dep('Lens Purchase Order', po.po_number, True,
                            'Lenses for customer orders were received through this entry.'))
        if state == POSTED and request is not None:
            from apps.inventory.stock_utils import negative_stock_blocked
            short = self._shortfalls(obj, request)
            if short:
                text = '; '.join(f'{n}: {have} on hand, {units} to remove' for n, have, units in short[:5])
                deps.append(dep('Stock already used', text, negative_stock_blocked(),
                                'Some received goods were sold or moved. Negative stock is switched off, so the '
                                'entry cannot be voided until stock is available.' if negative_stock_blocked()
                                else 'Stock will go below zero for these products.'))
        return deps


    def effects(self, obj, state, action):
        if action == VOID:
            return ['The entry is marked CANCELLED. The record and its number are kept.',
                    'Every unit it received is taken back out of stock (a correcting movement; the original '
                    'receipt stays in the stock history).',
                    'The purchase journal is reversed and the supplier’s outstanding is reduced.']
        return super().effects(obj, state, action)

    def perform(self, obj, action, ctx):
        if action == VOID:
            from apps.purchasing.views import _move_supplier_balances, _payable_claim
            vs = self.viewset(ctx.request, obj.pk)
            before = vs._received_stock(obj)
            owed_before = _payable_claim(obj)
            obj.status = 'CANCELLED'
            obj.save(update_fields=['status', 'updated_at'])
            vs._sync_stock(obj, before=before)
            _move_supplier_balances(owed_before, _payable_claim(obj))
            return {'new_status': 'CANCELLED', 'removed': False}
        return super().perform(obj, action, ctx)


class LensPurchaseOrderPolicy(Policy):
    key = 'purchase.lens_order'
    label = 'Lens Purchase Order'
    module = 'purchase'
    api_path = '/api/purchase/lens-orders/'
    viewset_path = 'apps.purchasing.lens_orders.LensPurchaseOrderViewSet'
    party_label = 'Supplier'

    def describe(self, obj):
        return {'number': obj.po_number, 'party': getattr(obj.supplier, 'name', '') or '', 'date': obj.order_date,
                'amount': None, 'status': obj.get_status_display()}

    def state(self, obj):
        return {'DRAFT': DRAFT, 'PENDING': UNPOSTED, 'ORDERED': UNPOSTED, 'CANCELLED': VOIDED}.get(obj.status, POSTED)

    def actions(self, obj, state):
        return {DRAFT: [DELETE], UNPOSTED: [VOID], VOIDED: [DELETE]}.get(state, [])

    def dependencies(self, obj, state, request=None):
        from apps.purchasing.models import LensPurchaseOrderPiece
        deps = []
        if state == POSTED or LensPurchaseOrderPiece.objects.filter(item__order=obj, receiving_status='RECEIVED').exists():
            deps.append(dep('Lenses received', obj.get_status_display(), True,
                            'Received lenses are in stock — this order can no longer be cancelled.'))
        inv = obj.purchase_invoice
        if inv is not None and not inv.is_deleted and inv.status != 'CANCELLED':
            deps.append(dep('Purchase Entry', inv.invoice_number, True, 'This order is billed on that purchase entry.'))
        return deps

    def effects(self, obj, state, action):
        if action == VOID:
            return ['The lens order is cancelled with every line; its history keeps the cancellation.',
                    'The customer orders it was raised for return to the lens queue.']
        return super().effects(obj, state, action)

    def perform(self, obj, action, ctx):
        if action == VOID:
            from apps.purchasing.lens_orders import _log
            from apps.purchasing.models import LensPurchaseOrderItem
            previous = obj.get_status_display()
            obj.status = 'CANCELLED'
            LensPurchaseOrderItem.objects.filter(order=obj).update(status='CANCELLED')
            _log(obj, 'CANCELLED', f'From {previous}' + (f': {ctx.reason}' if ctx.reason else ''))
            obj.save()
            return {'new_status': 'CANCELLED', 'removed': False}
        return super().perform(obj, action, ctx)


class SupplierPolicy(Policy):
    key = 'purchase.supplier'
    label = 'Supplier'
    module = 'purchase'
    api_path = '/api/purchase/suppliers/'
    viewset_path = 'apps.purchasing.views.SupplierViewSet'
    party_label = 'Supplier'

    def describe(self, obj):
        return {'number': obj.supplier_code or obj.name, 'party': obj.name, 'date': None,
                'amount': money(obj.outstanding_balance), 'status': ''}

    def dependencies(self, obj, state, request=None):
        from apps.purchasing.models import LensPurchaseOrder, PurchaseInvoice, PurchaseOrder, PurchaseReturn
        deps = []
        for model, kind in ((PurchaseInvoice, 'Purchase Entries'), (PurchaseOrder, 'Purchase Orders'),
                            (LensPurchaseOrder, 'Lens Purchase Orders'), (PurchaseReturn, 'Purchase Returns')):
            n = model.objects.filter(supplier=obj).count()
            if n:
                deps.append(dep(kind, f'{n} on record', True,
                                'A supplier with transactions keeps its history — mark it inactive instead.'))
        from apps.financial.party_openings import live_journals
        opening = live_journals('supplier', [obj.pk]).first()
        if opening:
            deps.append(dep('Opening balance', opening.entry_number, True,
                            'Remove the opening balance first, or mark the supplier inactive instead.'))
        return deps


# =============================================================================================
# Inventory
# =============================================================================================
class StockAdjustmentPolicy(Policy):
    key = 'inventory.adjustment'
    label = 'Stock Adjustment'
    module = 'inventory'
    api_path = '/api/inventory/adjustments/'
    viewset_path = 'apps.inventory.views.StockAdjustmentViewSet'
    party_label = 'Product'

    def describe(self, obj):
        sign = '+' if obj.adjustment_type == 'ADD' else '-'
        return {'number': obj.adjustment_number or str(obj.pk)[:8].upper(), 'party': getattr(obj.product, 'name', ''),
                'date': obj.created_at.date() if obj.created_at else None, 'amount': None,
                'status': f'{sign}{obj.quantity}'}

    def state(self, obj):
        return POSTED

    def actions(self, obj, state):
        return [REVERSE]

    def dependencies(self, obj, state, request=None):
        from apps.inventory.stock_utils import negative_stock_blocked
        from apps.sales.wholesale_stock import guard_legacy_pos_adjustment
        deps = []
        refused = guard_legacy_pos_adjustment(obj.reason)
        if refused:
            deps.append(dep('Wholesale stock', 'Made by the Wholesale POS', True, refused))
        if obj.adjustment_type == 'ADD' and negative_stock_blocked():
            have = int(getattr(obj.product, 'stock', 0) or 0)
            if have < obj.quantity:
                deps.append(dep('Stock already used', f'{have} on hand, {obj.quantity} to remove', True,
                                'The added units were sold or moved; negative stock is switched off.'))
        return deps

    def effects(self, obj, state, action):
        verb = 'removed from' if obj.adjustment_type == 'ADD' else 'added back to'
        return [f'{obj.quantity} unit(s) of {getattr(obj.product, "name", "the product")} are {verb} stock '
                f'with a reversing movement (both stay in the stock history).',
                'The adjustment’s journal (if any) is reversed and it leaves the adjustment lists.']

    def perform(self, obj, action, ctx):
        if action == REVERSE:
            from apps.company.models import Branch
            from apps.inventory.stock_utils import adjust_branch_stock
            add = obj.adjustment_type == 'ADD'
            adjust_branch_stock(
                obj.product, obj.branch or Branch.get_default(), -obj.quantity if add else obj.quantity,
                enforce_stock=True, append=True,
                ledger={'warehouse': obj.warehouse, 'transaction_type': 'ADJ_SUB' if add else 'ADJ_ADD',
                        'reference_id': obj.pk,
                        'notes': f'Reversal of adjustment {obj.adjustment_number or ""}: {ctx.reason}'.strip()})
            obj.delete()
            return {'new_status': 'REVERSED', 'removed': True}
        return super().perform(obj, action, ctx)


class OpeningStockPolicy(Policy):
    key = 'inventory.opening_stock'
    label = 'Opening Stock'
    module = 'inventory'
    api_path = '/api/inventory/opening-stock/'
    viewset_path = 'apps.inventory.opening_stock.OpeningStockViewSet'
    party_label = 'File'

    def describe(self, obj):
        return {'number': obj.batch_number or 'Draft', 'party': obj.file_name or '', 'date': obj.entry_date,
                'amount': None, 'status': f'{obj.product_count} items, {obj.total_quantity} units'}

    def state(self, obj):
        return DRAFT if obj.status == 'DRAFT' else POSTED

    def actions(self, obj, state):
        return [DELETE] if state == DRAFT else [REVERSE]

    def dependencies(self, obj, state, request=None):
        from apps.inventory.opening_stock import delete_blockers
        if state == DRAFT:
            return []
        found = delete_blockers(obj)
        deps = [dep('Opening stock', text, True) for text in found[:10]]
        if len(found) > 10:
            deps.append(dep('Opening stock', f'and {len(found) - 10} more item(s)', True))
        return deps

    def effects(self, obj, state, action):
        if state == DRAFT:
            return ['The draft is discarded. Nothing was posted from it.']
        return [f'{obj.total_quantity} unit(s) of {obj.product_count} item(s) leave stock with reversing movements '
                f'(the original movements stay in the stock history).',
                'The entry’s journal is reversed.',
                'Products this entry created are archived, unless they were also bought, sold or moved. Importing the '
                'same items again brings them back.']

    def perform(self, obj, action, ctx):
        from apps.inventory.opening_stock import delete_opening_stock
        if action == REVERSE:
            user = ctx.user if getattr(ctx.user, 'is_authenticated', False) else None
            result = delete_opening_stock(obj, actor=(ctx.actor or '')[:150], user=user, reason=ctx.reason)
            return {'new_status': 'REVERSED', 'removed': True, **result}
        obj.is_deleted = True
        obj.save(update_fields=['is_deleted', 'updated_at'])
        return {'new_status': 'DELETED', 'removed': True}


class WarehouseTransferPolicy(Policy):
    key = 'inventory.transfer'
    label = 'Stock Transfer'
    module = 'inventory'
    api_path = '/api/inventory/transfers/'
    viewset_path = 'apps.inventory.views.WarehouseTransferViewSet'
    party_label = 'Product'

    def describe(self, obj):
        return {'number': str(obj.pk)[:8].upper(), 'party': getattr(obj.product, 'name', ''),
                'date': obj.created_at.date() if obj.created_at else None, 'amount': None,
                'status': f'{obj.status} · {obj.quantity}'}

    def state(self, obj):
        return DRAFT if obj.status == 'PENDING' else POSTED

    def actions(self, obj, state):
        return [DELETE] if state == DRAFT else []

    def dependencies(self, obj, state, request=None):
        if state == POSTED:
            return [dep('Stock moved', 'Completed transfer', True,
                        'Its stock has moved. Make a transfer back instead.')]
        return []

    def perform(self, obj, action, ctx):
        self.viewset(ctx.request, obj.pk)._require_origin(obj.from_warehouse)
        return super().perform(obj, action, ctx)


# =============================================================================================
# Accounts / Finance
# =============================================================================================
class JournalPolicy(Policy):
    key = 'financial.journal'
    aliases = ('accounts.voucher',)
    label = 'Journal Voucher'
    module = 'accounts'
    api_path = '/api/financial/journals/'
    viewset_path = 'apps.financial.views.JournalEntryViewSet'
    party_label = 'Narration'
    VOUCHER_LABELS = {'PV': 'Payment Voucher', 'RV': 'Receipt Voucher', 'JV': 'Journal Voucher',
                      'CV': 'Contra Voucher', 'AV': 'Adjustment Voucher', 'OB': 'Opening Entry'}

    def label_for(self, obj):
        code = (getattr(obj.voucher_type, 'code', '') or '').upper()
        return self.VOUCHER_LABELS.get(code, 'Journal Entry')

    def describe(self, obj):
        meta = obj.metadata or {}
        party = meta.get('party_name') or (obj.narration or '')[:80]
        return {'number': obj.entry_number, 'party': party, 'date': obj.date,
                'amount': money(obj.total_amount), 'status': obj.status}

    def state(self, obj):
        if obj.status in ('DRAFT', 'PENDING_APPROVAL'):
            return DRAFT
        if obj.status == 'POSTED' and not obj.is_reversal:
            return POSTED
        return VOIDED

    def actions(self, obj, state):
        return {DRAFT: [DELETE], POSTED: [REVERSE]}.get(state, [])

    def dependencies(self, obj, state, request=None):
        deps = []
        if state == VOIDED:
            deps.append(dep('Audit history', 'Reversed or reversal entry', True,
                            'Reversed vouchers stay on the books for audit; there is nothing more to undo.'))
        elif state == POSTED:
            from apps.financial.party_openings import refuse_direct_reversal
            if obj.source_event == 'opening_entry':
                deps.append(dep('Opening Entry', obj.source_number, True,
                                'Reverse it from Accounts → Opening Entries so its stock and balances go too.'))
            elif refuse_direct_reversal(obj):
                deps.append(dep('Opening balance', obj.source_number, True, refuse_direct_reversal(obj)))
            elif obj.source_module not in ('financial', ''):
                deps.append(dep('Posted automatically', f'{obj.source_key} {obj.source_number}'.strip(), True,
                                'Void or correct the source document instead; its journal follows.'))
        return deps

    def effects(self, obj, state, action):
        if action == REVERSE:
            return ['A reversing entry with the lines swapped is posted today; both stay in the books.',
                    'Bill settlements and cheques made by this voucher are released.']
        if action == DELETE:
            return ['The draft is removed; it was never on the books.']
        return []

    def perform(self, obj, action, ctx):
        from apps.financial import cheques, settlements
        from apps.financial.services import AccountingError, audit, reverse_entry
        try:
            if action == DELETE:
                number = obj.entry_number
                obj.delete()
                audit('DRAFT_DELETED', 'journal', '', f'Draft {number} deleted', user=ctx.user)
                return {'new_status': 'DELETED', 'removed': True}
            if action == REVERSE:
                reversal = reverse_entry(obj, user=ctx.user, reason=ctx.reason)
                settlements.on_voucher_reversed(obj)
                cheques.on_voucher_reversed(obj)
                audit('JOURNAL_REVERSED', 'journal', obj.pk,
                      f'{obj.entry_number} reversed by {reversal.entry_number}: {ctx.reason}', user=ctx.user)
                return {'new_status': 'REVERSED', 'removed': False, 'reversal_entry_number': reversal.entry_number}
        except AccountingError as exc:
            raise PolicyError(str(exc))
        return super().perform(obj, action, ctx)


# =============================================================================================
# Optical services / Reports
# =============================================================================================
class AppointmentPolicy(Policy):
    key = 'optical.appointment'
    label = 'Appointment'
    module = 'optical'
    api_path = '/api/sales/appointments/'
    viewset_path = 'apps.sales.views.AppointmentViewSet'

    def describe(self, obj):
        return {'number': obj.appointment_code or obj.token or str(obj.pk)[:8].upper(), 'party': obj.patient_name,
                'date': obj.appointment_date, 'amount': None, 'status': obj.status}


class SavedReportPolicy(Policy):
    key = 'reports.saved_report'
    label = 'Saved Report'
    module = 'reports'
    api_path = ''
    party_label = 'Owner'

    def queryset(self, request):
        from .models import SavedReport
        return SavedReport.objects.filter(Q(owner_id=request.user.pk) | Q(is_shared=True))

    def lock(self, obj):
        return type(obj).objects.select_for_update().filter(pk=obj.pk).first()

    def describe(self, obj):
        return {'number': obj.name, 'party': obj.owner_name, 'date': obj.created_at.date() if obj.created_at else None,
                'amount': None, 'status': obj.report_key.replace('_', ' ').title()}

    def state(self, obj):
        return DRAFT

    def dependencies(self, obj, state, request=None):
        from apps.authentication.user_admin import USER_ADMIN_ROLES
        from .permissions import user_role
        user = getattr(request, "user", None)
        if user is not None and obj.owner_id != user.pk and user_role(user) not in USER_ADMIN_ROLES:
            return [dep('Owner', obj.owner_name or 'another user', True,
                        'Only the person who saved it or an administrator can delete a shared report.')]
        return []


    def effects(self, obj, state, action):
        return ['Only the saved filters are removed. The sales / purchase records this report shows are not '
                'touched — delete those from their own screens.']

    def perform(self, obj, action, ctx):
        if action == DELETE:
            obj.delete()   # configuration only: a real delete
            return {'new_status': 'DELETED', 'removed': True}
        return super().perform(obj, action, ctx)


POLICIES = [
    RetailDocumentPolicy(), SalesReceiptPolicy(), SalesReturnPolicy(),
    WholesaleInvoicePolicy(), WholesaleOrderPolicy(), WholesaleQuotationPolicy(), WholesaleReturnPolicy(),
    PurchaseOrderPolicy(), PurchaseEntryPolicy(), LensPurchaseOrderPolicy(), PurchaseReturnPolicy(), SupplierPolicy(),
    StockAdjustmentPolicy(), OpeningStockPolicy(), WarehouseTransferPolicy(),
    JournalPolicy(),
    AppointmentPolicy(), SavedReportPolicy(),
]
REGISTRY = {}
for _p in POLICIES:
    REGISTRY[_p.key] = _p
    for _alias in _p.aliases:
        REGISTRY[_alias] = _p


def catalog():
    return [{'key': p.key, 'label': p.label, 'module': p.module, 'party_label': p.party_label} for p in POLICIES]
