"""Windows local edition: create the customer's first company and its administrator.

Run by the installer through ``gtrade-ctl create-org``. Input is a JSON object on **stdin**
(never argv, so the password is not visible in process listings or logs)::

    {"company_name": "...", "branch_name": "...", "admin_username": "...", "admin_password": "...",
     "admin_full_name": "...", "admin_email": "...", "admin_phone": ""}

Rules (implemented in apps/common/local_setup.py, shared with the in-app first-run setup):
* Only in the local edition, and only on a database that has **no users yet**. An existing
  installation (upgrade, repair, reinstall over kept data) is never touched.
* The company is tenant #1 (seeded by migration common 0002) inside its single organization.
* The administrator is the company's SUPER_ADMIN and organization admin. It is never a Django
  superuser: the platform-owner role on an installation belongs only to the separate Local Super
  Admin (``local_superadmin`` / ``gtrade-ctl create-superadmin``). As the installation owner it can
  open Client Management (apps/common/client_access.py).
* The password must pass Django's validators (AUTH_PASSWORD_VALIDATORS).
"""

import json
import sys

from django.core.management.base import BaseCommand, CommandError

from apps.common import local_setup


class Command(BaseCommand):
    help = 'Create the first company and administrator of a new G-TRADE Windows installation (JSON on stdin).'

    def add_arguments(self, parser):
        parser.add_argument('--validate-only', action='store_true', help='check the input and password; change nothing')

    def handle(self, *args, **options):
        from apps.common.edition import is_local
        if not is_local():
            raise CommandError('local_create_admin is only available in the G-TRADE Windows edition.')
        try:
            data = json.loads(sys.stdin.read() or '{}')
        except json.JSONDecodeError:
            raise CommandError('expected a JSON object on stdin')
        errors = local_setup.validate(data)
        if errors:
            self.stdout.write(json.dumps({'ok': False, 'errors': errors}))
            raise CommandError('invalid input')
        if options['validate_only']:
            self.stdout.write(json.dumps({'ok': True, 'validated': True}))
            return
        try:
            # The Local Super Admin (local_superadmin) may be created before the company is set up; it
            # runs the installation and does not count as "existing company users".
            tenant, org, admin = local_setup.create_first_company(data, ignore_super_admin=True)
        except local_setup.AlreadySetUp as exc:
            raise CommandError(str(exc))
        self.stdout.write(json.dumps({'ok': True, 'company': tenant.name, 'tenant_id': tenant.pk,
                                      'organization_id': org.pk, 'admin_username': admin.username}))
