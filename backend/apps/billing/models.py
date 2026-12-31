import uuid

from django.db import models, transaction

from apps.common.models import BaseUUIDModel, TenantOwnedModel


# Document types the Bill Rendering Engine can print. Slugs (no strict choices= on the
# model fields that store them) so the frontend stays free to extend the list — same
# rationale as apps.sales.Invoice.fulfillment_status.
DOCUMENT_TYPES = [
    ('SALES_INVOICE', 'Sales Invoice / Bill'),
    ('WHOLESALE_BILL', 'Wholesale Bill'),
    ('PURCHASE_BILL', 'Purchase Bill'),
    ('ORDER_BILL', 'Order Bill / Job Slip'),
    ('QUOTATION', 'Quotation'),
    ('PAYMENT_RECEIPT', 'Payment Receipt'),
    ('SALES_RETURN', 'Sales Return'),
    ('PURCHASE_RETURN', 'Purchase Return'),
    # Optical order / prescription prints (Sales > Orders, Lens Orders, Customer Prescription History).
    ('LENS_ORDER', 'Lens Order Confirmation'),
    ('ORDER_RX', 'Order + Prescription (Combined)'),
    ('PRESCRIPTION', 'Prescription / Rx Report'),
    # Eye Test prints (Eye Test screen, Recent Examination Directory, Patient History).
    ('EYE_TEST_REPORT', 'Eye Test Report'),
    ('CLINICAL_EXAM', 'Clinical Examination Report'),
    ('EYE_TEST_RX', 'Combined Eye Test + Rx'),
]
DOCUMENT_TYPE_KEYS = [k for k, _ in DOCUMENT_TYPES]
# Older slugs still sent by callers -> the type they now mean. RETURN_BILL became
# SALES_RETURN when purchase returns got their own document type (migration 0002).
DOCUMENT_TYPE_ALIASES = {'RETURN_BILL': 'SALES_RETURN'}


class BillTemplate(BaseUUIDModel):
    """A reusable bill/invoice layout.

    `config` (JSON) holds the entire *presentation* definition. Two shapes exist:
      * schema 2 (visual designer): theme, formatting, page options and bands of positioned
        elements bound to data-field ids — validated by bill_fields.validate_config and drawn
        by frontend/src/billing/renderBillLayout.js;
      * legacy (no `schema` key): section toggles drawn by renderBillHtml.js.
    Nothing in this app touches invoice calculations, numbering, stock or accounting.

    `version` increments on every update; the previous state is kept as a
    BillTemplateVersion row and updates may send `expected_version` (optimistic lock) so two
    people can't silently overwrite each other's design.
    """

    name = models.CharField(max_length=120)
    # STANDARD | COMPACT | THERMAL_80 | THERMAL_58 | JEWELLERY | WHOLESALE | CUSTOM
    template_type = models.CharField(max_length=40, default='CUSTOM')
    description = models.CharField(max_length=255, blank=True, default='')

    paper_size = models.CharField(max_length=10, default='A4')  # A4 | A5 | 58mm | 80mm | CUSTOM
    orientation = models.CharField(max_length=10, default='portrait')  # portrait | landscape
    custom_width_mm = models.DecimalField(max_digits=6, decimal_places=1, null=True, blank=True)
    custom_height_mm = models.DecimalField(max_digits=6, decimal_places=1, null=True, blank=True)
    # {"top": 12, "right": 12, "bottom": 12, "left": 12} — millimetres.
    margins = models.JSONField(default=dict, blank=True)

    config = models.JSONField(default=dict, blank=True)

    is_active = models.BooleanField(default=True)
    is_default = models.BooleanField(default=False)
    # Seeded starter template — kept so the auto-seed can tell "never customised" apart and
    # so the UI can warn before deleting the last usable layout.
    is_preset = models.BooleanField(default=False)
    thumbnail = models.TextField(blank=True, default='')  # optional cached preview data-URL
    version = models.PositiveIntegerField(default=1)
    # Starter preset this template was created from — "Restore Default" resets to it.
    preset_key = models.CharField(max_length=60, blank=True, default='')
    updated_by_name = models.CharField(max_length=150, blank=True, default='')

    class Meta:
        ordering = ['-is_default', 'name']

    def __str__(self):
        return f"{self.name} ({self.template_type})"

    def save(self, *args, **kwargs):
        # Keep the "at most one global default" invariant (mirrors company.Branch.save).
        with transaction.atomic():
            if self.is_default:
                BillTemplate.all_objects.filter(is_default=True).exclude(pk=self.pk).update(is_default=False)
            super().save(*args, **kwargs)


class BillTemplateVersion(TenantOwnedModel):
    """Snapshot of a BillTemplate as it was *before* an update (kept for restore)."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    template = models.ForeignKey(BillTemplate, on_delete=models.CASCADE, related_name='versions')
    version = models.PositiveIntegerField()
    name = models.CharField(max_length=120)
    paper_size = models.CharField(max_length=10, default='A4')
    orientation = models.CharField(max_length=10, default='portrait')
    custom_width_mm = models.DecimalField(max_digits=6, decimal_places=1, null=True, blank=True)
    custom_height_mm = models.DecimalField(max_digits=6, decimal_places=1, null=True, blank=True)
    margins = models.JSONField(default=dict, blank=True)
    config = models.JSONField(default=dict, blank=True)
    saved_at = models.DateTimeField(auto_now_add=True)
    saved_by = models.CharField(max_length=150, blank=True, default='')

    class Meta:
        ordering = ['-version']
        constraints = [
            models.UniqueConstraint(fields=['template', 'version'], name='uniq_bill_template_version'),
        ]


class DocumentTemplateAssignment(BaseUUIDModel):
    """Which template renders a given document type. One row per document type."""

    document_type = models.CharField(max_length=40)
    template = models.ForeignKey(
        BillTemplate, on_delete=models.SET_NULL, null=True, blank=True, related_name='assignments'
    )

    class Meta:
        ordering = ['document_type']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'document_type'], name='billing_documenttemplateassignment_document_type_tenant'),
        ]

    def __str__(self):
        return f"{self.document_type} -> {self.template_id}"


class BranchTemplateAssignment(BaseUUIDModel):
    """One branch's own template for a document type. Used before the company-wide choice
    (DocumentTemplateAssignment / the single template); no row = the branch follows the company."""

    branch = models.ForeignKey('company.Branch', on_delete=models.CASCADE, related_name='bill_template_assignments')
    document_type = models.CharField(max_length=40)
    template = models.ForeignKey(BillTemplate, on_delete=models.CASCADE, related_name='branch_assignments')

    class Meta:
        ordering = ['document_type']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'branch', 'document_type'], name='uniq_branch_bill_template'),
        ]


class BillAsset(BaseUUIDModel):
    """A file uploaded in the bill designer: a logo, a picture, an imported page background, or the
    original invoice file a design was imported from. Templates refer to it as `asset:<id>`.

    The bytes live in the database, like the store logo (BillingSettings.logo_data_url) and for the
    same reasons: one tenant's rows only, included in every backup of the client, present after a
    server move. They are never changed after upload; colour and gradient settings are stored in the
    template and applied when it is drawn. Validation: assets.py."""

    KINDS = ('logo', 'image', 'background', 'original')
    kind = models.CharField(max_length=12, default='image')
    name = models.CharField(max_length=150, blank=True, default='')
    content_type = models.CharField(max_length=40)
    size = models.PositiveIntegerField(default=0)
    width = models.PositiveIntegerField(default=0)   # pixels; 0 for a PDF
    height = models.PositiveIntegerField(default=0)
    sha256 = models.CharField(max_length=64, db_index=True)
    data = models.BinaryField(editable=False)
    uploaded_by_name = models.CharField(max_length=150, blank=True, default='')

    class Meta:
        ordering = ['-created_at']

    def __str__(self):
        return f"{self.kind}: {self.name} ({self.size} bytes)"


class BillingSettings(BaseUUIDModel):
    """Singleton row holding designer-wide options + shared branding. Use load()."""

    # When ON, `single_template` is used for every document type, ignoring per-type
    # assignments (spec section 2 — "Use this template for all documents").
    use_single_template = models.BooleanField(default=False)
    single_template = models.ForeignKey(
        BillTemplate, on_delete=models.SET_NULL, null=True, blank=True, related_name='+'
    )

    # Company logo as a base64 data URL rather than a media file: the deployment filesystem
    # is ephemeral (see the multi-branch prod notes) and the print popup / PDF needs the
    # image inline anyway. Automatically available to every template.
    logo_data_url = models.TextField(blank=True, default='')
    # Invoice print branding (Settings → Store & Clinic Profile). show_logo_on_print=False prints
    # the text header only. logo_align '' keeps each template's own alignment; left/center/right
    # overrides it on every template.
    show_logo_on_print = models.BooleanField(default=True)
    LOGO_ALIGNS = ('left', 'center', 'right')
    logo_align = models.CharField(max_length=10, blank=True, default='')
    primary_color = models.CharField(max_length=20, blank=True, default='#2563eb')
    accent_color = models.CharField(max_length=20, blank=True, default='#0f172a')
    # Extra header lines not on the Company model: tagline, website, PAN, bank details, UPI id.
    business_info = models.JSONField(default=dict, blank=True)
    # Saved colour themes the designer offers next to the built-in ones:
    # [{"name": "...", "primary": "#..", "accent": .., "text": .., "muted": .., "border": ..,
    #   "headerBg": .., "headerText": ..}]
    themes = models.JSONField(default=list, blank=True)
    # Which generation of starter presets this install has received (bill_presets.PRESET_GENERATION).
    presets_generation = models.PositiveIntegerField(default=0)

    class Meta:
        verbose_name = 'Billing Settings'
        verbose_name_plural = 'Billing Settings'

    def __str__(self):
        return f"BillingSettings (single_template={self.use_single_template})"

    @classmethod
    def load(cls):
        obj = cls.objects.first()
        if obj is None:
            obj = cls.objects.create()
        return obj
