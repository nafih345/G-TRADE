"""Route a module's own DELETE endpoint through Delete Management, so no screen or API client can
bypass the state checks, dependency checks, permissions or audit.

    class InvoiceViewSet(ManagedDeleteMixin, ..., viewsets.ModelViewSet):
        delete_policy = 'sales.document'

A plain DELETE only ever runs the policy's `delete` action (or `legacy_delete_action`): a posted
document answers 400 `action_not_allowed` and must be voided / reversed explicitly through
/api/deletions/execute/. Refusals keep the endpoint's usual status codes (400 / 403 / 404).
"""
from rest_framework import status
from rest_framework.response import Response


def _ensure_user(request):
    """Some module viewsets run with authentication_classes = [] (AllowAny reads). A delete
    always needs to know who is asking: authenticate the bearer token here."""
    if getattr(request.user, 'is_authenticated', False):
        return True
    from apps.common.authentication import LenientJWTAuthentication
    result = LenientJWTAuthentication().authenticate(request)
    if result is None:
        return False
    request.user, request.auth = result
    return True


class ManagedDeleteMixin:
    delete_policy = ''
    legacy_delete_action = 'delete'

    def destroy(self, request, *args, **kwargs):
        from apps.deletions import service
        if not _ensure_user(request):
            return Response({'detail': 'Sign in to delete records.', 'code': 'not_authenticated'},
                            status=status.HTTP_401_UNAUTHORIZED)
        obj = self.get_object()   # tenant / branch scope of this endpoint (404 otherwise)
        data = request.data if isinstance(request.data, dict) else {}
        reason_code = data.get('reason_code') or request.query_params.get('reason_code', '')
        reason_text = data.get('reason_text') or request.query_params.get('reason_text', '')
        try:
            service.execute(request, self.delete_policy, obj.pk, self.legacy_delete_action, reason_code, reason_text)
        except service.DeleteError as exc:
            code = exc.status if exc.status in (403, 404) else status.HTTP_400_BAD_REQUEST
            return Response(exc.body(), status=code)
        return Response(status=status.HTTP_204_NO_CONTENT)
