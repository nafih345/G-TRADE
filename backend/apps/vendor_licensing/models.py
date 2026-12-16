"""Vendor licence authority data (cloud console only; never installed on a customer's Windows PC).

Global, not tenant-owned: only the platform owner (Vendor Super Admin) reads or writes it, through
/api/superadmin/licensing/ (IsPlatformAdmin + password re-check on writes).
"""

import uuid

from django.db import models
from django.utils import timezone

from . import tokens


class LicensePlan(models.Model):
    """A sellable plan. Licences copy its terms when issued (ClientLicense.plan_snapshot + limits),
    so editing a plan never changes a licence already sold; renew / change-plan apply the plan's
    current terms after showing the differences."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    code = models.SlugField(max_length=40, unique=True)
    name = models.CharField(max_length=120)
    description = models.TextField(blank=True, default='')
    edition = models.CharField(max_length=16, choices=tokens.EDITIONS)
    billing_cycle = models.CharField(max_length=10, choices=tokens.CYCLES)
    # Months (MONTHLY) or years (YEARLY) per period; ignored for LIFETIME. FREE / CUSTOM: months,
    # plus duration_days (a Free plan with 0 + 0 never expires).
    duration = models.PositiveSmallIntegerField(default=1)
    duration_days = models.PositiveSmallIntegerField(default=0, db_default=0)
    # Customer edition (Standard / Professional / Enterprise; VendorLicensingSettings.tiers).
    tier = models.CharField(max_length=20, blank=True, default='', db_default='')
    price = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    currency = models.CharField(max_length=3, default='INR')
    tax_label = models.CharField(max_length=20, blank=True, default='', db_default='')
    tax_percent = models.DecimalField(max_digits=5, decimal_places=2, default=0, db_default=0)
    tax_inclusive = models.BooleanField(default=False, db_default=False)
    # Null = unlimited. The API only stores null when the request sent it explicitly.
    max_clients = models.PositiveIntegerField(null=True, blank=True)
    max_companies = models.PositiveIntegerField(null=True, blank=True)
    max_branches = models.PositiveIntegerField(null=True, blank=True)
    max_users = models.PositiveIntegerField(null=True, blank=True)
    max_branches_per_company = models.PositiveIntegerField(null=True, blank=True)
    # Installations (PCs) one subscription may activate. Plans made before this field = 1.
    max_installations = models.PositiveIntegerField(null=True, blank=True, default=1, db_default=1)
    storage_gb = models.PositiveIntegerField(null=True, blank=True)          # null = not limited
    host_requirements = models.TextField(blank=True, default='', db_default='')
    # Licensed feature switches {key: bool} (module_access.MODULE_FEATURES + multi_company / multi_branch).
    features = models.JSONField(default=dict, blank=True, db_default={})
    trial_days = models.PositiveSmallIntegerField(default=0, db_default=0)
    modules = models.JSONField(default=list, blank=True)
    # Feature permissions: which Settings sections the client gets (module_access.SETTINGS_FEATURES);
    # null = every section.
    settings_features = models.JSONField(null=True, blank=True, default=None)
    grace_days = models.PositiveSmallIntegerField(default=7)
    is_active = models.BooleanField(default=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    created_by = models.CharField(max_length=150, blank=True, default='')
    updated_by = models.CharField(max_length=150, blank=True, default='')

    class Meta:
        ordering = ['edition', 'billing_cycle', 'name']

    def __str__(self):
        return f'{self.name} ({self.edition} {self.billing_cycle})'

    def limits(self) -> dict:
        return {'clients': self.max_clients, 'companies': self.max_companies, 'branches': self.max_branches,
                'branches_per_company': self.max_branches_per_company, 'users': self.max_users,
                'installations': self.max_installations, 'storage_gb': self.storage_gb}

    def snapshot(self) -> dict:
        return {'id': str(self.pk), 'code': self.code, 'name': self.name, 'edition': self.edition,
                'billing_cycle': self.billing_cycle, 'duration': self.duration, 'duration_days': self.duration_days,
                'price': str(self.price), 'currency': self.currency, 'tax_label': self.tax_label,
                'tax_percent': str(self.tax_percent), 'tax_inclusive': self.tax_inclusive,
                'host_requirements': self.host_requirements}


class LicensedClient(models.Model):
    """The customer a licence is sold to. A Cloud client is linked to its workspace (Tenant); a
    Windows Local client has no cloud workspace at all: its data lives on its own PC."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    client_code = models.CharField(max_length=20, unique=True)
    name = models.CharField(max_length=150)
    owner_name = models.CharField(max_length=150, blank=True, default='')
    email = models.EmailField(blank=True, default='')
    phone = models.CharField(max_length=20, blank=True, default='')
    country = models.CharField(max_length=2, blank=True, default='')
    address = models.TextField(blank=True, default='')
    contact_person = models.CharField(max_length=150, blank=True, default='', db_default='')
    gstin = models.CharField(max_length=30, blank=True, default='', db_default='')
    edition = models.CharField(max_length=16, choices=tokens.EDITIONS)
    tenant = models.OneToOneField('common.Tenant', on_delete=models.PROTECT, null=True, blank=True,
                                  related_name='licensed_client')
    # A Windows Local client created from an existing Cloud Client Management record (so that client
    # is never entered twice). Not the workspace link above: the Windows client's data stays on its PC.
    source_tenant = models.ForeignKey('common.Tenant', on_delete=models.SET_NULL, null=True, blank=True,
                                      related_name='windows_licence_clients')
    created_at = models.DateTimeField(auto_now_add=True)
    created_by = models.CharField(max_length=150, blank=True, default='')

    class Meta:
        ordering = ['name']

    def __str__(self):
        return f'{self.name} ({self.client_code})'


class ClientLicense(models.Model):
    """One licence (one lic_id) for one client. Every change that affects what the customer may do
    re-signs it: `revision` goes up and `key_token` is the current signed licence key."""
    STATUSES = ((tokens.ACTIVE, 'Active'), (tokens.SUSPENDED, 'Suspended'), (tokens.REVOKED, 'Revoked'))

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    lic_id = models.CharField(max_length=32, unique=True)
    client = models.ForeignKey(LicensedClient, on_delete=models.PROTECT, related_name='licences')
    plan = models.ForeignKey(LicensePlan, on_delete=models.PROTECT, related_name='licences')
    plan_snapshot = models.JSONField(default=dict)
    edition = models.CharField(max_length=16, choices=tokens.EDITIONS)
    billing_cycle = models.CharField(max_length=10, choices=tokens.CYCLES)
    duration = models.PositiveSmallIntegerField(default=1)
    duration_days = models.PositiveSmallIntegerField(default=0, db_default=0)
    starts_on = models.DateField()
    expires_on = models.DateField(null=True, blank=True)  # null = lifetime
    # {clients, companies, branches, branches_per_company, users, installations, storage_gb}; null =
    # unlimited. A licence issued before `installations` existed has no key: it counts as 1.
    limits = models.JSONField(default=dict)
    modules = models.JSONField(default=list)
    features = models.JSONField(default=dict, blank=True, db_default={})
    is_trial = models.BooleanField(default=False, db_default=False)
    # Latest SubscriptionPayment status ('' = no payment recorded, e.g. licences issued before payments).
    payment_status = models.CharField(max_length=14, blank=True, default='', db_default='')
    settings_features = models.JSONField(null=True, blank=True, default=None)
    grace_days = models.PositiveSmallIntegerField(default=7)

    status = models.CharField(max_length=10, choices=STATUSES, default=tokens.ACTIVE)
    status_reason = models.TextField(blank=True, default='')
    revoked_at = models.DateTimeField(null=True, blank=True)

    # Current signed key. Not a secret signing key: a signed document whose use is bound to one
    # installation; kept so the Vendor Super Admin can copy it again (every copy is audited).
    revision = models.PositiveIntegerField(default=1)
    key_token = models.TextField()
    key_hash = models.CharField(max_length=64, db_index=True)
    key_id = models.CharField(max_length=60)
    issued_at = models.DateTimeField()

    # Installation binding (Windows). Blank = bound by the first online activation.
    install_id = models.CharField(max_length=64, blank=True, default='')
    install_fp = models.JSONField(default=dict, blank=True)
    install_name = models.CharField(max_length=120, blank=True, default='', db_default='')
    install_device = models.CharField(max_length=120, blank=True, default='', db_default='')
    installed_on = models.DateField(null=True, blank=True)   # not the subscription start date
    activated_at = models.DateTimeField(null=True, blank=True)
    last_checkin_at = models.DateTimeField(null=True, blank=True)
    # Revisions below this were issued for an installation the licence was moved away from; the
    # signed revocation list tells that installation at its next check-in.
    void_below_revision = models.PositiveIntegerField(default=0)

    created_at = models.DateTimeField(auto_now_add=True)
    created_by = models.CharField(max_length=150, blank=True, default='')
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ['-created_at']

    def __str__(self):
        return f'{self.lic_id} ({self.client.name})'

    @property
    def is_lifetime(self):
        return self.billing_cycle == tokens.LIFETIME or self.expires_on is None

    def installation_limit(self):
        """Installations this subscription may activate: None = unlimited; 1 for older licences."""
        limits = self.limits or {}
        return limits['installations'] if 'installations' in limits else 1

    def effective_status(self, today=None) -> str:
        """REVOKED > SUSPENDED > PENDING (not started) > EXPIRED > ACTIVE."""
        today = today or timezone.localdate()
        if self.status != tokens.ACTIVE:
            return self.status
        if self.starts_on and self.starts_on > today:
            return 'PENDING'
        if self.expires_on and self.expires_on < today:
            return 'EXPIRED'
        return tokens.ACTIVE

    def activation_status(self) -> str:
        if self.edition == tokens.CLOUD:
            return 'CLOUD'
        if self.activated_at:
            return 'ACTIVATED'
        return 'BOUND' if self.install_id else 'NOT_ACTIVATED'


class LicenseIssuance(models.Model):
    """Every signed revision of a licence (what was issued, when, why). Tokens are kept only as a
    hash; the current one is on ClientLicense."""
    licence = models.ForeignKey(ClientLicense, on_delete=models.CASCADE, related_name='issuances')
    revision = models.PositiveIntegerField()
    reason = models.CharField(max_length=30)
    token_hash = models.CharField(max_length=64, db_index=True)
    key_id = models.CharField(max_length=60)
    status = models.CharField(max_length=10)
    starts_on = models.DateField()
    expires_on = models.DateField(null=True, blank=True)
    install_id = models.CharField(max_length=64, blank=True, default='')
    issued_at = models.DateTimeField()
    issued_by = models.CharField(max_length=150, blank=True, default='')

    class Meta:
        ordering = ['-revision']
        constraints = [models.UniqueConstraint(fields=['licence', 'revision'], name='vendorlic_issuance_rev_uniq')]


class LicenseAuditEvent(models.Model):
    """Audit trail of every plan / client / licence action, including key copies and activations."""
    created_at = models.DateTimeField(auto_now_add=True)
    action = models.CharField(max_length=40)
    actor = models.CharField(max_length=150, blank=True, default='')
    reason = models.TextField(blank=True, default='')
    licence = models.ForeignKey(ClientLicense, on_delete=models.CASCADE, null=True, blank=True, related_name='audit')
    plan = models.ForeignKey(LicensePlan, on_delete=models.CASCADE, null=True, blank=True, related_name='audit')
    client = models.ForeignKey(LicensedClient, on_delete=models.CASCADE, null=True, blank=True, related_name='audit')
    details = models.JSONField(default=dict, blank=True)
    ip = models.CharField(max_length=64, blank=True, default='')

    class Meta:
        ordering = ['-created_at', '-id']


class LicenseInstallation(models.Model):
    """An installation (PC) of a Windows Local subscription other than the primary one bound on
    ClientLicense.install_id, or a customer's installation request waiting for the vendor.

    * PRE_REGISTERED: the vendor registered the installation for the client.
    * CUSTOMER_REQUEST: the customer sent their installation request (public request page); the
      vendor approves it onto a subscription (it becomes the primary binding when the subscription
      has none, otherwise an additional installation) or rejects it.
    An APPROVED additional installation has its own signed key: the same licence (lic_id, revision,
    terms) bound to its Installation ID, re-signed whenever the licence is re-signed."""
    PENDING, APPROVED, REJECTED, RELEASED = 'PENDING', 'APPROVED', 'REJECTED', 'RELEASED'
    STATUSES = ((PENDING, 'Pending approval'), (APPROVED, 'Approved'), (REJECTED, 'Rejected'),
                (RELEASED, 'Released'))
    PRE_REGISTERED, CUSTOMER_REQUEST = 'PRE_REGISTERED', 'CUSTOMER_REQUEST'
    SOURCES = ((PRE_REGISTERED, 'Registered by the vendor'), (CUSTOMER_REQUEST, 'Customer request'))

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    licence = models.ForeignKey(ClientLicense, on_delete=models.PROTECT, null=True, blank=True,
                                related_name='installations')
    client = models.ForeignKey(LicensedClient, on_delete=models.PROTECT, null=True, blank=True,
                               related_name='installations')
    source = models.CharField(max_length=20, choices=SOURCES)
    status = models.CharField(max_length=10, choices=STATUSES)
    # True when this request became the subscription's primary binding (ClientLicense.install_id).
    is_primary = models.BooleanField(default=False)
    install_id = models.CharField(max_length=64, db_index=True)
    install_fp = models.JSONField(default=dict, blank=True)
    request_code = models.TextField(blank=True, default='')
    name = models.CharField(max_length=120, blank=True, default='')
    device_name = models.CharField(max_length=120, blank=True, default='')
    installed_on = models.DateField(null=True, blank=True)
    # What the customer typed on the request page (matched to a client by the vendor).
    requester_business = models.CharField(max_length=150, blank=True, default='')
    requester_email = models.EmailField(blank=True, default='')
    requester_phone = models.CharField(max_length=20, blank=True, default='')
    requester_reference = models.CharField(max_length=40, blank=True, default='')
    message = models.TextField(blank=True, default='')
    # Signed key of an approved additional installation.
    revision = models.PositiveIntegerField(default=0)
    key_token = models.TextField(blank=True, default='')
    key_hash = models.CharField(max_length=64, blank=True, default='', db_index=True)
    key_id = models.CharField(max_length=60, blank=True, default='')
    issued_at = models.DateTimeField(null=True, blank=True)
    activated_at = models.DateTimeField(null=True, blank=True)
    last_checkin_at = models.DateTimeField(null=True, blank=True)
    decided_at = models.DateTimeField(null=True, blank=True)
    decided_by = models.CharField(max_length=150, blank=True, default='')
    decision_reason = models.TextField(blank=True, default='')
    ip = models.CharField(max_length=64, blank=True, default='')
    created_at = models.DateTimeField(auto_now_add=True)
    created_by = models.CharField(max_length=150, blank=True, default='')
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ['-created_at']
        constraints = [
            models.UniqueConstraint(fields=['licence', 'install_id'], condition=models.Q(status='APPROVED'),
                                    name='vendorlic_install_approved_uniq'),
        ]


class SubscriptionPayment(models.Model):
    """One charge for a subscription (initial sale, renewal, upgrade, change). Amounts are computed
    on the server (service.payment_amounts); every change is audited (PAYMENT_RECORDED / _UPDATED)."""
    PENDING, PAID, PARTIAL, COMPLIMENTARY, REFUNDED = 'PENDING', 'PAID', 'PARTIAL', 'COMPLIMENTARY', 'REFUNDED'
    STATUSES = ((PENDING, 'Pending'), (PAID, 'Paid'), (PARTIAL, 'Partially paid'), (COMPLIMENTARY, 'Complimentary'),
                (REFUNDED, 'Refunded'))
    KINDS = (('INITIAL', 'New subscription'), ('RENEWAL', 'Renewal'), ('UPGRADE', 'Plan change'),
             ('CHANGE', 'Terms change'), ('INSTALLATION', 'Additional installation'), ('OTHER', 'Other'))
    METHODS = (('CASH', 'Cash'), ('BANK_TRANSFER', 'Bank transfer'), ('UPI', 'UPI'), ('CARD', 'Card'),
               ('CHEQUE', 'Cheque'), ('ONLINE', 'Online gateway'), ('OTHER', 'Other'))

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    licence = models.ForeignKey(ClientLicense, on_delete=models.PROTECT, related_name='payments')
    client = models.ForeignKey(LicensedClient, on_delete=models.PROTECT, related_name='payments')
    kind = models.CharField(max_length=14, choices=KINDS, default='INITIAL')
    currency = models.CharField(max_length=3, default='INR')
    plan_price = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    discount = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    tax_label = models.CharField(max_length=20, blank=True, default='')
    tax_percent = models.DecimalField(max_digits=5, decimal_places=2, default=0)
    tax_inclusive = models.BooleanField(default=False)
    tax_amount = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    total = models.DecimalField(max_digits=12, decimal_places=2, default=0)          # final payable
    amount_paid = models.DecimalField(max_digits=12, decimal_places=2, default=0)    # refunded amount when REFUNDED
    status = models.CharField(max_length=14, choices=STATUSES)
    method = models.CharField(max_length=14, choices=METHODS, blank=True, default='')
    reference = models.CharField(max_length=120, blank=True, default='')
    paid_on = models.DateField(null=True, blank=True)
    notes = models.TextField(blank=True, default='')
    # Pending payment accepted anyway: TRIAL or EXCEPTION, with the administrator's reason.
    exception_kind = models.CharField(max_length=10, blank=True, default='')
    exception_reason = models.TextField(blank=True, default='')
    created_at = models.DateTimeField(auto_now_add=True)
    created_by = models.CharField(max_length=150, blank=True, default='')
    updated_at = models.DateTimeField(auto_now=True)
    updated_by = models.CharField(max_length=150, blank=True, default='')

    class Meta:
        ordering = ['-created_at']


class SubscriptionDraft(models.Model):
    """A Create Subscription wizard saved before the licence was generated (no key, no licence)."""
    DRAFT, CONVERTED, DISCARDED = 'DRAFT', 'CONVERTED', 'DISCARDED'
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    client = models.ForeignKey(LicensedClient, on_delete=models.SET_NULL, null=True, blank=True, related_name='drafts')
    title = models.CharField(max_length=200, blank=True, default='')
    data = models.JSONField(default=dict)
    status = models.CharField(max_length=10, default=DRAFT)
    licence = models.ForeignKey(ClientLicense, on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    created_at = models.DateTimeField(auto_now_add=True)
    created_by = models.CharField(max_length=150, blank=True, default='')
    updated_at = models.DateTimeField(auto_now=True)
    updated_by = models.CharField(max_length=150, blank=True, default='')

    class Meta:
        ordering = ['-updated_at']


class VendorLicensingSettings(models.Model):
    """Vendor-wide subscription settings (one row): customer editions, expiry reminder days,
    default grace period, and whether reminders are e-mailed to clients."""
    tiers = models.JSONField(default=list, blank=True)
    reminder_days = models.JSONField(default=list, blank=True)
    default_grace_days = models.PositiveSmallIntegerField(default=7)
    email_reminders = models.BooleanField(default=False)
    updated_at = models.DateTimeField(auto_now=True)
    updated_by = models.CharField(max_length=150, blank=True, default='')


class ExpiryReminder(models.Model):
    """One expiry notice per licence, kind, threshold and expiry date (so a renewal starts afresh)."""
    UPCOMING, EXPIRED, GRACE_ENDED = 'UPCOMING', 'EXPIRED', 'GRACE_ENDED'
    licence = models.ForeignKey(ClientLicense, on_delete=models.CASCADE, related_name='reminders')
    kind = models.CharField(max_length=12)
    threshold_days = models.SmallIntegerField(default=0)
    expires_on = models.DateField()
    email_status = models.CharField(max_length=10, blank=True, default='')   # SENT / SKIPPED / FAILED
    detail = models.TextField(blank=True, default='')
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['-created_at']
        constraints = [models.UniqueConstraint(fields=['licence', 'kind', 'threshold_days', 'expires_on'],
                                               name='vendorlic_reminder_uniq')]
