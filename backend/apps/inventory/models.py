from django.db import models
from apps.common.models import BaseUUIDModel, TenantOwnedModel
from apps.products.models import STOCK_SOURCES

class StockLedger(BaseUUIDModel):
    TRANSACTION_TYPES = [
        ('IN', 'Stock In'),
        ('OUT', 'Stock Out'),
        ('ADJ_ADD', 'Adjustment Add'),
        ('ADJ_SUB', 'Adjustment Subtract'),
        ('TRANSFER', 'Transfer'),
    ]

    product = models.ForeignKey('products.Product', on_delete=models.CASCADE, related_name='stock_ledger')
    warehouse = models.ForeignKey('company.Warehouse', on_delete=models.CASCADE, related_name='stock_ledger')
    branch = models.ForeignKey('company.Branch', on_delete=models.SET_NULL, null=True, blank=True, db_index=True, related_name='+')
    quantity = models.IntegerField()
    transaction_type = models.CharField(max_length=20, choices=TRANSACTION_TYPES)
    reference_id = models.UUIDField(blank=True, null=True)  # Links to invoice, GRN, transfer, etc.
    notes = models.TextField(blank=True, null=True)
    # Audit trail shown by Stock Overview → History. Product.stock (all branches) right after
    # this movement — "previous" is balance_after - quantity. Null on rows written before
    # these columns existed; those are shown without a running balance rather than a guess.
    balance_after = models.IntegerField(blank=True, null=True)
    # Who moved the stock: the signed-in user, else the X-User-Name the frontend sends
    # (apps.common.request_actor). Blank on legacy rows.
    performed_by = models.CharField(max_length=150, blank=True, default='')
    # Human document number (PE-…, INV-…, ADJ-…) so history is readable without a join.
    reference_number = models.CharField(max_length=100, blank=True, default='')
    unit_cost = models.DecimalField(max_digits=12, decimal_places=2, blank=True, null=True)
    # What kind of load moved the stock (Opening Stock, adjustment…). Blank on movements that
    # predate it and on ordinary sales / purchases, which reference their own document.
    source_type = models.CharField(max_length=30, choices=STOCK_SOURCES, blank=True, default='', db_default='')

    class Meta:
        indexes = [
            models.Index(fields=['product', 'created_at'], name='stockledger_product_time'),
            models.Index(fields=['reference_id'], name='stockledger_reference'),
        ]

    def __str__(self):
        return f"{self.product.name} - {self.transaction_type} {self.quantity}pcs"


class StockAdjustment(BaseUUIDModel):
    ADJUSTMENT_TYPES = [
        ('ADD', 'Add Stock'),
        ('SUB', 'Subtract Stock'),
    ]

    product = models.ForeignKey('products.Product', on_delete=models.CASCADE)
    warehouse = models.ForeignKey('company.Warehouse', on_delete=models.CASCADE)
    branch = models.ForeignKey('company.Branch', on_delete=models.SET_NULL, null=True, blank=True, db_index=True, related_name='+')
    quantity = models.IntegerField()
    adjustment_type = models.CharField(max_length=10, choices=ADJUSTMENT_TYPES)
    reason = models.TextField()
    # Stock Overview quantity edits: the on-hand figure before and after (Product.stock), the
    # user's reference (count sheet, memo…), who did it, and the client's one-time token so a
    # double-clicked / retried Save is applied once.
    adjustment_number = models.CharField(max_length=30, blank=True, default='', db_index=True)
    previous_quantity = models.IntegerField(blank=True, null=True)
    new_quantity = models.IntegerField(blank=True, null=True)
    reference = models.CharField(max_length=100, blank=True, default='')
    performed_by = models.CharField(max_length=150, blank=True, default='')
    client_token = models.CharField(max_length=64, blank=True, null=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'client_token'], name='inventory_stockadjustment_client_token_tenant'),
        ]

    def __str__(self):
        return f"Adj: {self.product.name} {self.adjustment_type} {self.quantity}"


class StockAdjustmentSequence(TenantOwnedModel):
    """Atomic counter behind StockAdjustment.adjustment_number (ADJ-000001…), bumped with
    apps.common.sequences.bump_sequence like the other *Sequence tables."""
    prefix = models.CharField(max_length=10)
    last_number = models.BigIntegerField(default=0)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'prefix'], name='inventory_stockadjustmentsequence_prefix_tenant'),
        ]

    def __str__(self):
        return f"{self.prefix} -> {self.last_number}"


class OpeningStockBatch(BaseUUIDModel):
    """One Inventory → Opening Stock save (manual grid or Excel sheet): the legacy stock a newly
    onboarded shop brings in. Each row became a new Product tagged stock_source=OPENING_STOCK whose
    StockLedger 'IN' row references this batch; the batch's total cost is booked as ONE journal
    (Dr Inventory / Cr Opening balance equity, source inventory.opening_stock)."""
    METHODS = [('MANUAL', 'Manual entry'), ('IMPORT', 'Excel import')]
    STATUSES = [('DRAFT', 'Draft'), ('POSTED', 'Posted')]

    batch_number = models.CharField(max_length=30, db_index=True)
    method = models.CharField(max_length=10, choices=METHODS)
    # DRAFT = rows kept in draft_rows only: no product, stock or journal exists yet. The number
    # (OS-000001) is taken when it is first posted.
    status = models.CharField(max_length=10, choices=STATUSES, default='POSTED', db_default='POSTED', db_index=True)
    file_name = models.CharField(max_length=255, blank=True, default='')
    branch = models.ForeignKey('company.Branch', on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    warehouse = models.ForeignKey('company.Warehouse', on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    entry_date = models.DateField(null=True, blank=True)
    remarks = models.TextField(blank=True, default='', db_default='')
    product_count = models.IntegerField(default=0)
    total_quantity = models.IntegerField(default=0)
    total_value = models.DecimalField(max_digits=16, decimal_places=2, default=0)
    performed_by = models.CharField(max_length=150, blank=True, default='')
    client_token = models.CharField(max_length=64, blank=True, null=True)
    # The grid as the user arranged it ({order, hidden, required, defaults}) and, for an Excel
    # load, the file's own columns [{header, field, mode}] — so reopening shows the same table.
    column_layout = models.JSONField(default=dict, blank=True, db_default={})
    source_columns = models.JSONField(default=list, blank=True, db_default=[])
    draft_rows = models.JSONField(default=list, blank=True, db_default=[])
    auto_barcode = models.BooleanField(default=False, db_default=False)
    revision = models.IntegerField(default=0, db_default=0)
    edited_at = models.DateTimeField(null=True, blank=True)
    edited_by = models.CharField(max_length=150, blank=True, default='', db_default='')

    class Meta:
        ordering = ['-created_at']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'client_token'], name='inventory_openingstockbatch_client_token_tenant'),
        ]

    def __str__(self):
        return f"{self.batch_number} ({self.product_count} items)"


class OpeningStockLine(BaseUUIDModel):
    """One row of a posted Opening Stock entry. `quantity` is what the entry currently says is
    the opening quantity; the stock ledger holds every movement that got it there (the first IN
    and each edit's difference), and `history` the before/after of every edit. A removed row is
    soft-deleted (is_deleted) with its stock taken back out — never erased."""
    batch = models.ForeignKey(OpeningStockBatch, on_delete=models.CASCADE, related_name='lines')
    product = models.ForeignKey('products.Product', on_delete=models.SET_NULL, null=True, blank=True,
                                related_name='opening_stock_lines')
    position = models.IntegerField(default=0)
    row_number = models.IntegerField(null=True, blank=True)
    # True: this entry created the product (its details are editable here). False: an existing
    # product the row matched — only quantity / cost belong to the entry.
    created_product = models.BooleanField(default=True)
    quantity = models.IntegerField(default=0)
    unit_cost = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    sale_price = models.DecimalField(max_digits=12, decimal_places=2, null=True, blank=True)
    mrp = models.DecimalField(max_digits=12, decimal_places=2, null=True, blank=True)
    # Every column the row had, as entered (field keys + `extra:<Excel heading>` for columns kept
    # as extra information), so the grid reopens exactly as it was saved.
    data = models.JSONField(default=dict, blank=True)
    history = models.JSONField(default=list, blank=True)

    class Meta:
        ordering = ['position']
        indexes = [models.Index(fields=['batch', 'position'], name='openingline_batch_pos')]

    def __str__(self):
        return f"{self.batch_id} #{self.position}: {self.quantity}"


class WarehouseTransfer(BaseUUIDModel):
    STATUS_CHOICES = [
        ('PENDING', 'Pending'),
        ('COMPLETED', 'Completed'),
    ]

    product = models.ForeignKey('products.Product', on_delete=models.CASCADE)
    from_warehouse = models.ForeignKey('company.Warehouse', on_delete=models.CASCADE, related_name='transfers_out')
    to_warehouse = models.ForeignKey('company.Warehouse', on_delete=models.CASCADE, related_name='transfers_in')
    quantity = models.IntegerField()
    status = models.CharField(max_length=20, choices=STATUS_CHOICES, default='PENDING')

    def __str__(self):
        return f"Transfer {self.quantity} {self.product.name} ({self.status})"
