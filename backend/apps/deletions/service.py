"""Delete Management flow.

preview()   what the record is, its state, dependencies, the actions open to it and whether the
            signed-in user may run them — everything the confirmation dialog shows.
execute()   re-checks all of that under a row lock, runs the policy's action in ONE database
            transaction together with its audit row, so a failure leaves nothing half-done. A
            refusal or failure is audited too (after the rollback).
bulk_*()    the same per record; only DRAFT / UNPOSTED records are eligible — a posted financial
            document is never removed in bulk.
Requests    a user without the needed permission asks; an approver runs execute() for them.
"""
import uuid
from types import SimpleNamespace

from django.db import transaction
from django.http import Http404
from django.utils import timezone
from rest_framework import exceptions

from apps.common.request_actor import actor_from_request

from . import policies as P
from .models import DeletionAuditLog, DeletionRequest
from .permissions import effective_permissions

REASONS = (
    ('DUPLICATE', 'Duplicate Entry'),
    ('INCORRECT', 'Incorrect Entry'),
    ('MISTAKE', 'Created by Mistake'),
    ('WRONG_PARTY', 'Wrong Customer / Supplier'),
    ('OTHER', 'Other'),
)
REASON_LABELS = dict(REASONS)
BULK_LIMIT = 200


class DeleteError(Exception):
    def __init__(self, status, code, detail, **extra):
        super().__init__(detail)
        self.status, self.code, self.detail, self.extra = status, code, detail, extra

    def body(self):
        return {'detail': self.detail, 'code': self.code, **self.extra}


def required_permission(state, action):
    if state == P.DRAFT:
        return 'delete_draft'
    if state == P.UNPOSTED:
        return 'delete_unposted'
    if state == P.POSTED:
        return 'reverse_posted' if action == P.REVERSE else 'void_posted'
    return 'void_posted'   # VOIDED: clearing a once-posted document from the lists


def reason_required(state):
    return state in (P.POSTED, P.VOIDED)


def policy_for(key):
    policy = P.REGISTRY.get(str(key or '').strip())
    if policy is None:
        raise DeleteError(400, 'unknown_document_type', f'Unknown document type "{key}".')
    return policy


class _AccessShim:
    """Just enough of a request for module_access.check_api_access to judge a DELETE on the
    document's own endpoint — so licensing and role levels stay defined in one place."""
    method = 'DELETE'

    def __init__(self, request, path):
        self.path = path
        self.user = request.user
        self.META = getattr(request, 'META', {})


def check_module_access(request, policy):
    if not policy.api_path:
        return
    from apps.common.module_access import check_api_access
    check_api_access(_AccessShim(request, policy.api_path))


def _reason_text(code, text):
    label = REASON_LABELS.get(code, '')
    text = (text or '').strip()
    if label and text:
        return f'{label}: {text}'
    return text or label


def _ctx(request, reason_code='', reason_text=''):
    return SimpleNamespace(request=request, user=request.user, actor=actor_from_request(request),
                           reason=_reason_text(reason_code, reason_text)[:255],
                           reason_code=reason_code, reason_text=reason_text)


def _get(request, policy, pk):
    try:
        return policy.get(request, pk)
    except Http404:
        raise DeleteError(404, 'not_found', 'This record no longer exists, or it is not visible from your branch.')


# ---- description ------------------------------------------------------------------------------
def _snapshot(request, policy, obj):
    state = policy.state(obj)
    desc = policy.describe(obj)
    deps = policy.dependencies(obj, state, request)
    perms = effective_permissions(request.user)
    actions = []
    for action in policy.actions(obj, state):
        perm = required_permission(state, action)
        actions.append({'action': action, 'label': P.ACTION_LABELS[action], 'permission': perm,
                        'permitted': bool(perms.get(perm)), 'effects': policy.effects(obj, state, action)})
    blocking = [d for d in deps if d['blocking']]
    return {
        'doc_type': policy.key,
        'doc_label': policy.label_for(obj),
        'record_id': str(obj.pk),
        'document_number': str(desc.get('number') or ''),
        'party_label': policy.party_label,
        'party': desc.get('party') or '',
        'date': desc.get('date').isoformat() if hasattr(desc.get('date'), 'isoformat') else desc.get('date'),
        'amount': desc.get('amount'),
        'status': desc.get('status') or '',
        'state': state,
        'state_label': P.STATE_LABELS[state],
        'actions': actions,
        'dependencies': deps,
        'blocked': bool(blocking),
        'block_reasons': [f"{d['kind']}: {d['detail']}" + (f" — {d['hint']}" if d['hint'] else '') for d in blocking],
        'reason_required': reason_required(state),
    }


def preview(request, key, pk):
    policy = policy_for(key)
    check_module_access(request, policy)
    snap = _snapshot(request, policy, _get(request, policy, pk))
    pending = DeletionRequest.objects.filter(doc_type=policy.key, record_id=snap['record_id'],
                                             status=DeletionRequest.PENDING).first()
    snap['pending_request'] = _request_row(pending) if pending else None
    snap['can_request'] = bool(snap['actions']) and not snap['blocked'] and not any(a['permitted'] for a in snap['actions'])
    snap['reasons'] = [{'value': v, 'label': l} for v, l in REASONS]
    return snap


# ---- audit ------------------------------------------------------------------------------------
def _audit(request, snap, action, result, *, reason_code='', reason_text='', new_status='', details=None,
           requested_by=None, batch_id=None):
    user = request.user if getattr(request.user, 'is_authenticated', False) else None
    requester = requested_by or user
    from apps.security.audit import client_ip
    return DeletionAuditLog.objects.create(
        doc_type=snap.get('doc_type', ''), doc_label=snap.get('doc_label', '')[:60],
        document_number=str(snap.get('document_number', ''))[:80], record_id=str(snap.get('record_id', ''))[:64],
        party=str(snap.get('party', ''))[:200], action=action.upper()[:10], result=result,
        classification=snap.get('state', ''), previous_status=str(snap.get('status', ''))[:40],
        new_status=str(new_status or '')[:40], reason_code=(reason_code or '')[:30], reason_text=reason_text or '',
        requested_by=requester, requested_by_name=getattr(requester, 'username', '') or actor_from_request(request),
        confirmed_by=user if result == DeletionAuditLog.SUCCESS else None,
        confirmed_by_name=(getattr(user, 'username', '') or '') if result == DeletionAuditLog.SUCCESS else '',
        details={'dependencies': snap.get('dependencies', []), **(details or {})},
        batch_id=batch_id, ip_address=client_ip(request),
    )


# ---- execute ----------------------------------------------------------------------------------
def execute(request, key, pk, action, reason_code='', reason_text='', *, requested_by=None, batch_id=None,
            bulk=False):
    policy = policy_for(key)
    check_module_access(request, policy)
    action = str(action or '').lower()
    obj = _get(request, policy, pk)
    snap = _snapshot(request, policy, obj)
    names = [a['action'] for a in snap['actions']]
    reason_code = str(reason_code or '').upper()[:30]
    if reason_code and reason_code not in REASON_LABELS:
        raise DeleteError(400, 'invalid_reason', 'Pick a reason from the list.')
    if reason_code == 'OTHER' and not (reason_text or '').strip():
        raise DeleteError(400, 'reason_required', 'Describe the reason when choosing "Other".')

    def refuse(status, code, detail, result=DeletionAuditLog.BLOCKED, **extra):
        _audit(request, snap, action or 'delete', result, reason_code=reason_code, reason_text=reason_text,
               details={'error': detail}, requested_by=requested_by, batch_id=batch_id)
        raise DeleteError(status, code, detail, preview=snap, **extra)

    if action not in names:
        allowed = ' or '.join(P.ACTION_LABELS[a].lower() for a in names) or 'changed'
        refuse(400, 'action_not_allowed',
               f"{snap['doc_label']} {snap['document_number']} is {snap['state_label'].lower()}: it cannot be "
               f"{P.ACTION_LABELS.get(action, action).lower()}d here" + (f' — it can only be {allowed}.' if names else '.'))
    if bulk and snap['state'] not in (P.DRAFT, P.UNPOSTED):
        refuse(400, 'not_bulk_eligible', 'Only draft and unposted records can be deleted in bulk.')
    if snap['blocked']:
        refuse(409, 'has_dependencies', 'This record has linked documents that must be dealt with first: '
               + '; '.join(snap['block_reasons']))
    perm = required_permission(snap['state'], action)
    if not effective_permissions(request.user).get(perm):
        refuse(403, 'delete_permission_required',
               f"You do not have the “{perm.replace('_', ' ').title()}” permission for this record. "
               'Send a deletion request to an administrator instead.', result=DeletionAuditLog.DENIED,
               permission=perm)
    if reason_required(snap['state']) and not _reason_text(reason_code, reason_text):
        raise DeleteError(400, 'reason_required', 'Give a reason — this record is (or was) posted.', preview=snap)

    ctx = _ctx(request, reason_code, reason_text)
    try:
        with transaction.atomic():
            locked = policy.lock(obj)
            if locked is None:
                raise DeleteError(409, 'already_deleted', 'Someone else removed this record a moment ago.')
            fresh = _snapshot(request, policy, locked)
            if fresh['state'] != snap['state'] or fresh['blocked']:
                raise DeleteError(409, 'state_changed',
                                  'This record changed while you were confirming. Review it again.', preview=fresh)
            result = policy.perform(locked, action, ctx) or {}
            log = _audit(request, snap, action, DeletionAuditLog.SUCCESS, reason_code=reason_code,
                         reason_text=reason_text, new_status=result.get('new_status', ''),
                         details={'effects': next((a['effects'] for a in snap['actions'] if a['action'] == action), []),
                                  **{k: v for k, v in result.items() if k not in ('new_status', 'removed')}},
                         requested_by=requested_by, batch_id=batch_id)
    except DeleteError as exc:
        _audit(request, snap, action, DeletionAuditLog.FAILED, reason_code=reason_code, reason_text=reason_text,
               details={'error': exc.detail}, requested_by=requested_by, batch_id=batch_id)
        raise
    except (exceptions.PermissionDenied, exceptions.NotAuthenticated) as exc:
        _audit(request, snap, action, DeletionAuditLog.DENIED, reason_code=reason_code, reason_text=reason_text,
               details={'error': P._err_text(exc)}, requested_by=requested_by, batch_id=batch_id)
        raise
    except Exception as exc:  # any refusal inside the action rolls everything back
        detail = P._err_text(exc)
        _audit(request, snap, action, DeletionAuditLog.FAILED, reason_code=reason_code, reason_text=reason_text,
               details={'error': detail}, requested_by=requested_by, batch_id=batch_id)
        raise DeleteError(400, 'delete_failed', f"{snap['doc_label']} {snap['document_number']} was not changed: {detail}")
    return {
        'ok': True, 'doc_type': policy.key, 'doc_label': snap['doc_label'], 'record_id': snap['record_id'],
        'document_number': snap['document_number'], 'action': action, 'removed': bool(result.get('removed')),
        'new_status': result.get('new_status', ''), 'audit_id': str(log.pk),
        **{k: v for k, v in result.items() if k not in ('new_status', 'removed')},
    }


# ---- bulk -------------------------------------------------------------------------------------
def _items(raw):
    if not isinstance(raw, list) or not raw:
        raise DeleteError(400, 'no_items', 'Select at least one record.')
    if len(raw) > BULK_LIMIT:
        raise DeleteError(400, 'too_many', f'Select at most {BULK_LIMIT} records at a time.')
    out = []
    for row in raw:
        if isinstance(row, dict) and row.get('doc_type') and row.get('id'):
            out.append((str(row['doc_type']), str(row['id'])))
    if not out:
        raise DeleteError(400, 'no_items', 'Select at least one record.')
    return out


def bulk_preview(request, raw):
    rows = []
    for key, pk in _items(raw):
        row = {'doc_type': key, 'record_id': pk, 'eligible': False, 'document_number': '', 'doc_label': '',
               'party': '', 'state': '', 'reason': ''}
        try:
            snap = preview(request, key, pk)
        except DeleteError as exc:
            row['reason'] = exc.detail
            rows.append(row)
            continue
        except (exceptions.PermissionDenied, exceptions.NotAuthenticated) as exc:
            row['reason'] = P._err_text(exc)
            rows.append(row)
            continue
        delete = next((a for a in snap['actions'] if a['action'] == P.DELETE), None)
        row.update({k: snap[k] for k in ('document_number', 'doc_label', 'party', 'state', 'state_label')})
        if snap['state'] not in (P.DRAFT, P.UNPOSTED):
            row['reason'] = f"{snap['state_label']} — use Void / Reverse on the record itself"
        elif delete is None:
            row['reason'] = 'Cannot be deleted in its current status'
        elif snap['blocked']:
            row['reason'] = '; '.join(snap['block_reasons'])
        elif not delete['permitted']:
            row['reason'] = 'You do not have permission to delete it'
        else:
            row['eligible'] = True
        rows.append(row)
    eligible = [r for r in rows if r['eligible']]
    return {'rows': rows, 'total': len(rows), 'eligible': len(eligible), 'blocked': len(rows) - len(eligible),
            'doc_types': sorted({r['doc_label'] for r in rows if r['doc_label']})}


def bulk_execute(request, raw, reason_code='', reason_text=''):
    batch = uuid.uuid4()
    results = []
    for key, pk in _items(raw):
        try:
            res = execute(request, key, pk, P.DELETE, reason_code, reason_text, batch_id=batch, bulk=True)
            results.append({'doc_type': key, 'record_id': pk, 'ok': True, 'document_number': res['document_number']})
        except DeleteError as exc:
            results.append({'doc_type': key, 'record_id': pk, 'ok': False, 'error': exc.detail,
                            'document_number': (exc.extra.get('preview') or {}).get('document_number', '')})
        except (exceptions.PermissionDenied, exceptions.NotAuthenticated) as exc:
            results.append({'doc_type': key, 'record_id': pk, 'ok': False, 'error': P._err_text(exc)})
    done = sum(1 for r in results if r['ok'])
    return {'batch_id': str(batch), 'deleted': done, 'failed': len(results) - done, 'results': results}


# ---- deletion requests ------------------------------------------------------------------------
def _request_row(req):
    return {
        'id': str(req.pk), 'doc_type': req.doc_type, 'record_id': req.record_id, 'doc_label': req.doc_label,
        'document_number': req.document_number, 'party': req.party, 'action': req.action,
        'reason_code': req.reason_code, 'reason_label': REASON_LABELS.get(req.reason_code, ''),
        'reason_text': req.reason_text, 'status': req.status,
        'requested_by_name': req.requested_by_name, 'reviewed_by_name': req.reviewed_by_name,
        'review_note': req.review_note, 'result_detail': req.result_detail,
        'created_at': req.created_at.isoformat() if req.created_at else None,
        'reviewed_at': req.reviewed_at.isoformat() if req.reviewed_at else None,
        'is_mine': None,
    }


def create_request(request, key, pk, action, reason_code='', reason_text=''):
    snap = preview(request, key, pk)
    action = str(action or '').lower()
    entry = next((a for a in snap['actions'] if a['action'] == action), None)
    if entry is None:
        raise DeleteError(400, 'action_not_allowed', 'That action is not available for this record.')
    if snap['blocked']:
        raise DeleteError(409, 'has_dependencies', '; '.join(snap['block_reasons']))
    if entry['permitted']:
        raise DeleteError(400, 'already_permitted', 'You can do this yourself — no request is needed.')
    text = _reason_text(str(reason_code or '').upper(), reason_text)
    if len(text) < 3:
        raise DeleteError(400, 'reason_required', 'Give the reason for this request.')
    req = DeletionRequest.objects.filter(doc_type=snap['doc_type'], record_id=snap['record_id'],
                                         requested_by=request.user, status=DeletionRequest.PENDING).first()
    if req is None:
        req = DeletionRequest(doc_type=snap['doc_type'], record_id=snap['record_id'], requested_by=request.user,
                              requested_by_name=request.user.username)
    req.doc_label, req.document_number, req.party = snap['doc_label'], snap['document_number'][:80], snap['party'][:200]
    req.action, req.reason_code, req.reason_text = action, str(reason_code or '').upper()[:30], reason_text or ''
    req.save()
    _audit(request, snap, 'REQUEST', DeletionAuditLog.PENDING, reason_code=req.reason_code,
           reason_text=req.reason_text, details={'request_id': str(req.pk), 'requested_action': action})
    return req


def approve_request(request, req, note=''):
    if req.status != DeletionRequest.PENDING:
        raise DeleteError(400, 'not_pending', f'This request is already {req.status.lower()}.')
    if req.requested_by_id == request.user.pk:
        raise DeleteError(403, 'own_request', 'You cannot approve your own request.')
    try:
        result = execute(request, req.doc_type, req.record_id, req.action, req.reason_code, req.reason_text,
                         requested_by=req.requested_by)
    except DeleteError as exc:
        req.status, req.result_detail = DeletionRequest.FAILED, exc.detail[:2000]
        _finish(request, req, note)
        raise
    req.status, req.result_detail = DeletionRequest.COMPLETED, f"{result['action']} done ({result['new_status']})"
    _finish(request, req, note)
    return result


def reject_request(request, req, note=''):
    if req.status != DeletionRequest.PENDING:
        raise DeleteError(400, 'not_pending', f'This request is already {req.status.lower()}.')
    req.status = DeletionRequest.REJECTED
    _finish(request, req, note)
    _audit(request, {'doc_type': req.doc_type, 'doc_label': req.doc_label, 'document_number': req.document_number,
                     'record_id': req.record_id, 'party': req.party}, 'REJECT', DeletionAuditLog.REJECTED,
           reason_code=req.reason_code, reason_text=req.reason_text,
           details={'request_id': str(req.pk), 'review_note': note}, requested_by=req.requested_by)


def _finish(request, req, note):
    req.reviewed_by = request.user
    req.reviewed_by_name = request.user.username
    req.review_note = (note or '').strip()
    req.reviewed_at = timezone.now()
    req.save()
