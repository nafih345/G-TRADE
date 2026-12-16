"""Delete Management API (/api/deletions/) and Saved Reports (/api/saved-reports/).

GET   preview/?doc_type=&id=           record, state, dependencies, actions (+ permitted), reasons
POST  execute/                         {doc_type, id, action, reason_code, reason_text}
POST  bulk-preview/                    {items: [{doc_type, id}]}
POST  bulk-execute/                    {items, reason_code, reason_text}   drafts / unposted only
GET   catalog/                         document types + reasons + permission keys
GET   permissions/me/                  my effective delete permissions
GET   permissions/                     admins: users with role defaults, overrides, effective
PATCH permissions/<user_id>/           admins: {delete_draft: true|false|null, ...}
GET   requests/?status=&mine=1         approvers: all; others: their own
POST  requests/                        {doc_type, id, action, reason_code, reason_text}
GET   requests/pending-count/
POST  requests/<id>/approve|reject|cancel/   {note}
GET   audit/?doc_type=&result=&action=&q=&date_from=&date_to=&page=   admins only, read-only
"""
from django.contrib.auth import get_user_model
from django.db.models import Q
from django.shortcuts import get_object_or_404
from django.utils.dateparse import parse_date
from rest_framework import permissions, status
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.common.permissions import is_platform_admin, request_tenant_id

from . import policies as P
from . import service
from .models import DeletePermission, DeletionAuditLog, DeletionRequest, SavedReport
from .permissions import PERMISSION_KEYS, PERMISSIONS, effective_permissions, role_defaults, user_role


def _run(fn, ok_status=status.HTTP_200_OK):
    try:
        return Response(fn(), status=ok_status)
    except service.DeleteError as exc:
        return Response(exc.body(), status=exc.status)


def _is_delete_admin(user):
    from apps.authentication.user_admin import USER_ADMIN_ROLES
    return (is_platform_admin(user) or user_role(user) in USER_ADMIN_ROLES
            or effective_permissions(user).get('approve_deletion'))


class _Base(APIView):
    permission_classes = [permissions.IsAuthenticated]


class PreviewView(_Base):
    def get(self, request):
        q = request.query_params
        return _run(lambda: service.preview(request, q.get('doc_type'), q.get('id')))


class ExecuteView(_Base):
    def post(self, request):
        d = request.data
        return _run(lambda: service.execute(request, d.get('doc_type'), d.get('id'), d.get('action'),
                                            d.get('reason_code', ''), d.get('reason_text', '')))


class BulkPreviewView(_Base):
    def post(self, request):
        return _run(lambda: service.bulk_preview(request, request.data.get('items')))


class BulkExecuteView(_Base):
    def post(self, request):
        d = request.data
        return _run(lambda: service.bulk_execute(request, d.get('items'), d.get('reason_code', ''),
                                                 d.get('reason_text', '')))


class CatalogView(_Base):
    def get(self, request):
        return Response({'document_types': P.catalog(),
                         'reasons': [{'value': v, 'label': l} for v, l in service.REASONS],
                         'permissions': [{'key': k, 'label': l} for k, l in PERMISSIONS],
                         'states': P.STATE_LABELS})


class MyPermissionsView(_Base):
    def get(self, request):
        return Response({'permissions': effective_permissions(request.user),
                         'is_delete_admin': bool(_is_delete_admin(request.user))})


def _user_row(actor, u):
    from apps.authentication.user_admin import can_manage_role
    row = DeletePermission.objects.filter(user_id=u.pk).first()
    return {
        'id': str(u.pk), 'username': u.username, 'name': u.get_full_name() or u.username, 'role': user_role(u),
        'role_defaults': role_defaults(user_role(u)),
        'overrides': {k: (getattr(row, k) if row else None) for k in PERMISSION_KEYS},
        'effective': effective_permissions(u),
        'can_manage': can_manage_role(actor, user_role(u)) and u.pk != actor.pk,
    }


class PermissionsAdminView(_Base):
    def get(self, request):
        from apps.authentication.user_admin import IsUserAdmin
        if not IsUserAdmin().has_permission(request, self):
            return Response({'detail': 'Only admin staff can view delete permissions.'}, status=403)
        users = get_user_model().objects.filter(tenant_id=request_tenant_id(request.user)).order_by('username')
        return Response({'permissions': [{'key': k, 'label': l} for k, l in PERMISSIONS],
                         'users': [_user_row(request.user, u) for u in users]})


class PermissionsUserView(_Base):
    def patch(self, request, user_id):
        from apps.authentication.user_admin import IsUserAdmin, can_manage_role
        if not IsUserAdmin().has_permission(request, self):
            return Response({'detail': 'Only admin staff can change delete permissions.'}, status=403)
        target = get_object_or_404(get_user_model(), pk=user_id, tenant_id=request_tenant_id(request.user))
        if target.pk == request.user.pk or not can_manage_role(request.user, user_role(target)):
            return Response({'detail': 'You cannot change the delete permissions of this user.'}, status=403)
        row, _ = DeletePermission.objects.get_or_create(user=target)
        for key in PERMISSION_KEYS:
            if key in request.data:
                value = request.data[key]
                if value not in (True, False, None):
                    return Response({key: 'Use true, false or null (role default).'}, status=400)
                setattr(row, key, value)
        row.updated_by_name = request.user.username
        row.save()
        from apps.security.audit import log_event
        log_event('DELETE_PERMISSIONS_CHANGED', 'SECURITY', f'Delete permissions of {target.username} changed',
                  request=request, details={k: getattr(row, k) for k in PERMISSION_KEYS})
        return Response(_user_row(request.user, target))


class RequestsView(_Base):
    def get(self, request):
        qs = DeletionRequest.objects.all()
        approver = effective_permissions(request.user).get('approve_deletion')
        if not approver or request.query_params.get('mine'):
            qs = qs.filter(requested_by_id=request.user.pk)
        st = (request.query_params.get('status') or '').upper()
        if st:
            qs = qs.filter(status=st)
        rows = []
        for r in qs[:300]:
            row = service._request_row(r)
            row['is_mine'] = r.requested_by_id == request.user.pk
            rows.append(row)
        return Response({'results': rows, 'can_approve': bool(approver)})

    def post(self, request):
        d = request.data

        def create():
            req = service.create_request(request, d.get('doc_type'), d.get('id'), d.get('action'),
                                         d.get('reason_code', ''), d.get('reason_text', ''))
            return service._request_row(req)
        return _run(create, status.HTTP_201_CREATED)


class RequestsPendingCountView(_Base):
    def get(self, request):
        if not effective_permissions(request.user).get('approve_deletion'):
            return Response({'count': 0})
        return Response({'count': DeletionRequest.objects.filter(status=DeletionRequest.PENDING).count()})


class RequestActionView(_Base):
    def post(self, request, pk, verb):
        req = get_object_or_404(DeletionRequest, pk=pk)
        note = request.data.get('note', '')
        if verb == 'cancel':
            if req.requested_by_id != request.user.pk or req.status != DeletionRequest.PENDING:
                return Response({'detail': 'Only your own pending request can be withdrawn.'}, status=400)
            req.status = DeletionRequest.CANCELLED
            req.save(update_fields=['status'])
            return Response(service._request_row(req))
        if not effective_permissions(request.user).get('approve_deletion'):
            return Response({'detail': 'You do not have the Approve Deletion permission.'}, status=403)
        # Anyone with Approve Deletion may decide, except on a request from someone who outranks
        # them (a Manager never decides an Administrator's request). Never one's own (service).
        from apps.authentication.user_admin import _rank
        requester = req.requested_by
        if requester is not None and _rank(user_role(requester)) < _rank(user_role(request.user)) \
                and not is_platform_admin(request.user):
            return Response({'detail': 'This request comes from someone senior to you — an administrator '
                                       'must decide it.'}, status=403)
        if verb == 'approve':
            return _run(lambda: {'request': service._request_row(req),
                                 'result': service.approve_request(request, req, note)})
        if verb == 'reject':
            return _run(lambda: (service.reject_request(request, req, note), service._request_row(req))[1])
        return Response({'detail': 'Unknown action.'}, status=404)


class AuditView(_Base):
    PAGE = 50

    def get(self, request):
        if not _is_delete_admin(request.user):
            return Response({'detail': 'Only administrators can view the delete audit history.'}, status=403)
        p = request.query_params
        qs = DeletionAuditLog.objects.all()
        for field in ('doc_type', 'result', 'action'):
            if p.get(field):
                qs = qs.filter(**{field: p[field].strip() if field == 'doc_type' else p[field].strip().upper()})
        term = (p.get('q') or '').strip()
        if term:
            qs = qs.filter(Q(document_number__icontains=term) | Q(party__icontains=term)
                           | Q(requested_by_name__icontains=term) | Q(confirmed_by_name__icontains=term)
                           | Q(reason_text__icontains=term) | Q(record_id__iexact=term))
        df, dt = parse_date(p.get('date_from') or ''), parse_date(p.get('date_to') or '')
        if df:
            qs = qs.filter(created_at__date__gte=df)
        if dt:
            qs = qs.filter(created_at__date__lte=dt)
        try:
            page = max(1, int(p.get('page') or 1))
        except ValueError:
            page = 1
        total = qs.count()
        rows = qs[(page - 1) * self.PAGE: page * self.PAGE]
        return Response({'count': total, 'page': page, 'page_size': self.PAGE, 'results': [{
            'id': str(r.pk), 'created_at': r.created_at.isoformat(), 'doc_type': r.doc_type, 'doc_label': r.doc_label,
            'document_number': r.document_number, 'record_id': r.record_id, 'party': r.party, 'action': r.action,
            'result': r.result, 'classification': r.classification, 'previous_status': r.previous_status,
            'new_status': r.new_status, 'reason_code': r.reason_code,
            'reason_label': service.REASON_LABELS.get(r.reason_code, ''), 'reason_text': r.reason_text,
            'requested_by_name': r.requested_by_name, 'confirmed_by_name': r.confirmed_by_name,
            'details': r.details, 'batch_id': str(r.batch_id) if r.batch_id else None, 'ip_address': r.ip_address,
        } for r in rows]})


# ---- Saved reports ----------------------------------------------------------------------------
def _saved_row(r, user):
    return {'id': str(r.pk), 'report_key': r.report_key, 'name': r.name, 'params': r.params,
            'owner_name': r.owner_name, 'is_shared': r.is_shared, 'is_mine': r.owner_id == user.pk,
            'created_at': r.created_at.isoformat() if r.created_at else None,
            'updated_at': r.updated_at.isoformat() if r.updated_at else None}


class SavedReportsView(_Base):
    def get(self, request):
        qs = SavedReport.objects.filter(Q(owner_id=request.user.pk) | Q(is_shared=True))
        key = (request.query_params.get('report_key') or '').strip()
        if key:
            qs = qs.filter(report_key=key)
        return Response({'results': [_saved_row(r, request.user) for r in qs]})

    def post(self, request):
        d = request.data
        key, name = str(d.get('report_key') or '').strip()[:60], str(d.get('name') or '').strip()[:120]
        params = d.get('params') if isinstance(d.get('params'), dict) else {}
        if not key or not name:
            return Response({'detail': 'Give the report a name.'}, status=400)
        if SavedReport.objects.filter(owner_id=request.user.pk, report_key=key, name__iexact=name).exists():
            return Response({'detail': f'You already have a saved report called “{name}”.'}, status=400)
        r = SavedReport.objects.create(report_key=key, name=name, params=params, owner=request.user,
                                       owner_name=request.user.username, is_shared=bool(d.get('is_shared')))
        return Response(_saved_row(r, request.user), status=201)


class SavedReportDetailView(_Base):
    def _get(self, request, pk):
        return get_object_or_404(SavedReport.objects.filter(Q(owner_id=request.user.pk) | Q(is_shared=True)), pk=pk)

    def patch(self, request, pk):
        r = self._get(request, pk)
        if r.owner_id != request.user.pk:
            return Response({'detail': 'Only the person who saved this report can change it.'}, status=403)
        if 'name' in request.data:
            name = str(request.data.get('name') or '').strip()[:120]
            if not name:
                return Response({'detail': 'Give the report a name.'}, status=400)
            r.name = name
        if isinstance(request.data.get('params'), dict):
            r.params = request.data['params']
        if 'is_shared' in request.data:
            r.is_shared = bool(request.data.get('is_shared'))
        r.save()
        return Response(_saved_row(r, request.user))

    def delete(self, request, pk):
        """Same path as every other delete: confirmation-side checks, permission and audit."""
        d = request.data if isinstance(request.data, dict) else {}
        return _run(lambda: service.execute(request, 'reports.saved_report', pk, 'delete',
                                            d.get('reason_code', ''), d.get('reason_text', '')))
