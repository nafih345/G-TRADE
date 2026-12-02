from django.conf import settings
from django.db import models
from apps.common.media_paths import company_logo_path
from django.db import transaction
from apps.common.models import BaseUUIDModel, TenantOwnedModel

class Company(BaseUUIDModel):
    name = models.CharField(max_length=150)
    logo = models.ImageField(upload_to=company_logo_path, blank=True, null=True)
    gstin = models.CharField(max_length=15, blank=True, null=True)
    currency = models.CharField(max_length=10, default='USD')
    fiscal_year_start = models.DateField()
    fiscal_year_end = models.DateField()
    address = models.TextField(blank=True, null=True)
    email = models.EmailField(blank=True, null=True)
    phone = models.CharField(max_length=20, blank=True, null=True)

    # --- Store & Clinic Profile (Settings → Store & Clinic Profile) -------------------------
    # The oldest Company row is the store profile every document prints (see
    # apps.company.store_profile). Logo, tagline and website live on billing.BillingSettings
    # (shared with the Bill Designer's Branding panel) so they are never stored twice.
    STORE_TYPES = (
        ('OPTICAL_STORE', 'Optical Store'),
        ('EYE_CLINIC', 'Eye Clinic'),
        ('OPTICAL_AND_CLINIC', 'Optical Store & Eye Clinic'),
    )
    display_name = models.CharField(max_length=150, blank=True, default='')
    store_type = models.CharField(max_length=30, choices=STORE_TYPES, blank=True, default='')
    business_reg_no = models.CharField(max_length=60, blank=True, default='')
    whatsapp = models.CharField(max_length=20, blank=True, default='')
    city = models.CharField(max_length=100, blank=True, default='')
    state = models.CharField(max_length=100, blank=True, default='')
    pin_code = models.CharField(max_length=10, blank=True, default='')
    country = models.CharField(max_length=100, blank=True, default='')
    # {"registered"|"billing"|"shipping": {"same_as_store": bool, "street", "city", "state",
    #   "pin_code", "country"}}
    extra_addresses = models.JSONField(default=dict, blank=True)
    contact_person = models.CharField(max_length=120, blank=True, default='')
    clinical_reg_no = models.CharField(max_length=60, blank=True, default='')
    opening_time = models.CharField(max_length=5, blank=True, default='')  # "HH:MM"
    closing_time = models.CharField(max_length=5, blank=True, default='')
    working_days = models.JSONField(default=list, blank=True)  # ["MON", "TUE", ...]
    holidays = models.JSONField(default=list, blank=True)  # [{"date": "YYYY-MM-DD", "name": ""}]
    provides_eye_exams = models.BooleanField(default=False)
    # {"exam_start", "exam_end", "slot_minutes", "appointment_required"}
    clinic_settings = models.JSONField(default=dict, blank=True)

    def __str__(self):
        return self.name


class Branch(BaseUUIDModel):
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name='branches')
    name = models.CharField(max_length=100)
    code = models.CharField(max_length=20)
    address = models.TextField(blank=True, null=True)
    phone = models.CharField(max_length=20, blank=True, null=True)
    # Extended location / contact details surfaced in Branch Management (spec section 2).
    email = models.EmailField(blank=True, null=True)
    city = models.CharField(max_length=100, blank=True, null=True)
    state = models.CharField(max_length=100, blank=True, null=True)
    country = models.CharField(max_length=100, blank=True, null=True)
    pin_code = models.CharField(max_length=20, blank=True, null=True)
    # Active/Inactive toggle — an inactive branch stays in the DB (and keeps its history)
    # but is hidden from the switcher and rejected for new transactions.
    is_active = models.BooleanField(default=True)
    # Exactly one Branch row carries is_default=True. It is the branch every operation falls
    # back to when Multi-Branch Mode is OFF, and the seed target for data migrations. Enforced
    # in save() below and by BranchViewSet.set_default.
    is_default = models.BooleanField(default=False)
    # Optional branch logo (base64 data URL, same reasoning as BillingSettings.logo_data_url).
    # Blank = the branch prints the store logo. Edited via /api/company/store-profile/branch-logo/
    # and deliberately left out of the branch list payloads (it can be ~1 MB).
    logo_data_url = models.TextField(blank=True, default='')

    class Meta:
        ordering = ['-is_default', 'name']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'code'], name='company_branch_code_tenant'),
        ]

    def __str__(self):
        return f"{self.name} ({self.code})"

    def save(self, *args, **kwargs):
        # Keep the "exactly one default" invariant: promoting a branch to default demotes
        # every other one. If no default exists yet, the first branch saved becomes it.
        with transaction.atomic():
            if self.is_default:
                Branch.all_objects.filter(is_default=True).exclude(pk=self.pk).update(is_default=False)
            elif not Branch.all_objects.filter(is_default=True).exclude(pk=self.pk).exists():
                self.is_default = True
            super().save(*args, **kwargs)

    @classmethod
    def get_default(cls):
        return cls.objects.filter(is_default=True).first() or cls.objects.first()


class Warehouse(BaseUUIDModel):
    branch = models.ForeignKey(Branch, on_delete=models.CASCADE, related_name='warehouses')
    name = models.CharField(max_length=100)
    code = models.CharField(max_length=20)
    address = models.TextField(blank=True, null=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'code'], name='company_warehouse_code_tenant'),
        ]

    def __str__(self):
        return self.name


class Notification(BaseUUIDModel):
    NOTIFICATION_TYPES = (
        ('ERROR', 'Error / Critical Issue'),
        ('WARNING', 'Warning / Action Required'),
        ('INFO', 'Information / Alert'),
        ('SUCCESS', 'System Event Success'),
    )
    title = models.CharField(max_length=200)
    message = models.TextField()
    notification_type = models.CharField(max_length=20, choices=NOTIFICATION_TYPES, default='WARNING')
    is_read = models.BooleanField(default=False)
    target_link = models.CharField(max_length=200, blank=True, null=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['-created_at']

    def __str__(self):
        return f"[{self.notification_type}] {self.title}"


class BusinessSettings(BaseUUIDModel):
    """Singleton row holding company-wide toggles. Use BusinessSettings.load()."""
    multi_branch_enabled = models.BooleanField(default=False)
    default_branch = models.ForeignKey(
        Branch, on_delete=models.SET_NULL, null=True, blank=True, related_name='+'
    )
    # Business & Localization preferences (regional defaults, transaction toggles, currency /
    # language options, other operational defaults). Schema, defaults and validation live in
    # apps/company/localization.py — read them through localization.get_preferences().
    preferences = models.JSONField(default=dict, blank=True)

    class Meta:
        verbose_name = 'Business Settings'
        verbose_name_plural = 'Business Settings'

    def __str__(self):
        return f"BusinessSettings (multi_branch={self.multi_branch_enabled})"

    @classmethod
    def load(cls):
        obj = cls.objects.first()
        if obj is None:
            obj = cls.objects.create(default_branch=Branch.get_default())
        elif obj.default_branch_id is None:
            obj.default_branch = Branch.get_default()
            if obj.default_branch_id:
                obj.save(update_fields=['default_branch'])
        return obj


class UserBranchAccess(BaseUUIDModel):
    """Which branches a user may access.

    P1 Task 4: keyed by the stable user id (`user`). Signed-in requests resolve access by the
    token's user id only, so renaming a user, or a username that differs only in case, can no
    longer pick up another account's row, and deleting a user deletes their access (CASCADE) —
    a new account created later with the same name starts unconfigured instead of inheriting it.

    `username` is kept, in step with the linked user's current name, for display and for the
    token-less header path. A row saved without `user` links itself to the tenant's user with
    exactly that username (else the single case-insensitive match); a row that matches no user
    stays unlinked and applies to no signed-in user."""
    username = models.CharField(max_length=150, db_index=True)
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.CASCADE, null=True, blank=True, related_name='branch_access_rows',
    )
    access_all_branches = models.BooleanField(default=False)
    branches = models.ManyToManyField(Branch, blank=True, related_name='user_access')
    default_branch = models.ForeignKey(
        Branch, on_delete=models.SET_NULL, null=True, blank=True, related_name='+'
    )

    class Meta:
        verbose_name_plural = 'User branch access'
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'user'], condition=models.Q(user__isnull=False, is_deleted=False),
                                    name='company_userbranchaccess_tenant_user_uniq'),
        ]

    def __str__(self):
        return f"{self.username} ({'ALL' if self.access_all_branches else self.branches.count()})"

    @staticmethod
    def match_user(username, tenant_id):
        """The user `username` names in this tenant: the exact match, else the single
        case-insensitive one; None when there is none or the name is ambiguous."""
        from django.contrib.auth import get_user_model
        if not username or tenant_id is None:
            return None
        users = get_user_model().objects.filter(tenant_id=tenant_id)
        exact = users.filter(username=username).first()
        if exact is not None:
            return exact
        loose = list(users.filter(username__iexact=username)[:2])
        return loose[0] if len(loose) == 1 else None

    @classmethod
    def for_user(cls, user):
        """This user's row (by id), else None."""
        if user is None or getattr(user, 'pk', None) is None:
            return None
        return cls.objects.filter(user_id=user.pk).first()

    def save(self, *args, **kwargs):
        if self.user_id is None and self.username:
            match = self.match_user(self.username, self.tenant_id)
            # Link only when that user has no row yet (one row per user and tenant).
            if match is not None and not type(self).objects.filter(user_id=match.pk) \
                    .exclude(pk=self.pk).exists():
                self.user = match
        if self.user_id is not None:
            current = type(self)._meta.get_field('user').related_model.objects.filter(pk=self.user_id) \
                .values_list('username', flat=True).first()
            if current and current != self.username:
                self.username = current
                if kwargs.get('update_fields') is not None:
                    kwargs['update_fields'] = list(set(kwargs['update_fields']) | {'username'})
        super().save(*args, **kwargs)


class BranchStock(BaseUUIDModel):
    """Per-branch on-hand quantity — the source of truth once Multi-Branch is used.
    Product.stock is kept in sync as the sum across every branch (see
    apps.inventory.stock_utils.adjust_branch_stock)."""
    product = models.ForeignKey('products.Product', on_delete=models.CASCADE, related_name='branch_stock')
    branch = models.ForeignKey(Branch, on_delete=models.CASCADE, related_name='stock')
    quantity = models.IntegerField(default=0)

    class Meta:
        unique_together = ('product', 'branch')
        indexes = [models.Index(fields=['product', 'branch'])]

    def __str__(self):
        return f"{self.product_id} @ {self.branch_id}: {self.quantity}"


class StockTransfer(BaseUUIDModel):
    """Branch-to-branch stock movement, two steps (P1 Task 7; apps/inventory/branch_transfer.py):

        DRAFT --dispatch--> DISPATCHED --receive (all)--> RECEIVED
        DISPATCHED --receive (part)--> PARTIALLY_RECEIVED --receive (rest)--> RECEIVED
        DISPATCHED / PARTIALLY_RECEIVED --cancel--> CANCELLED (nothing received) or
                                                    CLOSED (part received, rest returned)

    Dispatch takes the stock out of the sending branch into Goods in Transit; receive puts it
    into the receiving branch. Every movement is a StockTransferEvent (its id is the stock
    ledger / journal reference), so a step can never be applied twice. Only DRAFT transfers can
    be edited or deleted. Legacy PENDING = a draft; legacy COMPLETED rows never moved stock and
    are kept as history (they can no longer change)."""
    STATUS_CHOICES = [
        ('DRAFT', 'Draft'),
        ('DISPATCHED', 'Dispatched (in transit)'),
        ('PARTIALLY_RECEIVED', 'Partially received'),
        ('RECEIVED', 'Received'),
        ('CANCELLED', 'Cancelled'),
        ('CLOSED', 'Closed (rest returned)'),
        ('PENDING', 'Pending (legacy draft)'),
        ('COMPLETED', 'Completed (legacy, no stock moved)'),
    ]
    EDITABLE_STATUSES = ('DRAFT', 'PENDING')
    IN_TRANSIT_STATUSES = ('DISPATCHED', 'PARTIALLY_RECEIVED')

    transfer_number = models.CharField(max_length=50, blank=True)
    from_branch = models.ForeignKey(Branch, on_delete=models.PROTECT, related_name='transfers_out')
    to_branch = models.ForeignKey(Branch, on_delete=models.PROTECT, related_name='transfers_in')
    from_warehouse = models.ForeignKey('company.Warehouse', on_delete=models.PROTECT, null=True, blank=True,
                                       related_name='+')
    to_warehouse = models.ForeignKey('company.Warehouse', on_delete=models.PROTECT, null=True, blank=True,
                                     related_name='+')
    status = models.CharField(max_length=20, choices=STATUS_CHOICES, default='DRAFT')
    notes = models.TextField(blank=True, null=True)
    transferred_at = models.DateTimeField(null=True, blank=True)
    # db_default (P1 N2): the column keeps its DEFAULT in PostgreSQL, so code that predates these
    # columns (a rollback, or the old release during a deploy) can still INSERT transfers.
    dispatched_at = models.DateTimeField(null=True, blank=True)
    dispatched_by = models.CharField(max_length=150, blank=True, default='', db_default='')
    received_at = models.DateTimeField(null=True, blank=True)
    received_by = models.CharField(max_length=150, blank=True, default='', db_default='')
    cancelled_at = models.DateTimeField(null=True, blank=True)
    cancelled_by = models.CharField(max_length=150, blank=True, default='', db_default='')
    cancel_reason = models.CharField(max_length=255, blank=True, default='', db_default='')

    class Meta:
        ordering = ['-created_at']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'transfer_number'], name='company_stocktransfer_transfer_number_tenant'),
        ]

    def __str__(self):
        return f"{self.transfer_number} {self.from_branch_id}->{self.to_branch_id} ({self.status})"


class StockTransferItem(BaseUUIDModel):
    transfer = models.ForeignKey(StockTransfer, on_delete=models.CASCADE, related_name='items')
    product = models.ForeignKey('products.Product', on_delete=models.CASCADE)
    quantity = models.IntegerField(default=0)
    # P1 Task 7: filled by the workflow, never by the client.
    received_quantity = models.IntegerField(default=0, db_default=0)
    returned_quantity = models.IntegerField(default=0, db_default=0)   # sent back to the sender on cancel
    unit_cost = models.DecimalField(max_digits=12, decimal_places=2, null=True, blank=True)  # at dispatch

    @property
    def in_transit_quantity(self):
        return max(int(self.quantity or 0) - int(self.received_quantity or 0) - int(self.returned_quantity or 0), 0)

    def __str__(self):
        return f"{self.product_id} x{self.quantity}"


class StockTransferEvent(BaseUUIDModel):
    """One applied step of a stock transfer (P1 Task 7). Its id is the reference of the stock
    ledger rows and of the accounting journal (source inventory.branch_transfer), which is what
    makes each step exactly-once."""
    KINDS = [('DISPATCH', 'Dispatch'), ('RECEIVE', 'Receive'), ('RETURN', 'Return to sender')]
    transfer = models.ForeignKey(StockTransfer, on_delete=models.PROTECT, related_name='events')
    kind = models.CharField(max_length=10, choices=KINDS)
    branch = models.ForeignKey(Branch, on_delete=models.PROTECT, related_name='+')
    warehouse = models.ForeignKey('company.Warehouse', on_delete=models.PROTECT, null=True, blank=True, related_name='+')
    # {product_id: units} moved by this step, and their value at the dispatch unit cost.
    quantities = models.JSONField(default=dict)
    value = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    reference_number = models.CharField(max_length=80, blank=True, default='')
    performed_by = models.CharField(max_length=150, blank=True, default='')
    performed_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['performed_at']

    def __str__(self):
        return f"{self.reference_number} {self.kind}"



# ==========================================
# BUSINESS & LOCALIZATION SETTINGS
# ==========================================

class DocumentSequence(TenantOwnedModel):
    """How one document type is numbered (Settings → Business & Localization → Numbering
    Sequences). The running counter lives in DocumentSequenceCounter, one row per reset period,
    so a yearly / monthly reset never rewrites history. See apps/company/numbering.py."""
    RESET_CHOICES = [
        ('NEVER', 'Never'), ('MONTHLY', 'Monthly'), ('YEARLY', 'Yearly'), ('FISCAL_YEAR', 'Fiscal year'),
    ]
    doc_type = models.CharField(max_length=30)
    prefix = models.CharField(max_length=30, blank=True, default='')
    suffix = models.CharField(max_length=20, blank=True, default='')
    padding = models.PositiveSmallIntegerField(default=4)
    start_number = models.PositiveIntegerField(default=1)
    reset_frequency = models.CharField(max_length=12, choices=RESET_CHOICES, default='NEVER')
    is_active = models.BooleanField(default=True)
    updated_at = models.DateTimeField(auto_now=True)
    updated_by = models.CharField(max_length=150, blank=True, default='')

    class Meta:
        ordering = ['doc_type']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'doc_type'], name='company_documentsequence_doc_type_tenant'),
        ]

    def __str__(self):
        return f"{self.doc_type}: {self.prefix}…{self.suffix}"


class DocumentSequenceCounter(TenantOwnedModel):
    """last_number handed out for (doc_type, period). Bumped with apps.common.sequences."""
    doc_type = models.CharField(max_length=30)
    period_key = models.CharField(max_length=20, default='ALL')
    last_number = models.PositiveIntegerField(default=0)

    class Meta:
        constraints = [models.UniqueConstraint(fields=['tenant', 'doc_type', 'period_key'], name='uniq_doc_seq_period')]

    def __str__(self):
        return f"{self.doc_type}/{self.period_key} = {self.last_number}"


class CustomField(TenantOwnedModel):
    """A user-defined extra field for a module (Settings → Custom Fields). Definitions only:
    modules render and store them as they adopt the feature."""
    FIELD_TYPES = [
        ('TEXT', 'Text'), ('TEXTAREA', 'Long text'), ('NUMBER', 'Number'), ('DATE', 'Date'),
        ('DROPDOWN', 'Dropdown'), ('CHECKBOX', 'Checkbox'), ('EMAIL', 'Email'), ('PHONE', 'Phone'),
    ]
    MODULES = [
        ('CUSTOMER', 'Customers / Patients'), ('SUPPLIER', 'Suppliers'), ('PRODUCT', 'Products'),
        ('SALES', 'Sales documents'), ('PURCHASE', 'Purchase documents'), ('EYE_TEST', 'Eye Test'),
    ]
    name = models.CharField(max_length=60)
    key = models.SlugField(max_length=60)
    field_type = models.CharField(max_length=12, choices=FIELD_TYPES, default='TEXT')
    module = models.CharField(max_length=12, choices=MODULES)
    options = models.JSONField(default=list, blank=True)  # dropdown choices
    is_required = models.BooleanField(default=False)
    is_active = models.BooleanField(default=True)
    sort_order = models.PositiveIntegerField(default=0)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ['module', 'sort_order', 'name']
        constraints = [models.UniqueConstraint(fields=['tenant', 'module', 'key'], name='uniq_custom_field_key')]

    def __str__(self):
        return f"{self.module}.{self.key}"


class SettingsAuditLog(TenantOwnedModel):
    """Who changed which business setting, and from what to what."""
    section = models.CharField(max_length=30)  # LOCALIZATION / TAX / NUMBERING / CUSTOM_FIELD
    action = models.CharField(max_length=20)   # UPDATE / CREATE / DELETE
    summary = models.CharField(max_length=255)
    changes = models.JSONField(default=dict, blank=True)  # {field: [old, new]}
    performed_by = models.CharField(max_length=150, blank=True, default='')
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)

    class Meta:
        ordering = ['-created_at']

    def __str__(self):
        return f"{self.created_at:%Y-%m-%d %H:%M} {self.section} {self.summary}"


class DocumentNumberClaim(TenantOwnedModel):
    """The number a screen sent with a new document (its double-submit guard) → the system number
    the document actually got. Written in the document's own transaction, so a repeated POST of
    the same entry is refused exactly as the UNIQUE number column used to refuse it."""
    doc_type = models.CharField(max_length=30)
    client_token = models.CharField(max_length=100)
    number = models.CharField(max_length=50)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=['tenant', 'doc_type', 'client_token'], name='uniq_doc_number_claim')]


class PricingOffer(BaseUUIDModel):
    """Settings → Pricing Rules & Offers: a clearance / special-offer exception to the
    selling-below-cost lock, for one product or a whole category. While it is running (active,
    inside its optional dates, and the Offers & Clearance module switched on) the item may be sold
    down to `offer_price` — or at any price when `offer_price` is blank. Rules: pricing_rules.py."""
    SCOPES = (('PRODUCT', 'Product'), ('CATEGORY', 'Category'))
    scope = models.CharField(max_length=10, choices=SCOPES, default='PRODUCT')
    product = models.ForeignKey('products.Product', on_delete=models.CASCADE, null=True, blank=True,
                                related_name='pricing_offers')
    category = models.ForeignKey('masters.ProductCategory', on_delete=models.CASCADE, null=True, blank=True,
                                 related_name='pricing_offers')
    # Lowest price per stock unit the item may be sold at; null = no floor at all.
    offer_price = models.DecimalField(max_digits=12, decimal_places=2, null=True, blank=True)
    tag = models.CharField(max_length=60, default='Clearance Stock')
    notes = models.CharField(max_length=255, blank=True, default='')
    start_date = models.DateField(null=True, blank=True)
    end_date = models.DateField(null=True, blank=True)
    is_active = models.BooleanField(default=True)
    created_by = models.CharField(max_length=150, blank=True, default='')
    # Product offers only: the offer covers every unit in stock (apply_to_all) or just
    # `offer_quantity` of them. Units already sold on the offer are counted from the invoice lines
    # tagged with it (InvoiceItem.pricing_offer), never stored, so edits / cancels stay right.
    apply_to_all = models.BooleanField(default=True, db_default=True)
    offer_quantity = models.PositiveIntegerField(null=True, blank=True)
    # The promotional tag's barcode — "<product barcode>-NNNN". Scanning it sells the item at the
    # offer price from the offer quantity. Kept on soft-deleted offers so old tags never re-point.
    offer_barcode = models.CharField(max_length=60, blank=True, default='', db_default='', db_index=True)

    class Meta:
        ordering = ['-created_at']

    def __str__(self):
        target = self.product_id if self.scope == 'PRODUCT' else self.category_id
        return f"{self.tag} ({self.scope} {target})"


class WhatsAppSettings(TenantOwnedModel):
    """Singleton per tenant: the shop's own WhatsApp Business API sender (Settings → Store & Clinic
    Profile → WhatsApp Integration). Used by apps/sales/whatsapp_gateway.py before the server-wide
    WHATSAPP_* environment fallback. `api_token` is write-only — the API never returns it. Use .load()."""
    PROVIDERS = (
        ('none', 'Not set up'),
        ('ultramsg', 'UltraMsg'),
        ('wati', 'Wati'),
        ('meta', 'Meta WhatsApp Cloud API'),
    )
    DEFAULT_API_URL = 'https://api.ultramsg.com'

    enabled = models.BooleanField(default=False)
    provider = models.CharField(max_length=20, choices=PROVIDERS, default='none')
    api_url = models.CharField(max_length=255, blank=True, default=DEFAULT_API_URL)
    instance_id = models.CharField(max_length=120, blank=True, default='')
    api_token = models.CharField(max_length=1024, blank=True, default='')
    last_test_at = models.DateTimeField(null=True, blank=True)
    last_test_ok = models.BooleanField(null=True, blank=True)
    last_test_detail = models.CharField(max_length=255, blank=True, default='')
    updated_at = models.DateTimeField(auto_now=True)
    updated_by_name = models.CharField(max_length=150, blank=True, default='')

    class Meta:
        verbose_name = 'WhatsApp Settings'
        constraints = [models.UniqueConstraint(fields=['tenant'], name='company_whatsappsettings_one_per_tenant')]

    def __str__(self):
        return f"WhatsApp {self.provider} ({'on' if self.enabled else 'off'})"

    @classmethod
    def load(cls):
        obj = cls.objects.first()
        if obj is None:
            obj, _ = cls.objects.get_or_create()
        return obj

    @classmethod
    def current(cls):
        """The row if one exists (never creates — safe on read paths)."""
        return cls.objects.first()
