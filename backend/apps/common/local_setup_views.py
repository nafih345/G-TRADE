"""/api/local/setup/ (Windows Local edition): first-run setup inside the app.

GET   {needed, main_pc}   anyone (the sign-in page asks before showing itself); no names, no counts
POST  create the first company + Owner/Admin. Refused unless the database has no account at all and
      the request comes from the server computer, so a PC on the network can never claim a new
      installation. A second PC therefore always uses the accounts that exist on the server.
"""

from rest_framework import permissions, status
from rest_framework.response import Response
from rest_framework.throttling import ScopedRateThrottle
from rest_framework.views import APIView

from . import client_access, local_setup

FIELDS = ('company_name', 'branch_name', 'admin_full_name', 'admin_username', 'admin_email', 'admin_phone',
          'admin_password')


class InitialSetupView(APIView):
    authentication_classes = []
    token_authentication = False  # nobody can be signed in yet (see tenant_context.install_drf_hook)
    permission_classes = [permissions.AllowAny]
    throttle_scope = 'login'

    def get_throttles(self):
        return [ScopedRateThrottle()] if self.request.method == 'POST' else []

    def get(self, request):
        response = Response({'needed': not local_setup.has_accounts(), 'main_pc': client_access.is_main_pc(request)})
        response['Cache-Control'] = 'no-store'
        return response

    def post(self, request):
        if not client_access.is_main_pc(request):
            return Response({'detail': 'Create the Owner/Admin account on the main PC (the computer where the '
                                       'G OPTICALS server is installed), then sign in here with it.',
                             'code': 'main_pc_only'}, status=status.HTTP_403_FORBIDDEN)
        if local_setup.has_accounts():
            return self._already()
        data = {k: request.data.get(k) for k in FIELDS}
        errors = local_setup.validate(data)
        if not local_setup._text(data, 'admin_full_name'):
            errors['admin_full_name'] = 'Enter your full name.'
        if str(request.data.get('confirm_password') or '') != str(data['admin_password'] or ''):
            errors['confirm_password'] = 'The two passwords are different.'
        if errors:
            return Response({'errors': errors}, status=status.HTTP_400_BAD_REQUEST)
        try:
            tenant, _org, owner = local_setup.create_first_company(data)
        except local_setup.AlreadySetUp:
            return self._already()
        from apps.security.audit import log_event
        log_event('INITIAL_OWNER_CREATED', 'AUTH', f'Owner/Admin {owner.username} created by first-run setup',
                  request=request, user=owner, details={'username': owner.username}, severity='WARNING')
        response = Response({'username': owner.username, 'company': tenant.name}, status=status.HTTP_201_CREATED)
        response.idempotency_no_store = True
        return response

    @staticmethod
    def _already():
        return Response({'detail': 'This installation is already set up. Sign in with an existing account.',
                         'code': 'already_set_up'}, status=status.HTTP_409_CONFLICT)
