"""Central release service data (cloud only). Global, not tenant-owned: only the platform owner
manages it through /api/superadmin/releases/ (IsPlatformAdmin). Installations report only
versions and update outcomes — never customer, invoice or diagnostic print data."""

import uuid

from django.db import models
from django.utils import timezone


class Release(models.Model):
    STATUS_PUBLISHED = 'PUBLISHED'
    STATUS_PAUSED = 'PAUSED'
    STATUS_WITHDRAWN = 'WITHDRAWN'
    STATUSES = [(STATUS_PUBLISHED, 'Published'), (STATUS_PAUSED, 'Paused'), (STATUS_WITHDRAWN, 'Withdrawn')]

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    release_id = models.CharField(max_length=64, unique=True)
    version = models.CharField(max_length=20)
    # Numeric sort key (major*1e6 + minor*1e3 + patch) so "latest" never compares strings.
    version_key = models.BigIntegerField(db_index=True)
    build_id = models.CharField(max_length=80)
    channel = models.CharField(max_length=10)
    edition = models.CharField(max_length=20, default='WINDOWS_LOCAL')
    title = models.CharField(max_length=200, blank=True, default='')
    notes = models.TextField(blank=True, default='')
    released_at = models.DateTimeField()
    min_supported_version = models.CharField(max_length=20)
    requires_migrations = models.BooleanField(default=False)
    migration_count = models.PositiveIntegerField(default=0)
    migrations_hash = models.CharField(max_length=64, blank=True, default='')
    package_url = models.URLField(max_length=500)
    package_sha256 = models.CharField(max_length=64)
    package_size = models.BigIntegerField()
    key_id = models.CharField(max_length=60)
    # The vendor-signed manifest exactly as published: installations verify THIS, not the columns.
    signed_manifest = models.TextField()
    status = models.CharField(max_length=12, choices=STATUSES, default=STATUS_PUBLISHED)
    status_reason = models.CharField(max_length=300, blank=True, default='')
    published_by = models.CharField(max_length=150, blank=True, default='')
    published_at = models.DateTimeField(default=timezone.now)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ['-version_key', '-published_at']
        constraints = [models.UniqueConstraint(fields=['version', 'channel', 'edition'], name='releases_unique_version_channel')]

    def __str__(self):
        return f'{self.version} ({self.channel}, {self.status})'


class Installation(models.Model):
    """One Windows installation, known only by a random token it generated itself (stored hashed)."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    token_hash = models.CharField(max_length=64, unique=True)
    label = models.CharField(max_length=120, blank=True, default='')
    channel = models.CharField(max_length=10, default='stable')
    installed_version = models.CharField(max_length=20, blank=True, default='')
    installed_build_id = models.CharField(max_length=80, blank=True, default='')
    first_seen_at = models.DateTimeField(default=timezone.now)
    last_check_at = models.DateTimeField(default=timezone.now)
    last_status = models.CharField(max_length=20, blank=True, default='')
    last_status_version = models.CharField(max_length=20, blank=True, default='')
    last_status_at = models.DateTimeField(null=True, blank=True)
    last_error = models.CharField(max_length=500, blank=True, default='')
    success_count = models.PositiveIntegerField(default=0)
    failure_count = models.PositiveIntegerField(default=0)

    class Meta:
        ordering = ['-last_check_at']


class UpdateEvent(models.Model):
    """Append-only log of what installations reported (check, download, install result)."""
    KINDS = ['CHECK', 'DOWNLOADED', 'INSTALL_STARTED', 'SUCCEEDED', 'FAILED', 'ROLLED_BACK', 'VERIFY_FAILED']
    installation = models.ForeignKey(Installation, on_delete=models.CASCADE, related_name='events')
    kind = models.CharField(max_length=20)
    from_version = models.CharField(max_length=20, blank=True, default='')
    to_version = models.CharField(max_length=20, blank=True, default='')
    message = models.CharField(max_length=500, blank=True, default='')
    at = models.DateTimeField(default=timezone.now, db_index=True)

    class Meta:
        ordering = ['-at']
