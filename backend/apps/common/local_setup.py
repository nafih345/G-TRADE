"""Windows Local edition: create the installation's first company and its Owner/Admin account.

One implementation for both ways in:
* the installer wizard -> gtrade-ctl create-org -> ``manage.py local_create_admin``;
* the app itself -> /api/local/setup/ (local_setup_views), for an installation whose wizard step was
  skipped (silent install). Only on the server computer and only while the database has no account.

The tenant #1 row is locked while "are there accounts yet?" is answered, so two setups started at the
same moment still produce one owner.
"""

from django.contrib.auth import get_user_model
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError
from django.db import transaction
from django.utils.text import slugify

# Placeholders seeded for tenant #1 by migration company 0003 (and tenant_onboarding.HEAD_OFFICE).
SEED_COMPANY_NAMES = {'', 'Main Company'}
SEED_BRANCH_NAMES = {'', 'Head Office'}


class AlreadySetUp(Exception):
    pass


def _text(data, key):
    return str(data.get(key) or '').strip()


def validate(data):
    """{field: message} for everything wrong with the setup input ({} = fine)."""
    from django.contrib.auth.validators import UnicodeUsernameValidator
    from django.core.validators import validate_email
    username, email = _text(data, 'admin_username'), _text(data, 'admin_email')
    first, _, last = _text(data, 'admin_full_name').partition(' ')
    errors = {}
    if not _text(data, 'company_name'):
        errors['company_name'] = 'Enter the company name.'
    if not username:
        errors['admin_username'] = 'Enter a user name for the administrator.'
    elif len(username) > 150:
        errors['admin_username'] = 'Use at most 150 characters.'
    else:
        try:
            UnicodeUsernameValidator()(username)
        except ValidationError as exc:
            errors['admin_username'] = ' '.join(exc.messages)
    if email:
        try:
            validate_email(email)
        except ValidationError:
            errors['admin_email'] = 'Enter a valid email address, or leave it empty.'
    candidate = get_user_model()(username=username, email=email or None, first_name=first, last_name=last)
    try:
        validate_password(str(data.get('admin_password') or ''), user=candidate)
    except ValidationError as exc:
        errors['admin_password'] = ' '.join(exc.messages)
    return errors


def has_accounts(*, ignore_super_admin=False):
    """Any account in this database? The Local Super Admin may be created before the company is set
    up from the installer, so that path does not count it."""
    from apps.common.tenancy import DEFAULT_TENANT_ID, unscoped
    with unscoped():
        users = get_user_model().objects.all()
        if ignore_super_admin:
            users = users.exclude(is_superuser=True, tenant_id=DEFAULT_TENANT_ID)
        return users.exists()


def _apply_customer_names(company_name, branch_name, email):
    """A new installation's store profile and default branch carry the names the customer typed,
    never the migration's "Main Company" / "Head Office" placeholders (they print on every bill).
    Only untouched seed values are replaced; a name someone already set is kept."""
    from apps.company.models import Branch, Company

    company = Company.objects.order_by('created_at').first()
    if company is not None and (company.name or '').strip() in SEED_COMPANY_NAMES:
        company.name = company_name[:150]
        fields = ['name', 'updated_at']
        if email and not company.email:
            company.email = email
            fields.append('email')
        company.save(update_fields=fields)
    if branch_name:
        default = Branch.objects.filter(is_default=True, is_active=True).order_by('created_at').first()
        if default is not None and (default.name or '').strip() in SEED_BRANCH_NAMES:
            default.name = branch_name[:100]
            default.save(update_fields=['name', 'updated_at'])


def create_first_company(data, *, ignore_super_admin=False):
    """(tenant, organization, owner). `data` must have passed validate(). Raises AlreadySetUp."""
    from apps.common.models import Tenant
    from apps.common.organizations import ensure_organization, grant_default_org_admins
    from apps.common.tenancy import DEFAULT_TENANT_ID, use_tenant
    from apps.common.tenant_onboarding import ensure_tenant_defaults

    company, email, branch = _text(data, 'company_name'), _text(data, 'admin_email'), _text(data, 'branch_name')
    first, _, last = _text(data, 'admin_full_name').partition(' ')
    with transaction.atomic():
        tenant = Tenant.objects.select_for_update().get(pk=DEFAULT_TENANT_ID)
        if has_accounts(ignore_super_admin=ignore_super_admin):
            raise AlreadySetUp('This database already has users; the initial administrator is created only '
                               'on a new installation.')
        tenant.name = company[:150]
        tenant.code = slugify(company)[:40] or 'company'
        tenant.contact_email = email
        tenant.max_users = max(tenant.max_users or 1, 1)
        tenant.save()
        org = ensure_organization(tenant)
        org.name = company[:150]
        org.save(update_fields=['name', 'updated_at'])
        with use_tenant(tenant.pk):
            # The owner of the installation: SUPER_ADMIN of tenant #1, never a Django superuser
            # (that is only the separate Local Super Admin). See client_access.is_owner.
            owner = get_user_model().objects.create_user(
                username=_text(data, 'admin_username'), email=email or None,
                password=str(data.get('admin_password') or ''), role='SUPER_ADMIN', tenant=tenant,
                first_name=first[:150], last_name=last.strip()[:150], phone=_text(data, 'admin_phone')[:20] or None)
            ensure_tenant_defaults(tenant, branch_name=branch or 'Main Branch', fresh=True)
            _apply_customer_names(company, branch, email)
        grant_default_org_admins(tenant, org)
    return tenant, org, owner
