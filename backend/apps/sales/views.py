import re
import secrets
import time
import uuid
from contextlib import contextmanager
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP

from django.db import IntegrityError, transaction
from django.db.models import DecimalField as ModelDecimalField, Prefetch, Q, Sum, prefetch_related_objects
from django.utils import timezone
from django.utils.dateparse import parse_date, parse_datetime
from apps.authentication.edit_permissions import EditApprovalMixin
from apps.common.pagination import PageSizePagination
from rest_framework import viewsets, permissions, serializers
from rest_framework.decorators import action
from rest_framework.pagination import PageNumberPagination
from rest_framework.response import Response
from rest_framework.serializers import ModelSerializer, SerializerMethodField
from .models import (
    Customer, Invoice, InvoiceItem, InvoiceOrderReversal, Payment, EyeExamination, Appointment, Service,
    Dealer, WholesalePriceList, WholesaleQuotation, WholesaleOrder,
    WholesaleDeliveryChallan, WholesaleInvoice, WholesalePaymentCollection, WholesaleReturn,
    derive_payment_status, settle_payment_status, is_real_customer_name,
)
from .lens_units import (
    PAIR, SELLING_UNITS, clean_lens_line, incomplete_lens_lines, stock_units_by_product,
)
from .patient_utils import (
    reserve_patient_codes, peek_next_patient_code, peek_next_test_no, is_auto_patient_code,
    reserve_unused_test_numbers, sync_test_no_sequence,
    find_duplicate_customer, find_duplicate_exam,
)
from .eye_test_fees import derive_fee_fields, fee_exam_ids, sync_invoice_eye_test_fees
from .eye_test_types import apply_exam_test_types
from .sales_report import build_sales_report, report_queryset
from .invoice_prescription import resolve_prescriptions
from . import order_status as order_lifecycle
from .prescriptions import sync_invoice_prescription
from apps.common.request_actor import actor_from_request
from .eye_test_report import build_billing_reference
from .wholesale_orders import ORDER_VIEWS, OTHER_VIEW, QUOTE_VIEWS, view_q
from .eye_test_lookup import LOOKUP_LIMIT, discard_blockers, lookup_rows
from apps.inventory.models import StockLedger
from apps.inventory.stock_utils import adjust_branch_stock_many
from apps.common.branch_mixins import BranchScopedViewSetMixin
from apps.financial.banks import validate_bank_account
from apps.deletions.mixins import ManagedDeleteMixin

class SalesListPagination(PageSizePagination):
    """The site-wide page (settings PAGE_SIZE = 20) unless a screen asks for more with ?page_size=
    (up to 1000). The Sales screens read these lists whole; taking just the first page meant any
    bill, patient or receipt past the first 20 never appeared there — as if it had never saved."""
    page_size_query_param = 'page_size'
    max_page_size = 1000


class CustomerSerializer(ModelSerializer):
    # No auto UniqueValidator: a client's patient_code is only its on-screen preview, and
    # CustomerViewSet.perform_create/perform_update replace a taken one with a fresh code.
    # Rejecting it with 400 here made the Eye Test save silently skip creating the Customer and
    # file the exam under the stale preview — several patients ended up as P-1001.
    patient_code = serializers.CharField(required=False, allow_blank=True, allow_null=True,
                                         max_length=20, validators=[])

    class Meta:
        model = Customer
        fields = '__all__'

class _BranchRefMixin:
    """branch_name for exams / appointments (P1 Task 6): the relational branch's name, else the
    legacy text label."""

    def get_branch_name(self, obj):
        ref = getattr(obj, 'branch_ref', None) if getattr(obj, 'branch_ref_id', None) else None
        return ref.name if ref is not None else (obj.branch or None)


class EyeExaminationSerializer(_BranchRefMixin, ModelSerializer):
    branch_name = SerializerMethodField()
    # The partial UNIQUE constraint on test_no makes DRF auto-attach a UniqueValidator, but
    # that validator isn't condition-aware (it would reject a blank '' against legacy blank
    # rows) and, more to the point, uniqueness here is enforced server-side by
    # EyeExaminationViewSet.perform_create, which assigns the number itself and re-rolls on
    # the DB IntegrityError. A 400 from the serializer would just turn that graceful re-roll
    # into a failed save. Drop the auto validator.
    test_no = serializers.CharField(required=False, allow_blank=True, allow_null=True, max_length=20, validators=[])
    # "Pay during frame/lens purchase": the fee waits for the patient's next New Sale bill.
    # Input only — the stored outcome is fee_status (see eye_test_fees.derive_fee_fields).
    fee_deferred = serializers.BooleanField(write_only=True, required=False)
    # Eye Test Master picks (ids). The server snapshots them into test_types with the price of
    # the moment — see eye_test_types.apply_exam_test_types.
    test_type_ids = serializers.ListField(child=serializers.CharField(), write_only=True, required=False)
    fee_invoice_number = SerializerMethodField()
    fee_bank_account_name = serializers.CharField(source='fee_bank_account.name', read_only=True, default=None)

    class Meta:
        model = EyeExamination
        fields = '__all__'
        read_only_fields = ('fee_amount', 'fee_status', 'fee_invoice', 'test_types', 'test_types_total')

    def validate_fee_bank_account(self, value):
        return validate_bank_account(value)

    def get_fee_invoice_number(self, obj):
        return obj.fee_invoice.invoice_number if obj.fee_invoice_id and obj.fee_invoice else None

    def validate(self, attrs):
        attrs = super().validate(attrs)
        apply_exam_test_types(attrs, self.instance)  # before the fee: it may set procedure_charge
        fee = derive_fee_fields(attrs, self.instance)
        attrs.pop('fee_deferred', None)
        attrs.update(fee)
        return attrs

class AppointmentSerializer(_BranchRefMixin, ModelSerializer):
    branch_name = SerializerMethodField()
    # Read-only convenience field so the frontend doesn't have to separately look up the
    # linked Customer just to show its human-readable Patient ID (e.g. in the booking dialog
    # and appointment list) — the `customer` field itself is just the FK's UUID.
    patient_code = SerializerMethodField()

    class Meta:
        model = Appointment
        fields = '__all__'

    def get_patient_code(self, obj):
        return obj.customer.patient_code if obj.customer_id and obj.customer else None

class InvoiceItemSerializer(ModelSerializer):
    # The line's product, joined in by InvoiceViewSet.get_queryset (select_related), so a list can
    # show what was sold — `product` itself is just the FK UUID.
    product_name = SerializerMethodField()
    color = SerializerMethodField()
    brand = SerializerMethodField()
    category_name = SerializerMethodField()
    # What the Orders list / Sales dashboard call this line: colour + name ("Sky Blue Frame").
    display_name = SerializerMethodField()
    # Printed by the bill designer's "Model No" column. Imported products keep it in extra_data;
    # for the others the SKU is the model number (see import_engine).
    model_no = SerializerMethodField()

    class Meta:
        model = InvoiceItem
        fields = '__all__'

    @staticmethod
    def _product(it):
        return it.product if it.product_id else None

    def get_product_name(self, it):
        product = self._product(it)
        return product.name if product is not None else None

    def get_color(self, it):
        return _product_colour(self._product(it)) or None

    def get_brand(self, it):
        product = self._product(it)
        if product is None:
            return None
        return product.brand_name or (product.brand.name if product.brand_id and product.brand else None)

    def get_category_name(self, it):
        product = self._product(it)
        if product is None:
            return None
        return (product.category.name if product.category_id and product.category else None) or product.category_name

    def get_model_no(self, it):
        product = self._product(it)
        if product is None:
            return None
        extra = product.extra_data if isinstance(product.extra_data, dict) else {}
        return next((str(extra[k]).strip() for k in ('model_no', 'modelNo', 'model_number')
                     if extra.get(k) not in (None, '')), '') or product.sku or None

    def get_display_name(self, it):
        return _item_display_name(it) or None


# Pay modes a bill can be split across at the counter: payment_splits key, Payment.method
# label, receipt-number code.
BILLING_PAY_MODES = (
    ('cash', 'Cash', 'CASH'),
    ('card', 'Card', 'CARD'),
    ('upi', 'UPI', 'UPI'),
    ('bank', 'Bank Transfer', 'BANK'),
)
BILLING_SOURCE = 'BILLING'
# Split modes whose money lands in a bank the cashier picks (see financial/banks.py).
# Digital / transfer modes: each must name the bank ledger the money lands in.
BANK_PAY_MODES = ('card', 'upi', 'bank')
_CENT = Decimal('0.01')


def _pay_mode_key(method):
    """payment_splits key for a Payment.method label. 'cash' is checked first (and blank counts
    as cash) to match how signals.py picks the Cash vs Bank account for the receipt."""
    m = (method or '').lower()
    if not m or 'cash' in m:
        return 'cash'
    if 'upi' in m or 'gpay' in m:
        return 'upi'
    if 'bank' in m or 'transfer' in m:
        return 'bank'
    if 'card' in m:
        return 'card'
    return 'cash'


def _is_uuid(value):
    try:
        uuid.UUID(str(value))
        return True
    except (ValueError, TypeError, AttributeError):
        return False


def _void_receipt(payment):
    # CANCELLED first: BaseUUIDModel.delete() is a soft delete that just re-saves the row, and
    # the receipt signal only reverses the journal entry of a cancelled (or zero) receipt.
    payment.status = 'CANCELLED'
    payment.delete()


# Receipt statuses that mean the money was never kept (the same ones signals.py reverses).
VOID_RECEIPT_STATUSES = ('CANCELLED', 'VOID', 'VOIDED', 'FAILED', 'REVERSED')


def _collected_later_total(invoice_id):
    """Money collected against a bill after it was made (Payments tab / Record Payment): every
    live receipt linked to it except the BILLING ones, which are already inside paid_amount, plus
    the customer's advances applied to it."""
    from apps.financial.customer_credits import applied_total
    total = applied_total(invoice_id)
    for p in Payment.objects.filter(invoice_id=invoice_id).exclude(source=BILLING_SOURCE):
        if (p.status or '').upper() not in VOID_RECEIPT_STATUSES:
            total += p.amount or 0
    return total


def _later_receipt_share(payment):
    """(invoice_id, amount) this receipt adds to its bill's Total Paid (Invoice.paid_amount)."""
    if (not payment.invoice_id or payment.source == BILLING_SOURCE or payment.is_deleted
            or (payment.status or '').upper() in VOID_RECEIPT_STATUSES):
        return payment.invoice_id, Decimal('0')
    return payment.invoice_id, Decimal(str(payment.amount or 0))


def _shift_invoice_paid(invoice_id, delta):
    """Move a bill's Total Paid by `delta` and re-derive its PAID / PARTIAL / UNPAID status.
    update() rather than save(): only the running total and its status change, so the bill's own
    sales journal entry needs no re-posting — the receipt posts its own."""
    if not invoice_id or not delta:
        return
    invoice = Invoice.all_objects.select_for_update().filter(pk=invoice_id).first()
    if invoice is None:
        return
    paid = max(Decimal(str(invoice.paid_amount or 0)) + delta, Decimal('0'))
    Invoice.all_objects.filter(pk=invoice_id).update(
        paid_amount=paid,
        status=settle_payment_status(invoice.status, invoice.net_amount, paid),
        updated_at=timezone.now(),
    )


def lock_receipt_customer(payment):
    """The customer of a receipt / return, locked: its credit can't be applied while it changes."""
    return Customer.all_objects.select_for_update().filter(pk=payment.customer_id).first() if payment.customer_id else None


def keep_receipt_advance(customer, action):
    """After a receipt changed: refuse when it held an advance already applied to a bill."""
    from apps.financial.customer_credits import check_customer_credits
    with accounting_refusals():
        check_customer_credits(customer, action)


def _looks_like_uuid(value):
    try:
        uuid.UUID(str(value))
    except (ValueError, TypeError, AttributeError):
        return False
    return True


# Line-item wording that marks a product as neither the frame nor the lens (so "Lens Cleaning
# Solution" isn't shown as the prescribed lens).
_ACCESSORY_WORDS = ('accessor', 'solution', 'cleaner', 'cleaning', 'cloth', 'spray', 'service', 'repair')
_FRAME_WORDS = ('frame', 'sunglass', 'goggle', 'spectacle')


def _classify_words(text):
    t = (text or '').lower()
    if any(w in t for w in _ACCESSORY_WORDS):
        return 'OTHER'
    if 'lens' in t:
        return 'LENS'
    if any(w in t for w in _FRAME_WORDS):
        return 'FRAME'
    return None


_COLOUR_KEYS = ('color', 'colour', 'color_code', 'colorcode')


def _product_colour(product):
    """The product's colour — its column, or for older imported rows extra_data (the same fallback
    ProductSerializer.get_colour uses)."""
    if product is None:
        return ''
    colour = (product.color or '').strip()
    if not colour and isinstance(product.extra_data, dict):
        colour = next((str(product.extra_data[k]).strip() for k in _COLOUR_KEYS
                       if product.extra_data.get(k) not in (None, '')), '')
    return colour


def _item_display_name(it):
    """What a line is called in lists: its billed description (or the product's name when that's
    blank or just an id), led by the product's colour. A shop's stock is often named just "Frame"
    or "Lens", so the colour is what tells one bill's frame from another's ("Sky Blue Frame")."""
    product = it.product if it.product_id else None
    name = ' '.join((it.description or '').split())
    if not name or _looks_like_uuid(name):
        name = ' '.join((product.name or '').split()) if product is not None else ''
    colour = _product_colour(product)
    if name and colour and colour.lower() not in name.lower():
        name = f'{colour} {name}'
    return name


class RoundedDecimalField(serializers.DecimalField):
    """Rounds extra decimal places instead of refusing them. Bill totals are summed in JS floats
    (0.1 + 0.2 = 0.30000000000000004); the stock DecimalField rejects those with a 400, and New
    Sale / POS Billing then kept the bill in the browser only — it never reached the database."""

    def validate_precision(self, value):
        if self.decimal_places is not None:
            try:
                value = value.quantize(Decimal(1).scaleb(-self.decimal_places), rounding=ROUND_HALF_UP)
            except InvalidOperation:
                pass  # too large to round — the max_digits check below reports it
        return super().validate_precision(value)


class InvoiceListSerializer(serializers.ListSerializer):
    """Resolves every listed bill's fallback prescription in one batch (see
    invoice_prescription.py) instead of a few queries per row."""

    def to_representation(self, data):
        rows = list(data.all() if hasattr(data, 'all') else data)
        self.child._prescriptions = resolve_prescriptions(rows)
        try:
            return super().to_representation(rows)
        finally:
            self.child._prescriptions = None


class InvoiceSerializer(ModelSerializer):
    # Money fields round to 2 places instead of 400-ing the whole bill (see RoundedDecimalField).
    serializer_field_mapping = {
        **ModelSerializer.serializer_field_mapping,
        ModelDecimalField: RoundedDecimalField,
    }

    # Read-only here — `items` is a reverse FK relation, and ModelSerializer can't write nested
    # relations without a custom create()/update(). InvoiceViewSet.perform_create/perform_update
    # handle the nested item list manually instead, reading it straight from request.data.
    items = InvoiceItemSerializer(many=True, read_only=True)

    # No auto UniqueValidator: InvoiceViewSet keeps the requested number when it's free and assigns
    # a fresh one when it isn't. New Sale predicts its number in the browser (4 random digits), so a
    # repeat used to fail the whole save with "invoice with this invoice number already exists".
    invoice_number = serializers.CharField(max_length=50, required=False, allow_blank=True, validators=[])

    # all_objects so a soft-deleted patient still resolves: editing a document from New Sale
    # re-sends its own customer, and a patient deleted after the bill was made used to fail that
    # update with "Invalid pk". validate_customer still refuses a deleted patient as a NEW link.
    customer = serializers.PrimaryKeyRelatedField(
        queryset=Customer.all_objects.all(), allow_null=True, required=False
    )

    # Read-only convenience fields so the Orders section list (and its Update dialog) can show
    # the real customer and frame/lens without a second lookup — `customer` itself is just the
    # FK UUID. (customer_name is the stored snapshot, Invoice.customer_name.)
    customer_phone = SerializerMethodField()
    customer_code = SerializerMethodField()
    frame_name = SerializerMethodField()
    lens_name = SerializerMethodField()
    # What was taken per pay mode at billing ({cash, card, upi, bank}, from the bill's BILLING
    # receipts) — New Sale's edit mode restores its Cash / Card / UPI / Bank boxes from this.
    payment_splits = SerializerMethodField()
    # Bank picked for the UPI / Bank Transfer boxes ({upi, bank}: ChartOfAccount id or None).
    payment_banks = SerializerMethodField()
    payment_references = SerializerMethodField()
    # Derived from paid_amount (Total Paid) vs net_amount on every read, so the badge can't
    # disagree with the figures: PAID (paid covers net) / PARTIAL / UNPAID (nothing paid).
    payment_status = SerializerMethodField()
    balance_due = SerializerMethodField()
    # Order lifecycle (order_status.py): set only through the order-status endpoint and the
    # automatic moves, never by a bill save.
    order_status_label = SerializerMethodField()
    # An invoice converted back to an order (kept for the record) / the order that replaced one.
    reversal = SerializerMethodField()
    restored_from = SerializerMethodField()

    _prescriptions = None

    class Meta:
        model = Invoice
        fields = '__all__'
        read_only_fields = ['order_status', 'source_order_number']
        list_serializer_class = InvoiceListSerializer

    def get_order_status_label(self, obj):
        return order_lifecycle.label(obj.order_status)

    @staticmethod
    def _linked(obj, name, worth_a_query):
        # Joined in by get_queryset; a freshly saved bill only looks it up when it can have one.
        field = Invoice._meta.get_field(name)
        if not field.is_cached(obj) and not worth_a_query:
            return None
        return getattr(obj, name, None)

    def get_reversal(self, obj):
        rev = self._linked(obj, 'order_reversal', obj.status == 'CANCELLED')
        return rev and {'label': 'Converted Back to Order', 'restored_order': str(rev.restored_order_id),
                        'restored_order_number': rev.restored_order_number, 'reason': rev.reason,
                        'converted_by': rev.converted_by_name, 'converted_at': rev.created_at.isoformat()}

    def get_restored_from(self, obj):
        rev = self._linked(obj, 'restored_from', False)
        return rev and {'invoice': str(rev.invoice_id), 'invoice_number': rev.invoice_number, 'reason': rev.reason,
                        'converted_by': rev.converted_by_name, 'converted_at': rev.created_at.isoformat()}

    def validate_prescription(self, value):
        # New Sale's Rx grid snapshot — an object or nothing; never a stray string / list.
        return value if isinstance(value, dict) else {}

    def to_representation(self, instance):
        data = super().to_representation(instance)
        # The bill's Prescription box: the Rx saved with it, else the best one on record.
        if not data.get('prescription'):
            batch = self._prescriptions
            if batch is not None and instance.pk in batch:
                data['prescription'] = batch[instance.pk]
            else:
                data['prescription'] = resolve_prescriptions([instance]).get(instance.pk, {})
        # Bills saved before the snapshot existed (or written outside this API) fall back to the
        # linked patient's name.
        if not is_real_customer_name(data.get('customer_name')):
            customer = instance.customer if instance.customer_id else None
            data['customer_name'] = customer.name if customer is not None and customer.name else ''
        return data

    def validate(self, attrs):
        attrs = super().validate(attrs)
        # A payment / delivery-status PATCH that doesn't touch the customer is left alone, so an
        # older bill saved without a name can still be updated.
        if self.instance is not None and 'customer' not in attrs and 'customer_name' not in attrs:
            return attrs
        customer = attrs['customer'] if 'customer' in attrs else self.instance.customer if self.instance else None
        # A typed name wins; without one (or when the bill is re-linked) the patient's own name.
        name = ' '.join(str(attrs.get('customer_name') or '').split())
        if not is_real_customer_name(name) and customer is not None:
            name = ' '.join(str(customer.name or '').split())
        if not is_real_customer_name(name):
            raise serializers.ValidationError({
                'customer_name': "Customer name is required. Select the patient or enter the customer's name.",
            })
        attrs['customer_name'] = name[:150]
        return attrs

    def get_payment_status(self, obj):
        return derive_payment_status(obj.net_amount, obj.paid_amount)

    def get_balance_due(self, obj):
        due = Decimal(str(obj.net_amount or 0)) - Decimal(str(obj.paid_amount or 0))
        return str(max(due, Decimal('0')).quantize(_CENT))

    def get_payment_splits(self, obj):
        totals = {key: Decimal('0') for key, _, _ in BILLING_PAY_MODES}
        for p in obj.payments.all():
            if p.source == BILLING_SOURCE and (p.status or '').upper() != 'CANCELLED':
                totals[_pay_mode_key(p.method)] += p.amount or 0
        return {key: str(val.quantize(_CENT)) for key, val in totals.items()}

    def get_payment_references(self, obj):
        refs = {key: '' for key in BANK_PAY_MODES}
        for p in obj.payments.all():
            key = _pay_mode_key(p.method)
            if (p.source == BILLING_SOURCE and key in refs and p.reference_no
                    and (p.status or '').upper() != 'CANCELLED'):
                refs[key] = p.reference_no
        return refs

    def get_payment_banks(self, obj):
        banks = {key: None for key in BANK_PAY_MODES}
        for p in obj.payments.all():
            key = _pay_mode_key(p.method)
            if (p.source == BILLING_SOURCE and key in banks and p.bank_account_id
                    and (p.status or '').upper() != 'CANCELLED'):
                banks[key] = str(p.bank_account_id)
        return banks

    def validate_customer(self, value):
        if value is not None and value.is_deleted and (
            self.instance is None or self.instance.customer_id != value.pk
        ):
            raise serializers.ValidationError('This customer has been deleted.')
        return value

    def get_customer_phone(self, obj):
        return obj.customer.phone if obj.customer_id and obj.customer else None

    def get_customer_code(self, obj):
        return obj.customer.patient_code if obj.customer_id and obj.customer else None

    @staticmethod
    def _line_kind(it):
        """FRAME / LENS / SERVICE / OTHER for one line: its item_type, then the product's category,
        then the wording of the line itself."""
        kind = (it.item_type or '').upper()
        if kind in ('SERVICE', 'LENS'):
            return kind
        product = it.product if it.product_id else None
        if product is not None:
            category = (product.category.name if product.category_id and product.category else '') \
                or product.category_name or ''
            found = _classify_words(category)
            if found:
                return found
        return _classify_words(f"{it.description or ''} {product.name if product else ''}") or 'FRAME'

    def _names_of_kind(self, obj, kind):
        names = []
        for it in obj.items.all():
            if self._line_kind(it) == kind:
                name = _item_display_name(it)
                if name and name not in names:
                    names.append(name)
        return ', '.join(names) or None

    def get_frame_name(self, obj):
        return self._names_of_kind(obj, 'FRAME')

    def get_lens_name(self, obj):
        return self._names_of_kind(obj, 'LENS')


# ---- ?view=summary: the Sales screens' list rows -------------------------------------------
# Sales > Dashboard / Orders / Payments load every bill at once and read only these fields of
# each (SalesInvoice.jsx apiInvoiceToRow / serviceLinesOf). Same serializers, same derived
# figures (net_amount, paid_amount, balance_due, payment_status are the stored / derived values,
# never re-computed), just without the ~20 bill and ~15 line fields those screens never show —
# the serializer's per-field work is most of the list's server time. Opening a document still
# reads the full detail endpoint.
INVOICE_ITEM_SUMMARY_FIELDS = (
    'id', 'product', 'item_type', 'description', 'quantity', 'unit_price', 'tax_rate', 'tax_amount',
    'discount_amount', 'bulk_discount_share', 'subtotal', 'selling_unit', 'service_details',
    'product_name', 'color', 'brand', 'category_name', 'display_name',
)
INVOICE_SUMMARY_FIELDS = (
    'id', 'invoice_number', 'document_type', 'invoice_date', 'created_at', 'customer', 'customer_name',
    'customer_code', 'customer_phone', 'status', 'payment_status', 'total_amount', 'tax_amount',
    'discount_amount', 'net_amount', 'paid_amount', 'balance_due', 'payment_method',
    'fulfillment_status', 'fulfillment_notes', 'delivered_at', 'order_status', 'order_status_label',
    'frame_name', 'lens_name', 'test_no', 'prescription', 'branch', 'items',
    'source_order_number', 'reversal', 'restored_from',
)


class InvoiceItemSummarySerializer(InvoiceItemSerializer):
    class Meta(InvoiceItemSerializer.Meta):
        fields = INVOICE_ITEM_SUMMARY_FIELDS


class InvoiceSummarySerializer(InvoiceSerializer):
    items = InvoiceItemSummarySerializer(many=True, read_only=True)

    class Meta(InvoiceSerializer.Meta):
        fields = INVOICE_SUMMARY_FIELDS


class PaymentSerializer(ModelSerializer):
    bank_account_name = serializers.CharField(source='bank_account.name', read_only=True, default=None)

    class Meta:
        model = Payment
        fields = '__all__'

    def validate_bank_account(self, value):
        return validate_bank_account(value)

class ServiceSerializer(ModelSerializer):
    """Service Master row. Tax is charged only when tax_applicable is ON (default OFF):
    `tax_percentage` reads back as the rate actually billed — 0 while OFF — and
    `configured_tax_percentage` as the stored rate (kept, not applied, while OFF)."""
    configured_tax_percentage = SerializerMethodField()

    class Meta:
        model = Service
        fields = '__all__'
        # Auto-assigned in perform_create when omitted (same lesson as Invoice.invoice_number:
        # DRF required-field validation runs before perform_create, so it must be optional here).
        extra_kwargs = {'service_code': {'required': False}}

    def get_configured_tax_percentage(self, obj):
        return str(obj.tax_percentage if obj.tax_percentage is not None else '0.00')

    def validate_tax_type(self, value):
        value = str(value or '').strip().upper() or 'EXCLUSIVE'
        if value not in ('EXCLUSIVE', 'INCLUSIVE'):
            raise serializers.ValidationError('Tax Type must be EXCLUSIVE or INCLUSIVE.')
        return value

    def validate_tax_percentage(self, value):
        if value is not None and (value < 0 or value > 100):
            raise serializers.ValidationError('Tax rate must be between 0 and 100.')
        return value

    def validate_default_price(self, value):
        if value is not None and value < 0:
            raise serializers.ValidationError('Service price cannot be negative.')
        return value

    def validate(self, attrs):
        attrs = super().validate(attrs)
        inst = self.instance
        applicable = attrs.get('tax_applicable', inst.tax_applicable if inst else False)
        if applicable:
            rate = attrs.get('tax_percentage', inst.tax_percentage if inst else None)
            if rate is None or rate <= 0:
                raise serializers.ValidationError(
                    {'tax_percentage': 'Enter the tax rate for this service, or switch Tax Applicable OFF.'})
        elif 'tax_applicable' in attrs:
            # Switched OFF by the administrator: the rate is 0, never a remembered one.
            attrs['tax_percentage'] = Decimal('0')
            attrs['tax_type'] = 'EXCLUSIVE'
        return attrs

    def to_representation(self, instance):
        data = super().to_representation(instance)
        from .bill_math import service_tax_config
        applicable, rate, tax_type = service_tax_config(instance)
        data['tax_applicable'] = applicable
        data['tax_percentage'] = str(rate.quantize(Decimal('0.01')))
        data['tax_type'] = tax_type
        return data

class CustomerViewSet(viewsets.ModelViewSet):
    # Ordered so paging through the list can't skip or repeat patients.
    queryset = Customer.objects.all().order_by('-created_at')
    serializer_class = CustomerSerializer
    pagination_class = SalesListPagination
    # AllowAny to match every other ViewSet in this app (Product, PurchaseInvoice,
    # EyeExamination, ...) — this was previously IsAuthenticated while nothing else was,
    # which meant a request with a not-quite-valid token failed with 401 and, because the
    # frontend's save call swallows that error, silently dropped the patient record entirely.
    permission_classes = [permissions.AllowAny]

    def create(self, request, *args, **kwargs):
        # Duplicate guard: the same patient (same name + same mobile number) registered twice —
        # a double-clicked Save, a retry after a timed-out request, or the front desk re-typing
        # a returning patient — answers with the existing record instead of a second Customer
        # row. 200 (not an error) so every caller just links to that row via res.data.id.
        serializer = self.get_serializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        existing = find_duplicate_customer(
            serializer.validated_data.get('name'), serializer.validated_data.get('phone'),
        )
        if existing is not None:
            return Response(self.get_serializer(existing).data, status=200)
        self.perform_create(serializer)
        return Response(serializer.data, status=201, headers=self.get_success_headers(serializer.data))

    def perform_create(self, serializer):
        # Assign a real, backend-guaranteed-unique "P-xxxx" code if the client didn't send
        # one (or sent a placeholder that collides with someone else's) — this is the single
        # source of truth every page should now defer to instead of each guessing locally.
        #
        # Collision check must use all_objects, not the default soft-delete-filtered manager:
        # BaseUUIDModel.delete() only sets is_deleted=True, it never removes the row, so a
        # soft-deleted Customer's patient_code still occupies the column's real DB-level UNIQUE
        # constraint even though Customer.objects (and therefore .exists()) no longer sees it.
        # Checking only the active manager let a client-previewed code that collided with a
        # soft-deleted row sail past this check and then hit an unhandled IntegrityError (500)
        # on the actual INSERT.
        #
        # A code in the auto series ("P-1004") from the client is only ever its on-screen
        # preview — possibly stale (another device saved meanwhile) or guessed from an
        # incomplete patient list, which is how several patients ended up as P-1001. It is
        # never trusted: the next number always comes from the server's sequence. Only a
        # custom, non-series code (e.g. a legacy card number typed in) is kept when free.
        patient_code = (serializer.validated_data.get('patient_code') or '').strip()
        if (not patient_code or is_auto_patient_code(patient_code)
                or Customer.all_objects.filter(patient_code__iexact=patient_code).exists()):
            patient_code = reserve_patient_codes()[0]

        # The exists()-then-insert check above still has a TOCTOU race window: two requests
        # (e.g. the same "Save" fired twice back-to-back, or two front-desk tabs) can both pass
        # the check for the same code before either commits, and the loser's INSERT then hits
        # the column's real UNIQUE constraint as a raw, unhandled IntegrityError (500). Retry
        # with a freshly reserved code instead of letting that surface as a server error.
        attempts_left = 3
        while True:
            try:
                with transaction.atomic():
                    serializer.save(patient_code=patient_code)
                return
            except IntegrityError:
                attempts_left -= 1
                if attempts_left <= 0:
                    raise
                patient_code = reserve_patient_codes(heal=True)[0]

    def perform_update(self, serializer):
        # A patient's code is their permanent ID: an edit can never move it onto another
        # patient's code (or a guessed series number). A legacy row with no code gets one.
        instance = serializer.instance
        requested = (serializer.validated_data.get('patient_code') or '').strip()
        current = instance.patient_code
        if current:
            keep = (not requested or requested == current or is_auto_patient_code(requested)
                    or Customer.all_objects.filter(patient_code__iexact=requested)
                    .exclude(pk=instance.pk).exists())
            code = current if keep else requested
        else:
            code = requested if (requested and not is_auto_patient_code(requested) and not
                                 Customer.all_objects.filter(patient_code__iexact=requested).exists()) \
                else reserve_patient_codes()[0]
        serializer.save(patient_code=code)

    @action(detail=False, methods=['get'], url_path='next-patient-code')
    def next_patient_code(self, request):
        return Response({'patient_code': peek_next_patient_code()})

def _exam_branch_kwargs(view, serializer):
    """Stamp `branch_ref` (P1 Task 6) the BranchScopedViewSetMixin way, and fill the printed text
    label from it when the client left it empty. Called without a request (internal callers,
    tests): nothing is stamped, as before P1."""
    if getattr(view, 'request', None) is None:
        return {}
    kwargs = view._branch_stamp_kwargs(serializer)
    ref = kwargs.get('branch_ref') or serializer.validated_data.get('branch_ref')
    if ref is not None and not (serializer.validated_data.get('branch') or '').strip():
        kwargs['branch'] = ref.name[:100]
    return kwargs


MAX_WHATSAPP_PDF_BYTES = 5 * 1024 * 1024
MAX_WHATSAPP_CAPTION = 1000   # WhatsApp document captions are capped at 1024 characters


def deliver_whatsapp_pdf(request, raw_phone, default_filename, no_phone_detail):
    """Shared body of every "Send to WhatsApp" endpoint (Eye Test, Sales Order / Invoice /
    Quotation): deliver the client-built PDF (multipart `pdf`) with its caption (`message`) through
    the shop's WhatsApp Integration (Settings), else the server-wide fallback (whatsapp_gateway.py).
    `raw_phone` always comes from the saved row — never from the request — so the endpoints cannot
    be used to message arbitrary numbers. 503 {code: 'not_configured'} tells the client to fall
    back to the manual share."""
    from .offer_contacts import calling_code, normalise_phone
    from .whatsapp_gateway import WhatsAppNotConfigured, WhatsAppSendError, get_config, send_document

    cfg = get_config()
    if not cfg:
        return Response({'code': 'not_configured',
                         'detail': 'WhatsApp auto-send is not set up (Settings → WhatsApp Integration).'}, status=503)
    phone = normalise_phone(raw_phone, calling_code())
    if not phone:
        return Response({'code': 'no_phone', 'detail': no_phone_detail}, status=400)
    upload = request.FILES.get('pdf')
    if not upload:
        return Response({'code': 'no_pdf', 'detail': 'The PDF is missing.'}, status=400)
    if upload.size > MAX_WHATSAPP_PDF_BYTES:
        return Response({'code': 'pdf_too_large', 'detail': 'The PDF is larger than 5 MB.'}, status=400)
    pdf_bytes = upload.read()
    if not pdf_bytes.startswith(b'%PDF-'):
        return Response({'code': 'not_pdf', 'detail': 'The file is not a PDF.'}, status=400)
    caption = str(request.data.get('message') or '').strip()[:MAX_WHATSAPP_CAPTION]
    filename = re.sub(r'[^\w.\-]', '_', upload.name or '')[:80] or re.sub(r'[^\w.\-]', '_', default_filename)
    if not filename.lower().endswith('.pdf'):
        filename += '.pdf'
    try:
        sent = send_document(phone, pdf_bytes, filename, caption, config=cfg)
    except WhatsAppNotConfigured as exc:
        return Response({'code': 'not_configured', 'detail': str(exc)}, status=503)
    except WhatsAppSendError as exc:
        return Response({'code': 'send_failed', 'provider': cfg['provider'],
                         'detail': f'WhatsApp could not deliver the PDF: {exc}'}, status=502)
    return Response({'sent': True, 'phone': phone, 'provider': sent['provider'],
                     'source': sent.get('source', ''), 'message_id': sent['message_id']})


class EyeExaminationViewSet(EditApprovalMixin, BranchScopedViewSetMixin, viewsets.ModelViewSet):
    # Direct Edit switch 'eye_test' (Administration → Edit Permissions): with it OFF a saved visit
    # is changed only through an approved edit request.
    # P1 Task 6: branch-scoped on the relational `branch_ref` (the text `branch` is a label).
    branch_field = 'branch_ref'
    show_unassigned_to_unrestricted = True
    edit_module = 'eye_test'
    edit_ref_fields = ('test_no', 'patient_id')
    queryset = EyeExamination.objects.all().order_by('-examination_date')
    serializer_class = EyeExaminationSerializer
    permission_classes = [permissions.AllowAny]

    def get_queryset(self):
        # ?test_no=1003 — exact lookup (New Sale's Test No field), so a single visit can be found
        # without paging through every exam.
        qs = super().get_queryset().select_related('fee_invoice', 'fee_bank_account')
        params = self.request.query_params
        test_no = (params.get('test_no') or '').strip()
        if test_no:
            qs = qs.filter(test_no=test_no)
        # ?fee_status=PENDING&customer=<uuid>&patient_id=<code> — New Sale's lookup of a
        # patient's deferred eye test fees. Either identity matches: older exams may only
        # carry the patient code, not the Customer link.
        fee_status = (params.get('fee_status') or '').strip().upper()
        if fee_status:
            qs = qs.filter(fee_status=fee_status)
        customer = (params.get('customer') or '').strip()
        patient_id = (params.get('patient_id') or '').strip()
        who = Q()
        if _is_uuid(customer):
            who |= Q(customer_id=customer)
        if patient_id:
            who |= Q(patient_id=patient_id)
        if who:
            qs = qs.filter(who)
        elif customer:
            qs = qs.none()
        return qs

    def create(self, request, *args, **kwargs):
        # Duplicate guard for one test session: the same patient's identical exam submitted
        # again on the same day (a retry after a failed/slow sync, a double submit) returns the
        # visit already on file instead of persisting a second copy under a new Test No. A real
        # second visit with different findings is still created — visits are never merged.
        serializer = self.get_serializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        existing = find_duplicate_exam(serializer.validated_data)
        if existing is not None and not self.branch_row_visible(existing.pk):
            existing = None  # another branch's visit is never returned (or named)
        if existing is not None:
            return Response(self.get_serializer(existing).data, status=200)
        self.perform_create(serializer)
        return Response(serializer.data, status=201, headers=self.get_success_headers(serializer.data))

    def perform_create(self, serializer):
        # Test No is assigned HERE, on the server, at submit time — never taken from the
        # client's on-screen value. That field is only a preview (peek_next_test_no, which
        # doesn't consume the sequence), so every device that has the Eye Test page open
        # is showing the *same* "next" number; if we saved whatever the client sent, two
        # of them submitting before either commits would both write that number. Assigning
        # from the shared atomic counter (reserve_unused_test_numbers -> TestNoSequence via
        # a single UPDATE ... RETURNING) gives every save its own number regardless of how
        # many sessions are connected to the shared database:
        #     Device A saves -> 1001    Device B saves -> 1002    Device A saves -> 1003
        #
        # The one value we honour from the request is a Test No that already belongs to the
        # Appointment this exam was started from (Appointments.jsx "Start Eye Test") and is
        # not yet used by any exam — that number was itself minted by the backend for the
        # appointment, so keeping it preserves one continuous series rather than burning a
        # number. all_objects (not the soft-delete-filtered manager) so a soft-deleted
        # exam/appointment still counts as "using" its number.
        requested = (serializer.validated_data.get('test_no') or '').strip()
        carried_over = (
            bool(requested)
            and Appointment.all_objects.filter(test_no=requested).exists()
            and not EyeExamination.all_objects.filter(test_no=requested).exists()
        )
        if carried_over:
            test_no = requested
            # Keep the shared counter ahead of this directly-accepted number so the next
            # reservation can't hand out the same one.
            sync_test_no_sequence(test_no)
        else:
            test_no = reserve_unused_test_numbers()[0]

        # DB-level backstop: EyeExamination.test_no carries a partial UNIQUE constraint
        # (migration 0016). If two requests race past the checks above onto the same number
        # the loser lands here instead of persisting a duplicate — re-roll and retry, the
        # same recovery CustomerViewSet.perform_create uses for patient_code.
        patient_id = self._resolve_patient_id(serializer)
        branch_kwargs = _exam_branch_kwargs(self, serializer)
        for attempts_left in (2, 1, 0):
            try:
                with transaction.atomic():
                    serializer.save(test_no=test_no, **patient_id, **branch_kwargs)
                return
            except IntegrityError:
                if attempts_left <= 0:
                    raise
                test_no = reserve_unused_test_numbers()[0]

    def perform_update(self, serializer):
        # An edit must never change the visit's identity. If the client omits or blanks
        # test_no / patient_id (e.g. it loaded an older snapshot that never stored them),
        # keep whatever is already on the row instead of wiping it or minting a new number.
        instance = serializer.instance
        data = serializer.validated_data
        preserved = {}
        if not data.get('test_no'):
            preserved['test_no'] = instance.test_no
        if 'patient_id' in data and not data.get('patient_id'):
            preserved['patient_id'] = instance.patient_id
        customer = data.get('customer', instance.customer)
        if customer is not None and customer.patient_code:
            # The linked patient's permanent code wins over whatever the form held.
            preserved['patient_id'] = customer.patient_code
        serializer.save(**preserved)

    @staticmethod
    def _resolve_patient_id(serializer):
        """Patient ID for a new exam. The client's value is its on-screen preview and can be a
        stale guess (that is how several exams ended up as P-1001), so: a linked Customer's
        patient_code always wins; an auto-series code with no linked Customer is only kept when
        it already belongs to a Customer of the same name (then the exam is linked to them),
        otherwise a fresh code is reserved from the sequence. Custom codes pass through."""
        data = serializer.validated_data
        customer = data.get('customer')
        if customer is not None and customer.patient_code:
            return {'patient_id': customer.patient_code}
        requested = (data.get('patient_id') or '').strip()
        if customer is not None or not is_auto_patient_code(requested):
            return {}
        owner = Customer.objects.filter(patient_code__iexact=requested).first()
        name = ' '.join(str(data.get('patient_name') or '').split()).lower()
        if owner is not None and ' '.join(owner.name.split()).lower() == name:
            return {'patient_id': owner.patient_code, 'customer': owner}
        if owner is None and name and EyeExamination.objects.filter(
                patient_id__iexact=requested, patient_name__iexact=data.get('patient_name', '').strip()).exists():
            return {}  # a returning patient whose earlier visits carry this code
        return {'patient_id': reserve_patient_codes()[0]}

    @action(detail=False, methods=['get'], url_path='next-test-no')
    def next_test_no(self, request):
        return Response({'test_no': peek_next_test_no()})

    @action(detail=True, methods=['get'])
    def report(self, request, pk=None):
        # Eye Test Report: the visit plus its billing references (fee receipt / the bill the fee
        # went onto / spectacle bills dispensed against this Test No).
        exam = self.get_object()
        data = dict(self.get_serializer(exam).data)
        # The linked Customer's code is the patient's permanent ID; the exam's own patient_id is
        # whatever the form held at the time and can be stale.
        data['patient_code'] = exam.customer.patient_code if exam.customer_id and exam.customer else None
        return Response({'exam': data, 'billing': build_billing_reference(exam)})

    @action(detail=False, methods=['get'], url_path='whatsapp-status',
            permission_classes=[permissions.IsAuthenticated])
    def whatsapp_status(self, request):
        # Whether "Send to WhatsApp" can deliver directly: this shop's own WhatsApp Integration
        # (Settings) or, if it has none, the server-wide fallback. {configured, provider, source, reason}
        from .whatsapp_gateway import status
        return Response(status())

    @action(detail=True, methods=['post'], url_path='send-whatsapp',
            permission_classes=[permissions.IsAuthenticated])
    def send_whatsapp(self, request, pk=None):
        # Eye Test → "Send to WhatsApp": deliver the Clinical Record & Receipt PDF (built by the
        # client, multipart `pdf`) with its caption (`message`) straight to the patient's number
        # through the shop's WhatsApp Integration (Settings), else the server-wide fallback
        # (whatsapp_gateway.py). The number is always the
        # one on this visit (normalised with the store's calling code) — never one from the
        # request — so the endpoint cannot be used to message arbitrary numbers.
        # 503 {code: 'not_configured'} tells the client to fall back to the manual share.
        exam = self.get_object()
        return deliver_whatsapp_pdf(request, exam.phone, f'Eye_Test_{exam.test_no or exam.pk}.pdf',
                                    "This visit has no valid patient phone number.")

    @action(detail=False, methods=['get'])
    def lookup(self, request):
        # New Sale's Test No lookup: the tests taken in [from, to) — the client sends its own
        # local-day bounds as ISO datetimes, since the server runs on UTC — with each one's
        # sale status (eye_test_lookup.py).
        params = request.query_params
        start = parse_datetime((params.get('from') or '').strip())
        end = parse_datetime((params.get('to') or '').strip())
        if not start or not end:
            return Response({'detail': 'from and to (ISO datetimes) are required.'}, status=400)
        # Branch-scoped like the list (P1 Task 6): another branch's tests are not offered.
        exams = (BranchScopedViewSetMixin.get_queryset(self).filter(examination_date__gte=start, examination_date__lt=end)
                 .select_related('customer').order_by('-examination_date')[:LOOKUP_LIMIT + 1])
        exams = list(exams)
        return Response({'results': lookup_rows(exams[:LOOKUP_LIMIT]), 'truncated': len(exams) > LOOKUP_LIMIT})

    @action(detail=True, methods=['delete'])
    def discard(self, request, pk=None):
        # Remove a test the patient never bought against (New Sale's lookup). Unlike a plain
        # DELETE it refuses a test that a bill depends on or whose fee was collected — deleting
        # that one would orphan the bill's link or reverse real cash out of the books.
        exam = self.get_object()
        reasons = discard_blockers(exam)
        if reasons:
            return Response({'detail': f"Test No {exam.test_no} can't be deleted: " + '; '.join(reasons) + '.'},
                            status=409)
        exam.delete()  # soft delete; the Test No stays used, so the series never repeats it
        return Response(status=204)

class AppointmentViewSet(ManagedDeleteMixin, BranchScopedViewSetMixin, viewsets.ModelViewSet):
    delete_policy = 'optical.appointment'  # DELETE goes through Delete Management (apps.deletions)
    queryset = Appointment.objects.all()
    serializer_class = AppointmentSerializer
    permission_classes = [permissions.AllowAny]
    # P1 Task 6: branch-scoped on the relational `branch_ref` (the text `branch` is a label).
    branch_field = 'branch_ref'
    show_unassigned_to_unrestricted = True

    def perform_create(self, serializer):
        appointment_code = serializer.validated_data.get('appointment_code')
        if not appointment_code:
            import time
            appointment_code = f"APT-{int(time.time()) % 1000000}"
        # Every new appointment is a distinct visit, so it always gets a fresh Test No —
        # even when booked for a returning patient, rather than reusing their last visit's.
        # reserve_unused_test_numbers so a sequence lagging behind directly-assigned numbers
        # can't collide with an existing exam/appointment.
        test_no = reserve_unused_test_numbers()[0]
        serializer.save(appointment_code=appointment_code, test_no=test_no, **_exam_branch_kwargs(self, serializer))

class InvoiceViewSet(ManagedDeleteMixin, EditApprovalMixin, BranchScopedViewSetMixin, viewsets.ModelViewSet):
    edit_module = 'sales'
    edit_ref_fields = ('invoice_number',)
    # Orders' "Update payment / delivery status" dialog and Mark Delivered aren't bill edits.
    edit_exempt_fields = ('fulfillment_status', 'delivered_at', 'fulfillment_notes', 'paid_amount', 'payment_method')
    delete_policy = 'sales.document'  # DELETE goes through Delete Management (apps.deletions)
    queryset = Invoice.objects.all()
    serializer_class = InvoiceSerializer
    pagination_class = SalesListPagination
    # AllowAny to match every other ViewSet in this app — was previously the one exception left
    # on IsAuthenticated, which combined with the frontend's demo-login mock token (see
    # apps.common.authentication.LenientJWTAuthentication) meant every "complete sale" POST from
    # New Sale / POS Billing failed with 401 and silently fell back to localStorage-only,
    # so retail sales never actually reached the database at all.
    permission_classes = [permissions.AllowAny]

    _READ_PREFETCH = (
        'payments',
        Prefetch('items', queryset=InvoiceItem.objects.select_related('product__category', 'product__brand')),
    )

    def _prefetch_for_response(self, invoice):
        """Load the saved bill's lines (with products) and receipts once for the response —
        otherwise `items`, frame_name, lens_name, payment_splits and payment_banks each re-read
        them, a query (a network round trip when hosted) per field and per line."""
        invoice._prefetched_objects_cache = {}
        prefetch_related_objects([invoice], *self._READ_PREFETCH)

    def get_queryset(self):
        # One table backs Quotations, Orders and Invoices (see Invoice.document_type). Callers
        # that only want real tax invoices — the Sales dashboard, Accounts, patient billing
        # history — pass ?document_type=INVOICE; the Orders section omits it to get all three.
        # Customer + items + their products/categories are fetched in a few joined queries up
        # front, so the list's customer_name / frame_name / lens_name don't cost a query per row.
        # Newest first — and a stable order, so paging through the list can't skip or repeat bills.
        qs = super().get_queryset().select_related('customer', 'order_reversal', 'restored_from') \
            .prefetch_related(*self._READ_PREFETCH)             .order_by('-invoice_date', '-created_at')
        doc_type = self.request.query_params.get('document_type')
        if doc_type and doc_type.lower() != 'all':
            qs = qs.filter(document_type=doc_type.upper())
        # ?search= — bill number or customer name (the bill designer's "preview a real bill" picker).
        search = (self.request.query_params.get('search') or '').strip()
        if search:
            qs = qs.filter(Q(invoice_number__icontains=search) | Q(customer_name__icontains=search))
        return qs

    def get_serializer_class(self):
        # ?view=summary on the list: the Sales screens' row fields only (see INVOICE_SUMMARY_FIELDS).
        if self.action == 'list' and self.request.query_params.get('view') == 'summary':
            return InvoiceSummarySerializer
        return super().get_serializer_class()

    # QUOTATION -> QTN, ORDER -> ORD, INVOICE (and anything else) -> INV, so an auto-generated
    # number reads correctly for whichever of the three documents this row currently is.
    _DOC_PREFIX = {'QUOTATION': 'QTN', 'ORDER': 'ORD', 'INVOICE': 'INV'}

    def _doc_prefix(self, doc_type):
        return self._DOC_PREFIX.get((doc_type or 'INVOICE').upper(), 'INV')

    def _commits_stock(self, invoice):
        # Only a real INVOICE moves inventory + feeds accounting — a quotation is just an
        # estimate and an order isn't a sale until it's converted/billed.
        return invoice.document_type == 'INVOICE' and invoice.status not in ('DRAFT', 'CANCELLED')

    @transaction.atomic
    def perform_create(self, serializer):
        self._validate_line_discounts()
        splits = self._payment_splits(serializer)
        banks, refs = self._payment_banks(splits)
        data = serializer.validated_data
        doc_type = data.get('document_type') or 'INVOICE'
        # With a split, the bill's paid_amount IS its sum — never a separately typed figure.
        paid = sum(splits.values(), Decimal('0')) if splits is not None else data.get('paid_amount') or Decimal('0')
        extra = {
            **self._branch_stamp_kwargs(serializer),
            'paid_amount': paid,
            'status': settle_payment_status(data.get('status') or 'UNPAID', data.get('net_amount'), paid),
        }
        # Settings → Numbering Sequences: with auto-generation on, the system numbers new
        # documents itself (the number New Sale showed was only a preview).
        invoice_number = self._sequence_number(doc_type)             or self._free_invoice_number(data.get('invoice_number'), doc_type)
        # The free-number check above can still race another till onto the same number; the
        # UNIQUE column then refuses one of them — take a fresh number and retry rather than
        # losing the sale.
        for attempts_left in (2, 1, 0):
            try:
                with transaction.atomic():
                    invoice = serializer.save(invoice_number=invoice_number, **extra)
                break
            except IntegrityError:
                if attempts_left <= 0:
                    raise
                invoice_number = self._mint_invoice_number(doc_type)
        self._save_items(invoice)
        self._enforce_prices(invoice)
        self._enforce_offers(invoice)
        if fee_exam_ids(self.request.data.get('items') or []):
            sync_invoice_eye_test_fees(invoice)
        if self._commits_stock(invoice):
            self._update_inventory(invoice)
        if splits is not None:
            self._sync_billing_receipts(invoice, splits, banks, refs)
        self._after_save(invoice, created=True)
        self._prefetch_for_response(invoice)

    def _after_save(self, invoice, *, created=False, previous=None):
        """Customer prescription record + order lifecycle status, in the save's transaction."""
        sync_invoice_prescription(invoice)
        order_lifecycle.sync_after_save(invoice, created=created, previous=previous,
                                        actor=actor_from_request(self.request))

    @staticmethod
    def _lifecycle_snapshot(invoice):
        return (invoice.document_type, invoice.status, invoice.fulfillment_status, invoice.delivered_at)

    def _lock_for_change(self, instance, target=''):
        """Lock the bill, refuse a change made on an out-of-date copy, and refuse turning a posted
        invoice into an order / quotation by relabelling it: that goes through convert-to-order,
        which reverses its stock, books and payments and keeps the invoice on record."""
        from .invoice_reversal import refuse_if_reversed
        from .payment_corrections import Conflict
        now = Invoice.all_objects.select_for_update().filter(pk=instance.pk) \
            .values_list('document_type', 'status').first()
        if now and (now[0] != instance.document_type or (now[1] == 'CANCELLED') != (instance.status == 'CANCELLED')):
            raise Conflict({'detail': 'This document was changed by someone else. Reload it and try again.', 'code': 'stale'})
        if instance.status == 'CANCELLED':
            refuse_if_reversed(instance)
        if target and target != 'INVOICE' and self._commits_stock(instance):
            raise Conflict({
                'detail': f'Invoice {instance.invoice_number} is posted, so it cannot simply be relabelled. '
                          'Use Sales → Orders → Invoices → Update → "Convert Invoice to Order".',
                'code': 'use_convert_to_order'})

    @staticmethod
    def _remember_order_number(invoice, previous_type, previous_number):
        if (previous_type or '').upper() == 'ORDER' and invoice.document_type == 'INVOICE' \
                and previous_number and invoice.source_order_number != previous_number:
            invoice.source_order_number = previous_number
            Invoice.all_objects.filter(pk=invoice.pk).update(source_order_number=previous_number)

    @transaction.atomic
    def perform_update(self, serializer):
        instance = serializer.instance
        self._lock_for_change(instance, serializer.validated_data.get('document_type') or '')
        previous = self._lifecycle_snapshot(instance)
        previous_number = instance.invoice_number
        was_customer = instance.customer_id
        self._validate_line_discounts()
        splits = self._payment_splits(serializer)
        banks, refs = self._payment_banks(splits)
        # Snapshot what this document had already taken out of stock BEFORE the save changes
        # its type/status or the item list is replaced (serializer.instance is still the
        # pre-edit row here).
        was_committed = self._commits_stock(instance)
        stock_before = self._stock_quantities(instance)
        # Read from the prefetched lines (no query) before they're replaced below.
        had_eye_fees = bool(fee_exam_ids(instance.items.all()))
        # Offer units this document already carried — an edit only re-checks units it adds.
        from apps.company.pricing_rules import document_offer_units
        offers_before = document_offer_units(instance.items.all())
        # The tax each Service Master service on this bill was billed at: re-saving the bill keeps
        # it, so a later Service Master change never re-taxes an existing bill.
        service_tax_before = {str(it.service_id): (Decimal(str(it.tax_rate or 0)), bool(it.tax_inclusive))
                              for it in instance.items.all() if it.service_id}
        # Items / receipts change from here on — drop get_queryset's prefetched copies so every
        # read below sees the new rows.
        instance._prefetched_objects_cache = {}

        data = serializer.validated_data
        # Order → Invoice settlement (New Sale's payment pop-up): the balance collected at delivery,
        # recorded below as today's receipts in the same transaction as the conversion.
        balance = self._balance_receipts(serializer, splits)
        balance_total = sum((amount for amount, _, _ in balance.values()), Decimal('0'))
        extra = {}
        if splits is not None:
            # Total Paid = what was taken at billing (the split) + anything collected against the
            # bill later from the Payments tab, which an edit must not wipe out.
            extra['paid_amount'] = sum(splits.values(), Decimal('0')) + _collected_later_total(instance.pk)
        if balance_total:
            extra['paid_amount'] = extra.get('paid_amount', Decimal(str(instance.paid_amount or 0))) + balance_total
        paid = extra.get('paid_amount', data.get('paid_amount', instance.paid_amount))
        from apps.financial.customer_credits import applied_total
        applied = applied_total(instance.pk)
        if applied and Decimal(str(paid or 0)) < applied:
            # A screen opened before the customer's advance went on the bill.
            paid = extra['paid_amount'] = applied
        extra['status'] = settle_payment_status(
            data.get('status', instance.status), data.get('net_amount', instance.net_amount), paid
        )
        if 'invoice_number' in data:
            # Blank keeps the current number; one another document already has gets a fresh one.
            extra['invoice_number'] = self._free_invoice_number(
                data['invoice_number'] or instance.invoice_number,
                data.get('document_type', instance.document_type),
                exclude_pk=instance.pk,
            )

        invoice = serializer.save(**extra)
        if splits is not None:
            self._sync_billing_receipts(invoice, splits, banks, refs)
        if balance:
            self._record_balance_receipts(invoice, balance)
        # Item list is optional on update (e.g. a status-only PATCH from the Orders tab won't
        # include it) — only replace items when the client actually sent a new list.
        if 'items' in self.request.data:
            # Full edit from New Sale: lines may have been added, removed, re-quantified or
            # swapped for another product, and the document type may have changed. Move stock
            # by the net difference, so an edit never double-deducts or strands stock.
            invoice.items.all().delete()
            self._save_items(invoice, service_tax_before)
            self._enforce_prices(invoice)
            self._enforce_offers(invoice, offers_before)
            self._reconcile_inventory(invoice, stock_before)
        elif not was_committed and self._commits_stock(invoice):
            # Status-only PATCH that turns this into a committed sale (e.g. DRAFT -> PAID).
            # Only on that transition: re-running on every PATCH relied on StockLedger rows for
            # idempotency, and those aren't written when no Warehouse exists, so each payment/
            # delivery update used to deduct the same invoice's stock again.
            self._update_inventory(invoice)
        # Lines added / removed, or the bill cancelled or turned into a quotation: claim or
        # release the deferred eye test fees it carries.
        if had_eye_fees or fee_exam_ids(self.request.data.get('items') or []):
            sync_invoice_eye_test_fees(invoice)
        self._remember_order_number(invoice, previous[0], previous_number)
        self._after_save(invoice, previous=previous)
        if applied:
            self._keep_applied_advance(invoice, was_customer)
        elif previous[1] == 'CANCELLED' and invoice.status != 'CANCELLED':
            # A cancelled bill coming back takes its receipts back from the customer's advances.
            from apps.financial.customer_credits import check_customer_credits
            with accounting_refusals():
                check_customer_credits(invoice.customer, f'Billing {invoice.invoice_number} again')
        self._prefetch_for_response(invoice)

    @staticmethod
    def _keep_applied_advance(invoice, customer_id):
        from apps.financial.dealer_credits import guard_adjusted_invoice
        from apps.financial.posting_rules import invoice_is_live
        before = Invoice(pk=invoice.pk, customer_id=customer_id, invoice_number=invoice.invoice_number)
        with accounting_refusals():
            guard_adjusted_invoice(before, kind='invoice', billing=invoice_is_live(invoice),
                                   total=invoice.net_amount, party_id=invoice.customer_id or '')

    def retrieve(self, request, *args, **kwargs):
        """+ collected_later: what Total Paid holds beyond the billing split. New Sale's edit mode
        shows it as already received instead of putting it back into a pay-mode box, which would
        save the same money a second time."""
        response = super().retrieve(request, *args, **kwargs)
        response.data = {**response.data, 'collected_later': str(_collected_later_total(response.data['id']).quantize(_CENT))}
        return response

    @transaction.atomic
    def perform_destroy(self, instance):
        from apps.financial.dealer_credits import guard_adjusted_invoice
        with accounting_refusals():
            guard_adjusted_invoice(instance, kind='invoice', billing=False)
        # A deleted bill's deferred eye test fees go back to pending for the next sale.
        sync_invoice_eye_test_fees(instance, released=True)
        super().perform_destroy(instance)

    @action(detail=False, methods=['get'], url_path='report')
    def report(self, request):
        """Reports → Sales Report: ?date_from=&date_to=&document_type= — every bill in range with
        its customer, linked eye test, line details, payment and staff (see sales_report.py).
        Unpaged: the client always asks for a bounded date range."""
        # The mixin's branch-scoped rows, without get_queryset's read prefetches (the report
        # prefetches its own, with bank accounts and variant groups joined in).
        from apps.company.cost_visibility import request_can_view_cost

        base = super().get_queryset()
        show_cost = request_can_view_cost(request)
        rows = build_sales_report(report_queryset(base, request.query_params), show_cost=show_cost)
        return Response({'results': rows, 'can_view_cost': show_cost})

    @action(detail=False, methods=['get'], url_path='customer-balances')
    def customer_balances(self, request):
        """Customer Sales Ledger & Balances: one row per customer with what they were billed in
        ?date_from..date_to (Tax Invoices + Orders, cancelled bills left out) and what they owe
        today across ALL their bills — the outstanding is never limited to the date range."""
        from .customer_balances import build_customer_balances

        base = super().get_queryset()
        return Response({'results': build_customer_balances(base, request.query_params)})

    @action(detail=True, methods=['post'], url_path='send-whatsapp',
            permission_classes=[permissions.IsAuthenticated])
    def send_whatsapp(self, request, pk=None):
        # Sales → "Send to WhatsApp" for an Order / Invoice / Quotation (New Sale's saved panel,
        # Orders → Convert to Invoice, Mark as Delivered): the client-built receipt PDF + caption
        # go to the customer's own number on file, same path as the Eye Test send.
        invoice = self.get_object()
        raw_phone = invoice.customer.phone if invoice.customer_id and invoice.customer else ''
        return deliver_whatsapp_pdf(request, raw_phone, f'Receipt_{invoice.invoice_number or invoice.pk}.pdf',
                                    'This bill has no customer phone number on file.')

    @action(detail=True, methods=['get', 'post'], url_path='convert-to-order',
            permission_classes=[permissions.IsAuthenticated])
    def convert_to_order(self, request, pk=None):
        """Convert an accidentally generated invoice back into a customer order. GET: what will
        happen to stock, payments and accounts, or why it can't be done. POST {reason,
        goods_in_shop}: do it (see invoice_reversal.py)."""
        from . import invoice_reversal
        invoice = self.get_object()  # tenant + branch scope
        if request.method == 'GET':
            return Response(invoice_reversal.preview(invoice, request.user))
        _, order, reversal = invoice_reversal.convert_to_order(
            request, invoice.pk, request.data if isinstance(request.data, dict) else {},
            free_number=lambda wanted: self._free_invoice_number(wanted, 'ORDER'))
        order = self.get_queryset().get(pk=order.pk)
        return Response({'order': self.get_serializer(order).data, 'reversal': invoice_reversal.reversal_row(reversal)})

    @action(detail=True, methods=['post'], url_path='convert')
    @transaction.atomic
    def convert(self, request, pk=None):
        """Convert this document in place: Quotation -> Order -> Invoice (or back).

        Keeps the same row/items/history; only re-labels it and, when the target is INVOICE,
        commits stock. Pass {"document_type": "ORDER", "renumber": true} to also mint a fresh
        prefix-matching number.
        """
        invoice = self.get_object()
        target = (request.data.get('document_type') or '').upper()
        if target not in ('QUOTATION', 'ORDER', 'INVOICE'):
            return Response(
                {'detail': 'document_type must be QUOTATION, ORDER or INVOICE'}, status=400
            )
        if target in ('ORDER', 'INVOICE'):
            # A lens can't go to the lab or be billed without its prescription.
            missing = incomplete_lens_lines(invoice)
            if missing:
                return Response({'detail': 'Complete the lens prescription in New Sale first. ' + ' '.join(missing)},
                                status=400)
        self._lock_for_change(invoice, target)
        was_committed = self._commits_stock(invoice)
        previous = self._lifecycle_snapshot(invoice)
        previous_number = invoice.invoice_number
        invoice.document_type = target
        if request.data.get('renumber'):
            invoice.invoice_number = self._mint_invoice_number(target)
        if target == 'ORDER' and not invoice.fulfillment_status:
            invoice.fulfillment_status = 'Order Received'
        # A quotation is saved as DRAFT. Once it's an order or invoice it is a live bill whose
        # status follows what has been paid — and left as DRAFT, a converted invoice would never
        # commit its stock or reach the books.
        if target != 'QUOTATION' and invoice.status == 'DRAFT':
            invoice.status = derive_payment_status(invoice.net_amount, invoice.paid_amount)
        with transaction.atomic():
            invoice.save()
            # A quotation never holds a deferred eye test fee; converting it claims (or, back to
            # a quotation, releases) the fees its lines carry.
            sync_invoice_eye_test_fees(invoice)
            self._remember_order_number(invoice, previous[0], previous_number)
            self._after_save(invoice, previous=previous)
        # Same transaction as the relabelling: a refused stock movement (short, or a lens reserved
        # for another customer) leaves the document exactly as it was.
        if self._commits_stock(invoice) and not was_committed:
            self._update_inventory(invoice)
        return Response(self.get_serializer(invoice).data)

    @action(detail=True, methods=['post'], url_path='order-status')
    def order_status(self, request, pk=None):
        """Confirm Order / Update Order Status: {"status": "ORDER_CONFIRMED", "note": "..."}.
        Not a bill edit — only the lifecycle status moves, and the change is written to history."""
        invoice = self.get_object()
        if not order_lifecycle.is_order(invoice):
            return Response({'detail': 'Only a Sales / Lens Order has an order status.'}, status=400)
        target = order_lifecycle.normalize(request.data.get('status'))
        if not target:
            return Response({'detail': 'Choose a valid order status.',
                             'choices': order_lifecycle.ORDER_STATUSES}, status=400)
        note = str(request.data.get('note') or '').strip()
        current = invoice.order_status or ''
        if current in order_lifecycle.TERMINAL and target != current and not note:
            return Response({'detail': f'This order is {order_lifecycle.label(current)}. Add a note to explain '
                                       'why it is being reopened.'}, status=400)
        with transaction.atomic():
            Invoice.all_objects.select_for_update().filter(pk=invoice.pk).first()
            order_lifecycle.set_status(invoice, target, note=note, actor=actor_from_request(request))
        self._prefetch_for_response(invoice)
        return Response(self.get_serializer(invoice).data)

    @action(detail=True, methods=['get'], url_path='order-history')
    def order_history(self, request, pk=None):
        """View Order History: every lifecycle change, oldest first."""
        invoice = self.get_object()
        from .invoice_reversal import reversal_row
        events = invoice.order_status_events.all().order_by('created_at')
        return Response({
            'id': str(invoice.pk), 'invoice_number': invoice.invoice_number,
            'document_type': invoice.document_type,
            'order_status': invoice.order_status, 'order_status_label': order_lifecycle.label(invoice.order_status),
            'fulfillment_status': invoice.fulfillment_status or '',
            # Converted back to an order: the full correction record, on the invoice and its order.
            'reversals': [reversal_row(r) for r in InvoiceOrderReversal.objects.filter(
                Q(invoice=invoice) | Q(restored_order=invoice)).order_by('created_at')],
            'statuses': [{'value': k, 'label': v} for k, v in order_lifecycle.ORDER_STATUSES],
            'events': [{
                'id': str(e.pk), 'from_status': e.from_status, 'from_label': order_lifecycle.label(e.from_status),
                'to_status': e.to_status, 'to_label': order_lifecycle.label(e.to_status),
                'source': e.source, 'note': e.note, 'actor': e.actor, 'at': e.created_at.isoformat(),
            } for e in events],
        })

    @action(detail=True, methods=['get'], url_path='payment-history')
    def payment_history(self, request, pk=None):
        """Update Invoice → Payment History: every receipt on the bill (date, mode, amount, bank,
        reference), the per-mode summary, the caller's payment permissions and the corrections log.
        ?include_cancelled=1 also lists voided receipts."""
        from .payment_corrections import payment_history, correction_rows
        invoice = self.get_object()
        data = payment_history(invoice, user=request.user,
                               include_cancelled=request.query_params.get('include_cancelled') in ('1', 'true'))
        data['corrections'] = correction_rows([p['id'] for p in data['payments']]) if data['payments'] else []
        return Response(data)

    @action(detail=True, methods=['post'], url_path='add-payments')
    def add_payments(self, request, pk=None):
        """Record money collected now against this bill, one receipt per pay mode (a split
        payment). Body: {payments: [{method, amount, bank_account, reference_no, payment_date}], total}."""
        from .payment_corrections import add_payments, payment_history
        invoice = self.get_object()  # branch scope
        created = add_payments(request, invoice.pk, request.data)
        invoice.refresh_from_db()
        data = payment_history(invoice, user=request.user)
        data['created'] = [str(p.pk) for p in created]
        return Response(data, status=201)

    def _validate_line_discounts(self):
        """Refuse (400, nothing saved) a line whose discount is not a number, is negative, or is
        more than the line's gross (qty x price) — and a `bulk_discount` (New Sale's "Apply
        Discount to All Products" part) that is negative or more than the line's discount it is
        part of. Only lines that send `discount` are checked (POS Billing sends a header discount)."""
        from .bill_math import ZERO, dec, money
        data = self.request.data if isinstance(self.request.data, dict) else {}
        raw_items = data.get('items')
        if not isinstance(raw_items, list):
            return
        tolerance = Decimal('0.005')
        errors = {}
        for idx, raw in enumerate(raw_items):
            if not isinstance(raw, dict) or 'discount' not in raw:
                continue
            name = raw.get('description') or raw.get('name') or f'Line {idx + 1}'
            bad = object()
            disc = dec(raw.get('discount'), default=bad) if raw.get('discount') not in (None, '') else ZERO
            if disc is bad:
                errors[idx] = f'{name}: discount is not a number.'
                continue
            gross = money(dec(raw.get('quantity') or raw.get('qty') or 1) * dec(raw.get('unit_price') or raw.get('price')))
            if disc < 0:
                errors[idx] = f'{name}: discount cannot be negative.'
            elif disc > gross + tolerance:
                errors[idx] = f'{name}: discount {money(disc)} is more than the line amount {gross}.'
            elif raw.get('bulk_discount') not in (None, ''):
                bulk = dec(raw.get('bulk_discount'), default=bad)
                if bulk is bad or bulk < 0:
                    errors[idx] = f'{name}: bulk discount must be a number of zero or more.'
                elif bulk > disc + tolerance:
                    errors[idx] = f'{name}: bulk discount {money(bulk)} is more than the line discount {money(disc)}.'
        if errors:
            raise serializers.ValidationError({
                'items': ' '.join(errors.values()),
                'line_discount_errors': {str(k): v for k, v in errors.items()},
            })
        # The invoice-level Discount (New Sale payment summary, + coupon) is `bill_discount`: it
        # must be a number, not negative, and no more than the lines leave after their own
        # discounts. Refused here rather than trimmed by compute_bill, so the bill never silently
        # differs from what the cashier typed.
        if 'bill_discount' in data and data.get('bill_discount') not in (None, ''):
            bad = object()
            bill_disc = dec(data.get('bill_discount'), default=bad)
            if bill_disc is bad:
                raise serializers.ValidationError({'bill_discount': 'Discount is not a number.'})
            if bill_disc < 0:
                raise serializers.ValidationError({'bill_discount': 'Discount cannot be negative.'})
            room = ZERO
            for raw in raw_items:
                if not isinstance(raw, dict):
                    continue
                gross = money(dec(raw.get('quantity') or raw.get('qty') or 1) * dec(raw.get('unit_price') or raw.get('price')))
                own = min(max(money(dec(raw.get('discount'))), ZERO), max(gross, ZERO))
                room += max(gross - own, ZERO)
            if money(bill_disc) > room:   # both in paise already
                raise serializers.ValidationError({
                    'bill_discount': f'Discount {money(bill_disc)} is more than the amount left to discount ({money(room)}).'})

    def _payment_splits(self, serializer):
        """Validated {mode: Decimal} from the request's `payment_splits` (New Sale's Cash / Card /
        UPI / Bank boxes), or None when the client didn't send one (POS Billing, status-only
        PATCHes). Refuses a split that adds up to more than the bill's net payable: change handed
        back is not money the shop keeps."""
        raw = self.request.data.get('payment_splits')
        if raw is None:
            return None
        if not isinstance(raw, dict):
            raise serializers.ValidationError({'payment_splits': 'Expected {cash, card, upi, bank} amounts.'})
        splits = {}
        for key, label, _ in BILLING_PAY_MODES:
            try:
                amount = Decimal(str(raw.get(key) or 0)).quantize(_CENT)
            except (InvalidOperation, TypeError, ValueError):
                raise serializers.ValidationError({'payment_splits': f'{label} amount is not a number.'})
            if amount < 0:
                raise serializers.ValidationError({'payment_splits': f'{label} amount cannot be negative.'})
            splits[key] = amount

        # The server prices the bill itself when the client re-sends it (see _price_items).
        net = self._server_net(serializer.instance)
        if net is None:
            net = serializer.validated_data.get('net_amount')
        if net is None:
            net = serializer.instance.net_amount if serializer.instance is not None else 0
        net = Decimal(str(net or 0))
        total = sum(splits.values(), Decimal('0'))
        if total > net + _CENT:
            raise serializers.ValidationError({
                'payment_splits': f'Total paid ₹{total} is more than the net payable ₹{net.quantize(_CENT)}. '
                                  'Record only what the shop keeps; hand the rest back as change.'
            })
        return splits

    def _payment_banks(self, splits=None):
        """({card, upi, bank}: validated bank ledger, {card, upi, bank}: Reference / UTR no.).

        A bank of None posts to the mode's default role mapping. When the screen sends
        `payment_banks` (New Sale, POS Billing), every Card / UPI / Bank Transfer amount must name
        its bank: the debit goes straight to that ledger in Accounts / Financial reports."""
        from apps.financial.models import ChartOfAccount
        sent = 'payment_banks' in self.request.data
        raw = self.request.data.get('payment_banks') or {}
        if not isinstance(raw, dict):
            raise serializers.ValidationError({'payment_banks': 'Expected {card, upi, bank} bank account ids.'})
        raw_refs = self.request.data.get('payment_references') or {}
        if not isinstance(raw_refs, dict):
            raise serializers.ValidationError({'payment_references': 'Expected {card, upi, bank} reference numbers.'})
        labels = {key: label for key, label, _ in BILLING_PAY_MODES}
        banks, refs = {}, {}
        for key in BANK_PAY_MODES:
            ref = str(raw_refs.get(key) or '').strip()
            if len(ref) > 80:
                raise serializers.ValidationError({'payment_references': f'{labels[key]} reference is longer than 80 characters.'})
            refs[key] = ref
            value = raw.get(key)
            if not value:
                if sent and splits is not None and splits.get(key, Decimal('0')) > 0:
                    raise serializers.ValidationError({
                        'payment_banks': f'Select the bank account the {labels[key]} payment was deposited into.'
                    })
                banks[key] = None
                continue
            acc = ChartOfAccount.objects.filter(pk=value).first() if _is_uuid(value) else None
            if acc is None:
                raise serializers.ValidationError({'payment_banks': f'Unknown bank account for {labels[key]}.'})
            try:
                banks[key] = validate_bank_account(acc)
            except serializers.ValidationError as exc:
                raise serializers.ValidationError({'payment_banks': exc.detail})
        return banks, refs

    def _balance_receipts(self, serializer, splits):
        """{mode: (amount, bank ledger, reference)} from the request's `balance_receipts` — the
        balance collected when an Order is billed (New Sale's settlement pop-up). Empty when not
        sent. Shape: {"cash": 100, "upi": {"amount": 50, "bank_account": id, "reference": "UTR"}}.

        These are real receipts dated today, kept apart from the BILLING split so the advance
        taken at booking keeps its own date and bank. Card / UPI / Bank need a bank, and the
        advance + earlier receipts + this balance may not exceed the net payable."""
        from apps.financial.models import ChartOfAccount
        raw = self.request.data.get('balance_receipts')
        if not raw:
            return {}
        if not isinstance(raw, dict):
            raise serializers.ValidationError({'balance_receipts': 'Expected {cash, card, upi, bank} amounts.'})
        labels = {key: label for key, label, _ in BILLING_PAY_MODES}
        out = {}
        for key, label, _ in BILLING_PAY_MODES:
            entry = raw.get(key)
            if entry in (None, '', 0):
                continue
            if not isinstance(entry, dict):
                entry = {'amount': entry}
            try:
                amount = Decimal(str(entry.get('amount') or 0)).quantize(_CENT)
            except (InvalidOperation, TypeError, ValueError):
                raise serializers.ValidationError({'balance_receipts': f'{label} amount is not a number.'})
            if amount < 0:
                raise serializers.ValidationError({'balance_receipts': f'{label} amount cannot be negative.'})
            if amount == 0:
                continue
            bank = None
            ref = ''
            if key in BANK_PAY_MODES:
                value = entry.get('bank_account')
                acc = ChartOfAccount.objects.filter(pk=value).first() if _is_uuid(value) else None
                if acc is None:
                    raise serializers.ValidationError({
                        'balance_receipts': f'Select the bank account the {labels[key]} payment was deposited into.'
                    })
                try:
                    bank = validate_bank_account(acc)
                except serializers.ValidationError as exc:
                    raise serializers.ValidationError({'balance_receipts': exc.detail})
                ref = str(entry.get('reference') or '').strip()
                if len(ref) > 80:
                    raise serializers.ValidationError({'balance_receipts': f'{label} reference is longer than 80 characters.'})
            out[key] = (amount, bank, ref)
        if not out:
            return {}

        instance = serializer.instance
        net = serializer.validated_data.get('net_amount', instance.net_amount)
        net = Decimal(str(net or 0))
        already = (sum(splits.values(), Decimal('0')) + _collected_later_total(instance.pk)
                   if splits is not None else Decimal(str(instance.paid_amount or 0)))
        total = sum((a for a, _, _ in out.values()), Decimal('0'))
        if already + total > net + _CENT:
            raise serializers.ValidationError({
                'balance_receipts': f'Collecting ₹{total} would take Total Paid to ₹{(already + total).quantize(_CENT)}, '
                                    f'more than the net payable ₹{net.quantize(_CENT)}.'
            })
        return out

    def _record_balance_receipts(self, invoice, balance):
        """One receipt per mode for the balance collected at delivery. Blank source = "collected
        later", so it counts in Total Paid on top of the BILLING split (already added to
        paid_amount by perform_update) and a later New Sale edit leaves it alone."""
        customer = invoice.customer
        customer_name = invoice.customer_name or (customer.name if customer else '') or 'Walk-in Customer'
        labels = {key: (label, code) for key, label, code in BILLING_PAY_MODES}
        for key, (amount, bank, ref) in balance.items():
            label, code = labels[key]
            Payment.objects.create(
                invoice=invoice, customer=customer, customer_name=customer_name,
                amount=amount, method=label, bank_account=bank, reference_no=ref,
                receipt_no=self._billing_receipt_no(invoice, f'{code}-BAL'),
                payment_date=timezone.localdate(), status='Completed', branch=invoice.branch,
            )

    _SEQUENCE_TYPE = {'INVOICE': 'SALES_INVOICE', 'ORDER': 'SALES_ORDER', 'QUOTATION': 'QUOTATION'}

    def _sequence_number(self, doc_type):
        """The configured sequence's next number, or None when the type isn't system-numbered."""
        from apps.company.numbering import issue_number
        return issue_number(self._SEQUENCE_TYPE.get((doc_type or 'INVOICE').upper(), 'SALES_INVOICE'),
                            lambda n: Invoice.all_objects.filter(invoice_number=n).exists())

    def _mint_invoice_number(self, doc_type):
        """The configured sequence's next number; without one, a free PREFIX-YYYY-NNNN number (the
        shape New Sale shows), widening the random part if the year's 4-digit space is getting
        crowded. all_objects: a soft-deleted document still holds its number in the UNIQUE column."""
        seq = self._sequence_number(doc_type)
        if seq:
            return seq
        prefix = self._doc_prefix(doc_type)
        year = time.localtime().tm_year
        for digits in (4, 4, 4, 5, 5, 6, 6, 6):
            low = 10 ** (digits - 1)
            candidate = f"{prefix}-{year}-{low + secrets.randbelow(9 * low)}"
            if not Invoice.all_objects.filter(invoice_number=candidate).exists():
                return candidate
        return f"{prefix}-{uuid.uuid4().hex[:12].upper()}"

    def _free_invoice_number(self, requested, doc_type, exclude_pk=None):
        """The requested number when no other document has it, otherwise a freshly minted one."""
        requested = (requested or '').strip()
        if requested:
            taken = Invoice.all_objects.filter(invoice_number=requested)
            if exclude_pk is not None:
                taken = taken.exclude(pk=exclude_pk)
            if not taken.exists():
                return requested
        return self._mint_invoice_number(doc_type)

    def _billing_receipt_no(self, invoice, code):
        receipt_no = f"RCP-{invoice.invoice_number}-{code}"
        # all_objects: a voided (soft-deleted) receipt still holds its number in the UNIQUE column.
        if len(receipt_no) > 50 or Payment.all_objects.filter(receipt_no=receipt_no).exists():
            receipt_no = f"RCP-{uuid.uuid4().hex[:10].upper()}"
        return receipt_no

    def _sync_billing_receipts(self, invoice, splits, banks=None, refs=None):
        """Keep one BILLING receipt per pay mode in step with the bill's split. Each receipt posts
        its own Dr Cash-or-Bank / Cr Receivable entry (signals.py), so cash and card/UPI/bank
        takings land in the right account. Receipts recorded later from the Payments tab (no
        source) are left alone."""
        existing = {}
        for p in invoice.payments.filter(source=BILLING_SOURCE):
            existing.setdefault(_pay_mode_key(p.method), []).append(p)

        customer = invoice.customer
        customer_name = invoice.customer_name or (customer.name if customer else '') or 'Walk-in Customer'
        for key, label, code in BILLING_PAY_MODES:
            amount = splits.get(key, Decimal('0'))
            rows = existing.get(key, [])
            # Several receipts on one mode (a Payment History correction moved one onto a mode the
            # bill already had) that still add up to the split: leave each as recorded, never
            # merge them into one (that would void a corrected receipt and re-post its journal).
            if (amount > 0 and len(rows) > 1 and all(p.method == label for p in rows)
                    and sum((Decimal(str(p.amount or 0)) for p in rows), Decimal('0')).quantize(_CENT) == amount):
                for p in rows:
                    if p.customer_id != (customer.pk if customer else None) or p.customer_name != customer_name:
                        p.customer, p.customer_name = customer, customer_name
                        p.save()
                continue
            # Only a row already carrying the exact label is updated in place; anything else is
            # voided and re-issued, so a changed label can't leave its journal entry on the
            # wrong (Cash vs Bank) account.
            keep = next((p for p in rows if p.method == label), None) if amount > 0 else None
            for p in rows:
                if p is not keep:
                    _void_receipt(p)
            if amount <= 0:
                continue
            if keep is None:
                keep = Payment(
                    invoice=invoice, source=BILLING_SOURCE, method=label,
                    receipt_no=self._billing_receipt_no(invoice, code),
                    payment_date=invoice.invoice_date, branch=invoice.branch,
                )
            keep.amount = amount
            keep.bank_account = (banks or {}).get(key)
            keep.reference_no = (refs or {}).get(key, '') if key in BANK_PAY_MODES else ''
            keep.status = 'Completed'
            keep.customer = customer
            keep.customer_name = customer_name
            keep.save()

    def _save_items(self, invoice, previous_service_tax=None):
        # `items` is read-only on the serializer (see InvoiceSerializer) since ModelSerializer
        # can't write a reverse-FK nested list on its own — read the raw list straight from the
        # request body instead.
        from apps.products.models import Product

        raw_items = self.request.data.get('items') or []
        # The product pickers can still surface legacy localStorage-only items whose id is not a
        # real Product UUID (see the "local vs backend product ids" gotcha). Passing one straight
        # to product_id raises and 500s the whole sale. One query checks every line's product
        # (each lookup is a network round trip on the hosted database); an unknown one is re-linked
        # by its code or the save is refused — never kept as a stock-less description line.
        wanted = {str(raw.get('product')) for raw in raw_items if _is_uuid(raw.get('product'))}
        known = {str(pk): extra for pk, extra in Product.objects.filter(pk__in=wanted).values_list('pk', 'extra_data')} \
            if wanted else {}
        raw_items = _relink_unknown_products(raw_items, known)
        # Pricing offer each line was sold under (offer barcode scanned / offer price applied).
        # Only real offers are linked; _enforce_offers then checks they fit the line's product.
        from apps.company.models import PricingOffer

        def offer_of(raw):
            return str(raw.get('pricing_offer') or raw.get('pricingOffer') or '')
        wanted_offers = {offer_of(raw) for raw in raw_items if _is_uuid(offer_of(raw))}
        known_offers = {str(pk) for pk in PricingOffer.all_objects.filter(pk__in=wanted_offers)
                        .values_list('pk', flat=True)} if wanted_offers else set()

        # Spectacle-lens lines carry a selling unit (Pair / Piece) and a per-eye prescription. An
        # Order or Invoice needs the prescription complete; a Quotation only needs what was entered
        # to be valid. Raising here rolls the whole save back (both callers are atomic).
        requires_complete = invoice.document_type in ('ORDER', 'INVOICE')
        lens = []
        for raw in raw_items:
            cleaned = clean_lens_line(raw, requires_complete)
            if cleaned is not None:
                key = str(raw.get('product'))
                unit = str((known.get(key) or {}).get('lens_stock_unit') or '').upper()
                cleaned['lens_details'] = {**cleaned['lens_details'],
                                           'stock_unit': unit if unit in SELLING_UNITS else PAIR}
            lens.append(cleaned or {})

        # Service lines link to a Service Master row only when it is one of this store's (an
        # out-of-date picker id must not break the FK) — the row also gives the line its tax.
        wanted_services = {str(raw.get('service')) for raw in raw_items if _is_uuid(raw.get('service'))}
        services = {str(svc.pk): svc for svc in Service.all_objects.filter(pk__in=wanted_services)} \
            if wanted_services else {}

        # bulk_create skips InvoiceItem's post_save, which only re-queues the invoice's journal —
        # already queued by the invoice's own save, and booked after commit with these lines.
        items = [
            InvoiceItem(
                invoice=invoice,
                product_id=str(raw.get('product')) if str(raw.get('product')) in known else None,
                service_id=str(raw.get('service')) if str(raw.get('service')) in services else None,
                item_type=raw.get('item_type') or raw.get('itemType') or 'PRODUCT',
                service_details=raw.get('service_details') or raw.get('serviceDetails') or None,
                description=raw.get('description') or raw.get('name') or '',
                power=raw.get('power') or '',
                quantity=raw.get('quantity') or raw.get('qty') or 1,
                unit_price=raw.get('unit_price') or raw.get('price') or 0,
                tax_rate=raw.get('tax_rate') or raw.get('taxPercent') or 0,
                tax_amount=raw.get('tax_amount') or raw.get('tax') or 0,
                subtotal=raw.get('subtotal') or raw.get('total') or 0,
                pricing_offer_id=offer_of(raw) if offer_of(raw) in known_offers else None,
                **lens_fields,
            )
            for raw, lens_fields in zip(raw_items, lens)
        ]
        self._price_items(invoice, items, raw_items, services, previous_service_tax or {})
        for number, item in enumerate(items, 1):
            item.line_no = number
        InvoiceItem.objects.bulk_create(items)

    @staticmethod
    def _bill_lines(raw_items, services, previous_service_tax, service_ids=None):
        """The bill_math input for each raw line: qty, price, own discount (Rs), tax rate and
        inclusive flag — the Service Master's (or the rate an edited bill already billed the
        service at) for a service line, the client's for anything else."""
        from apps.company.localization import get_preference

        from .bill_math import ZERO, dec, service_tax_config

        tax_on = get_preference('tax_enabled') is not False
        lines = []
        for idx, raw in enumerate(raw_items):
            sid = service_ids[idx] if service_ids is not None else (
                str(raw.get('service')) if str(raw.get('service')) in services else None)
            inclusive = bool(raw.get('tax_inclusive'))
            rate = dec(raw.get('tax_rate') or raw.get('taxPercent'))
            if sid:
                if sid in previous_service_tax:
                    rate, inclusive = previous_service_tax[sid]
                else:
                    _, rate, tax_type = service_tax_config(services[sid])
                    inclusive = tax_type == 'INCLUSIVE'
                    if not tax_on:
                        rate, inclusive = ZERO, False
            lines.append({'qty': raw.get('quantity') or raw.get('qty') or 1,
                          'price': raw.get('unit_price') or raw.get('price') or 0,
                          'discount': dec(raw.get('discount')), 'rate': rate, 'inclusive': inclusive,
                          'has_disc': 'discount' in raw,
                          # New Sale: the part of `discount` from "Apply Discount to All Products".
                          'bulk': dec(raw.get('bulk_discount')), 'has_bulk': 'bulk_discount' in raw})
        return lines

    def _server_net(self, instance=None):
        """The net payable the server will store for this request, or None when the request
        doesn't re-price the bill (no `bill_discount` + `items`)."""
        data = self.request.data if isinstance(self.request.data, dict) else {}
        if 'bill_discount' not in data or 'items' not in data:
            return None
        from .bill_math import compute_bill, dec
        raw_items = data.get('items') or []
        wanted = {str(raw.get('service')) for raw in raw_items if _is_uuid(raw.get('service'))}
        services = {str(svc.pk): svc for svc in Service.all_objects.filter(pk__in=wanted)} if wanted else {}
        previous = {}
        if instance is not None:
            previous = {str(it.service_id): (Decimal(str(it.tax_rate or 0)), bool(it.tax_inclusive))
                        for it in instance.items.all() if it.service_id}
        _, totals = compute_bill(self._bill_lines(raw_items, services, previous), dec(data.get('bill_discount')))
        return totals['net']

    def _price_items(self, invoice, items, raw_items, services, previous_service_tax):
        """The server's say on a bill's money (apps/sales/bill_math.py).

        Service lines take their tax from the Service Master (Tax Applicable OFF = 0%) — or, when
        an edit re-saves a service the bill already carried, the rate it was billed at, so editing
        an old bill never re-taxes it. A client that sends `bill_discount` (New Sale) gets every
        line and the header totals recomputed here: the bill-level discount is spread over the
        lines so tax is charged on the discounted amount, and discount_amount carries ALL the
        discounts, which is what the journal's Discount Allowed line books.

        Older clients (no `bill_discount`) keep their figures; only a header discount that left out
        the bill-level discount is made whole, so the journal still shows the discount."""
        from .bill_math import ZERO, compute_bill, dec, money

        data = self.request.data if isinstance(self.request.data, dict) else {}
        lines = self._bill_lines(raw_items, services, previous_service_tax,
                                 service_ids=[it.service_id for it in items])

        if 'bill_discount' in data:
            priced, totals = compute_bill(lines, dec(data.get('bill_discount')))
            for it, res, line in zip(items, priced, lines):
                it.tax_rate = res['rate']
                it.tax_inclusive = res['inclusive']
                it.discount_amount = res['discount']
                it.bill_discount_share = res['bill_share']
                # Inside discount_amount, never on top of it (capped at it).
                it.bulk_discount_share = min(max(money(line['bulk']), ZERO), res['discount']) \
                    if line['has_bulk'] else None
                it.tax_amount = res['tax']
                it.subtotal = res['total']
            header = {'total_amount': totals['gross'], 'discount_amount': totals['discount'],
                      'bill_discount': totals['bill_discount'], 'tax_amount': totals['tax'],
                      'net_amount': totals['net']}
        else:
            for it, line in zip(items, lines):
                if line['has_disc']:
                    it.discount_amount = money(line['discount'])
                    if line['has_bulk']:
                        it.bulk_discount_share = min(max(money(line['bulk']), ZERO), it.discount_amount)
            header = {}
            if lines and all(l['has_disc'] for l in lines):
                line_disc = sum((money(l['discount']) for l in lines), ZERO)
                bill_disc = max(sum((money(it.subtotal) for it in items), ZERO) - money(invoice.net_amount), ZERO)
                if line_disc + bill_disc > money(invoice.discount_amount) + Decimal('0.009'):
                    header = {'discount_amount': line_disc + bill_disc, 'bill_discount': bill_disc}

        changed = [f for f, v in header.items() if money(getattr(invoice, f)) != v or getattr(invoice, f) is None]
        if changed:
            for f in changed:
                setattr(invoice, f, header[f])
            fields = list(changed)
            if 'net_amount' in changed and invoice.status not in ('DRAFT', 'CANCELLED'):
                invoice.status = settle_payment_status(invoice.status, invoice.net_amount, invoice.paid_amount)
                fields.append('status')
            invoice.save(update_fields=fields + ['updated_at'] if hasattr(invoice, 'updated_at') else fields)

    def _enforce_prices(self, invoice):
        """Settings → Pricing Rules & Offers: refuse (400 `below_cost`, whole save rolled back) a
        line sold under its cost / minimum-margin floor, unless a manager approved it."""
        from apps.company.pricing_rules import enforce_line_prices
        enforce_line_prices(self.request, self.request.data.get('items') or [],
                            invoice.net_amount, invoice.tax_amount, invoice.invoice_number)

    def _enforce_offers(self, invoice, before=None):
        """Settings → Pricing Rules & Offers: offer-tagged lines may not sell more offer units than
        the offer has left (400 `offer_exhausted`; whole save rolled back)."""
        from apps.company.pricing_rules import enforce_offer_lines
        enforce_offer_lines(invoice, before)

    def _update_inventory(self, invoice):
        # Deduct stock from the invoice's branch (falls back to the default branch for rows
        # created before Multi-Branch existed). adjust_branch_stock_many keeps BranchStock,
        # Product.stock and the StockLedger audit row consistent in a fixed handful of queries
        # however many lines the bill has.
        from apps.company.models import Branch
        from apps.products.models import Product
        branch = invoice.branch or Branch.get_default()

        # Custom/ad-hoc lines (no matching Product row) have nothing to deduct stock from. A
        # product on several lines is deducted once for their combined quantity — the same total
        # _stock_quantities later reconciles an edit against.
        totals = self._stock_quantities(invoice, force=True)
        already = set(StockLedger.objects.filter(reference_id=invoice.id, product_id__in=totals)
                      .values('product_id').annotate(net=Sum('quantity')).filter(net__lt=0)
                      .values_list('product_id', flat=True)) if totals else set()
        products = Product.objects.in_bulk([pk for pk in totals if pk not in already])
        adjust_branch_stock_many(
            {product: -totals[pk] for pk, product in products.items()},
            branch,
            enforce_stock=self._enforce_stock(),
            guard=self._lens_guard(invoice),
            append=True,
            ledger={
                'transaction_type': 'OUT',
                'reference_id': invoice.id,
                'notes': f"Sold via Invoice {invoice.invoice_number}",
                'reference_number': invoice.invoice_number,
            },
        )

    def _lens_guard(self, invoice, before=None):
        """Lenses reserved for another customer's order never leave on this bill, whatever the
        negative-stock setting says (purchasing/lens_allocation.py)."""
        from apps.purchasing.lens_allocation import guard_for_invoice
        return guard_for_invoice(invoice, before=before, override=not self._enforce_stock())

    def _enforce_stock(self):
        """Refuse a sale that would take stock below zero (when Settings disallows negative
        stock) — unless a Super Admin / Administrator explicitly overrides it for this request."""
        from apps.billing.views import user_role
        from apps.company.store_profile import STORE_SETTINGS_ROLES
        data = self.request.data if isinstance(self.request.data, dict) else {}
        return not (data.get('override_negative_stock') is True
                    and user_role(self.request.user) in STORE_SETTINGS_ROLES)

    def _stock_quantities(self, invoice, force=False):
        """{product_id: total qty} this document currently holds out of stock — empty when it
        doesn't commit stock (quotation, order, draft, cancelled) unless `force`."""
        if not force and not self._commits_stock(invoice):
            return {}
        # Lens lines count in the product's stock unit (pairs or pieces) — see lens_units.
        return stock_units_by_product(invoice.items.all())

    def _reconcile_inventory(self, invoice, before):
        """After an edit, move stock by the difference between what the document held before
        (`before`, from _stock_quantities) and what it holds now: added qty / new products are
        deducted, reduced qty / removed products go back on the shelf. Also covers a type change
        made while editing (an Invoice re-saved as an Order returns its stock, and vice versa)."""
        from apps.company.models import Branch
        from apps.products.models import Product

        after = self._stock_quantities(invoice)
        deltas = {pk: after.get(pk, 0) - before.get(pk, 0) for pk in set(before) | set(after)}
        deltas = {pk: d for pk, d in deltas.items() if d}
        if not deltas:
            return
        branch = invoice.branch or Branch.get_default()
        products = Product.objects.in_bulk(list(deltas))
        # Batched per direction: the ledger row's transaction type differs for stock going out
        # (added / raised lines) and coming back (removed / reduced lines).
        for direction, keep in (('OUT', lambda d: d > 0), ('IN', lambda d: d < 0)):
            adjust_branch_stock_many(
                {product: -deltas[pk] for pk, product in products.items() if keep(deltas[pk])},
                branch,
                enforce_stock=direction == 'OUT' and self._enforce_stock(),
                guard=self._lens_guard(invoice, before) if direction == 'OUT' else None,
                append=True,   # every correcting movement is on the stock ledger, not just the first
                ledger={
                    'transaction_type': direction,
                    'reference_id': invoice.id,
                    'notes': f"Invoice {invoice.invoice_number} edited",
                    'reference_number': invoice.invoice_number,
                },
            )

def _relink_unknown_products(raw_items, known):
    """Lines whose `product` is not one of this client's products (`known` = {id: extra_data},
    updated in place).

    The pickers used to merge a browser-cached product list into the server's, so a line could
    carry an id from a stale cache: a product deleted since, a copy left by another account signed
    in on the same browser, or a browser-only import. Such a line used to be saved as a plain
    description — the bill went through and stock silently never moved. Re-link it by its barcode
    / item code when exactly one of this client's products matches (the ORM scopes the lookup to
    the tenant); otherwise refuse the save (400 `unknown_product`) so the user refreshes and
    re-picks it."""
    from apps.products.models import Product

    def ref(raw):
        value = raw.get('product')
        return '' if value in (None, '') else str(value).strip()

    code_keys = ('barcode', 'sku', 'product_code')
    stale = [i for i, raw in enumerate(raw_items)
             if ref(raw) and ref(raw) not in known
             and str(raw.get('item_type') or raw.get('itemType') or 'PRODUCT').upper() != 'SERVICE']
    if not stale:
        return raw_items
    codes = {str(raw_items[i].get(k) or '').strip() for i in stale for k in code_keys} - {''}
    matches = {}
    if codes:
        for pk, sku, barcode, second, extra in Product.objects.filter(
                Q(sku__in=codes) | Q(barcode__in=codes) | Q(secondary_barcode__in=codes)
        ).values_list('pk', 'sku', 'barcode', 'secondary_barcode', 'extra_data'):
            for code in {sku, barcode, second} & codes:
                matches.setdefault(code, {})[str(pk)] = extra
    out, unresolved = list(raw_items), []
    for i in stale:
        raw, found = raw_items[i], {}
        for k in code_keys:
            found.update(matches.get(str(raw.get(k) or '').strip(), {}))
        if len(found) == 1:
            (pk, extra), = found.items()
            known[pk] = extra
            out[i] = {**raw, 'product': pk}
        else:
            unresolved.append(str(raw.get('description') or raw.get('name') or ref(raw)))
    if unresolved:
        raise serializers.ValidationError({
            'detail': "These items are not in this store's product list (the screen showed an "
                      'out-of-date copy), so their stock could not be updated: '
                      + ', '.join(unresolved) + '. Refresh the page and add them again.',
            'code': 'unknown_product',
            'items': unresolved,
        })
    return out


class PaymentViewSet(ManagedDeleteMixin, BranchScopedViewSetMixin, viewsets.ModelViewSet):
    delete_policy = 'sales.payment'  # DELETE goes through Delete Management (apps.deletions)
    legacy_delete_action = 'void'
    queryset = Payment.objects.all()
    serializer_class = PaymentSerializer
    pagination_class = SalesListPagination
    permission_classes = [permissions.AllowAny]
    # A receipt raises its bill's Total Paid: it may only be recorded against a bill the caller's
    # branches cover (never another branch's, nor an unassigned one for a restricted user).
    branch_parent_fields = ('invoice',)

    @transaction.atomic
    def perform_create(self, serializer):
        receipt_no = serializer.validated_data.get('receipt_no')
        if not receipt_no:
            receipt_no = f"RCP-{int(time.time()) % 1000000}"
            # The time-based number repeats (same second / wrap-around) and the UNIQUE column then
            # refused the receipt. all_objects: a voided receipt still holds its number.
            if Payment.all_objects.filter(receipt_no=receipt_no).exists():
                receipt_no = f"RCP-{uuid.uuid4().hex[:10].upper()}"
        refund = (serializer.validated_data.get('amount') or 0) < 0
        owner = lock_receipt_customer(Payment(customer=serializer.validated_data.get('customer'))) if refund else None
        payment = serializer.save(receipt_no=receipt_no, **self._branch_stamp_kwargs(serializer))
        if refund:
            keep_receipt_advance(owner, 'This refund')
        # Money collected against a bill raises that bill's Total Paid.
        _shift_invoice_paid(*_later_receipt_share(payment))

    # A live receipt on a bill is corrected only through POST payments/<id>/correct/ (permission,
    # reason, PaymentCorrection audit row, journal reversed + re-posted). A plain PUT / PATCH of
    # these fields would overwrite the original silently, so it is refused.
    AUDITED_FIELDS = ('method', 'amount', 'payment_date', 'bank_account', 'reference_no')

    @transaction.atomic
    def perform_update(self, serializer):
        from .payment_corrections import Conflict, is_live
        inst = serializer.instance
        if inst.invoice_id and is_live(inst):
            changed = [f for f in self.AUDITED_FIELDS
                       if f in serializer.validated_data and serializer.validated_data[f] != getattr(inst, f)]
            if changed:
                raise Conflict({
                    'detail': 'A payment on a bill is corrected from Update Invoice → Payment History '
                              '(it keeps the original in the audit history and re-posts the accounts).',
                    'code': 'use_payment_correction', 'fields': changed,
                    'endpoint': f'/api/sales/payments/{inst.pk}/correct/',
                })
        old_invoice, old_amount = _later_receipt_share(serializer.instance)
        owner = lock_receipt_customer(inst)
        payment = serializer.save()
        keep_receipt_advance(owner, f"Changing {inst.receipt_no or 'this receipt'}")
        new_invoice, new_amount = _later_receipt_share(payment)
        if old_invoice == new_invoice:
            _shift_invoice_paid(new_invoice, new_amount - old_amount)
        else:
            _shift_invoice_paid(old_invoice, -old_amount)
            _shift_invoice_paid(new_invoice, new_amount)

    @transaction.atomic
    def perform_destroy(self, instance):
        invoice_id, amount = _later_receipt_share(instance)
        owner = lock_receipt_customer(instance)
        instance.delete()
        keep_receipt_advance(owner, f"Deleting {instance.receipt_no or 'this receipt'}")
        _shift_invoice_paid(invoice_id, -amount)

    @action(detail=True, methods=['post'], url_path='correct')
    def correct(self, request, pk=None):
        """Correct this saved receipt in place — pay mode, bank, reference, date (amount: finance
        roles only). Body: {method, bank_account, reference_no, payment_date, amount, reason,
        expected_updated_at}. The journal is reversed and re-posted in the same transaction; the
        bill's Total Paid moves only when the amount changes. Returns the bill's payment history."""
        from .payment_corrections import correct_payment, payment_history, correction_rows
        payment = self.get_object()  # branch scope
        payment, correction = correct_payment(request, payment.pk, request.data)
        invoice = Invoice.all_objects.get(pk=payment.invoice_id)
        data = payment_history(invoice, user=request.user)
        data['corrections'] = correction_rows([p['id'] for p in data['payments']]) if data['payments'] else []
        data['changed'] = correction is not None
        data['correction'] = str(correction.pk) if correction else None
        return Response(data)

    @action(detail=True, methods=['get'], url_path='corrections')
    def corrections(self, request, pk=None):
        """View History: this receipt's corrections, newest first."""
        from .payment_corrections import correction_rows
        payment = self.get_object()
        return Response({'payment': str(payment.pk), 'receipt_no': payment.receipt_no or '',
                         'corrections': correction_rows([payment.pk])})

def _next_service_code():
    """Next 'SRVnnn' code, derived from the highest existing one (checks all_objects so a
    soft-deleted service's code isn't reused). Good enough for a single-till optical shop;
    ServiceViewSet.perform_create still retries on the unique constraint if two collide."""
    from django.db.models import Max
    last = Service.all_objects.aggregate(m=Max('service_code'))['m']
    n = 0
    if last and str(last).upper().startswith('SRV'):
        try:
            n = int(str(last)[3:])
        except (TypeError, ValueError):
            n = 0
    return f"SRV{n + 1:03d}"


DEFAULT_SERVICES = (
    ('SRV001', 'Frame Repair', 'Repair of broken hinge, temple or frame front', 250),
    ('SRV002', 'Frame Fitting', 'Fitting and alignment of new spectacles', 100),
    ('SRV003', 'Frame Adjustment', 'Re-adjustment of frame for comfortable fit', 50),
    ('SRV004', 'Cleaning Service', 'Ultrasonic cleaning of frame and lenses', 50),
    ('SRV005', 'Parts Replacement', 'Replacement of nose pads, screws or temple tips', 0),
)


def seed_default_services():
    """The common optical services, for the current tenant, when it has none (one bulk insert).
    Called by client onboarding and lazily by the service list."""
    if Service.all_objects.exists():
        return 0
    Service.objects.bulk_create([
        # Tax OFF / 0% — the administrator switches tax on per service when it applies.
        Service(service_code=code, name=name, description=desc, default_price=price,
                tax_applicable=False, tax_percentage=0, category='Optical Service')
        for code, name, desc, price in DEFAULT_SERVICES])
    return len(DEFAULT_SERVICES)


class ServiceViewSet(viewsets.ModelViewSet):
    queryset = Service.objects.all()
    serializer_class = ServiceSerializer
    permission_classes = [permissions.AllowAny]

    def get_queryset(self):
        # Seed the common optical services once so the New Sale service picker and the
        # Service Master both open with a usable list instead of a blank table.
        if not Service.objects.exists():
            seed_default_services()
        return Service.objects.all()

    def perform_create(self, serializer):
        service_code = serializer.validated_data.get('service_code')
        if not service_code or Service.all_objects.filter(service_code=service_code).exists():
            service_code = _next_service_code()
        attempts_left = 3
        while True:
            try:
                with transaction.atomic():
                    serializer.save(service_code=service_code)
                return
            except IntegrityError:
                attempts_left -= 1
                if attempts_left <= 0:
                    raise
                service_code = _next_service_code()


import os
import requests
from rest_framework.decorators import api_view, permission_classes
from rest_framework.response import Response

@api_view(['POST'])
@permission_classes([permissions.AllowAny])
def send_whatsapp_automated_bg(request):
    """
    Automated Background WhatsApp Dispatch Gateway.
    Supports Meta WhatsApp Cloud API and Twilio API for direct phone delivery.
    """
    phone = request.data.get('phone', '')
    message = request.data.get('message', '')
    patient_name = request.data.get('patient', '')
    msg_type = request.data.get('type', 'confirmation')

    meta_token = os.environ.get('WHATSAPP_CLOUD_API_TOKEN', '')
    meta_phone_id = os.environ.get('WHATSAPP_PHONE_ID', '')
    
    twilio_sid = os.environ.get('TWILIO_ACCOUNT_SID', '')
    twilio_auth = os.environ.get('TWILIO_AUTH_TOKEN', '')
    twilio_phone = os.environ.get('TWILIO_WHATSAPP_NUMBER', '')

    api_sent = False
    api_provider = "System Dispatcher"

    # Meta Cloud API Integration
    if meta_token and meta_phone_id:
        try:
            url = f"https://graph.facebook.com/v18.0/{meta_phone_id}/messages"
            headers = {
                "Authorization": f"Bearer {meta_token}",
                "Content-Type": "application/json"
            }
            payload = {
                "messaging_product": "whatsapp",
                "to": phone,
                "type": "text",
                "text": { "body": message }
            }
            res = requests.post(url, json=payload, headers=headers, timeout=5)
            if res.status_code == 200:
                api_sent = True
                api_provider = "Meta WhatsApp Cloud API"
        except Exception as e:
            print(f"[WHATSAPP META API ERROR]: {e}")

    # Twilio WhatsApp API Integration
    elif twilio_sid and twilio_auth and twilio_phone:
        try:
            url = f"https://api.twilio.com/2010-04-01/Accounts/{twilio_sid}/Messages.json"
            data = {
                "From": f"whatsapp:{twilio_phone}",
                "To": f"whatsapp:+{phone}",
                "Body": message
            }
            res = requests.post(url, data=data, auth=(twilio_sid, twilio_auth), timeout=5)
            if res.status_code in [200, 201]:
                api_sent = True
                api_provider = "Twilio WhatsApp API"
        except Exception as e:
            print(f"[TWILIO WHATSAPP API ERROR]: {e}")

    print(f"[WHATSAPP DISPATCH] ({api_provider}) Dispatched {msg_type} to {phone} for {patient_name}")
    
    return Response({
        "status": "success",
        "api_sent": api_sent,
        "provider": api_provider,
        "message": f"WhatsApp {msg_type} processed for +{phone}",
        "phone": phone,
        "patient": patient_name
    })


# ==========================================
# WHOLESALE MODULE SERIALIZERS & VIEWSETS
# ==========================================

class DealerSerializer(ModelSerializer):
    class Meta:
        model = Dealer
        fields = '__all__'

    def update(self, instance, validated_data):
        # The posted opening balance changes only through its own screen (financial.party_openings).
        validated_data.pop('opening_balance', None)
        return super().update(instance, validated_data)

class WholesalePriceListSerializer(ModelSerializer):
    class Meta:
        model = WholesalePriceList
        fields = '__all__'

class _WholesaleDocSerializer(ModelSerializer):
    """Shared by Wholesale Orders / Quotations: line items live in `details.items` (the same
    line shape as a Wholesale POS invoice), validated against the product master."""
    dealer_name = serializers.CharField(source='dealer.business_name', read_only=True, default='')
    dealer_code = serializers.CharField(source='dealer.dealer_code', read_only=True, default='')
    branch_name = serializers.CharField(source='branch.name', read_only=True, default=None)

    def validate_details(self, value):
        from .wholesale_orders import validate_items
        if not isinstance(value, dict):
            raise serializers.ValidationError('Must be an object.')
        clean = {k: v for k, v in value.items() if k != 'statusHistory'}  # written by the server only
        return {**clean, 'items': validate_items(value.get('items') or [])}

    def validate_dealer(self, value):
        if value is not None and str(value.status or '').lower() in ('inactive', 'blocked'):
            raise serializers.ValidationError(f'{value.business_name} is {value.status} - pick an active dealer.')
        return value


class WholesaleQuotationSerializer(_WholesaleDocSerializer):
    quotation_number = serializers.CharField(read_only=True)
    expiry_date = serializers.DateField(required=False)
    date = serializers.DateField(required=False)

    class Meta:
        model = WholesaleQuotation
        fields = '__all__'
        read_only_fields = ('status', 'converted_order_number', 'converted_invoice_number')

class WholesaleOrderSerializer(_WholesaleDocSerializer):
    order_number = serializers.CharField(read_only=True)
    order_date = serializers.DateField(required=False)
    invoice_number = serializers.CharField(source='invoice.invoice_number', read_only=True, default=None)
    # Wholesale Order Status: where the bill of this order stands (PENDING_DELIVERY / DELIVERED /
    # UNDELIVERED; null = not delivery-tracked).
    invoice_delivery_status = serializers.CharField(source='invoice.delivery_status', read_only=True, default=None)

    class Meta:
        model = WholesaleOrder
        fields = '__all__'
        read_only_fields = ('status', 'reserved_items', 'invoice', 'billed_at')

    def to_representation(self, instance):
        from .wholesale_orders import canonical_status, order_view
        data = super().to_representation(instance)
        data['status'] = canonical_status(instance.status)
        data['status_view'] = order_view(instance.status)  # pending / billed / cancelled / other
        return data

class WholesaleDeliveryChallanSerializer(ModelSerializer):
    branch_name = serializers.CharField(source='branch.name', read_only=True, default=None)
    class Meta:
        model = WholesaleDeliveryChallan
        fields = '__all__'

class WholesaleInvoiceSerializer(ModelSerializer):
    branch_name = serializers.CharField(source='branch.name', read_only=True, default=None)
    class Meta:
        model = WholesaleInvoice
        fields = '__all__'
        # Delivery tracking is moved only by sales.wholesale_delivery (Wholesale Order Status).
        read_only_fields = ('delivery_status', 'is_posted_to_accounts', 'delivered_on', 'delivery_note',
                            'delivery_updated_at', 'delivery_updated_by')

class WholesalePaymentCollectionSerializer(ModelSerializer):
    branch_name = serializers.CharField(source='branch.name', read_only=True, default=None)
    bank_account_name = serializers.CharField(source='bank_account.name', read_only=True, default=None)

    class Meta:
        model = WholesalePaymentCollection
        fields = '__all__'

    def validate_bank_account(self, value):
        return validate_bank_account(value)

class WholesaleReturnSerializer(ModelSerializer):
    branch_name = serializers.CharField(source='branch.name', read_only=True, default=None)
    class Meta:
        model = WholesaleReturn
        fields = '__all__'


class DealerViewSet(viewsets.ModelViewSet):
    queryset = Dealer.objects.all()
    serializer_class = DealerSerializer
    permission_classes = [permissions.AllowAny]

    def perform_create(self, serializer):
        from apps.financial.party_openings import save_with_party
        with transaction.atomic():
            save_with_party(self.request, 'dealer', serializer.save())

    def perform_destroy(self, instance):
        """Only a dealer nothing was ever billed / received / returned against can go: its
        invoices, receipts and returns all point at it (and its receivable ledger). Those
        dealers are set Inactive instead."""
        used = []
        if WholesaleInvoice.all_objects.filter(dealer=instance, is_deleted=False).exists():
            used.append('invoices')
        if WholesalePaymentCollection.all_objects.filter(dealer=instance, is_deleted=False).exists():
            used.append('payments')
        if WholesaleReturn.all_objects.filter(dealer=instance, is_deleted=False).exists():
            used.append('returns / credit notes')
        from apps.financial.party_openings import live_journals
        if live_journals('dealer', [instance.pk]).exists():
            used.append('an opening balance')
        if used:
            raise serializers.ValidationError({'detail': (
                f"{instance.business_name} has {', '.join(used)} on record, so it can't be deleted. "
                "Set its status to Inactive instead.")})
        instance.delete()

    @action(detail=False, methods=['get'])
    def directory(self, request):
        """Every dealer with its billed business and what it still owes, for the Wholesale
        Dealers / Customers master. `bills_due` is worked out from the invoices themselves
        (grand total − paid − credit notes, per open bill: financial.settlements.open_bills), so it
        cannot drift the way the POS-maintained `outstanding_balance` column can."""
        from django.db.models import Count, Max, Sum
        from apps.financial.settlements import open_bills

        from apps.common.branch_context import get_allowed_branch_ids, is_branch_restricted, scope_to_permitted
        dealers = list(self.get_queryset().order_by('business_name'))
        ids = [d.pk for d in dealers]
        # Dealers are company-wide; their business and dues are not: a branch-restricted user
        # sees only their branches' bills (P1 Task 8 - wholesale document visibility).
        live = scope_to_permitted(request, WholesaleInvoice.objects.filter(dealer_id__in=ids).exclude(
            status__in=('Draft', 'Cancelled', 'draft', 'cancelled')))
        stats = {row['dealer_id']: row for row in live.values('dealer_id').annotate(
            invoices=Count('id'), business=Sum('grand_total'), last=Max('invoice_date'))}
        scope = sorted(get_allowed_branch_ids(request)) if is_branch_restricted(request) else None
        bills_by_dealer = open_bills('dealer', party_ids=ids, branch_ids=scope) if ids else {}
        due = {pid: sum((Decimal(str(b['due'])) for b in bills), Decimal('0')) for pid, bills in bills_by_dealer.items()}
        open_count = {pid: len(bills) for pid, bills in bills_by_dealer.items()}

        rows = []
        for d in dealers:
            s = stats.get(d.pk, {})
            row = DealerSerializer(d).data
            row.update({
                'invoice_count': s.get('invoices') or 0,
                'total_business': str(s.get('business') or Decimal('0.00')),
                'last_invoice_date': s.get('last'),
                'bills_due': str(due.get(d.pk, Decimal('0.00'))),
                'open_bill_count': open_count.get(d.pk, 0),
            })
            rows.append(row)
        return Response(rows)

class WholesalePriceListViewSet(viewsets.ModelViewSet):
    queryset = WholesalePriceList.objects.all()
    serializer_class = WholesalePriceListSerializer
    permission_classes = [permissions.AllowAny]

def _search_day_q(text, date_field):
    """Q for a typed date: 2026-12-30, 30-12-2026, 30/12/2026, 30 Dec 2026, 30 Dec, Dec 2026."""
    from datetime import datetime
    for fmt in ('%Y-%m-%d', '%d-%m-%Y', '%d/%m/%Y', '%d %b %Y', '%d %B %Y'):
        try:
            return Q(**{date_field: datetime.strptime(text, fmt).date()})
        except ValueError:
            continue
    for fmt in ('%d %b', '%d %B'):
        try:  # any year; parsed in a leap year so 29 Feb is a date
            day = datetime.strptime(f'{text} 2000', f'{fmt} %Y')
            return Q(**{f'{date_field}__month': day.month, f'{date_field}__day': day.day})
        except ValueError:
            continue
    for fmt in ('%b %Y', '%B %Y', '%Y-%m'):
        try:
            day = datetime.strptime(text, fmt)
            return Q(**{f'{date_field}__year': day.year, f'{date_field}__month': day.month})
        except ValueError:
            continue
    return None


def _wholesale_doc_filters(qs, params, number_field, date_field, views=None, search_fields=()):
    """?view= (one of `views`, or other) ?status= (exact statuses) ?dealer= ?search= ?date_from=
    ?date_to=. A value that can't be read is a 400: ignoring it would show the wrong list."""
    from .wholesale_orders import with_status_key
    from .wholesale_stock import is_uuid
    qs = with_status_key(qs)
    view = (params.get('view') or '').strip().lower()
    if view and view != 'all' and views is not None:
        if view not in views and view != OTHER_VIEW:
            raise serializers.ValidationError({'view': f'Unknown view {view}.'})
        qs = qs.filter(view_q(views, view))
    status_q = (params.get('status') or '').strip().upper()
    if status_q:
        qs = qs.filter(status_key__in=[s.strip() for s in status_q.split(',') if s.strip()])
    if params.get('dealer'):
        if not is_uuid(params['dealer']):
            raise serializers.ValidationError({'dealer': 'Unknown dealer.'})
        qs = qs.filter(dealer_id=params['dealer'])
    q = (params.get('search') or params.get('q') or '').strip()
    if q:
        cond = Q()
        for field in (number_field, 'dealer__business_name', 'dealer__dealer_code', 'dealer__phone', *search_fields):
            cond |= Q(**{f'{field}__icontains': q})
        day = _search_day_q(q, date_field)
        qs = qs.filter(cond if day is None else cond | day)
    for param, lookup in (('date_from', 'gte'), ('date_to', 'lte')):
        if params.get(param):
            try:
                day = parse_date(params[param])
            except ValueError:
                day = None
            if day is None:
                raise serializers.ValidationError({param: 'Enter the date as YYYY-MM-DD.'})
            qs = qs.filter(**{f'{date_field}__{lookup}': day})
    return qs


class _WholesaleDocListMixin:
    """List filters of Wholesale Orders / Quotations, and `summary/`: how many documents each view
    holds under the current search / dates, and the totals of the view shown."""
    doc_views = {}
    doc_number_field = doc_date_field = doc_total_field = ''
    doc_search_fields = ()

    def _filtered(self, params):
        return _wholesale_doc_filters(super().get_queryset(), params, self.doc_number_field, self.doc_date_field,
                                      self.doc_views, self.doc_search_fields)

    def get_queryset(self):
        return self._filtered(self.request.query_params)

    @action(detail=False, methods=['get'])
    def summary(self, request):
        from django.db.models import Count, Sum
        from .wholesale_orders import line_units
        base = self._filtered({k: v for k, v in request.query_params.items() if k not in ('view', 'status')})
        names = [*self.doc_views, OTHER_VIEW]
        counts = base.order_by().aggregate(all=Count('pk'), **{
            f'n_{name}': Count('pk', filter=view_q(self.doc_views, name)) for name in names})
        shown = self.get_queryset().order_by()
        totals = shown.aggregate(count=Count('pk'), value=Sum(self.doc_total_field))
        units = sum(line_units(i) for items in shown.values_list('details__items', flat=True).iterator()
                    for i in (items or []) if isinstance(i, dict) and str(i.get('itemType') or '').upper() != 'SERVICE')
        return Response({'counts': {'all': counts['all'], **{n: counts[f'n_{n}'] for n in names}},
                         'totals': {'count': totals['count'], 'value': str(totals['value'] or 0), 'units': units}})


class WholesaleQuotationViewSet(ManagedDeleteMixin, _WholesaleDocListMixin, BranchScopedViewSetMixin, viewsets.ModelViewSet):
    show_unassigned_to_unrestricted = True
    """Wholesale -> Quotations. Estimates only: they never reserve or move stock.
    Branch-scoped (P1 Task 5): stamped with the working branch, visible in that branch."""
    delete_policy = 'wholesale.quotation'  # DELETE goes through Delete Management (apps.deletions)
    queryset = WholesaleQuotation.objects.select_related('dealer').order_by('-date', '-created_at')
    serializer_class = WholesaleQuotationSerializer
    permission_classes = [permissions.AllowAny]

    doc_views = QUOTE_VIEWS
    doc_number_field, doc_date_field, doc_total_field = 'quotation_number', 'date', 'grand_total'
    doc_search_fields = ('converted_order_number', 'converted_invoice_number')

    def perform_create(self, serializer):
        from datetime import timedelta
        from apps.company.localization import business_today
        from .wholesale_orders import QUOTE_OPEN, issue_document_number
        with transaction.atomic():
            day = serializer.validated_data.get('date') or business_today()
            serializer.save(
                quotation_number=issue_document_number(WholesaleQuotation, 'quotation_number', 'WHOLESALE_QUOTATION', 'WQ-'),
                date=day, expiry_date=serializer.validated_data.get('expiry_date') or day + timedelta(days=15),
                status=QUOTE_OPEN, **self._branch_stamp_kwargs(serializer))

    def perform_update(self, serializer):
        from .wholesale_orders import QUOTE_OPEN
        if serializer.instance.status != QUOTE_OPEN:
            raise serializers.ValidationError({'detail': (
                f"Quotation {serializer.instance.quotation_number} was already converted or cancelled, so it can't be edited.")})
        serializer.save()

    @action(detail=True, methods=['post'], url_path='convert-to-order')
    def convert_to_order(self, request, pk=None):
        from .wholesale_orders import convert_quotation_to_order
        order, created = convert_quotation_to_order(self.get_object(), user=request.user)
        return Response({'order': WholesaleOrderSerializer(order).data, 'created': created})

    @action(detail=True, methods=['post'])
    def cancel(self, request, pk=None):
        from .wholesale_orders import QUOTE_CANCELLED, QUOTE_OPEN
        quote = self.get_object()
        if quote.status != QUOTE_OPEN:
            raise serializers.ValidationError({'detail': 'Only an open quotation can be cancelled.'})
        quote.status = QUOTE_CANCELLED
        quote.save(update_fields=['status', 'updated_at'])
        return Response(self.get_serializer(quote).data)


class WholesaleOrderViewSet(ManagedDeleteMixin, _WholesaleDocListMixin, BranchScopedViewSetMixin, viewsets.ModelViewSet):
    show_unassigned_to_unrestricted = True
    """Wholesale -> Wholesale Orders. A CONFIRMED order reserves its units (Stock Overview
    "Ordered"); the Wholesale POS invoice that bills it deducts them and marks it BILLED
    (sales.wholesale_orders)."""
    delete_policy = 'wholesale.order'  # DELETE goes through Delete Management (apps.deletions)
    queryset = WholesaleOrder.objects.select_related('dealer', 'invoice').order_by('-order_date', '-created_at')
    serializer_class = WholesaleOrderSerializer
    permission_classes = [permissions.AllowAny]

    doc_views = ORDER_VIEWS
    doc_number_field, doc_date_field, doc_total_field = 'order_number', 'order_date', 'total_amount'
    doc_search_fields = ('invoice__invoice_number', 'quotation_ref')

    @action(detail=False, methods=['get'])
    def report(self, request):
        """Wholesale Reports -> Order Report (sales.wholesale_order_report). The list's filters plus
        ?product=; `results` is one page of orders, every total covers all matching orders."""
        from .wholesale_order_report import build_order_report
        return Response(build_order_report(self.get_queryset(), request.query_params))

    def perform_create(self, serializer):
        from apps.company.localization import business_today
        from .wholesale_orders import ORDER_CONFIRMED, issue_document_number, record_status, sync_reservation
        with transaction.atomic():
            order = serializer.save(
                order_number=issue_document_number(WholesaleOrder, 'order_number', 'WHOLESALE_ORDER', 'WO-'),
                order_date=serializer.validated_data.get('order_date') or business_today(),
                status='', **self._branch_stamp_kwargs(serializer))
            record_status(order, ORDER_CONFIRMED, user=self.request.user)
            order.save(update_fields=['status', 'details', 'updated_at'])
            sync_reservation(order)

    def perform_update(self, serializer):
        from .wholesale_orders import ORDER_CONFIRMED, canonical_status, sync_reservation
        with transaction.atomic():
            locked = WholesaleOrder.objects.select_for_update().get(pk=serializer.instance.pk)
            if canonical_status(locked.status) != ORDER_CONFIRMED:
                raise serializers.ValidationError({'detail': (
                    f'Order {locked.order_number} is {locked.status.lower()} - only a confirmed order can be edited.')})
            extra = {}
            history = (locked.details or {}).get('statusHistory')
            if history and 'details' in serializer.validated_data:
                extra['details'] = {**serializer.validated_data['details'], 'statusHistory': history}
            sync_reservation(serializer.save(status=ORDER_CONFIRMED, **extra))

    def _cancel(self, order):
        from .wholesale_orders import (
            ORDER_BILLED, ORDER_CANCELLED, ORDER_UNDELIVERED, canonical_status, record_status, sync_reservation,
        )
        status = canonical_status(order.status)
        if status == ORDER_UNDELIVERED:
            raise serializers.ValidationError({'detail': (
                f'Order {order.order_number} is already closed as undelivered.')})
        if status == ORDER_BILLED:
            billed_on = order.invoice.invoice_number if order.invoice else 'an invoice'
            raise serializers.ValidationError({'detail': (
                f'Order {order.order_number} is billed on {billed_on} - cancel that invoice in the Wholesale POS instead.')})
        if status != ORDER_CANCELLED:
            record_status(order, ORDER_CANCELLED, user=self.request.user)
            order.save(update_fields=['status', 'details', 'updated_at'])
        sync_reservation(order)
        return order

    @action(detail=True, methods=['post'])
    def cancel(self, request, pk=None):
        with transaction.atomic():
            order = self._cancel(WholesaleOrder.objects.select_for_update().get(pk=self.get_object().pk))
        return Response(self.get_serializer(order).data)

    def perform_destroy(self, instance):
        with transaction.atomic():
            order = self._cancel(WholesaleOrder.objects.select_for_update().get(pk=instance.pk))
            order.delete()

    @action(detail=False, methods=['get'])
    def availability(self, request):
        """Units reserved by open orders, per product: {'wholesale': {...}, 'retail': {...}}
        (CONFIRMED wholesale orders / open retail sales Orders), for the "Available" figure on the
        order and POS screens. ?exclude=<order id> leaves out the order being edited or billed."""
        from apps.inventory.stock_lifecycle import open_reservations
        from .wholesale_stock import is_uuid
        exclude = request.query_params.get('exclude') or None
        wholesale, retail = open_reservations(exclude_wholesale_order=exclude if is_uuid(exclude) else None)
        return Response({'wholesale': wholesale, 'retail': retail})

class WholesaleOrderStatusViewSet(BranchScopedViewSetMixin, viewsets.GenericViewSet):
    """Wholesale Distribution -> Wholesale Order Status (module feature `wholesale_order_status`;
    module_access refuses every request here while the client does not have it).

      GET  dealers/?scope=active|all&search=   dealers / shops with orders, counts per stage
      GET  orders/?dealer=&stage=&search=      a dealer's orders with their stage and bill
      POST <order id>/deliver/                 {delivery_date?, note?}  Delivered / Post
      POST <order id>/cancel-delivery/         {reason?}                Not Delivered / Cancel

    Editing an order and Order to Sale use the ordinary Wholesale Orders / POS endpoints. The
    rules live in sales.wholesale_delivery."""
    show_unassigned_to_unrestricted = True
    queryset = WholesaleOrder.objects.select_related('dealer', 'invoice').order_by('-order_date', '-created_at')
    permission_classes = [permissions.AllowAny]

    def get_queryset(self):
        from .wholesale_orders import with_status_key
        return with_status_key(super().get_queryset())

    def _stage_q(self, stage):
        """Q over `status_key` (wholesale_orders.with_status_key) matching wholesale_delivery.order_stage."""
        from . import wholesale_delivery as wd
        from .wholesale_orders import ORDER_BILLED, ORDER_UNDELIVERED
        billed = Q(status_key=ORDER_BILLED)
        return {
            wd.STAGE_CONFIRMED: view_q(ORDER_VIEWS, 'pending'),
            wd.STAGE_PENDING: billed & Q(invoice__delivery_status=wd.PENDING),
            wd.STAGE_DELIVERED: billed & Q(invoice__delivery_status=wd.DELIVERED),
            wd.STAGE_BILLED: billed & (Q(invoice__isnull=True) | Q(invoice__delivery_status__isnull=True)
                                      | Q(invoice__delivery_status=wd.UNDELIVERED)),
            wd.STAGE_UNDELIVERED: Q(status_key=ORDER_UNDELIVERED),
            wd.STAGE_CANCELLED: view_q(ORDER_VIEWS, 'cancelled') & ~Q(status_key=ORDER_UNDELIVERED),
            wd.STAGE_OTHER: view_q(ORDER_VIEWS, OTHER_VIEW),
        }.get(stage)

    @action(detail=False, methods=['get'])
    def dealers(self, request):
        from django.db.models import Count, Max, Sum
        from . import wholesale_delivery as wd
        qs = self.get_queryset()
        q = (request.query_params.get('search') or '').strip()
        if q:
            qs = qs.filter(Q(dealer__business_name__icontains=q) | Q(dealer__dealer_code__icontains=q)
                           | Q(dealer__phone__icontains=q) | Q(dealer__city__icontains=q))
        c, p = self._stage_q(wd.STAGE_CONFIRMED), self._stage_q(wd.STAGE_PENDING)
        rows = (qs.order_by().values('dealer_id', 'dealer__business_name', 'dealer__dealer_code',
                                     'dealer__phone', 'dealer__city')
                .annotate(confirmed=Count('id', filter=c), confirmed_value=Sum('total_amount', filter=c),
                          pending_delivery=Count('id', filter=p),
                          pending_delivery_value=Sum('invoice__grand_total', filter=p),
                          delivered=Count('id', filter=self._stage_q(wd.STAGE_DELIVERED)),
                          billed=Count('id', filter=self._stage_q(wd.STAGE_BILLED)),
                          undelivered=Count('id', filter=self._stage_q(wd.STAGE_UNDELIVERED)),
                          cancelled=Count('id', filter=self._stage_q(wd.STAGE_CANCELLED)),
                          other=Count('id', filter=self._stage_q(wd.STAGE_OTHER)),
                          total_orders=Count('id'), last_order_date=Max('order_date')))
        out = []
        for r in rows:
            pending = r['confirmed'] + r['pending_delivery']
            out.append({
                'dealer': str(r['dealer_id']), 'dealer_name': r['dealer__business_name'],
                'dealer_code': r['dealer__dealer_code'], 'phone': r['dealer__phone'], 'city': r['dealer__city'],
                'confirmed': r['confirmed'], 'confirmed_value': str(r['confirmed_value'] or 0),
                'pending_delivery': r['pending_delivery'],
                'pending_delivery_value': str(r['pending_delivery_value'] or 0),
                'delivered': r['delivered'], 'billed': r['billed'], 'undelivered': r['undelivered'],
                'cancelled': r['cancelled'], 'other': r['other'],
                'pending_orders': pending, 'total_orders': r['total_orders'],
                'last_order_date': r['last_order_date'],
            })
        if (request.query_params.get('scope') or 'active') != 'all':
            out = [r for r in out if r['pending_orders']]
        out.sort(key=lambda r: (-r['pending_orders'], (r['dealer_name'] or '').lower()))
        return Response(out)

    def _order_row(self, order):
        from .wholesale_delivery import order_stage
        from .wholesale_orders import line_units
        items = [i for i in ((order.details or {}).get('items') or []) if isinstance(i, dict)]
        inv = order.invoice
        return {
            'id': str(order.pk), 'order_number': order.order_number, 'order_date': order.order_date,
            'expected_delivery': order.expected_delivery, 'dealer': str(order.dealer_id),
            'dealer_name': order.dealer.business_name if order.dealer_id else '',
            'status': order.status, 'stage': order_stage(order, inv),
            'item_count': len(items), 'units': sum(line_units(i) for i in items),
            'total_amount': str(order.total_amount or 0), 'notes': (order.details or {}).get('notes') or '',
            'billed_at': order.billed_at,
            'invoice': None if inv is None else {
                'id': str(inv.pk), 'invoice_number': inv.invoice_number, 'invoice_date': inv.invoice_date,
                'grand_total': str(inv.grand_total or 0), 'paid_amount': str(inv.paid_amount or 0),
                'due_amount': str(inv.due_amount or 0), 'status': inv.status,
                'delivery_status': inv.delivery_status, 'is_posted_to_accounts': inv.is_posted_to_accounts,
                'delivered_on': inv.delivered_on, 'delivery_note': inv.delivery_note,
                'delivery_updated_at': inv.delivery_updated_at, 'delivery_updated_by': inv.delivery_updated_by,
            },
        }

    @action(detail=False, methods=['get'])
    def orders(self, request):
        params = {k: v for k, v in request.query_params.items() if k not in ('status', 'view')}
        qs = _wholesale_doc_filters(self.get_queryset(), params, 'order_number', 'order_date',
                                    search_fields=('invoice__invoice_number',))
        stages = [s for s in (request.query_params.get('stage') or '').upper().split(',') if s]
        if stages:
            cond = Q(pk__in=[])
            for st in stages:
                q = self._stage_q(st)
                if q is None:
                    raise serializers.ValidationError({'stage': f'Unknown stage {st}.'})
                cond |= q
            qs = qs.filter(cond)
        if 'page' in request.query_params:  # {count, next, results}; without it, the plain list
            return self.get_paginated_response([self._order_row(o) for o in self.paginate_queryset(qs)])
        return Response([self._order_row(o) for o in qs[:1000]])

    def _result(self, order_id, changed, message, **extra):
        order = self.get_queryset().get(pk=order_id)
        return Response({'order': self._order_row(order), 'changed': changed, 'message': message, **extra})

    @action(detail=True, methods=['post'])
    def deliver(self, request, pk=None):
        from .wholesale_delivery import mark_delivered
        order = self.get_object()  # branch-scoped: a caller only acts on orders they can see
        data = request.data if isinstance(request.data, dict) else {}
        _o, inv, changed = mark_delivered(order.pk, delivery_date=data.get('delivery_date'),
                                          note=data.get('note') or '', user=request.user)
        msg = (f'{order.order_number} delivered - invoice {inv.invoice_number} posted to Accounts.' if changed
               else f'Invoice {inv.invoice_number} was already delivered and posted.')
        return self._result(order.pk, changed, msg)

    @action(detail=True, methods=['post'], url_path='cancel-delivery')
    def cancel_delivery(self, request, pk=None):
        from .wholesale_delivery import cancel_delivery
        order = self.get_object()
        data = request.data if isinstance(request.data, dict) else {}
        _o, inv, changed, received = cancel_delivery(order.pk, reason=data.get('reason') or '',
                                                     user=request.user, request=request)
        msg = (f'{order.order_number} marked not delivered - invoice {inv.invoice_number} cancelled and its stock restored.'
               if changed else f'Invoice {inv.invoice_number} was already cancelled as undelivered.')
        return self._result(order.pk, changed, msg, received_kept=str(received or 0))


def _inherit_branch(view, serializer, parent):
    """Stamp kwargs for a document that follows its source document's branch (challan -> order,
    collection / return -> invoice): the parent's branch when it has one (and the caller may use
    it), else the usual working-branch stamp. P1 Task 5."""
    from apps.common.branch_context import require_branch_permitted
    kwargs = view._branch_stamp_kwargs(serializer)
    if parent is not None and getattr(parent, 'branch_id', None) and 'branch' not in serializer.validated_data:
        require_branch_permitted(view.request, parent.branch_id,
                                 'The source document belongs to a branch you cannot use.')
        kwargs['branch_id'] = parent.branch_id
        kwargs.pop('branch', None)
    elif parent is not None and getattr(parent, 'branch_id', 'x') is None:
        # An unassigned (legacy) source document: only for callers who may see unassigned rows.
        require_branch_permitted(view.request, None, 'The source document is not assigned to a branch you can use.')
    return kwargs


@contextmanager
def accounting_refusals():
    """Accounting rules broken inside come back as a 400 with their message."""
    from apps.financial.services import AccountingError, error_text
    try:
        yield
    except AccountingError as exc:
        raise serializers.ValidationError({'detail': error_text(exc)})


def _invoice_by_number(number):
    return WholesaleInvoice.all_objects.filter(invoice_number=number).first() if number else None


class WholesaleDeliveryChallanViewSet(BranchScopedViewSetMixin, viewsets.ModelViewSet):
    show_unassigned_to_unrestricted = True
    queryset = WholesaleDeliveryChallan.objects.all()
    serializer_class = WholesaleDeliveryChallanSerializer
    permission_classes = [permissions.AllowAny]
    branch_parent_fields = ('order',)

    def perform_create(self, serializer):
        serializer.save(**_inherit_branch(self, serializer, serializer.validated_data.get('order')))

class WholesaleInvoiceViewSet(ManagedDeleteMixin, EditApprovalMixin, BranchScopedViewSetMixin, viewsets.ModelViewSet):
    show_unassigned_to_unrestricted = True
    edit_module = 'wholesale'
    edit_ref_fields = ('invoice_number',)
    edit_draft_statuses = ('Draft',)
    edit_exempt_fields = ('details',)

    def edit_is_exempt(self, request, row):
        # The sync's one-off backfill of `details` onto a row posted before details existed.
        return set(request.data or {}) == {'details'} and not row.get('details')

    delete_policy = 'wholesale.invoice'  # DELETE goes through Delete Management (apps.deletions)
    queryset = WholesaleInvoice.objects.select_related('dealer').order_by('-invoice_date', '-created_at')
    serializer_class = WholesaleInvoiceSerializer
    permission_classes = [permissions.AllowAny]

    # Every save deducts / restores stock to match the invoice (sales.wholesale_stock), in the
    # same transaction — a refused shortfall leaves neither the invoice nor the stock changed.
    def _sync_stock(self, invoice, was_billing=False):
        from .wholesale_delivery import prepare_invoice_save
        from .wholesale_orders import link_invoice_orders
        from .wholesale_stock import sync_wholesale_invoice_stock
        invoice = WholesaleInvoice.all_objects.select_for_update().get(pk=invoice.pk)
        # Wholesale Order Status: the save that bills an order may hold the bill out of Accounts
        # until delivery (or void a held bill cancelled here) — decided before the stock moves,
        # because the movement's reason (and so its COGS) follows that state.
        prepare_invoice_save(invoice, was_billing=was_billing)
        sync_wholesale_invoice_stock(invoice, self.request, enforce_stock=self._enforce_stock())
        # A bill made from a Wholesale Order closes it (and re-opens it if the bill is
        # cancelled / drafted / deleted) in this same transaction.
        link_invoice_orders(invoice, self.request)

    def _enforce_stock(self):
        from apps.billing.views import user_role
        from apps.company.store_profile import STORE_SETTINGS_ROLES
        data = self.request.data if isinstance(self.request.data, dict) else {}
        return not (data.get('override_negative_stock') is True
                    and user_role(self.request.user) in STORE_SETTINGS_ROLES)

    def perform_create(self, serializer):
        with transaction.atomic():
            self._sync_stock(serializer.save(**self._branch_stamp_kwargs(serializer)))

    def perform_update(self, serializer):
        from apps.financial.dealer_credits import (
            check_dealer_credits, guard_adjusted_invoice, guard_bill_covers_notes, shift_wholesale_paid,
        )
        from .wholesale_delivery import guard_invoice_change
        from .wholesale_orders import _invoice_bills
        with transaction.atomic():
            old = WholesaleInvoice.all_objects.select_for_update().get(pk=serializer.instance.pk)
            guard_invoice_change(old)
            was_billing = _invoice_bills(old)
            invoice = serializer.save()
            with accounting_refusals():
                applied = guard_adjusted_invoice(old, billing=_invoice_bills(invoice), total=invoice.grand_total,
                                                 party_id=invoice.dealer_id)
                guard_bill_covers_notes(old, invoice.grand_total)
                if applied:
                    # The screen may have loaded the bill before the advance went on it: what was
                    # paid stays as recorded, only the due follows the new total.
                    WholesaleInvoice.all_objects.filter(pk=old.pk).update(paid_amount=old.paid_amount)
                    shift_wholesale_paid(old.pk, Decimal('0'))
                # A cancelled bill coming back takes its receipts and credit notes back from the
                # advances; one that owes more takes more of its credit notes.
                action = f"{'Changing' if was_billing else 'Billing'} {invoice.invoice_number}{'' if was_billing else ' again'}"
                for dealer in {old.dealer_id: old.dealer, invoice.dealer_id: invoice.dealer}.values():
                    check_dealer_credits(dealer, action)
            self._sync_stock(invoice, was_billing=was_billing)
            if applied:
                invoice.refresh_from_db()

    def perform_destroy(self, instance):
        from .wholesale_delivery import guard_invoice_change
        with transaction.atomic():
            from apps.financial.dealer_credits import guard_adjusted_invoice
            invoice = WholesaleInvoice.all_objects.select_for_update().get(pk=instance.pk)
            guard_invoice_change(invoice)
            with accounting_refusals():
                guard_adjusted_invoice(invoice, billing=False)
            invoice.is_deleted = True   # nothing held any more: restore it all
            from .wholesale_stock import sync_wholesale_invoice_stock
            sync_wholesale_invoice_stock(invoice, self.request, enforce_stock=False)
            from .wholesale_orders import link_invoice_orders
            link_invoice_orders(invoice)   # its order (if any) goes back to CONFIRMED
            invoice.delete()

    def get_queryset(self):
        qs = super().get_queryset()
        dealer = self.request.query_params.get('dealer')
        if dealer:
            qs = qs.filter(dealer_id=dealer)
        invoice_number = self.request.query_params.get('invoice_number')
        if invoice_number:
            qs = qs.filter(invoice_number=invoice_number)
        return qs

@contextmanager
def keeping_applied_advances(document, number, verb):
    """A dealer's on-account receipt / credit note already applied to a bill can't change under it."""
    from apps.financial.dealer_credits import check_dealer_credits
    with transaction.atomic():
        dealer = Dealer.all_objects.select_for_update().get(pk=document.dealer_id)
        yield
        with accounting_refusals():
            check_dealer_credits(dealer, f'{verb} {number}')


class WholesalePaymentCollectionViewSet(BranchScopedViewSetMixin, viewsets.ModelViewSet):
    show_unassigned_to_unrestricted = True
    """Branch-scoped (P1 Task 5): a receipt follows the branch of the invoice it pays."""
    queryset = WholesalePaymentCollection.objects.all()
    serializer_class = WholesalePaymentCollectionSerializer
    permission_classes = [permissions.AllowAny]

    def perform_create(self, serializer):
        parent = _invoice_by_number(serializer.validated_data.get('invoice_number'))
        serializer.save(**_inherit_branch(self, serializer, parent))

    def perform_update(self, serializer):
        number = serializer.validated_data.get('invoice_number')
        if number and number != serializer.instance.invoice_number:
            parent = _invoice_by_number(number)
            if parent is not None:
                from apps.common.branch_context import require_branch_permitted
                require_branch_permitted(self.request, parent.branch_id,
                                         'That invoice belongs to a branch you cannot use.')
        with keeping_applied_advances(serializer.instance, serializer.instance.receipt_number, 'Changing'):
            serializer.save()

    def perform_destroy(self, instance):
        with keeping_applied_advances(instance, instance.receipt_number, 'Deleting'):
            instance.delete()


class WholesaleReturnViewSet(ManagedDeleteMixin, BranchScopedViewSetMixin, viewsets.ModelViewSet):
    show_unassigned_to_unrestricted = True
    """Branch-scoped (P1 Task 5): a return follows the branch of the invoice it credits."""
    delete_policy = 'wholesale.return'  # DELETE goes through Delete Management (apps.deletions)
    legacy_delete_action = 'void'
    queryset = WholesaleReturn.objects.all()
    serializer_class = WholesaleReturnSerializer
    permission_classes = [permissions.AllowAny]

    @action(detail=False, methods=['get'])
    def room(self, request):
        """?invoice_number= : how much can still be credited against that bill."""
        from apps.common.branch_context import require_branch_permitted
        from apps.financial.dealer_credits import note_room
        bill, credited, left = note_room(request.query_params.get('invoice_number'))
        if bill is None:
            raise serializers.ValidationError({'detail': 'That bill was not found.'})
        require_branch_permitted(request, bill.branch_id, 'That invoice belongs to a branch you cannot use.')
        return Response({'bill_total': str(bill.grand_total), 'credited': str(credited), 'left': str(left)})

    def perform_create(self, serializer):
        from apps.financial.dealer_credits import guard_note_size
        parent = _invoice_by_number(serializer.validated_data.get('invoice_number'))
        kwargs = _inherit_branch(self, serializer, parent)
        with transaction.atomic(), accounting_refusals():
            guard_note_size(serializer.save(**kwargs))

    def perform_update(self, serializer):
        number = serializer.validated_data.get('invoice_number')
        if number and number != serializer.instance.invoice_number:
            parent = _invoice_by_number(number)
            if parent is not None:
                from apps.common.branch_context import require_branch_permitted
                require_branch_permitted(self.request, parent.branch_id,
                                         'That invoice belongs to a branch you cannot use.')
        from apps.financial.dealer_credits import guard_note_size
        with keeping_applied_advances(serializer.instance, serializer.instance.return_number, 'Changing'):
            old = WholesaleReturn.objects.get(pk=serializer.instance.pk)
            with accounting_refusals():
                guard_note_size(serializer.save(), old)

