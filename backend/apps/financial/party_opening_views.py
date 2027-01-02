"""/api/financial/party-openings/ — opening balance of a wholesale customer or supplier (party_openings.py).

  GET   party-openings/?kind=dealer|supplier     every live opening balance of that kind
  GET   party-openings/<kind>/<party>/           one party's opening balance, its vouchers and history
  POST  party-openings/<kind>/<party>/           set / change it (amount 0 removes it): {balance_type, amount, date,
                                                 narration, payment_method, bank_account, ref_no, received_amount,
                                                 received_date, expected, reason}
  GET   party-openings/audit/                    read-only check of old and new records
  POST  party-openings/reconcile/                take a verified backup, then repair what the audit can

Reads: finance viewers. Writes: finance admins who are not limited to some branches, like Opening Entries.
"""
from rest_framework import status
from rest_framework.decorators import api_view, permission_classes
from rest_framework.response import Response

from . import party_openings as po
from .permissions import FinancePermission
from .services import AccountingError
from .views import _check_voucher_date, _error, _request_branch, require_all_branches


@api_view(['GET'])
@permission_classes([FinancePermission])
def party_openings_view(request):
    kind = request.query_params.get('kind')
    if kind not in po.KINDS:
        return _error('kind must be dealer or supplier.')
    return Response({'results': po.list_openings(kind)})


@api_view(['GET', 'POST'])
@permission_classes([FinancePermission])
def party_opening_view(request, kind, pk):
    try:
        if request.method == 'GET':
            return Response(po.detail(kind, pk))
        require_all_branches(request)
        return Response(po.save(kind, pk, request.data, user=request.user, branch=_request_branch(request),
                                reason=str(request.data.get('reason') or ''),
                                check_date=lambda d: _check_voucher_date(d, request.user)))
    except po.PartyOpeningConflict as exc:
        return _error(exc, status.HTTP_409_CONFLICT)
    except AccountingError as exc:
        return _error(exc)


@api_view(['GET'])
@permission_classes([FinancePermission])
def party_openings_audit_view(request):
    require_all_branches(request)
    return Response(po.audit_openings())


@api_view(['POST'])
@permission_classes([FinancePermission])
def party_openings_reconcile_view(request):
    from apps.common.models import Tenant
    from apps.common.tenancy import current_tenant_id
    from apps.security.backup import service
    from apps.security.backup.archive import BackupError
    require_all_branches(request)
    if not po.audit_openings()['fixable']:
        return Response({'results': [], 'backup': None, 'audit': po.audit_openings()})
    tenant = Tenant.objects.filter(pk=current_tenant_id()).first()
    if tenant is None:
        return _error('Sign in to a company first.')
    try:
        backup = service.start_client_backup(tenant, user=request.user, run_async=False)
    except BackupError as exc:
        return _error(f'No backup could be taken, so nothing was changed. {exc}')
    if backup.status != 'SUCCESS':
        return _error(f'The backup failed, so nothing was changed. {backup.error_summary}')
    results = po.reconcile(user=request.user)
    return Response({'results': results, 'backup': backup.backup_identifier, 'audit': po.audit_openings()})
