from django.db import models
from apps.common.models import BaseUUIDModel

# Which "Add New Product" mode (Frame / General vs Lens) a Category or Brand belongs to — the
# product dialog lists only the current mode's entries. Blank = not tagged yet: the serializers
# report a resolved_mode inferred from the name / the products using it (see product_modes.py).
PRODUCT_MODES = [('FRAME', 'Frame / General'), ('LENS', 'Lens'), ('BOTH', 'Frame & Lens')]

class ProductCategory(BaseUUIDModel):
    name = models.CharField(max_length=100)
    code = models.CharField(max_length=50)
    description = models.TextField(blank=True, null=True)
    gst_percentage = models.CharField(max_length=20, default='18%')
    hsn_code = models.CharField(max_length=50, default='90031100')
    status = models.CharField(max_length=20, default='Active')
    display_order = models.IntegerField(default=1)
    product_mode = models.CharField(max_length=10, choices=PRODUCT_MODES, blank=True, default='')

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'code'], name='masters_productcategory_code_tenant'),
        ]

    def __str__(self):
        return f"{self.name} ({self.code})"


class Brand(BaseUUIDModel):
    name = models.CharField(max_length=100)
    code = models.CharField(max_length=50)
    product_mode = models.CharField(max_length=10, choices=PRODUCT_MODES, blank=True, default='')

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'code'], name='masters_brand_code_tenant'),
        ]

    def __str__(self):
        return self.name


class Unit(BaseUUIDModel):
    name = models.CharField(max_length=50)
    code = models.CharField(max_length=20)  # PCS, KG, LTR, etc.

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'code'], name='masters_unit_code_tenant'),
        ]

    def __str__(self):
        return self.name


class Tax(BaseUUIDModel):
    """Tax master, managed from Settings → Business & Localization → Tax Configuration
    (apps/company/tax_config.py). Completed documents snapshot their rate on the line
    (InvoiceItem.tax_rate etc.), so editing a tax never rewrites history."""
    TAX_TYPES = [('GST', 'GST (CGST + SGST)'), ('IGST', 'IGST'), ('VAT', 'VAT'), ('CESS', 'Cess'),
                 ('SALES_TAX', 'Sales tax'), ('OTHER', 'Other')]
    TREATMENTS = [('EXCLUSIVE', 'Exclusive'), ('INCLUSIVE', 'Inclusive')]
    CATEGORIES = [('STANDARD', 'Standard rated'), ('ZERO_RATED', 'Zero rated'),
                  ('EXEMPT', 'Exempt'), ('NIL_RATED', 'Nil rated'), ('NON_TAXABLE', 'Non-taxable')]

    name = models.CharField(max_length=50)
    rate = models.DecimalField(max_digits=5, decimal_places=2)  # Percentage, e.g. 18.00
    tax_type = models.CharField(max_length=12, choices=TAX_TYPES, default='GST')
    treatment = models.CharField(max_length=10, choices=TREATMENTS, default='EXCLUSIVE')
    category = models.CharField(max_length=12, choices=CATEGORIES, default='STANDARD')
    applies_to_sales = models.BooleanField(default=True)
    applies_to_purchases = models.BooleanField(default=True)
    is_active = models.BooleanField(default=True)
    is_default = models.BooleanField(default=False)
    description = models.CharField(max_length=200, blank=True, default='')

    def __str__(self):
        return f"{self.name} ({self.rate}%)"


class HSNMaster(BaseUUIDModel):
    """An HSN / SAC (India) or HS (GCC customs) code with the tax rate that goes with it, per tenant.
    The code is stored as digits only (see apps/masters/hsn_mapping.normalize_hsn_code), so
    "9004.10.00" and "90041000" are the same entry. Products keep their own hsn_code text and
    rate: picking a code fills them in, and later edits here never rewrite a saved product."""
    hsn_code = models.CharField(max_length=15)
    description = models.CharField(max_length=255, blank=True, default='')
    tax_percentage = models.DecimalField(max_digits=5, decimal_places=2, default=0)
    is_active = models.BooleanField(default=True)

    class Meta:
        ordering = ['hsn_code']
        constraints = [
            # Soft-deleted rows don't hold the code, so a deleted code can be added again.
            models.UniqueConstraint(fields=['tenant', 'hsn_code'], condition=models.Q(is_deleted=False),
                                    name='masters_hsnmaster_code_tenant'),
        ]

    def __str__(self):
        return f"{self.hsn_code} ({self.tax_percentage}%)"


class BrandHSNMapping(BaseUUIDModel):
    """Which HSN codes a brand's products use ("Sunglasses Pattern", "Optical Frames", …).
    At most one mapping per brand is the default: picking the brand fills that code in."""
    brand = models.ForeignKey(Brand, on_delete=models.CASCADE, related_name='hsn_mappings')
    hsn = models.ForeignKey(HSNMaster, on_delete=models.CASCADE, related_name='brand_mappings')
    pattern_label = models.CharField(max_length=100, blank=True, default='')
    is_default = models.BooleanField(default=False)

    class Meta:
        ordering = ['-is_default', 'pattern_label', 'hsn__hsn_code']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'brand', 'hsn'], condition=models.Q(is_deleted=False),
                                    name='masters_brandhsn_brand_hsn_tenant'),
            models.UniqueConstraint(fields=['tenant', 'brand'], condition=models.Q(is_default=True, is_deleted=False),
                                    name='masters_brandhsn_one_default_tenant'),
        ]

    def __str__(self):
        return f"{self.brand_id} → {self.hsn_id} ({self.pattern_label})"


class StorageRack(BaseUUIDModel):
    warehouse = models.ForeignKey('company.Warehouse', on_delete=models.CASCADE, related_name='racks')
    name = models.CharField(max_length=100)  # e.g., Rack A, Shelf 1

    def __str__(self):
        return f"{self.name} - {self.warehouse.name}"
