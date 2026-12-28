"""Who may use Client Management, and who may manage subscriptions, on each edition.

Cloud edition: unchanged. Only the platform Super Admin (permissions.is_platform_admin).

Windows Local edition. Client Management used to be open to the Local Super Admin alone: a Django
superuser that exists only after somebody runs ``gtrade-ctl create-superadmin`` in an elevated prompt
on the server PC. An installation set up with the installer wizard has an owner (role SUPER_ADMIN in
tenant #1) but no such account, so the menu was missing there. Now:

* OWNER          the Local Super Admin, or the installation owner: an active SUPER_ADMIN whose home
                 is tenant #1, working in tenant #1. Every operation. A client company's own
                 SUPER_ADMIN (another tenant) is never an owner.
* DELEGATED      another active user of tenant #1 to whom an owner gave operations one by one
                 (User.client_management; empty = no access, the default for everybody).
* anybody else   nothing: no menu, no route, 403 from every endpoint.

Subscriptions (plans, licence keys, activation, renewal, billing) are never delegated: they need an
owner AND the Main Owner PC, which is the server computer itself. ``is_main_pc`` reads the address
nginx saw (it overwrites X-Forwarded-For with $remote_addr and Waitress trusts only nginx), so another
PC on the network cannot claim to be the main PC, whatever headers it sends. The resulting licence
belongs to the installation (licensing.LicenseState, one row), so every connected PC shares it.
"""

import ipaddress

from rest_framework import exceptions, permissions

from . import edition, tenancy
from .permissions import is_platform_admin

VIEW, CLIENTS, USERS, DATA = 'view', 'clients', 'users', 'data'
# (key, label, description). `view` is implied by every other operation.
OPERATIONS = (
    (VIEW, 'View clients', 'Open Client Management and see clients, their status and history.'),
    (CLIENTS, 'Create and edit clients', 'Add clients, change details, modules and branches, activate or deactivate.'),
    (USERS, 'Manage client users', 'Add client users, change roles and reset their passwords.'),
    (DATA, 'Client data and backups', 'Look into client records, export them and manage client backups.'),
)
OPERATION_KEYS = tuple(o[0] for o in OPERATIONS)
PLATFORM_ONLY = 'platform'   # needs the Local Super Admin / platform admin itself

SUBSCRIPTION_FIELDS = ('subscription_plan', 'subscription_starts_on', 'subscription_expires_on')
# A client added where its subscription may not be set starts on this trial; the owner sets the plan later.
STARTER_TRIAL_DAYS = 14
MAIN_PC_MESSAGE = ('Subscriptions are managed only on the Main Owner PC (the computer where the G OPTICALS '
                   'server is installed). This PC shares the active subscription but cannot change it.')
OWNER_MESSAGE = 'Only the subscription owner can manage subscriptions.'


def normalize_operations(raw):
    """Stored form: known keys in catalog order, `view` added when anything is granted.
    Raises ValueError with a user-facing message."""
    if raw in (None, ''):
        return []
    if not isinstance(raw, (list, tuple)) or not all(isinstance(k, str) for k in raw):
        raise ValueError('Client Management permissions must be a list.')
    unknown = [k for k in raw if k not in OPERATION_KEYS]
    if unknown:
        raise ValueError(f'Unknown Client Management permission(s): {", ".join(unknown)}.')
    return [k for k in OPERATION_KEYS if k in raw or (k == VIEW and raw)]


def _working_at_home(user):
    """Signed in, in tenant #1 as their home, and the request acts in tenant #1 (not in another
    company or a client's workspace)."""
    if not (user and user.is_authenticated and user.is_active):
        return False
    if user.tenant_id != tenancy.DEFAULT_TENANT_ID or getattr(user, '_company_tenant_id', None) is not None:
        return False
    return tenancy.current_tenant_id() in (None, tenancy.DEFAULT_TENANT_ID)


def is_owner(user):
    if is_platform_admin(user):
        return True
    return edition.is_local() and _working_at_home(user) and user.role == 'SUPER_ADMIN'


def operations_for(user):
    """Client Management operations this user may perform now."""
    if is_owner(user):
        return list(OPERATION_KEYS)
    if not edition.is_local() or not _working_at_home(user):
        return []
    try:
        return normalize_operations(getattr(user, 'client_management', None))
    except ValueError:      # a hand-edited row grants nothing
        return []


def is_main_pc(request):
    """Does this request come from the server computer itself? Always True on the cloud edition,
    where the restriction does not exist."""
    if not edition.is_local():
        return True
    if request is None:
        return False
    try:
        return ipaddress.ip_address(request.META.get('REMOTE_ADDR', '')).is_loopback
    except ValueError:
        return False


def subscription_refusal(request):
    """None when this request may change subscriptions, else (code, message)."""
    if not is_owner(request.user):
        return 'not_subscription_owner', OWNER_MESSAGE
    if not is_main_pc(request):
        return 'main_pc_only', MAIN_PC_MESSAGE
    return None


def require_subscription_manager(request):
    refusal = subscription_refusal(request)
    if refusal:
        raise exceptions.PermissionDenied({'detail': refusal[1], 'code': refusal[0]})


def profile(user, request=None):
    """Sent with the signed-in user's profile; drives the menu, route guard and buttons."""
    owner = is_owner(user)
    main = is_main_pc(request)
    return {'operations': operations_for(user), 'owner': owner, 'main_pc': main,
            'manage_subscription': owner and main,
            # The platform owner itself: client workspaces and the vendor licence console.
            'open_workspace': is_platform_admin(user), 'licence_console': is_platform_admin(user)}


class ClientManagementPermission(permissions.BasePermission):
    """For TenantAdminViewSet: `client_operations` maps each action to the operation it needs.
    An action missing from the map is refused to everybody but the platform admin."""
    message = 'You do not have permission to use Client Management.'

    def has_permission(self, request, view):
        if is_platform_admin(request.user):
            return True
        needed = getattr(view, 'client_operations', {}).get(getattr(view, 'action', None), PLATFORM_ONLY)
        return needed != PLATFORM_ONLY and needed in operations_for(request.user)

    def has_object_permission(self, request, view, tenant):
        # The installation's own company holds the owner accounts: a delegated user could otherwise
        # reset the owner's password from here. Its users are managed in Administration -> Users.
        return is_owner(request.user) or tenant.pk != tenancy.DEFAULT_TENANT_ID


class SubscriptionPermission(permissions.BasePermission):
    """The vendor licence console (plans, customers, issuing keys): the platform owner / Local Super Admin
    only, as before. A customer's own administrator never reaches it. Changes need the Main Owner PC."""
    message = 'Only the Local Super Admin can use the licence console.'

    def has_permission(self, request, view):
        if not is_platform_admin(request.user):
            return False
        if request.method not in permissions.SAFE_METHODS:
            require_subscription_manager(request)
        return True


__all__ = ['OPERATIONS', 'OPERATION_KEYS', 'ClientManagementPermission', 'SubscriptionPermission', 'is_main_pc',
           'is_owner', 'normalize_operations', 'operations_for', 'profile',
           'require_subscription_manager', 'subscription_refusal']
