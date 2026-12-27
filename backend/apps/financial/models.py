from django.db import models
from django.db.models import Q
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from apps.common.models import BaseUUIDModel, TenantOwnedModel
from apps.company.models import Branch

User = get_user_model()

DEBIT_NORMAL_TYPES = ('Asset', 'Expense')


class AccountGroup(BaseUUIDModel):
    ACCOUNT_TYPES = [
        ('Asset', 'Asset'),
        ('Liability', 'Liability'),
        ('Equity', 'Equity'),
        ('Income', 'Income'),
        ('Expense', 'Expense'),
    ]

    name = models.CharField(max_length=100)
    account_type = models.CharField(max_length=20, choices=ACCOUNT_TYPES)

    class Meta:
        ordering = ['name']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'name'], name='financial_accountgroup_name_tenant'),
        ]

    def __str__(self):
        return f"{self.name} ({self.account_type})"


class ChartOfAccount(BaseUUIDModel):
    STATUS_CHOICES = [
        ('Active', 'Active'),
        ('Inactive', 'Inactive'),
    ]
    # Finer classification inside the five account types. Posting roles (see
    # accounting_catalog.ROLES) check it so e.g. the CASH role can't be pointed at a
    # receivable. Blank = unclassified (user-created accounts start that way).
    SUBTYPE_CHOICES = [
        ('CASH', 'Cash'),
        ('BANK', 'Bank'),
        ('RECEIVABLE', 'Receivable'),
        ('INVENTORY', 'Inventory'),
        ('TAX_ASSET', 'Tax Asset'),
        ('FIXED_ASSET', 'Fixed Asset'),
        ('OTHER_ASSET', 'Other Asset'),
        ('PAYABLE', 'Payable'),
        ('TAX_LIABILITY', 'Tax Liability'),
        ('ADVANCE', 'Customer Advance'),
        ('OTHER_LIABILITY', 'Other Liability'),
        ('EQUITY', 'Equity'),
        ('REVENUE', 'Revenue'),
        ('CONTRA_REVENUE', 'Contra Revenue'),
        ('OTHER_INCOME', 'Other Income'),
        ('COGS', 'Cost of Goods Sold'),
        ('EXPENSE', 'Expense'),
    ]

    code = models.CharField(max_length=50)
    name = models.CharField(max_length=150)
    account_group = models.ForeignKey(AccountGroup, on_delete=models.PROTECT, related_name='accounts')
    parent_account = models.ForeignKey('self', on_delete=models.SET_NULL, null=True, blank=True, related_name='children')
    account_subtype = models.CharField(max_length=20, choices=SUBTYPE_CHOICES, blank=True, default='')
    # Opening balance as typed on the account. It only reaches the ledger (and so the
    # reports) once posted as an OPENING journal against Opening Balance Equity — see
    # services.post_opening_balances — so the books always come from journal lines alone.
    opening_balance = models.DecimalField(max_digits=15, decimal_places=2, default=0.0)
    opening_balance_date = models.DateField(null=True, blank=True)
    # Running cache of the ledger balance (normal-balance sign), kept in step by the
    # posting service. Reports never read it; they aggregate LedgerEntry directly.
    current_balance = models.DecimalField(max_digits=15, decimal_places=2, default=0.0)
    branch = models.ForeignKey(Branch, on_delete=models.SET_NULL, null=True, blank=True, related_name='financial_accounts')
    status = models.CharField(max_length=20, choices=STATUS_CHOICES, default='Active')
    # System accounts are the defaults the automated posting rules were seeded with.
    # They can be renamed but not deleted, deactivated or moved to another account type.
    is_system = models.BooleanField(default=False)
    # Group (heading) account, e.g. "Furniture" holding "Office Furniture" / "Showroom Furniture"
    # (Mini Chart of Accounts). It only groups sub-accounts: services.resolve_account refuses to post
    # to it, and reports show it with its sub-accounts' figures. Default False = an ordinary ledger,
    # so every existing account (incl. control accounts such as 2001 that carry own postings) is unchanged.
    is_group = models.BooleanField(default=False, db_default=False)
    description = models.TextField(blank=True, null=True)
    is_deleted = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ['code']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'code'], name='financial_chartofaccount_code_tenant'),
            models.UniqueConstraint(fields=['tenant', 'name'], name='financial_chartofaccount_name_tenant'),
        ]

    def __str__(self):
        return f"{self.code} - {self.name}"

    @property
    def account_type(self):
        return self.account_group.account_type if self.account_group_id else ''

    @property
    def normal_balance(self):
        return 'DEBIT' if self.account_type in DEBIT_NORMAL_TYPES else 'CREDIT'


class BankDetail(BaseUUIDModel):
    """Bank master (Settings > Bank Master): the bank-specific details of one BANK-subtype
    ledger. The ledger itself (code, name, balance) stays a ChartOfAccount row, so payments and
    journals keep pointing at the account; this only adds what a bank needs on top."""
    account = models.OneToOneField(ChartOfAccount, on_delete=models.CASCADE, related_name='bank_detail')
    sl_no = models.PositiveIntegerField(default=0)
    bank_name = models.CharField(max_length=150, blank=True, default='')
    branch_name = models.CharField(max_length=150, blank=True, default='')
    address = models.TextField(blank=True, default='')
    iban_number = models.CharField(max_length=50, blank=True, default='')
    vat_reg_number = models.CharField(max_length=30, blank=True, default='')
    account_number = models.CharField(max_length=40, blank=True, default='')
    account_holder = models.CharField(max_length=150, blank=True, default='')
    ifsc_code = models.CharField(max_length=20, blank=True, default='')
    country_code = models.CharField(max_length=5, blank=True, default='95')
    country = models.CharField(max_length=60, blank=True, default='INDIA')
    # SAVINGS / CURRENT / OD / CC / FD / OTHER (financial/banks.py ACCOUNT_TYPES); blank = not given.
    # db_default keeps an older build (that never writes these) able to insert rows.
    account_type = models.CharField(max_length=20, blank=True, default='', db_default='')
    notes = models.TextField(blank=True, default='', db_default='')
    # "Default account for card transactions" is not stored here: it is the PAYMENT_CARD role's
    # account mapping (financial/banks.py reads and sets it), so there is one source of truth.

    class Meta:
        ordering = ['sl_no', 'created_at']

    def __str__(self):
        return f"{self.sl_no}. {self.bank_name or self.account.name}"


class VoucherType(BaseUUIDModel):
    name = models.CharField(max_length=100)
    code = models.CharField(max_length=20)

    class Meta:
        ordering = ['code']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'code'], name='financial_vouchertype_code_tenant'),
        ]

    def __str__(self):
        return f"{self.code} - {self.name}"


class JournalEntry(BaseUUIDModel):
    STATUS_CHOICES = [
        ('DRAFT', 'Draft'),
        ('PENDING_APPROVAL', 'Pending Approval'),
        ('POSTED', 'Posted'),
        ('REVERSED', 'Reversed'),
        ('CANCELLED', 'Cancelled'),
    ]
    # Statuses whose lines are on the books. A REVERSED entry stays on the books: its
    # reversal is a separate POSTED entry with the lines swapped, so the two net to zero
    # while both remain visible in the ledger.
    LEDGER_STATUSES = ('POSTED', 'REVERSED')

    entry_number = models.CharField(max_length=50)
    date = models.DateField()
    narration = models.TextField(blank=True, null=True)
    voucher_type = models.ForeignKey(VoucherType, on_delete=models.SET_NULL, null=True, blank=True, related_name='journal_entries')
    # Legacy free-text tag (SALE, WHOLESALE, PAYMENT_RECEIPT, PURCHASE, RECEIPT_VOUCHER, ...),
    # still filled for display; source_module/source_event below are what the engine keys on.
    reference_type = models.CharField(max_length=50, blank=True, null=True)
    # UUIDField, not IntegerField: every model linked here (Invoice, PurchaseOrder,
    # StockAdjustment, StockTransfer, ...) uses a UUID primary key (BaseUUIDModel), so storing
    # `instance.id` into a 32-bit IntegerField always overflowed ("integer out of range") and
    # silently dropped the journal entry. StockLedger.reference_id uses UUIDField for the same
    # reason; this brings JournalEntry in line with it.
    reference_id = models.UUIDField(null=True, blank=True)
    # The operational document this entry books: e.g. ('sales', 'invoice'),
    # ('purchasing', 'purchase_invoice'), ('financial', 'voucher').
    source_module = models.CharField(max_length=40, blank=True, default='', db_index=True)
    source_event = models.CharField(max_length=40, blank=True, default='')
    source_number = models.CharField(max_length=80, blank=True, default='')
    status = models.CharField(max_length=20, choices=STATUS_CHOICES, default='POSTED')
    # True on the swapped-lines entry created by a reversal (so it never counts as the
    # document's "live" posting).
    is_reversal = models.BooleanField(default=False)
    reversed_entry = models.ForeignKey('self', on_delete=models.SET_NULL, null=True, blank=True, related_name='reversals')
    branch = models.ForeignKey(Branch, on_delete=models.SET_NULL, null=True, blank=True, related_name='journal_entries')
    # Client-supplied key for manual vouchers (one per form submission) so a double-click or
    # a retried request can never post the same voucher twice.
    idempotency_key = models.CharField(max_length=120, null=True, blank=True)
    total_amount = models.DecimalField(max_digits=15, decimal_places=2, default=0)
    # Anything the posting rule needs to reproduce its figures later — e.g. the unit costs
    # COGS was booked at, so an edited invoice keeps its original cost basis.
    metadata = models.JSONField(default=dict, blank=True)
    posted_at = models.DateTimeField(null=True, blank=True)
    posted_by = models.ForeignKey(User, on_delete=models.SET_NULL, null=True, blank=True, related_name='financial_journals_posted')
    created_by = models.ForeignKey(User, on_delete=models.SET_NULL, null=True, blank=True, related_name='financial_journal_entries')
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['-date', '-created_at']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'entry_number'], name='financial_journalentry_entry_number_tenant'),
            models.UniqueConstraint(fields=['tenant', 'idempotency_key'], name='financial_journalentry_idempotency_key_tenant'),
            # At most one live (posted, non-reversal) entry per source document event. This
            # is the database-level guarantee that a document is booked exactly once, even
            # if two requests race each other past the service-level check.
            models.UniqueConstraint(
                fields=['source_module', 'source_event', 'reference_id'],
                condition=Q(status='POSTED', is_reversal=False, reference_id__isnull=False) & ~Q(source_module=''),
                name='uniq_live_journal_per_source',
            ),
        ]

    def __str__(self):
        return f"{self.entry_number} ({self.date}) [{self.status}]"

    @property
    def source_key(self):
        return f"{self.source_module}.{self.source_event}" if self.source_module else ''

    @property
    def is_editable(self):
        return self.status in ('DRAFT', 'PENDING_APPROVAL')

    def delete(self, *args, **kwargs):
        if not self.is_editable:
            raise ValidationError(f"Journal {self.entry_number} is {self.status} and cannot be deleted; reverse it instead.")
        return self.hard_delete(*args, **kwargs)


class LedgerEntry(BaseUUIDModel):
    journal_entry = models.ForeignKey(JournalEntry, on_delete=models.CASCADE, related_name='lines')
    account = models.ForeignKey(ChartOfAccount, on_delete=models.PROTECT, related_name='ledger_entries')
    debit = models.DecimalField(max_digits=15, decimal_places=2, default=0.0)
    credit = models.DecimalField(max_digits=15, decimal_places=2, default=0.0)
    memo = models.CharField(max_length=255, blank=True, default='')

    def __str__(self):
        return f"{self.account.name} (Dr: {self.debit} | Cr: {self.credit})"


class AccountMapping(BaseUUIDModel):
    """Which ledger account a posting role (accounting_catalog.ROLES) resolves to.

    The posting rules never name an account code; they ask for a role ("RETAIL_SALES",
    "PAYMENT_UPI", ...) and get whichever account is mapped here — optionally per branch
    and from an effective date, so a re-mapping never rewrites already-posted history.
    """
    role = models.CharField(max_length=60, db_index=True)
    account = models.ForeignKey(ChartOfAccount, on_delete=models.PROTECT, related_name='mappings')
    branch = models.ForeignKey(Branch, on_delete=models.CASCADE, null=True, blank=True, related_name='account_mappings')
    effective_from = models.DateField(null=True, blank=True)
    is_active = models.BooleanField(default=True)
    notes = models.CharField(max_length=255, blank=True, default='')

    class Meta:
        ordering = ['role', 'branch', '-effective_from']

    def __str__(self):
        return f"{self.role} -> {self.account}"


class PostingFailure(BaseUUIDModel):
    """A source document the engine could not book. Nothing is ever dropped silently: the
    error stays here (visible under Accounting Integration) until a retry succeeds or an
    authorized user marks it ignored."""
    STATUS_CHOICES = [('OPEN', 'Open'), ('RESOLVED', 'Resolved'), ('IGNORED', 'Ignored')]
    KIND_CHOICES = [
        ('MAPPING', 'Missing / invalid account mapping'),
        ('PERIOD', 'Closed fiscal period'),
        ('VALIDATION', 'Validation error'),
        ('ERROR', 'Unexpected error'),
    ]

    source_module = models.CharField(max_length=40)
    source_event = models.CharField(max_length=40)
    reference_id = models.UUIDField()
    source_number = models.CharField(max_length=80, blank=True, default='')
    kind = models.CharField(max_length=20, choices=KIND_CHOICES, default='ERROR')
    error = models.TextField()
    attempts = models.PositiveIntegerField(default=1)
    status = models.CharField(max_length=20, choices=STATUS_CHOICES, default='OPEN', db_index=True)
    last_failed_at = models.DateTimeField(auto_now_add=True)
    resolved_at = models.DateTimeField(null=True, blank=True)
    resolved_by = models.ForeignKey(User, on_delete=models.SET_NULL, null=True, blank=True, related_name='+')

    class Meta:
        ordering = ['-last_failed_at']
        constraints = [
            models.UniqueConstraint(
                fields=['source_module', 'source_event', 'reference_id'],
                condition=Q(status='OPEN'),
                name='uniq_open_posting_failure',
            ),
        ]


class FiscalPeriod(BaseUUIDModel):
    STATUS_CHOICES = [('OPEN', 'Open'), ('CLOSED', 'Closed')]

    name = models.CharField(max_length=60)
    start_date = models.DateField()
    end_date = models.DateField()
    status = models.CharField(max_length=10, choices=STATUS_CHOICES, default='OPEN')
    closed_at = models.DateTimeField(null=True, blank=True)
    closed_by = models.ForeignKey(User, on_delete=models.SET_NULL, null=True, blank=True, related_name='+')

    class Meta:
        ordering = ['-start_date']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'name'], name='financial_fiscalperiod_name_tenant'),
            models.CheckConstraint(condition=Q(end_date__gte=models.F('start_date')), name='fiscal_period_dates_ordered'),
        ]

    def __str__(self):
        return f"{self.name} [{self.status}]"


class AccountingPolicy(TenantOwnedModel):
    """Per-tenant singleton holding the switches for automated posting."""
    auto_posting_enabled = models.BooleanField(default=True)
    # {source_key: bool} — a source missing here counts as enabled.
    source_enabled = models.JSONField(default=dict, blank=True)
    # {source_key: 'YYYY-MM-DD'} — documents dated before this are historical: the engine
    # leaves them alone (no automatic re-posting); bring them in with the controlled
    # backfill tool instead. A source missing here has no cut-off.
    source_start_dates = models.JSONField(default=dict, blank=True)
    # Manual vouchers dated more than this many days back need an accounting admin.
    # 0 = no restriction.
    backdate_limit_days = models.PositiveIntegerField(default=0)
    # Only valuation implemented: Product.cost_price, which Purchase Entry refreshes to the
    # latest purchase rate (i.e. last purchase cost). Kept as a field so reports can state it.
    inventory_valuation = models.CharField(max_length=30, default='LAST_PURCHASE_COST')
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=['tenant'], name='financial_accountingpolicy_one_per_tenant')]

    @classmethod
    def get(cls):
        obj, _ = cls.objects.get_or_create()
        return obj


class JournalSequence(TenantOwnedModel):
    """Gap-free journal numbering per prefix and year (row-locked on increment)."""
    prefix = models.CharField(max_length=10)
    year = models.PositiveIntegerField()
    last_number = models.PositiveIntegerField(default=0)

    class Meta:
        constraints = [models.UniqueConstraint(fields=['tenant', 'prefix', 'year'], name='uniq_journal_sequence')]


class FinancialAuditLog(TenantOwnedModel):
    action = models.CharField(max_length=40, db_index=True)
    object_type = models.CharField(max_length=40)
    object_id = models.CharField(max_length=64, blank=True, default='')
    summary = models.CharField(max_length=255, blank=True, default='')
    before = models.JSONField(null=True, blank=True)
    after = models.JSONField(null=True, blank=True)
    actor = models.ForeignKey(User, on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    actor_name = models.CharField(max_length=150, blank=True, default='')
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)

    class Meta:
        ordering = ['-created_at']


class Cheque(BaseUUIDModel):
    """A cheque received on a Receipt Voucher or issued on a Payment Voucher (one per Cheque
    pay-mode line). Tracking only: the voucher already booked the bank side when it was saved,
    so a status change here never posts anything. A bounced cheque is undone by reversing its
    voucher; reversing a voucher cancels its cheques."""
    DIRECTION_CHOICES = [('RECEIVED', 'Received'), ('ISSUED', 'Issued')]
    STATUS_CHOICES = [
        ('PENDING', 'Pending'),
        ('DEPOSITED', 'Deposited'),
        ('CLEARED', 'Cleared'),
        ('BOUNCED', 'Bounced'),
        ('CANCELLED', 'Cancelled'),
    ]
    # Statuses still waiting on the bank — the only ones that count down "days left".
    OPEN_STATUSES = ('PENDING', 'DEPOSITED')

    direction = models.CharField(max_length=10, choices=DIRECTION_CHOICES)
    voucher_type = models.CharField(max_length=4)                      # RV / PV
    # Voucher number(s) on screen: the journal number, or the BR- settlement number; a cheque
    # split over several parties in one bill-to-bill save lists every number.
    voucher_number = models.CharField(max_length=255, blank=True, default='')
    journal_entry = models.ForeignKey(JournalEntry, on_delete=models.SET_NULL, null=True, blank=True, related_name='cheques')
    cheque_number = models.CharField(max_length=40)
    cheque_date = models.DateField()
    bank_name = models.CharField(max_length=150, blank=True, default='')
    bank_branch = models.CharField(max_length=120, blank=True, default='')   # branch of bank_name
    amount = models.DecimalField(max_digits=14, decimal_places=2)
    deposited_date = models.DateField(null=True, blank=True)
    cleared_date = models.DateField(null=True, blank=True)
    # Drawer (who signed a cheque we received) or payee (who a cheque we issued is made out to).
    party_name = models.CharField(max_length=200, blank=True, default='')
    party_kind = models.CharField(max_length=20, blank=True, default='')
    party_id = models.CharField(max_length=64, blank=True, default='')
    # Our own bank ledger the voucher posted to.
    bank_account = models.ForeignKey(ChartOfAccount, on_delete=models.SET_NULL, null=True, blank=True, related_name='cheques')
    remarks = models.CharField(max_length=500, blank=True, default='')
    status = models.CharField(max_length=12, choices=STATUS_CHOICES, default='PENDING', db_index=True)
    status_note = models.CharField(max_length=255, blank=True, default='')
    status_changed_at = models.DateTimeField(null=True, blank=True)
    branch = models.ForeignKey(Branch, on_delete=models.SET_NULL, null=True, blank=True, related_name='cheques')

    class Meta:
        ordering = ['-cheque_date', '-created_at']
        indexes = [models.Index(fields=['direction', 'cheque_date'], name='fin_cheque_dir_date')]

    def __str__(self):
        return f"{self.get_direction_display()} cheque {self.cheque_number} ₹{self.amount} [{self.status}]"

    @property
    def due_date(self):
        """The date the countdown runs to: the (planned) deposit date, else the cheque date."""
        return self.deposited_date or self.cheque_date


# Instruments a bank movement can be made by (Bank Book "Mode"). Blank = read from the posting.
BANK_MODE_CHOICES = [
    ('NEFT', 'NEFT'), ('RTGS', 'RTGS'), ('IMPS', 'IMPS'), ('UPI', 'UPI'), ('BANK_TRANSFER', 'Bank Transfer'),
    ('CHEQUE', 'Cheque'), ('CARD', 'Card'), ('POS', 'POS Terminal'), ('CASH', 'Cash Deposit / Withdrawal'),
    ('OTHER', 'Other'),
]


class BankEntryDetail(BaseUUIDModel):
    """Bank Book details for one posted bank movement (one journal's net effect on one bank
    ledger): the UTR / reference, the instrument and the date the bank shows it. Tracking only:
    the journal already moved the money, so nothing here ever posts or changes an amount."""
    journal_entry = models.ForeignKey(JournalEntry, on_delete=models.CASCADE, related_name='bank_details')
    bank_account = models.ForeignKey(ChartOfAccount, on_delete=models.PROTECT, related_name='bank_entry_details')
    reference = models.CharField(max_length=80, blank=True, default='')
    mode = models.CharField(max_length=20, choices=BANK_MODE_CHOICES, blank=True, default='')
    value_date = models.DateField(null=True, blank=True)
    remarks = models.CharField(max_length=500, blank=True, default='')

    class Meta:
        constraints = [models.UniqueConstraint(fields=['journal_entry', 'bank_account'], name='fin_bank_detail_once')]

    def __str__(self):
        return f"{self.journal_entry_id} @ {self.bank_account_id}: {self.reference}"


class PendingBankSettlement(BaseUUIDModel):
    """A party has agreed to settle (or we have agreed to pay) by bank later. Tracking only, like
    the Cheque Register: nothing is posted when it is entered. When the money actually moves it
    is booked the normal way (Receipt / Payment Voucher, Record Payment ...) and this row is
    marked Settled, optionally linked to that journal so the Bank Book shows the match."""
    DIRECTION_CHOICES = [('RECEIVE', 'To Receive'), ('PAY', 'To Pay')]
    STATUS_CHOICES = [('PENDING', 'Pending'), ('SETTLED', 'Settled'), ('CANCELLED', 'Cancelled')]

    number = models.CharField(max_length=30)
    direction = models.CharField(max_length=8, choices=DIRECTION_CHOICES)
    party_kind = models.CharField(max_length=20, blank=True, default='')   # customer / dealer / supplier / other
    party_id = models.CharField(max_length=64, blank=True, default='')
    party_name = models.CharField(max_length=200)
    party_phone = models.CharField(max_length=40, blank=True, default='')
    bill_numbers = models.CharField(max_length=255, blank=True, default='')
    amount = models.DecimalField(max_digits=14, decimal_places=2)
    agreed_date = models.DateField()
    expected_date = models.DateField()
    bank_account = models.ForeignKey(ChartOfAccount, on_delete=models.SET_NULL, null=True, blank=True,
                                     related_name='pending_bank_settlements')
    mode = models.CharField(max_length=20, choices=BANK_MODE_CHOICES, blank=True, default='BANK_TRANSFER')
    reference = models.CharField(max_length=80, blank=True, default='')
    notes = models.CharField(max_length=500, blank=True, default='')
    status = models.CharField(max_length=10, choices=STATUS_CHOICES, default='PENDING', db_index=True)
    settled_date = models.DateField(null=True, blank=True)
    settled_amount = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    journal_entry = models.ForeignKey(JournalEntry, on_delete=models.SET_NULL, null=True, blank=True,
                                      related_name='pending_bank_settlements')
    status_note = models.CharField(max_length=255, blank=True, default='')
    status_changed_at = models.DateTimeField(null=True, blank=True)
    branch = models.ForeignKey(Branch, on_delete=models.SET_NULL, null=True, blank=True, related_name='pending_bank_settlements')

    class Meta:
        ordering = ['expected_date', 'created_at']
        indexes = [models.Index(fields=['status', 'expected_date'], name='fin_pbs_status_due')]
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'number'], name='financial_pendingbanksettlement_number_tenant'),
        ]

    def __str__(self):
        return f"{self.number} {self.get_direction_display()} {self.party_name} ₹{self.amount} [{self.status}]"


class BillSettlement(BaseUUIDModel):
    """One bill-to-bill Receipt / Payment Voucher (one party): the settlement record the
    Bill-to-Bill Settlement Statement reads. Written in the same transaction as the voucher.

    It is a record, not the source of the dues: a bill's balance still lives on its own document
    (retail Invoice / WholesaleInvoice paid figures, or for supplier bills the live PV journals'
    metadata), exactly as settlements.open_bills reads it. `number` is the BR- settlement number
    of a receipt (its sales receipts are BR-…/1, /2 …) or the PV journal's entry number."""
    VOUCHER_CHOICES = [('RV', 'Receipt Voucher'), ('PV', 'Payment Voucher')]
    STATUS_CHOICES = [('POSTED', 'Posted'), ('REVERSED', 'Reversed')]

    number = models.CharField(max_length=40, db_index=True)
    voucher_type = models.CharField(max_length=2, choices=VOUCHER_CHOICES)
    date = models.DateField(db_index=True)
    party_kind = models.CharField(max_length=20)          # customer / dealer / supplier
    party_id = models.CharField(max_length=64, db_index=True)
    party_name = models.CharField(max_length=200, blank=True, default='')
    party_code = models.CharField(max_length=60, blank=True, default='')
    total_amount = models.DecimalField(max_digits=14, decimal_places=2)            # money received / paid
    allocated_amount = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    on_account_amount = models.DecimalField(max_digits=14, decimal_places=2, default=0)  # advance, no bill
    # Pay-mode lines as entered: [{method, amount, bank_account, bank_name, ref_no, ref_date, cheque_number}]
    payments = models.JSONField(default=list, blank=True)
    narration = models.CharField(max_length=500, blank=True, default='')
    journal_entry = models.ForeignKey(JournalEntry, on_delete=models.SET_NULL, null=True, blank=True,
                                      related_name='bill_settlements')
    status = models.CharField(max_length=10, choices=STATUS_CHOICES, default='POSTED', db_index=True)
    # 'voucher' = saved by the voucher screen; 'backfill' = rebuilt from older vouchers (no due snapshot).
    origin = models.CharField(max_length=10, default='voucher')
    branch = models.ForeignKey(Branch, on_delete=models.SET_NULL, null=True, blank=True, related_name='bill_settlements')

    class Meta:
        ordering = ['-date', '-created_at']
        indexes = [models.Index(fields=['voucher_type', 'date'], name='fin_billset_vt_date'),
                   models.Index(fields=['party_kind', 'party_id'], name='fin_billset_party')]
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'voucher_type', 'number'], name='financial_billsettlement_number_tenant'),
        ]

    def __str__(self):
        return f"{self.number} {self.party_name} ₹{self.total_amount} [{self.status}]"


class BillAllocation(BaseUUIDModel):
    """How much of one bill a BillSettlement settled, with the bill's due before and after."""
    STATUS_CHOICES = [('CLOSED', 'Closed'), ('PARTIAL', 'Partial')]

    settlement = models.ForeignKey(BillSettlement, on_delete=models.CASCADE, related_name='allocations')
    bill_kind = models.CharField(max_length=20)            # invoice / wholesale_invoice / purchase_invoice
    bill_id = models.CharField(max_length=64, db_index=True)
    bill_number = models.CharField(max_length=60)
    bill_ref = models.CharField(max_length=80, blank=True, default='')   # supplier's own bill no
    bill_date = models.DateField(null=True, blank=True)
    bill_total = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    previous_paid = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    previous_due = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    allocated_amount = models.DecimalField(max_digits=14, decimal_places=2)
    new_due = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    settlement_status = models.CharField(max_length=10, choices=STATUS_CHOICES, blank=True, default='')
    receipt_numbers = models.JSONField(default=list, blank=True)   # RV: the sales receipts made for this bill
    narration = models.CharField(max_length=120, blank=True, default='')
    position = models.PositiveSmallIntegerField(default=0)

    class Meta:
        ordering = ['settlement', 'position']

    def __str__(self):
        return f"{self.bill_number} ₹{self.allocated_amount} [{self.settlement_status}]"


class OpeningEntry(BaseUUIDModel):
    """Accounts → Opening Entries: a business's starting financial position (capital, opening
    stock, fixed assets, cash / bank, receivables, payables, prepaid and setup expenses).

    A draft is freely editable. Posting books ONE balanced journal through the normal engine
    (voucher type OB, source financial.opening_entry) and, for inventory lines, an auditable
    stock-in per product. A posted entry is never edited: it is reversed (journal reversal +
    stock out) or corrected by an ADJUSTMENT entry that references it. Customer / dealer /
    supplier lines become opening bills that the Receipt / Payment Vouchers settle bill-to-bill.
    """
    KIND_CHOICES = [('OPENING', 'Opening Entry'), ('ADJUSTMENT', 'Opening Adjustment')]
    STATUS_CHOICES = [('DRAFT', 'Draft'), ('POSTED', 'Posted'), ('REVERSED', 'Reversed')]

    number = models.CharField(max_length=40, db_index=True)
    kind = models.CharField(max_length=12, choices=KIND_CHOICES, default='OPENING')
    adjusts = models.ForeignKey('self', on_delete=models.PROTECT, null=True, blank=True, related_name='adjustments')
    financial_year = models.CharField(max_length=20, blank=True, default='')
    opening_date = models.DateField()
    reference = models.CharField(max_length=80, blank=True, default='')
    narration = models.TextField(blank=True, default='')
    status = models.CharField(max_length=10, choices=STATUS_CHOICES, default='DRAFT', db_index=True)
    # Branch the stock lines land in and the journal is filed under (None = company / default branch).
    branch = models.ForeignKey(Branch, on_delete=models.SET_NULL, null=True, blank=True, related_name='opening_entries')
    total_debit = models.DecimalField(max_digits=16, decimal_places=2, default=0)
    total_credit = models.DecimalField(max_digits=16, decimal_places=2, default=0)
    prepared_by_name = models.CharField(max_length=150, blank=True, default='')
    approved_by = models.ForeignKey(User, on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    approved_by_name = models.CharField(max_length=150, blank=True, default='')
    posted_at = models.DateTimeField(null=True, blank=True)
    journal = models.ForeignKey('JournalEntry', on_delete=models.SET_NULL, null=True, blank=True, related_name='opening_entries')
    reversal_journal = models.ForeignKey('JournalEntry', on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    reversed_at = models.DateTimeField(null=True, blank=True)
    reversed_by_name = models.CharField(max_length=150, blank=True, default='')
    reverse_reason = models.CharField(max_length=255, blank=True, default='')
    client_token = models.CharField(max_length=64, blank=True, null=True)
    is_deleted = models.BooleanField(default=False)

    class Meta:
        ordering = ['-opening_date', '-created_at']
        constraints = [
            models.UniqueConstraint(fields=['tenant', 'number'], name='financial_openingentry_number_tenant'),
            models.UniqueConstraint(fields=['tenant', 'client_token'], name='financial_openingentry_token_tenant'),
        ]

    def __str__(self):
        return f"{self.number} ({self.status})"


class OpeningEntryLine(BaseUUIDModel):
    """One row of an Opening Entry. `debit` / `credit` is the row's value; for a fixed asset with
    accumulated depreciation, `debit` is the cost and the depreciation is credited to
    `contra_account`. Inventory rows carry product / qty / unit cost; party rows carry the
    outstanding bill they open."""
    CATEGORY_CHOICES = [
        ('CAPITAL', "Owner's Capital"), ('INVENTORY', 'Opening Inventory'), ('FIXED_ASSET', 'Fixed Asset'),
        ('CASH', 'Cash'), ('BANK', 'Bank'), ('RECEIVABLE', 'Customer Receivable'),
        ('PAYABLE', 'Supplier Payable'), ('EXPENSE', 'Expense'), ('PREPAID', 'Prepaid Expense'),
        ('ADVANCE', 'Advance / Deposit'), ('LIABILITY', 'Loan / Liability'), ('OTHER', 'Other'),
    ]
    STOCK_MODES = [('ADD', 'Add quantity to stock'), ('EXISTING', 'Value stock already on hand')]

    entry = models.ForeignKey(OpeningEntry, on_delete=models.CASCADE, related_name='lines')
    position = models.PositiveIntegerField(default=0)
    category = models.CharField(max_length=12, choices=CATEGORY_CHOICES)
    sub_type = models.CharField(max_length=60, blank=True, default='')
    account = models.ForeignKey(ChartOfAccount, on_delete=models.PROTECT, null=True, blank=True, related_name='+')
    debit = models.DecimalField(max_digits=16, decimal_places=2, default=0)
    credit = models.DecimalField(max_digits=16, decimal_places=2, default=0)
    memo = models.CharField(max_length=255, blank=True, default='')
    # Party (receivable / payable)
    party_kind = models.CharField(max_length=10, blank=True, default='')      # customer / dealer / supplier
    party_id = models.CharField(max_length=64, blank=True, default='', db_index=True)
    party_name = models.CharField(max_length=200, blank=True, default='')
    party_code = models.CharField(max_length=60, blank=True, default='')
    bill_reference = models.CharField(max_length=80, blank=True, default='')
    bill_date = models.DateField(null=True, blank=True)
    due_date = models.DateField(null=True, blank=True)
    bill_amount = models.DecimalField(max_digits=16, decimal_places=2, null=True, blank=True)
    paid_amount = models.DecimalField(max_digits=16, decimal_places=2, null=True, blank=True)
    # Inventory
    product = models.ForeignKey('products.Product', on_delete=models.PROTECT, null=True, blank=True, related_name='+')
    stock_branch = models.ForeignKey(Branch, on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    warehouse = models.ForeignKey('company.Warehouse', on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    quantity = models.IntegerField(null=True, blank=True)
    unit_cost = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    batch_serial = models.CharField(max_length=80, blank=True, default='')
    stock_mode = models.CharField(max_length=10, choices=STOCK_MODES, blank=True, default='')
    # Fixed asset
    accumulated_depreciation = models.DecimalField(max_digits=16, decimal_places=2, null=True, blank=True)
    contra_account = models.ForeignKey(ChartOfAccount, on_delete=models.PROTECT, null=True, blank=True, related_name='+')

    class Meta:
        ordering = ['entry', 'position']
        indexes = [models.Index(fields=['party_kind', 'party_id'], name='openingline_party')]

    def __str__(self):
        return f"{self.entry.number} #{self.position} {self.category}"
