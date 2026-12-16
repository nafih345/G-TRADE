"""Who may delete, void or reverse what.

Five permissions, each a role default that an admin may override per user (DeletePermission):

  delete_draft      remove a draft (never posted, holds nothing)
  delete_unposted   remove / cancel an unposted document (order, quotation, reservation, master)
  void_posted       void / cancel a posted document (bill, purchase entry, return) through its
                    correcting entries; also clear an already-voided document from the lists
  reverse_posted    reverse a posted voucher or stock adjustment with a counter entry
  approve_deletion  run another user's pending deletion request

The document's state picks the permission (service.required_permission); the action itself is
always the policy's — a permission never turns a void into a hard delete.
"""
from apps.common.permissions import is_platform_admin

PERMISSIONS = (
    ('delete_draft', 'Delete Draft'),
    ('delete_unposted', 'Delete Unposted'),
    ('void_posted', 'Void Posted'),
    ('reverse_posted', 'Reverse Posted'),
    ('approve_deletion', 'Approve Deletion'),
)
PERMISSION_KEYS = tuple(k for k, _ in PERMISSIONS)

_ALL = dict.fromkeys(PERMISSION_KEYS, True)
_FRONT_DESK = {'delete_draft': True, 'delete_unposted': True, 'void_posted': False,
               'reverse_posted': False, 'approve_deletion': False}

ROLE_DEFAULTS = {
    'SUPER_ADMIN': _ALL,
    'ADMINISTRATOR': _ALL,
    'BRANCH_ADMIN': _ALL,
    'MANAGER': _ALL,
    'ACCOUNTANT': {**_ALL, 'approve_deletion': False},
    'INVENTORY_MANAGER': _FRONT_DESK,
    'PURCHASE_EXECUTIVE': _FRONT_DESK,
    'SALES_EXECUTIVE': _FRONT_DESK,
    'CASHIER': _FRONT_DESK,
    'OPTOMETRIST': _FRONT_DESK,
    'DOCTOR': _FRONT_DESK,
}
_NONE = dict.fromkeys(PERMISSION_KEYS, False)


def user_role(user):
    return 'SUPER_ADMIN' if getattr(user, 'is_superuser', False) else (getattr(user, 'role', '') or '')


def role_defaults(role):
    return dict(ROLE_DEFAULTS.get(role, _NONE))


def _override(user):
    from .models import DeletePermission
    pk = getattr(user, 'pk', None)
    if pk is None:
        return None
    return DeletePermission.objects.filter(user_id=pk).first()


def effective_permissions(user):
    """{permission: bool} for a signed-in user (all False when signed out)."""
    if user is None or not getattr(user, 'is_authenticated', False):
        return dict(_NONE)
    if is_platform_admin(user):
        return dict(_ALL)
    perms = role_defaults(user_role(user))
    row = _override(user)
    if row is not None:
        for key in PERMISSION_KEYS:
            value = getattr(row, key)
            if value is not None:
                perms[key] = bool(value)
    # The business owner always keeps every power (they are the final approver).
    if user_role(user) == 'SUPER_ADMIN':
        return dict(_ALL)
    return perms


def has_permission(user, key):
    return bool(effective_permissions(user).get(key))
