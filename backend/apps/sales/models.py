from decimal import Decimal

from django.db import models
from django.db.models.functions import Lower
from apps.common.models import BaseUUIDModel, TenantOwnedModel


class PatientCodeSequence(TenantOwnedModel):
    """Per-prefix atomic counter for human-readable Customer.patient_code values
    (see patient_utils.reserve_patient_code). Mirrors apps.products.BarcodeSequence."""
    prefix = models.CharField(max_length=10)
    last_number = models.BigIntegerField(default=1000)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'prefix'], name='sales_patientcodesequence_prefix_tenant'),
        ]

    def __str__(self):
        return f"{self.prefix} -> {self.last_number}"


class TestNoSequence(TenantOwnedModel):
    """Per-tenant atomic counter for Test Number, shared across Appointment and
    EyeExamination so it stays one continuous sequence regardless of which screen a test
    was first registered from (see patient_utils.reserve_test_numbers)."""
    prefix = models.CharField(max_length=10)
    last_number = models.BigIntegerField(default=1000)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'prefix'], name='sales_testnosequence_prefix_tenant'),
        ]

    def __str__(self):
        return f"{self.prefix} -> {self.last_number}"


class Customer(BaseUUIDModel):
    # Human-readable id (e.g. "P-1001") assigned atomically on first save — this is the id
    # every frontend page (Eye Test, Appointments, Patient History) actually matches patients
    # on, since the real primary key is an opaque UUID. Previously each page independently
    # guessed the "next" P-xxxx number from whatever local data it happened to have loaded,
    # which let two different patients collide on the same code; this field/sequence makes
    # that guess a single, backend-guaranteed-unique source of truth instead.
    patient_code = models.CharField(max_length=20, blank=True, null=True, db_index=True)
    name = models.CharField(max_length=150)
    email = models.EmailField(blank=True, null=True)
    phone = models.CharField(max_length=20, blank=True, null=True)
    age = models.CharField(max_length=10, blank=True, null=True)
    gender = models.CharField(max_length=20, blank=True, null=True)
    address = models.TextField(blank=True, null=True)
    place = models.CharField(max_length=150, blank=True, null=True)
    # Identity document — id_type is free text (Passport, Aadhaar, Omang, National ID, ...)
    # rather than a choices= enum since acceptable ID documents vary by country/branch.
    id_type = models.CharField(max_length=50, blank=True, null=True)
    id_number = models.CharField(max_length=100, blank=True, null=True)
    medical_aid_name = models.CharField(max_length=150, blank=True, null=True)
    medical_aid_scheme = models.CharField(max_length=150, blank=True, null=True)
    medical_aid_member_number = models.CharField(max_length=100, blank=True, null=True)
    # Free-text remarks from the Sales > Register Customer form.
    notes = models.TextField(blank=True, null=True)
    # Saved from New Sale's inline customer Save: the customer's tax registration (GSTIN / VAT
    # no.) and the presenting issue for a walk-in with no eye test. A patient's latest
    # EyeExamination diagnosis still wins over `diagnosis` when a sale is filled.
    gstin = models.CharField(max_length=30, blank=True, null=True)
    diagnosis = models.TextField(blank=True, null=True)
    icd_code = models.CharField(max_length=30, blank=True, null=True)
    # Optional lens power for a customer who buys powered lenses without a full eye test
    # (keys: sphRight/cylRight/axisRight/sphLeft/cylLeft/axisLeft/distancePD). A real
    # EyeExamination on file always wins over this when filling a sale's Rx.
    prescription = models.JSONField(blank=True, default=dict)
    outstanding_balance = models.DecimalField(max_digits=12, decimal_places=2, default=0.0)
    credit_limit = models.DecimalField(max_digits=12, decimal_places=2, default=5000.0)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'patient_code'], name='sales_customer_patient_code_tenant'),
        ]

    def __str__(self):
        return self.name


class Service(BaseUUIDModel):
    """Service Master — dispensable optical services (frame repair, fitting, adjustment,
    cleaning, parts replacement, ...) billed on the same Invoice as products and lenses.
    Managed from Administration -> Service Master."""
    # Human-readable code (SRV001, SRV002, ...) assigned atomically on create by
    # ServiceViewSet.perform_create when the client doesn't send one.
    service_code = models.CharField(max_length=20, blank=True, db_index=True)
    name = models.CharField(max_length=150)
    description = models.TextField(blank=True, null=True)
    category = models.CharField(max_length=60, blank=True, default='')
    default_price = models.DecimalField(max_digits=12, decimal_places=2, default=0.0)
    # Tax is charged on a service only when the administrator switches it ON for that service
    # (default OFF). OFF always means 0% — the serializer zeroes tax_percentage — so no rate is
    # ever assumed. tax_type: EXCLUSIVE (tax added on top of the price) | INCLUSIVE (the price
    # already contains it). The rules live in apps/sales/bill_math.py.
    tax_applicable = models.BooleanField(default=False)
    tax_percentage = models.DecimalField(max_digits=5, decimal_places=2, default=0.0)  # Percentage
    tax_type = models.CharField(max_length=10, default='EXCLUSIVE')
    is_active = models.BooleanField(default=True)

    class Meta:
        ordering = ['service_code']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'service_code'], name='sales_service_service_code_tenant'),
        ]

    def __str__(self):
        return f"{self.service_code} - {self.name}"


class EyeTestType(BaseUUIDModel):
    """Eye Test Master — the Test Types picked on the Eye Test screen (Eye Test, Free Eye Test,
    Comprehensive Eye Test, Contact Lens Evaluation, ...), each with its own price. Picking one
    fills the visit's charge; the visit keeps its own snapshot (EyeExamination.test_types), so a
    later price change here never touches a saved visit. Never deleted — deactivated instead, so
    old visits still resolve. See apps/sales/eye_test_types.py."""
    code = models.CharField(max_length=20, blank=True, default='', db_index=True)  # ET001, ...
    name = models.CharField(max_length=120)
    price = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    description = models.TextField(blank=True, default='')
    is_active = models.BooleanField(default=True)
    sort_order = models.PositiveIntegerField(default=0)

    class Meta:
        ordering = ['sort_order', 'name']
        constraints = [
            models.UniqueConstraint(
                models.F('tenant'), Lower('name'), condition=models.Q(is_deleted=False),
                name='uniq_live_eye_test_type_name_ci',
            ),
            models.UniqueConstraint(
                models.F('tenant'), Lower('code'), condition=models.Q(is_deleted=False) & ~models.Q(code=''),
                name='uniq_live_eye_test_type_code_ci',
            ),
        ]

    def __str__(self):
        return f"{self.code} - {self.name}"


class ProfessionalIdSequence(TenantOwnedModel):
    """Per-tenant, per-prefix atomic counter for HealthcareProfessional.professional_id
    (DOC-0001.., OPT-0001..). Doctors and Optometrists each keep their own series. Numbers are
    only ever handed out by apps.sales.professionals.reserve_professional_id, so a number is
    never reused — not even after the record is deactivated or soft-deleted."""
    prefix = models.CharField(max_length=10)
    last_number = models.BigIntegerField(default=0)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'prefix'], name='sales_professionalidsequence_prefix_tenant'),
        ]

    def __str__(self):
        return f"{self.prefix} -> {self.last_number}"


class HealthcareProfessional(BaseUUIDModel):
    """Doctor & Optometrist Master (Administration -> Doctors & Optometrists Master).

    `full_name` is the person's name without any title; `display_name` adds the title for the
    professional type (Dr. / Opt.) and is what every picker, appointment, eye test, report and
    print shows. Appointment.doctor / EyeExamination.optometrist keep storing that display text,
    as they always have, so history written before this master existed stays valid."""
    DOCTOR = 'DOCTOR'
    OPTOMETRIST = 'OPTOMETRIST'
    TYPE_CHOICES = [(DOCTOR, 'Doctor'), (OPTOMETRIST, 'Optometrist')]

    professional_type = models.CharField(max_length=20, choices=TYPE_CHOICES, default=DOCTOR, db_index=True)
    # DOC-0001 / OPT-0001 — server-assigned. Records carried over from the browser-only Doctor
    # Master keep the id they already had (e.g. DOC-347).
    professional_id = models.CharField(max_length=20, db_index=True)
    full_name = models.CharField(max_length=150)
    qualification = models.CharField(max_length=150, blank=True, default='')
    registration_number = models.CharField(max_length=100, blank=True, default='')
    phone = models.CharField(max_length=30, blank=True, default='')
    email = models.CharField(max_length=150, blank=True, default='')
    branch = models.ForeignKey('company.Branch', on_delete=models.PROTECT, null=True, blank=True,
                               related_name='healthcare_professionals')
    # Branch label kept for carried-over records whose branch name matched no Branch row.
    branch_name = models.CharField(max_length=100, blank=True, default='')
    consultation_fee = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    is_active = models.BooleanField(default=True)
    # Set when a record was re-classified (e.g. an Optometrist that the old screen saved as a
    # Doctor): the id it had before, so an old printout can still be traced.
    former_professional_id = models.CharField(max_length=20, blank=True, default='')

    class Meta:
        ordering = ['professional_type', 'professional_id']
        constraints = [
            # Covers soft-deleted rows too: an id is never handed out twice.
            models.UniqueConstraint(fields=['tenant', 'professional_id'],
                                    name='sales_professional_id_tenant'),
            models.UniqueConstraint(
                fields=['tenant', 'professional_type', 'registration_number'],
                condition=~models.Q(registration_number='') & models.Q(is_deleted=False),
                name='sales_professional_regno_type_tenant'),
        ]

    TITLES = {DOCTOR: 'Dr.', OPTOMETRIST: 'Opt.'}

    @property
    def title(self):
        return self.TITLES.get(self.professional_type, '')

    @property
    def display_name(self):
        return f"{self.title} {self.full_name}".strip()

    def __str__(self):
        return f"{self.professional_id} - {self.display_name}"


# Names the billing screens write when no patient was picked — never a real customer, so they
# don't satisfy the "customer name is required" rule on an Order / Invoice / Quotation.
PLACEHOLDER_CUSTOMER_NAMES = {
    'walk-in customer', 'walk-in patient', 'walk in customer', 'walk in patient', 'walk-in',
    'walkin', 'cash customer', 'customer', 'patient', 'unknown', 'n/a', 'na', 'none', 'null',
    'undefined', '-',
}


def is_real_customer_name(name):
    text = ' '.join(str(name or '').split()).lower()
    return bool(text) and text not in PLACEHOLDER_CUSTOMER_NAMES and any(ch.isalpha() for ch in text)


def derive_payment_status(net_amount, paid_amount):
    """PAID when Total Paid covers the net payable, PARTIAL while some of it is in, UNPAID when
    nothing is."""
    net = Decimal(str(net_amount or 0))
    paid = Decimal(str(paid_amount or 0))
    if paid <= 0 and net > 0:
        return 'UNPAID'
    return 'PAID' if paid >= net else 'PARTIAL'


def settle_payment_status(status, net_amount, paid_amount):
    # DRAFT (a quotation) and CANCELLED aren't payment states — they're kept as they are.
    if (status or '').upper() in ('DRAFT', 'CANCELLED'):
        return status
    return derive_payment_status(net_amount, paid_amount)


class Invoice(BaseUUIDModel):
    STATUS_CHOICES = [
        ('DRAFT', 'Draft'),
        ('PAID', 'Paid'),
        ('PARTIAL', 'Partially Paid'),
        ('UNPAID', 'Unpaid'),
        ('CANCELLED', 'Cancelled'),
    ]

    # blank=True: the serializer must not require this upfront — InvoiceViewSet.perform_create
    # auto-generates one when omitted, but DRF's own required-field validation runs before
    # perform_create is ever reached, so without blank=True that auto-generation was unreachable.
    invoice_number = models.CharField(max_length=50, blank=True)
    # Nullable: POS Billing genuinely supports anonymous walk-in sales (buy sunglasses, no
    # patient record needed) — a required FK here would force fabricating a fake Customer row
    # for every such sale just to satisfy the constraint. SET_NULL (not CASCADE) so deleting a
    # Customer later doesn't wipe out their purchase history.
    customer = models.ForeignKey(Customer, on_delete=models.SET_NULL, null=True, blank=True, related_name='invoices')
    # Name the bill was made out to, snapshotted at save time (same idea as Payment.customer_name).
    # A bill must carry a real name (InvoiceSerializer.validate) — either the linked patient's or
    # one typed at the counter when no patient record could be linked — so the Orders list never
    # has to fall back to "Walk-in Customer" for a sale that did have a customer.
    customer_name = models.CharField(max_length=150, blank=True, default='')
    invoice_date = models.DateField()
    # Branch this sale belongs to. Nullable + SET_NULL for backward compatibility with rows
    # created before Multi-Branch existed (a data migration backfills them to the default
    # branch). Stamped automatically by BranchScopedViewSetMixin from the active branch.
    branch = models.ForeignKey('company.Branch', on_delete=models.SET_NULL, null=True, blank=True, db_index=True, related_name='+')
    # QUOTATION | ORDER | INVOICE — one physical table backs all three retail documents so a
    # quote can be converted to an order and then to a tax invoice in place (keeping its id,
    # items and history) rather than being re-keyed into a separate model. Only an INVOICE
    # commits stock and feeds the accounting journal; the Orders section splits its list by
    # this field. Plain CharField (no choices=) for the same reason as fulfillment_status.
    DOCUMENT_TYPE_CHOICES = [
        ('QUOTATION', 'Quotation'),
        ('ORDER', 'Order'),
        ('INVOICE', 'Invoice'),
    ]
    document_type = models.CharField(max_length=20, default='INVOICE')
    status = models.CharField(max_length=20, choices=STATUS_CHOICES, default='UNPAID')
    # Separate from `status` on purpose: `status` tracks PAYMENT state (choice-restricted to
    # DRAFT/PAID/PARTIAL/UNPAID/CANCELLED) while the Orders tab tracks LAB/FULFILLMENT progress
    # (Order Received -> In Lab Processing -> ... -> Delivered) — an unrelated axis. No choices=
    # restriction here since OrdersManagerView.jsx owns and can extend this workflow's stage list.
    fulfillment_status = models.CharField(max_length=30, blank=True, null=True)

    total_amount = models.DecimalField(max_digits=12, decimal_places=2, default=0.0)
    tax_amount = models.DecimalField(max_digits=12, decimal_places=2, default=0.0)
    # ALL discounts on the bill: the lines' own + the bill-level one (coupon / overall discount).
    discount_amount = models.DecimalField(max_digits=12, decimal_places=2, default=0.0)
    # The bill-level part of discount_amount (spread over the lines as bill_discount_share, so tax
    # is charged on the discounted amount). NULL on bills saved before it was recorded.
    bill_discount = models.DecimalField(max_digits=12, decimal_places=2, null=True, blank=True)
    net_amount = models.DecimalField(max_digits=12, decimal_places=2, default=0.0)
    
    paid_amount = models.DecimalField(max_digits=12, decimal_places=2, default=0.0)
    payment_method = models.CharField(max_length=50, blank=True, null=True)  # Cash, Card, Bank, UPI

    # Stamped by the Orders section's "Mark Delivered" quick action (and settable from the
    # Update dialog) — the date the finished spectacle/goods were actually handed to the
    # customer. Distinct from invoice_date (billing date) and fulfillment_status (the
    # workflow stage label): this is the concrete hand-over date shown on the job slip.
    delivered_at = models.DateField(null=True, blank=True)
    # Free-text note attached when updating fulfillment (who collected, courier ref, remarks).
    fulfillment_notes = models.CharField(max_length=255, blank=True, null=True)
    # Staff member who served the customer (New Sale's Salesman box). Free text, not a user FK:
    # staff accounts live on the client and one shared login often bills for several people.
    salesman = models.CharField(max_length=100, blank=True, default='')
    # Eye test this sale was dispensed against (New Sale's Test No) — the Sales Report resolves
    # it to the EyeExamination and the patient's visit sequence.
    test_no = models.CharField(max_length=20, blank=True, default='')
    # The prescription the order / bill was made against, as it stood in New Sale's Rx grid when
    # saved: {re: {sph, cyl, axis, va, add, pd, prism, base}, le: {...}, source}. Printed in the
    # bill's Prescription box. Empty for bills saved before this existed (and walk-in sales with
    # no Rx): the API then resolves one — see invoice_prescription.py.
    prescription = models.JSONField(blank=True, default=dict)
    # Order lifecycle of a Sales / Lens Order (DRAFT, ORDER_CONFIRMED, STOCK_ORDERED,
    # PARTIALLY_RECEIVED, FULLY_RECEIVED, READY_FOR_DELIVERY, COMPLETED, CANCELLED — see
    # order_status.py). Blank for a document that was never an order (a direct sale). Separate
    # from fulfillment_status (the lab stage label staff pick) and status (payment). Every change
    # is written to OrderStatusEvent; it is only ever set through order_status.py.
    order_status = models.CharField(max_length=30, blank=True, default='')
    # The order number this invoice had before it was billed (billing re-numbers the same row), so
    # the order can be named - and given its own number back - later. Blank for direct sales and
    # for orders billed before this was recorded. db_default: a code-only rollback can still insert.
    source_order_number = models.CharField(max_length=50, blank=True, default='', db_default='')

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'invoice_number'], name='sales_invoice_invoice_number_tenant'),
        ]

    def __str__(self):
        return f"Inv: {self.invoice_number}"


class OrderStatusEvent(BaseUUIDModel):
    """One change of an order's lifecycle status (Invoice.order_status): who / when / why.
    Insert-only — the order's "View Order History" reads these."""
    invoice = models.ForeignKey(Invoice, on_delete=models.CASCADE, related_name='order_status_events')
    from_status = models.CharField(max_length=30, blank=True, default='')
    to_status = models.CharField(max_length=30)
    # MANUAL (staff picked it), AUTO (lens ordered / received / stocked, billed, delivered) or
    # CREATED (the order was saved).
    source = models.CharField(max_length=10, default='MANUAL')
    note = models.CharField(max_length=255, blank=True, default='')
    actor = models.CharField(max_length=150, blank=True, default='')

    class Meta:
        ordering = ['created_at']

    def __str__(self):
        return f"{self.invoice_id}: {self.from_status or '-'} -> {self.to_status}"


class InvoiceOrderReversal(BaseUUIDModel):
    """One invoice converted back into a customer order (sales/invoice_reversal.py).

    The invoice row itself stays, CANCELLED, with its number, lines and amounts; `restored_order` is
    the new ORDER row that took over its lenses, receipts and prescription. Written in the same
    transaction as the reversal and never edited or deleted: this is the correction's audit
    history. One-to-one, so the database itself refuses a second reversal of the same invoice."""
    invoice = models.OneToOneField(Invoice, on_delete=models.PROTECT, related_name='order_reversal')
    restored_order = models.OneToOneField(Invoice, on_delete=models.PROTECT, related_name='restored_from')
    invoice_number = models.CharField(max_length=50)
    restored_order_number = models.CharField(max_length=50)
    original_order_number = models.CharField(max_length=50, blank=True, default='')
    customer = models.ForeignKey(Customer, on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    customer_name = models.CharField(max_length=150, blank=True, default='')
    reason = models.CharField(max_length=500)
    converted_by_name = models.CharField(max_length=150, blank=True, default='')
    invoice_amount = models.DecimalField(max_digits=12, decimal_places=2)
    paid_amount = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    # Statuses before: {status, fulfillment_status, order_status, delivered_at}; and after.
    statuses_before = models.JSONField(default=dict, blank=True)
    statuses_after = models.JSONField(default=dict, blank=True)
    # The goods had been marked delivered and staff confirmed they are back in the shop.
    goods_confirmed_in_shop = models.BooleanField(default=False)
    # [{product, name, branch, quantity}] put back into stock.
    stock_restored = models.JSONField(default=list, blank=True)
    # [{payment, receipt_no, method, amount, date, old_entry, reversal_entry, new_entry}]
    payments = models.JSONField(default=list, blank=True)
    # The sales journal and its reversal: {entry, reversal}.
    accounting = models.JSONField(default=dict, blank=True)
    # [{po_number, supplier, pieces, eyes}] lens purchase orders that moved to the restored order.
    lens_orders = models.JSONField(default=list, blank=True)

    class Meta:
        ordering = ['-created_at']

    def __str__(self):
        return f"{self.invoice_number} -> {self.restored_order_number}"


class InvoiceItem(BaseUUIDModel):
    invoice = models.ForeignKey(Invoice, on_delete=models.CASCADE, related_name='items')
    # Nullable + SET_NULL (not the original required CASCADE): POS/New Sale both support ad-hoc
    # "custom charge" line items (frame repair, one-off service, ...) that were never in the
    # Product catalog, so there's no Product row to point at. `description` snapshots the name
    # either way, so the line item still reads correctly even when product is None or later
    # deleted from the catalog.
    product = models.ForeignKey('products.Product', on_delete=models.SET_NULL, null=True, blank=True)
    # 'PRODUCT' | 'LENS' | 'SERVICE' — lets the billing grid, invoice print and reports tell a
    # dispensed service (frame repair, fitting) apart from a stocked product without having to
    # infer it from whether `product` is null. Plain CharField (no choices=) so the frontend
    # stays free to extend the vocabulary, same rationale as Invoice.fulfillment_status.
    item_type = models.CharField(max_length=20, default='PRODUCT')
    # Set for SERVICE lines that came from the Service Master (null for ad-hoc / custom services).
    service = models.ForeignKey('sales.Service', on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    # Optional repair job-card details for SERVICE lines — customer_item, problem_description,
    # estimated_delivery, technician, service_status. Free-form JSON so simple services
    # (fitting, adjustment) can be added without filling any of it.
    service_details = models.JSONField(blank=True, null=True)
    description = models.CharField(max_length=255, blank=True, null=True)
    # Prescribed power for this line, already formatted for the bill ("RE: SPH -1.25 CYL -0.50
    # | LE: ..."). Only the eye(s) the sale actually prescribed for are present, and it stays
    # blank when no power was entered — the bill prints this line only when it is non-empty.
    power = models.CharField(max_length=255, blank=True, default='')
    quantity = models.IntegerField()
    unit_price = models.DecimalField(max_digits=12, decimal_places=2)
    tax_rate = models.DecimalField(max_digits=5, decimal_places=2, default=0.0)  # Percentage
    tax_amount = models.DecimalField(max_digits=12, decimal_places=2, default=0.0)
    # The rate already sits inside unit_price (a Service Master service with Tax Type INCLUSIVE).
    tax_inclusive = models.BooleanField(default=False)
    # The line's own discount (Rs) and its share of the bill-level discount. NULL on lines saved
    # before they were recorded (their discount was only implied by subtotal).
    discount_amount = models.DecimalField(max_digits=12, decimal_places=2, null=True, blank=True)
    bill_discount_share = models.DecimalField(max_digits=12, decimal_places=2, null=True, blank=True)
    # The part of discount_amount that New Sale's "Apply Discount to All Products" put on the line
    # (the rest was typed on the line itself). Already INSIDE discount_amount — never add the two;
    # it only records where the discount came from so the bill reopens with the same split.
    # NULL on lines saved before it existed (all of their discount is the line's own).
    bulk_discount_share = models.DecimalField(max_digits=12, decimal_places=2, null=True, blank=True)
    # Net payable for the line: gross - discount - bill_discount_share (+ tax when exclusive).
    subtotal = models.DecimalField(max_digits=12, decimal_places=2)
    # Spectacle-lens lines only (blank / null on every other line and on bills made before lens
    # units existed). `quantity` stays the COMMERCIAL quantity in `selling_unit`s and
    # `unit_price` is the price of one of them; `physical_quantity` is the number of lenses
    # (1 pair = 2). Stock moves by lens_units.stock_units_by_product, never by `quantity` alone.
    selling_unit = models.CharField(max_length=10, blank=True, default='')   # '' | PAIR | PIECE
    lens_eye = models.CharField(max_length=5, blank=True, default='')        # '' | BOTH | RE | LE
    pricing_unit = models.CharField(max_length=10, blank=True, default='')   # '' | PAIR | PIECE
    physical_quantity = models.PositiveIntegerField(null=True, blank=True)
    # {rx: {re: {sph, cyl, axis, add, prism, base}, le: {...}}, lens_index, specs, pricing,
    #  rx_source, stock_unit} — stock_unit is snapshotted from the product when the line is saved
    # so an edit / return of this line moves stock in the unit it was sold against.
    lens_details = models.JSONField(blank=True, null=True)
    # Settings → Pricing Rules & Offers: the offer this line was sold under (scanned offer barcode
    # or the offer price applied). An offer's sold units = its tagged lines on committed invoices.
    pricing_offer = models.ForeignKey('company.PricingOffer', on_delete=models.SET_NULL, null=True, blank=True,
                                      related_name='invoice_items')
    # Position on the bill (1, 2, 3 ...). The time saved cannot give it: lines saved together share
    # one timestamp on Windows. 0 only on a line written by a release from before the column.
    line_no = models.PositiveIntegerField(default=0, db_default=0)

    class Meta:
        ordering = ['line_no', 'created_at', 'id']

    def __str__(self):
        return f"{self.description or (self.product.name if self.product else 'Item')} ({self.quantity}pcs)"


class Payment(BaseUUIDModel):
    # Retail payment receipts — distinct from Invoice.paid_amount (a running total on the
    # invoice itself) since a single invoice can be settled across multiple receipts over time
    # (advance at booking, balance on collection, etc.), and the Payments tab needs to list each
    # one individually.
    receipt_no = models.CharField(max_length=50, blank=True, null=True, db_index=True)
    branch = models.ForeignKey('company.Branch', on_delete=models.SET_NULL, null=True, blank=True, db_index=True, related_name='+')
    invoice = models.ForeignKey(Invoice, on_delete=models.SET_NULL, null=True, blank=True, related_name='payments')
    customer = models.ForeignKey(Customer, on_delete=models.SET_NULL, null=True, blank=True, related_name='payments')
    # Denormalized snapshot so the receipt still displays correctly even if the Customer is
    # later edited/removed, same rationale as Appointment.patient_name.
    customer_name = models.CharField(max_length=150, blank=True, null=True)
    amount = models.DecimalField(max_digits=12, decimal_places=2, default=0.0)
    method = models.CharField(max_length=50, blank=True, null=True)
    payment_date = models.DateField()
    status = models.CharField(max_length=20, default='Completed')
    notes = models.TextField(blank=True, null=True)
    # 'BILLING' = taken at the counter while billing (New Sale's Cash / Card / UPI / Bank split,
    # POS Billing) — one receipt per pay mode, kept in step with the bill whenever it's edited.
    # Blank = recorded separately afterwards (Payments tab), which a bill edit never touches.
    source = models.CharField(max_length=20, blank=True, default='')
    # BANK / UPI payments: which bank ledger (a BANK-subtype Chart of Accounts row) the money
    # went to or came from. Blank = the generic Bank / UPI role mapping (see financial/banks.py).
    bank_account = models.ForeignKey('financial.ChartOfAccount', on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    # Card / UPI / Bank Transfer: the optional Reference / UTR number typed at the counter. Bank
    # Book shows it as the row's reference (a Bank Book ✎ detail still overrides it).
    reference_no = models.CharField(max_length=80, blank=True, default='')

    class Meta:
        ordering = ['-payment_date', '-created_at']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'receipt_no'], name='sales_payment_receipt_no_tenant'),
        ]

    def __str__(self):
        return f"{self.receipt_no or self.id} - {self.customer_name} (₹{self.amount})"


class PaymentCorrection(BaseUUIDModel):
    """One correction of a saved receipt (sales.Payment): its pay mode, bank, reference, date or
    amount as they were and as they became. Written in the same transaction as the change and
    never edited or deleted, so it is the receipt's audit history. The receipt itself is edited
    in place (no second receipt); its journal is reversed and re-posted by the accounting engine
    (apps/financial/services.sync_source_entry), so both entries stay in the books as well."""
    payment = models.ForeignKey(Payment, on_delete=models.SET_NULL, null=True, related_name='corrections')
    invoice = models.ForeignKey(Invoice, on_delete=models.SET_NULL, null=True, blank=True, related_name='payment_corrections')
    receipt_no = models.CharField(max_length=50, blank=True, default='')
    old_method = models.CharField(max_length=50, blank=True, default='')
    new_method = models.CharField(max_length=50, blank=True, default='')
    old_bank_account = models.ForeignKey('financial.ChartOfAccount', on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    new_bank_account = models.ForeignKey('financial.ChartOfAccount', on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    old_bank_name = models.CharField(max_length=200, blank=True, default='')
    new_bank_name = models.CharField(max_length=200, blank=True, default='')
    old_reference = models.CharField(max_length=80, blank=True, default='')
    new_reference = models.CharField(max_length=80, blank=True, default='')
    old_amount = models.DecimalField(max_digits=12, decimal_places=2)
    new_amount = models.DecimalField(max_digits=12, decimal_places=2)
    old_payment_date = models.DateField()
    new_payment_date = models.DateField()
    changed_fields = models.JSONField(default=list, blank=True)
    reason = models.CharField(max_length=500, blank=True, default='')
    corrected_by_name = models.CharField(max_length=150, blank=True, default='')
    # Journal numbers: the entry that was live before, its reversal, and the re-posted one.
    old_entry_number = models.CharField(max_length=50, blank=True, default='')
    reversal_entry_number = models.CharField(max_length=50, blank=True, default='')
    new_entry_number = models.CharField(max_length=50, blank=True, default='')

    class Meta:
        ordering = ['-created_at']

    def __str__(self):
        return f"{self.receipt_no}: {self.old_method} → {self.new_method}"


class EyeExamination(BaseUUIDModel):
    # Real link to the Customer record (in addition to the legacy patient_id/patient_name
    # snapshot fields below, kept for backward compatibility with already-saved exams and for
    # walk-ins examined before a Customer row exists yet).
    customer = models.ForeignKey(Customer, on_delete=models.SET_NULL, null=True, blank=True, related_name='eye_examinations')

    # Patient Profile
    patient_id = models.CharField(max_length=50)
    patient_name = models.CharField(max_length=150)
    age = models.CharField(max_length=10, blank=True, null=True)
    gender = models.CharField(max_length=20, blank=True, null=True)
    phone = models.CharField(max_length=50, blank=True, null=True)
    email = models.CharField(max_length=100, blank=True, null=True)
    address = models.TextField(blank=True, null=True)
    occupation = models.CharField(max_length=100, blank=True, null=True)
    
    # Metadata
    # blank=True: EyeExaminationViewSet.perform_create auto-generates one via
    # reserve_test_numbers when omitted (same lesson as Invoice.invoice_number).
    test_no = models.CharField(max_length=20, blank=True, null=True)
    appointment_id = models.CharField(max_length=50, blank=True, null=True)
    visit_number = models.CharField(max_length=50, blank=True, null=True)
    branch = models.CharField(max_length=100, blank=True, null=True)
    # P1 Task 6: the relational branch (the text above stays as the printed / historical label).
    # NULL = Unassigned (no unambiguous match for the legacy text): unrestricted users only.
    branch_ref = models.ForeignKey('company.Branch', on_delete=models.SET_NULL, null=True, blank=True,
                                   db_index=True, related_name='+')
    optometrist = models.CharField(max_length=100, blank=True, null=True)
    # The Eye Test form's Test Type (FREE EYE TEST / COMPREHENSIVE EYE TEST / ...). Older rows
    # only had it inside raw_data's diagnosis snapshot — migration 0026 copied it out.
    # Since 0046 it is the picked Eye Test Master names joined with " + " (display / filters).
    test_type = models.CharField(max_length=255, blank=True, default='')
    # The Eye Test Master rows picked for this visit, as they were when picked:
    # [{"id", "code", "name", "price"}]. The price here is the visit's own — editing the master
    # later never changes it. test_types_total = their sum (what the visit's charge started at).
    test_types = models.JSONField(default=list, blank=True)
    test_types_total = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    examination_date = models.DateTimeField(auto_now_add=True)

    # Tab 2: Complaints & History
    complaints = models.TextField(blank=True, null=True) # Comma-separated or JSON list
    complaint_duration = models.CharField(max_length=50, blank=True, null=True)
    glasses_usage = models.CharField(max_length=50, blank=True, null=True)
    medical_history = models.TextField(blank=True, null=True)
    allergies = models.TextField(blank=True, null=True)
    family_history = models.TextField(blank=True, null=True)

    # Tab 3: Visual Acuity
    va_od_distance_unaided = models.CharField(max_length=50, blank=True, null=True)
    va_od_distance_corrected = models.CharField(max_length=50, blank=True, null=True)
    va_od_pinhole = models.CharField(max_length=50, blank=True, null=True)
    va_od_near = models.CharField(max_length=50, blank=True, null=True)

    va_os_distance_unaided = models.CharField(max_length=50, blank=True, null=True)
    va_os_distance_corrected = models.CharField(max_length=50, blank=True, null=True)
    va_os_pinhole = models.CharField(max_length=50, blank=True, null=True)
    va_os_near = models.CharField(max_length=50, blank=True, null=True)

    va_ou_binocular = models.CharField(max_length=50, blank=True, null=True)
    va_ou_stereo = models.CharField(max_length=50, blank=True, null=True)
    va_ou_dominant = models.CharField(max_length=50, blank=True, null=True)
    va_ou_fusion = models.CharField(max_length=50, blank=True, null=True)

    # Tab 4: Objective Refraction
    ar_sph_od = models.CharField(max_length=20, blank=True, null=True)
    ar_cyl_od = models.CharField(max_length=20, blank=True, null=True)
    ar_axis_od = models.CharField(max_length=20, blank=True, null=True)
    ar_vertex_od = models.CharField(max_length=20, blank=True, null=True)
    ar_pupil_od = models.CharField(max_length=20, blank=True, null=True)

    ar_sph_os = models.CharField(max_length=20, blank=True, null=True)
    ar_cyl_os = models.CharField(max_length=20, blank=True, null=True)
    ar_axis_os = models.CharField(max_length=20, blank=True, null=True)
    ar_vertex_os = models.CharField(max_length=20, blank=True, null=True)
    ar_pupil_os = models.CharField(max_length=20, blank=True, null=True)

    k1_od = models.CharField(max_length=20, blank=True, null=True)
    k2_od = models.CharField(max_length=20, blank=True, null=True)
    k_axis_od = models.CharField(max_length=20, blank=True, null=True)
    k1_os = models.CharField(max_length=20, blank=True, null=True)
    k2_os = models.CharField(max_length=20, blank=True, null=True)
    k_axis_os = models.CharField(max_length=20, blank=True, null=True)

    distance_pd = models.CharField(max_length=20, blank=True, null=True)
    near_pd = models.CharField(max_length=20, blank=True, null=True)
    iop_od = models.CharField(max_length=20, blank=True, null=True)
    iop_os = models.CharField(max_length=20, blank=True, null=True)

    # Tab 5: Subjective Refraction
    sub_sph_od = models.CharField(max_length=20, blank=True, null=True)
    sub_cyl_od = models.CharField(max_length=20, blank=True, null=True)
    sub_axis_od = models.CharField(max_length=20, blank=True, null=True)
    sub_va_od = models.CharField(max_length=20, blank=True, null=True)
    sub_add_od = models.CharField(max_length=20, blank=True, null=True)
    sub_prism_od = models.CharField(max_length=20, blank=True, null=True)

    sub_sph_os = models.CharField(max_length=20, blank=True, null=True)
    sub_cyl_os = models.CharField(max_length=20, blank=True, null=True)
    sub_axis_os = models.CharField(max_length=20, blank=True, null=True)
    sub_va_os = models.CharField(max_length=20, blank=True, null=True)
    sub_add_os = models.CharField(max_length=20, blank=True, null=True)
    sub_prism_os = models.CharField(max_length=20, blank=True, null=True)

    binocular_balance = models.CharField(max_length=100, blank=True, null=True)
    phoria_test = models.CharField(max_length=100, blank=True, null=True)
    npc = models.CharField(max_length=50, blank=True, null=True)

    # Tab 6: Eye Health
    eyelids = models.CharField(max_length=50, blank=True, null=True)
    conjunctiva = models.CharField(max_length=50, blank=True, null=True)
    cornea = models.CharField(max_length=50, blank=True, null=True)
    anterior_chamber = models.CharField(max_length=50, blank=True, null=True)
    lens_state = models.CharField(max_length=50, blank=True, null=True)
    optic_disc = models.CharField(max_length=150, blank=True, null=True)
    retina = models.CharField(max_length=150, blank=True, null=True)
    pupillary_reflex = models.CharField(max_length=100, blank=True, null=True)
    tear_film = models.CharField(max_length=100, blank=True, null=True)

    # PGP (Previous Glasses Prescription)
    pgp_od_sph = models.CharField(max_length=20, blank=True, null=True)
    pgp_od_cyl = models.CharField(max_length=20, blank=True, null=True)
    pgp_od_axis = models.CharField(max_length=20, blank=True, null=True)
    pgp_od_va = models.CharField(max_length=20, blank=True, null=True)
    pgp_od_add = models.CharField(max_length=20, blank=True, null=True)
    pgp_od_add_va = models.CharField(max_length=20, blank=True, null=True)

    pgp_os_sph = models.CharField(max_length=20, blank=True, null=True)
    pgp_os_cyl = models.CharField(max_length=20, blank=True, null=True)
    pgp_os_axis = models.CharField(max_length=20, blank=True, null=True)
    pgp_os_va = models.CharField(max_length=20, blank=True, null=True)
    pgp_os_add = models.CharField(max_length=20, blank=True, null=True)
    pgp_os_add_va = models.CharField(max_length=20, blank=True, null=True)
    previous_glasses_date = models.CharField(max_length=50, blank=True, null=True)

    # Near VA for Subjective Refraction
    sub_add_va_od = models.CharField(max_length=20, blank=True, null=True)
    sub_add_va_os = models.CharField(max_length=20, blank=True, null=True)

    # Diagnosis & Rx Summary
    primary_diagnosis = models.CharField(max_length=255, blank=True, null=True)
    rx_summary = models.TextField(blank=True, null=True)

    # Complete raw state payload for single-screen form
    raw_data = models.JSONField(blank=True, null=True)

    # Tab 7: Contact Lens Trial
    cl_brand = models.CharField(max_length=100, blank=True, null=True)
    cl_type = models.CharField(max_length=100, blank=True, null=True)
    cl_power = models.CharField(max_length=50, blank=True, null=True)
    cl_bc = models.CharField(max_length=50, blank=True, null=True)
    cl_dia = models.CharField(max_length=50, blank=True, null=True)
    cl_wear_time = models.CharField(max_length=50, blank=True, null=True)
    cl_comfort = models.CharField(max_length=50, blank=True, null=True)
    cl_recommend = models.TextField(blank=True, null=True)

    # Tab 9: Recommendations
    rec_lens_type = models.CharField(max_length=100, blank=True, null=True)
    rec_lens_brand = models.CharField(max_length=100, blank=True, null=True)
    rec_lens_coating = models.CharField(max_length=150, blank=True, null=True)
    rec_frame_shape = models.CharField(max_length=100, blank=True, null=True)
    rec_frame_brand = models.CharField(max_length=100, blank=True, null=True)
    rec_frame_color = models.CharField(max_length=100, blank=True, null=True)
    rec_frame_size = models.CharField(max_length=50, blank=True, null=True)
    follow_up_date = models.CharField(max_length=50, blank=True, null=True)
    follow_up_interval = models.CharField(max_length=50, blank=True, null=True)

    # Eye test fee (see apps/sales/eye_test_fees.py). fee_status is derived on save from
    # is_free_test + the "Pay during frame/lens purchase" toggle — never chosen by the client:
    #   FREE    — free test, no payment taken
    #   PAID    — collected at the test (fee_paid_amount via fee_payment_mode)
    #   PENDING — deferred: New Sale adds it to this patient's next bill
    #   BILLED  — that bill now carries it (fee_invoice); released back to PENDING if the
    #             line is removed or the bill deleted
    # Blank = saved before fees were tracked.
    is_free_test = models.BooleanField(default=False)
    procedure_charge = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    medical_aid_charge = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    medicine_charge = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    fee_amount = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    fee_paid_amount = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    fee_payment_mode = models.CharField(max_length=10, blank=True, default='')
    # GPay (UPI) only: the bank the UPI ID settles into (Bank Master default unless changed).
    # Blank posts to the PAYMENT_UPI role mapping.
    fee_bank_account = models.ForeignKey('financial.ChartOfAccount', on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    fee_status = models.CharField(max_length=10, blank=True, default='', db_index=True)
    fee_invoice = models.ForeignKey('sales.Invoice', on_delete=models.SET_NULL, null=True, blank=True, related_name='eye_test_fees')

    class Meta:
        constraints = [
            # Test No is a single continuous series across every device (see
            # patient_utils.reserve_test_numbers). This is the DB-level guarantee that no
            # two exams share a number even under a race; blank/NULL rows (legacy or
            # not-yet-assigned) are excluded. See migration 0016.
            models.UniqueConstraint(
                fields=['tenant', 'test_no'],
                condition=models.Q(test_no__isnull=False) & ~models.Q(test_no=''),
                name='uniq_eyeexamination_test_no',
            ),
        ]

    def __str__(self):
        return f"Exam for {self.patient_name} on {self.examination_date.date() if self.examination_date else 'N/A'}"


class CustomerPrescription(BaseUUIDModel):
    """One prescription given to a customer, with its own date and the transaction it came with.

    A customer builds up a history over time: every Sales Order / Invoice saved with an Rx gets
    its own row (source SALE / ORDER, linked by `invoice`), and staff can add one by hand
    (MANUAL). A later prescription is a NEW row — an older one is never overwritten. Editing the
    same order in New Sale corrects that order's own row (one row per invoice, so retries and
    re-saves never duplicate). Eye examinations stay in EyeExamination and are merged into the
    history when it is read (prescriptions.py), never copied here. No delete endpoint exists.

    Each eye (`re` / `le`): {sph, cyl, axis, add, prism, base, pd, va}.
    """
    SOURCE_CHOICES = [
        ('ORDER', 'Sales Order'),
        ('SALE', 'Sale / Invoice'),
        ('MANUAL', 'Entered manually'),
        ('REGISTER', 'Customer registration'),
    ]
    customer = models.ForeignKey(Customer, on_delete=models.SET_NULL, null=True, blank=True,
                                 related_name='prescriptions')
    # Snapshots, so the record still reads correctly if the customer is later edited / removed.
    customer_name = models.CharField(max_length=150, blank=True, default='')
    invoice = models.OneToOneField(Invoice, on_delete=models.SET_NULL, null=True, blank=True,
                                   related_name='prescription_record')
    source = models.CharField(max_length=10, default='MANUAL')
    prescription_date = models.DateField()
    re = models.JSONField(blank=True, default=dict)
    le = models.JSONField(blank=True, default=dict)
    distance_pd = models.CharField(max_length=20, blank=True, default='')
    near_pd = models.CharField(max_length=20, blank=True, default='')
    lens_type = models.CharField(max_length=150, blank=True, default='')
    # Doctor / Optometrist: the display name as printed (same convention as
    # EyeExamination.optometrist), plus the master record when one was picked.
    doctor_name = models.CharField(max_length=150, blank=True, default='')
    professional = models.ForeignKey('sales.HealthcareProfessional', on_delete=models.SET_NULL,
                                     null=True, blank=True, related_name='+')
    test_no = models.CharField(max_length=20, blank=True, default='')
    notes = models.TextField(blank=True, default='')
    next_review_date = models.DateField(null=True, blank=True)
    branch = models.ForeignKey('company.Branch', on_delete=models.SET_NULL, null=True, blank=True,
                               related_name='+')

    class Meta:
        ordering = ['-prescription_date', '-created_at']
        indexes = [models.Index(fields=['customer', 'prescription_date'], name='sales_rx_customer_date')]

    def __str__(self):
        return f"Rx {self.customer_name} {self.prescription_date}"


class Appointment(BaseUUIDModel):
    # Free-text, not an enforced choices= enum: the Appointments.jsx UI already has its own
    # richer status/priority vocabulary ("Booked", "Standard Booking", "VIP Patient", ...) and
    # a DRF ChoiceField would 400-reject anything outside a fixed enum. Kept as plain CharFields
    # so the frontend stays the single source of truth for these labels.
    appointment_code = models.CharField(max_length=30, blank=True, null=True, db_index=True)
    token = models.CharField(max_length=20, blank=True, null=True)

    # Real link to the patient record — the primary purpose of this model existing at all is
    # so Eye Test / Appointments / Patient History can all resolve back to the SAME Customer
    # row instead of three independent, drifting copies of the same person's details.
    customer = models.ForeignKey(Customer, on_delete=models.SET_NULL, null=True, blank=True, related_name='appointments')
    # Denormalized snapshot, kept in sync with customer at booking time — lets the appointment
    # keep showing correctly even if the linked Customer is later edited or removed, and covers
    # walk-in bookings taken before a full Customer record exists.
    patient_name = models.CharField(max_length=150)
    # Assigned at booking time (front-desk can tell the patient their number right away) and
    # carried through to the Eye Test form when "Start Eye Test" is clicked from this
    # appointment, so it doesn't need to be re-derived/re-typed there.
    test_no = models.CharField(max_length=20, blank=True, null=True)
    phone = models.CharField(max_length=20, blank=True, null=True)
    email = models.CharField(max_length=100, blank=True, null=True)
    age = models.CharField(max_length=10, blank=True, null=True)
    gender = models.CharField(max_length=20, blank=True, null=True)
    id_type = models.CharField(max_length=50, blank=True, null=True)
    id_number = models.CharField(max_length=100, blank=True, null=True)
    medical_aid_name = models.CharField(max_length=150, blank=True, null=True)
    medical_aid_scheme = models.CharField(max_length=150, blank=True, null=True)
    medical_aid_member_number = models.CharField(max_length=100, blank=True, null=True)

    doctor = models.CharField(max_length=150, blank=True, null=True)
    appointment_date = models.DateField()
    appointment_time = models.CharField(max_length=20, blank=True, null=True)
    appointment_type = models.CharField(max_length=50, blank=True, null=True)
    branch = models.CharField(max_length=100, blank=True, null=True)
    # P1 Task 6: the relational branch (the text above stays as the printed / historical label).
    # NULL = Unassigned (no unambiguous match for the legacy text): unrestricted users only.
    branch_ref = models.ForeignKey('company.Branch', on_delete=models.SET_NULL, null=True, blank=True,
                                   db_index=True, related_name='+')
    room = models.CharField(max_length=50, blank=True, null=True)
    priority = models.CharField(max_length=40, default='Standard Booking')
    status = models.CharField(max_length=20, default='Booked')
    send_whatsapp = models.BooleanField(default=False)
    notes = models.TextField(blank=True, null=True)

    class Meta:
        ordering = ['-appointment_date', '-created_at']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'appointment_code'], name='sales_appointment_appointment_code_tenant'),
        ]

    def __str__(self):
        return f"{self.patient_name} - {self.appointment_date} ({self.status})"


# ==========================================
# WHOLESALE SALES MODULE MODELS
# ==========================================

class Dealer(BaseUUIDModel):
    dealer_code = models.CharField(max_length=50)
    business_name = models.CharField(max_length=200)
    owner_name = models.CharField(max_length=150, blank=True, null=True)
    gstin = models.CharField(max_length=20, blank=True, null=True)
    license_number = models.CharField(max_length=100, blank=True, null=True)
    contact_person = models.CharField(max_length=150, blank=True, null=True)
    phone = models.CharField(max_length=20)
    whatsapp_number = models.CharField(max_length=20, blank=True, null=True)
    email = models.EmailField(blank=True, null=True)
    address = models.TextField(blank=True, null=True)  # billing address
    # Where goods go. Blank = ship to the billing address (rows from before this column).
    shipping_address = models.TextField(blank=True, default='')
    city = models.CharField(max_length=100, blank=True, null=True)
    state = models.CharField(max_length=100, blank=True, null=True)
    pincode = models.CharField(max_length=20, blank=True, null=True)
    credit_limit = models.DecimalField(max_digits=12, decimal_places=2, default=50000.00)
    credit_days = models.IntegerField(default=30)
    opening_balance = models.DecimalField(max_digits=12, decimal_places=2, default=0.00)
    outstanding_balance = models.DecimalField(max_digits=12, decimal_places=2, default=0.00)
    category = models.CharField(max_length=50, default='Optical Shop')
    sales_executive = models.CharField(max_length=100, blank=True, null=True)
    status = models.CharField(max_length=20, default='Active')
    # The dealer's own Accounts Receivable sub-ledger (financial.party_ledgers), provisioned
    # when the dealer is created. Wholesale invoices / collections / returns post to it; a
    # dealer without one (created before sub-ledgers existed) posts to the 1005 control account.
    ledger_account = models.ForeignKey(
        'financial.ChartOfAccount', on_delete=models.SET_NULL, null=True, blank=True, related_name='dealers'
    )

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'dealer_code'], name='sales_dealer_dealer_code_tenant'),
        ]

    def __str__(self):
        return f"{self.business_name} ({self.dealer_code})"

WholesaleCustomer = Dealer


class WholesalePriceList(BaseUUIDModel):
    dealer = models.ForeignKey(Dealer, on_delete=models.CASCADE, related_name='price_overrides', blank=True, null=True)
    dealer_category = models.CharField(max_length=50, blank=True, null=True)
    product_name = models.CharField(max_length=200)
    brand = models.CharField(max_length=100, blank=True, null=True)
    category = models.CharField(max_length=100, blank=True, null=True)
    min_quantity = models.IntegerField(default=1)
    wholesale_price = models.DecimalField(max_digits=12, decimal_places=2)
    discount_percentage = models.DecimalField(max_digits=5, decimal_places=2, default=0.00)

    def __str__(self):
        return f"{self.product_name} - ₹{self.wholesale_price}"


class WholesaleQuotation(BaseUUIDModel):
    quotation_number = models.CharField(max_length=50)
    dealer = models.ForeignKey(Dealer, on_delete=models.CASCADE, related_name='quotations')
    date = models.DateField()
    expiry_date = models.DateField()
    subtotal = models.DecimalField(max_digits=12, decimal_places=2, default=0.00)
    tax_amount = models.DecimalField(max_digits=12, decimal_places=2, default=0.00)
    transport_charges = models.DecimalField(max_digits=12, decimal_places=2, default=0.00)
    grand_total = models.DecimalField(max_digits=12, decimal_places=2, default=0.00)
    status = models.CharField(max_length=20, default='Draft')
    terms = models.TextField(blank=True, null=True)
    # The estimate as entered on Wholesale → Quotations: {'items': [...], 'summary': {...},
    # 'dealer': {...snapshot}, 'notes': ''}. Quotations never reserve or move stock.
    details = models.JSONField(default=dict, blank=True)
    # Set when the quotation is turned into an order / billed (sales.wholesale_orders).
    converted_order_number = models.CharField(max_length=50, blank=True, default='')
    converted_invoice_number = models.CharField(max_length=50, blank=True, default='')
    # P1 Task 5: the branch this document belongs to (NULL = Unassigned: legacy rows without
    # reliable evidence; only unrestricted users see those). Stamped by the server, never trusted
    # from the client (BranchScopedViewSetMixin).
    branch = models.ForeignKey('company.Branch', on_delete=models.SET_NULL, null=True, blank=True,
                               db_index=True, related_name='+')

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'quotation_number'], name='sales_wholesalequotation_quotation_number_tenant'),
        ]

    def __str__(self):
        return f"Quote {self.quotation_number} - {self.dealer.business_name}"


class WholesaleOrder(BaseUUIDModel):
    order_number = models.CharField(max_length=50)
    dealer = models.ForeignKey(Dealer, on_delete=models.CASCADE, related_name='wholesale_orders')
    quotation_ref = models.CharField(max_length=50, blank=True, null=True)
    order_date = models.DateField()
    expected_delivery = models.DateField(blank=True, null=True)
    total_amount = models.DecimalField(max_digits=12, decimal_places=2, default=0.00)
    paid_amount = models.DecimalField(max_digits=12, decimal_places=2, default=0.00)
    status = models.CharField(max_length=30, default='Draft')
    payment_terms = models.CharField(max_length=50, default='Credit Net 30')
    # Line items / dealer snapshot / summary as entered on Wholesale → Orders.
    details = models.JSONField(default=dict, blank=True)
    # {product_id: units} this order holds as "Ordered (Reserved)" stock — kept by
    # sales.wholesale_orders on every save: the order's lines while CONFIRMED, {} once billed or
    # cancelled. An order never moves Product.stock; the invoice that bills it does.
    reserved_items = models.JSONField(default=dict, blank=True, editable=False)
    # The Wholesale POS invoice that billed this order (status BILLED).
    invoice = models.ForeignKey('WholesaleInvoice', on_delete=models.SET_NULL, null=True, blank=True,
                                related_name='source_orders')
    billed_at = models.DateTimeField(null=True, blank=True)
    # P1 Task 5: the branch this document belongs to (NULL = Unassigned: legacy rows without
    # reliable evidence; only unrestricted users see those). Stamped by the server, never trusted
    # from the client (BranchScopedViewSetMixin).
    branch = models.ForeignKey('company.Branch', on_delete=models.SET_NULL, null=True, blank=True,
                               db_index=True, related_name='+')

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'order_number'], name='sales_wholesaleorder_order_number_tenant'),
        ]

    def __str__(self):
        return f"WO {self.order_number} - {self.dealer.business_name}"


class WholesaleDeliveryChallan(BaseUUIDModel):
    challan_number = models.CharField(max_length=50)
    order = models.ForeignKey(WholesaleOrder, on_delete=models.CASCADE, related_name='challans')
    dealer = models.ForeignKey(Dealer, on_delete=models.CASCADE, related_name='challans')
    dispatch_date = models.DateField()
    vehicle_number = models.CharField(max_length=50, blank=True, null=True)
    driver_name = models.CharField(max_length=100, blank=True, null=True)
    driver_phone = models.CharField(max_length=20, blank=True, null=True)
    delivery_status = models.CharField(max_length=30, default='In Transit')
    # P1 Task 5: the branch this document belongs to (NULL = Unassigned: legacy rows without
    # reliable evidence; only unrestricted users see those). Stamped by the server, never trusted
    # from the client (BranchScopedViewSetMixin).
    branch = models.ForeignKey('company.Branch', on_delete=models.SET_NULL, null=True, blank=True,
                               db_index=True, related_name='+')

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'challan_number'], name='sales_wholesaledeliverychallan_challan_number_tenant'),
        ]

    def __str__(self):
        return f"Challan {self.challan_number}"


class WholesaleInvoice(BaseUUIDModel):
    invoice_number = models.CharField(max_length=50)
    dealer = models.ForeignKey(Dealer, on_delete=models.CASCADE, related_name='wholesale_invoices')
    order_ref = models.CharField(max_length=50, blank=True, null=True)
    invoice_date = models.DateField()
    due_date = models.DateField()
    grand_total = models.DecimalField(max_digits=12, decimal_places=2)
    paid_amount = models.DecimalField(max_digits=12, decimal_places=2, default=0.00)
    due_amount = models.DecimalField(max_digits=12, decimal_places=2, default=0.00)
    status = models.CharField(max_length=20, default='Unpaid')
    # The full POS invoice record (line items, summary, payment, delivery, notes) as built by
    # the Wholesale POS screen — the source of truth for reprints, reports and dealer history.
    details = models.JSONField(default=dict, blank=True)
    # Stock this invoice currently holds out of inventory: {'branch', 'warehouse', 'items':
    # {product_id: units}} — kept by sales.wholesale_stock so every save moves only the
    # difference. Null = saved before the backend moved wholesale stock (see that module).
    stock_applied = models.JSONField(null=True, blank=True, editable=False)
    # P1 Task 5: the branch this document belongs to (NULL = Unassigned: legacy rows without
    # reliable evidence; only unrestricted users see those). Stamped by the server, never trusted
    # from the client (BranchScopedViewSetMixin).
    branch = models.ForeignKey('company.Branch', on_delete=models.SET_NULL, null=True, blank=True,
                               db_index=True, related_name='+')
    # Wholesale Order Status (sales.wholesale_delivery). A bill made from a Wholesale Order while
    # the client has that feature takes its stock at once but is held out of Accounts until it is
    # delivered: PENDING_DELIVERY -> DELIVERED (posted) or UNDELIVERED (voided, stock restored).
    # NULL = not delivery-tracked (direct sales, bills from before the feature): posted as saved.
    # All of these are set by the server only (read-only in the serializer).
    delivery_status = models.CharField(max_length=20, null=True, blank=True, db_index=True,
                                       choices=[('PENDING_DELIVERY', 'Invoiced (Pending Delivery)'),
                                                ('DELIVERED', 'Delivered / Posted'),
                                                ('UNDELIVERED', 'Cancelled / Undelivered')])
    # False while the bill is held (pending delivery, or voided undelivered): the accounting
    # integration books nothing for it. True for every other bill.
    is_posted_to_accounts = models.BooleanField(default=True, db_default=True)
    delivered_on = models.DateField(null=True, blank=True)
    delivery_note = models.TextField(blank=True, default='', db_default='')
    delivery_updated_at = models.DateTimeField(null=True, blank=True)
    delivery_updated_by = models.CharField(max_length=150, blank=True, default='', db_default='')

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'invoice_number'], name='sales_wholesaleinvoice_invoice_number_tenant'),
        ]

    def __str__(self):
        return f"W-Inv {self.invoice_number} - {self.dealer.business_name}"


class WholesalePaymentCollection(BaseUUIDModel):
    receipt_number = models.CharField(max_length=50)
    dealer = models.ForeignKey(Dealer, on_delete=models.CASCADE, related_name='payments')
    invoice_number = models.CharField(max_length=50, blank=True, null=True)
    payment_date = models.DateField()
    payment_method = models.CharField(max_length=50)
    amount_paid = models.DecimalField(max_digits=12, decimal_places=2)
    reference_note = models.CharField(max_length=200, blank=True, null=True)
    # BANK / UPI payments: which bank ledger (a BANK-subtype Chart of Accounts row) the money
    # went to or came from. Blank = the generic Bank / UPI role mapping (see financial/banks.py).
    bank_account = models.ForeignKey('financial.ChartOfAccount', on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    # P1 Task 5: the branch this document belongs to (NULL = Unassigned: legacy rows without
    # reliable evidence; only unrestricted users see those). Stamped by the server, never trusted
    # from the client (BranchScopedViewSetMixin).
    branch = models.ForeignKey('company.Branch', on_delete=models.SET_NULL, null=True, blank=True,
                               db_index=True, related_name='+')

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'receipt_number'], name='sales_wholesalepaymentcollection_receipt_number_tenant'),
        ]

    def __str__(self):
        return f"Coll {self.receipt_number} - ₹{self.amount_paid}"


class WholesaleReturn(BaseUUIDModel):
    return_number = models.CharField(max_length=50)
    invoice_number = models.CharField(max_length=50)
    dealer = models.ForeignKey(Dealer, on_delete=models.CASCADE, related_name='returns')
    return_date = models.DateField()
    reason = models.CharField(max_length=200)
    return_amount = models.DecimalField(max_digits=12, decimal_places=2)
    action_taken = models.CharField(max_length=50, default='Credit Note Issued')
    # P1 Task 5: the branch this document belongs to (NULL = Unassigned: legacy rows without
    # reliable evidence; only unrestricted users see those). Stamped by the server, never trusted
    # from the client (BranchScopedViewSetMixin).
    branch = models.ForeignKey('company.Branch', on_delete=models.SET_NULL, null=True, blank=True,
                               db_index=True, related_name='+')

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'return_number'], name='sales_wholesalereturn_return_number_tenant'),
        ]

    def __str__(self):
        return f"Return {self.return_number} - {self.dealer.business_name}"




# ---------------------------------------------------------------------------------------------
# Sales Return (Sales → Sales Return). Retail customer returns: goods come back into stock, the
# value is refunded (Cash / GPay / Bank) or left on the customer's account (Credit), and the
# accounting engine books it (posting_rules.build_sales_return). See apps/inventory/returns.py.
# ---------------------------------------------------------------------------------------------
from apps.inventory.return_models import ReturnDocumentBase, ReturnLineBase  # noqa: E402


class SalesReturn(ReturnDocumentBase):
    # Null for a manual return (products picked without the original bill).
    original_invoice = models.ForeignKey(Invoice, on_delete=models.SET_NULL, null=True, blank=True,
                                         related_name='sales_returns')
    original_invoice_number = models.CharField(max_length=50, blank=True, default='')
    customer = models.ForeignKey(Customer, on_delete=models.SET_NULL, null=True, blank=True,
                                 related_name='sales_returns')
    customer_name = models.CharField(max_length=150, blank=True, default='')
    customer_phone = models.CharField(max_length=20, blank=True, default='')

    class Meta(ReturnDocumentBase.Meta):
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'return_number'], name='sales_salesreturn_number_tenant'),
        ]

    def __str__(self):
        return f"Sales Return {self.return_number}"


class SalesReturnItem(ReturnLineBase):
    sales_return = models.ForeignKey(SalesReturn, on_delete=models.CASCADE, related_name='items')
    original_item = models.ForeignKey(InvoiceItem, on_delete=models.SET_NULL, null=True, blank=True,
                                      related_name='return_lines')

    class Meta(ReturnLineBase.Meta):
        pass

    def __str__(self):
        return f"{self.description} × {self.return_qty}"
