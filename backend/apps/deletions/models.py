"""Delete Management records.

DeletionAuditLog  append-only history of every delete / void / reverse attempt (also refusals
                  and failures). It can never be edited or deleted through the ORM.
DeletionRequest   a user without the needed delete permission asks; an approver runs it.
DeletePermission  per-user overrides of the role defaults (permissions.py). NULL = role default.
SavedReport       a named, saved set of report filters (Reports → Saved Reports). Deleting one
                  never touches the business transactions the report reads.
"""
import uuid

from django.conf import settings
from django.core.exceptions import ValidationError
from django.db import models
from django.utils import timezone

from apps.common.models import TenantOwnedModel


class DeletionAuditLog(TenantOwnedModel):
    DELETE, VOID, REVERSE, REQUEST, APPROVE, REJECT = 'DELETE', 'VOID', 'REVERSE', 'REQUEST', 'APPROVE', 'REJECT'
    SUCCESS, FAILED, BLOCKED, DENIED, PENDING, REJECTED = (
        'SUCCESS', 'FAILED', 'BLOCKED', 'DENIED', 'PENDING', 'REJECTED')

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    doc_type = models.CharField(max_length=40, db_index=True)
    doc_label = models.CharField(max_length=60, blank=True, default='')
    document_number = models.CharField(max_length=80, blank=True, default='', db_index=True)
    record_id = models.CharField(max_length=64, db_index=True)
    party = models.CharField(max_length=200, blank=True, default='')
    action = models.CharField(max_length=10, db_index=True)
    result = models.CharField(max_length=10, db_index=True)
    classification = models.CharField(max_length=12, blank=True, default='')   # DRAFT / UNPOSTED / POSTED / VOIDED
    previous_status = models.CharField(max_length=40, blank=True, default='')
    new_status = models.CharField(max_length=40, blank=True, default='')
    reason_code = models.CharField(max_length=30, blank=True, default='')
    reason_text = models.TextField(blank=True, default='')
    requested_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
                                     related_name='+', db_constraint=False)
    requested_by_name = models.CharField(max_length=150, blank=True, default='')
    confirmed_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
                                     related_name='+', db_constraint=False)
    confirmed_by_name = models.CharField(max_length=150, blank=True, default='')
    # {dependencies: [...], effects: [...], error: '...', batch: '<uuid>'}
    details = models.JSONField(default=dict, blank=True)
    batch_id = models.UUIDField(null=True, blank=True, db_index=True)
    ip_address = models.GenericIPAddressField(null=True, blank=True)
    created_at = models.DateTimeField(default=timezone.now, db_index=True)

    class Meta:
        ordering = ['-created_at']
        indexes = [models.Index(fields=['doc_type', 'record_id'])]

    def save(self, *args, **kwargs):
        if not self._state.adding:
            raise ValidationError('Delete audit history cannot be changed.')
        super().save(*args, **kwargs)

    def delete(self, *args, **kwargs):
        raise ValidationError('Delete audit history cannot be deleted.')


class DeletionRequest(TenantOwnedModel):
    PENDING, COMPLETED, REJECTED, CANCELLED, FAILED = 'PENDING', 'COMPLETED', 'REJECTED', 'CANCELLED', 'FAILED'
    STATUS_CHOICES = [(s, s.title()) for s in (PENDING, COMPLETED, REJECTED, CANCELLED, FAILED)]

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    doc_type = models.CharField(max_length=40)
    record_id = models.CharField(max_length=64, db_index=True)
    doc_label = models.CharField(max_length=60, blank=True, default='')
    document_number = models.CharField(max_length=80, blank=True, default='')
    party = models.CharField(max_length=200, blank=True, default='')
    action = models.CharField(max_length=10)
    reason_code = models.CharField(max_length=30, blank=True, default='')
    reason_text = models.TextField(blank=True, default='')
    status = models.CharField(max_length=10, choices=STATUS_CHOICES, default=PENDING, db_index=True)
    requested_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
                                     related_name='+', db_constraint=False)
    requested_by_name = models.CharField(max_length=150, blank=True, default='')
    reviewed_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
                                    related_name='+', db_constraint=False)
    reviewed_by_name = models.CharField(max_length=150, blank=True, default='')
    review_note = models.TextField(blank=True, default='')
    reviewed_at = models.DateTimeField(null=True, blank=True)
    result_detail = models.TextField(blank=True, default='')
    created_at = models.DateTimeField(default=timezone.now, db_index=True)

    class Meta:
        ordering = ['-created_at']


class DeletePermission(TenantOwnedModel):
    """Per-user override of the role's delete permissions. NULL = follow the role default."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name='delete_permission',
                                db_constraint=False)
    delete_draft = models.BooleanField(null=True, blank=True)
    delete_unposted = models.BooleanField(null=True, blank=True)
    void_posted = models.BooleanField(null=True, blank=True)
    reverse_posted = models.BooleanField(null=True, blank=True)
    approve_deletion = models.BooleanField(null=True, blank=True)
    updated_by_name = models.CharField(max_length=150, blank=True, default='')
    updated_at = models.DateTimeField(auto_now=True)


class SavedReport(TenantOwnedModel):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    report_key = models.CharField(max_length=60, db_index=True)   # e.g. sales_report, purchase_report
    name = models.CharField(max_length=120)
    params = models.JSONField(default=dict, blank=True)
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
                              related_name='+', db_constraint=False)
    owner_name = models.CharField(max_length=150, blank=True, default='')
    is_shared = models.BooleanField(default=False)
    created_at = models.DateTimeField(default=timezone.now)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ['report_key', 'name']
