"""Windows Local edition: who reaches Client Management, who manages the subscription and from which
PC, first-run Owner/Admin setup, delegated users, and the shared installation licence.

"Another PC" = REMOTE_ADDR as nginx reports it for a LAN client; the main PC is loopback.
Run with windows/tests/run_local_django_tests.py apps.licensing.tests_client_access
"""

import json
import unittest

from django.conf import settings

if 'apps.licensing' not in settings.INSTALLED_APPS:
    raise unittest.SkipTest('local edition only')

from django.contrib.auth import get_user_model  # noqa: E402
from django.core.cache import cache  # noqa: E402
from django.test import TestCase, override_settings  # noqa: E402
from django.utils import timezone  # noqa: E402
from rest_framework.test import APIClient  # noqa: E402

from apps.common import client_access, tenancy  # noqa: E402
from apps.common.models import Tenant  # noqa: E402
from apps.licensing import owner as owner_licence, state  # noqa: E402
from apps.licensing.models import LicenseState  # noqa: E402
from apps.licensing.tests import LicensingBase, make_license  # noqa: E402
from apps.licensing.tests_local_client_management import CLIENT_PW, SA_PW, URL, run_superadmin  # noqa: E402

PW = 'x-Very-Long-Pass-1'
LAN = '192.168.1.55'
USERS = '/api/auth/users/'
VENDOR = '/api/superadmin/licensing/'
SETUP = '/api/local/setup/'


def login(username, password=PW, ip='127.0.0.1', reauth=True, expect=200):
    api = APIClient(REMOTE_ADDR=ip)
    res = api.post('/api/auth/login/', {'username': username, 'password': password}, format='json')
    assert res.status_code == expect, res.content
    if expect == 200:
        api.credentials(HTTP_AUTHORIZATION=f"Bearer {res.data['access']}")
        if reauth:
            api.post('/api/security/reauth/', {'password': password}, format='json')
        api.user_payload = res.data['user']
    return api


class Base(LicensingBase):
    def setUp(self):
        super().setUp()
        cache.clear()
        self.addCleanup(cache.clear)
        owner_licence.reset()
        from apps.common.organizations import ensure_organization
        ensure_organization(self.tenant)
        self.install(make_license(limits={'users': 9, 'companies': 1, 'branches_per_company': 3, 'branches_total': 9,
                                          'clients': 3}))
        self.owner = login('owner')
        self.cashier_id = str(self.cashier.pk)

    def onboard(self, api, name='Lakeview Optics', username='lakeadmin', **extra):
        return api.post(URL, {'tenant_name': name, 'admin_username': username, 'password': CLIENT_PW,
                              'branch_name': 'Main', 'max_users': 3, **extra}, format='json')

    def grant(self, *ops, expect=200):
        res = self.owner.patch(f'{USERS}{self.cashier_id}/', {'client_management': list(ops)}, format='json')
        self.assertEqual(res.status_code, expect, res.content)
        return res


class OwnerAndStaffAccessTests(Base):
    def test_installer_owner_has_client_management_without_a_local_super_admin(self):
        """The reported fault: a second installation without `create-superadmin` had no menu."""
        self.assertFalse(get_user_model().objects.filter(is_superuser=True).exists())
        cm = self.owner.user_payload['client_management']
        self.assertEqual(cm, {'operations': ['view', 'clients', 'users', 'data'], 'owner': True, 'main_pc': True,
                              'manage_subscription': True, 'open_workspace': False, 'licence_console': False})
        res = self.onboard(self.owner)
        self.assertEqual(res.status_code, 201, res.content)
        cid = res.data['id']
        for path in ('', 'summary/', 'catalog/', f'{cid}/', f'{cid}/audit/', f'{cid}/data/', f'{cid}/backups/'):
            self.assertEqual(self.owner.get(URL + path).status_code, 200, path)
        self.assertEqual(self.owner.post(f'{URL}{cid}/workspace/').status_code, 403)  # Local Super Admin only

    def test_owner_may_use_client_management_from_another_pc(self):
        api = login('owner', ip=LAN)
        cm = api.get('/api/auth/profile/').json()['client_management']
        self.assertEqual((cm['owner'], cm['main_pc'], cm['manage_subscription']), (True, False, False))
        self.assertEqual(api.get(URL).status_code, 200)
        self.assertEqual(self.onboard(api).status_code, 201)

    def test_staff_blocked_by_default(self):
        api = login('cashier')
        self.assertEqual(api.user_payload['client_management']['operations'], [])
        cid = self.onboard(self.owner).data['id']
        for path in ('', 'summary/', 'catalog/', f'{cid}/', f'{cid}/data/'):
            self.assertEqual(api.get(URL + path).status_code, 403, path)
        self.assertEqual(api.get(f'{VENDOR}catalog/').status_code, 403)
        self.assertEqual(APIClient().get(URL).status_code, 401)

    def test_only_the_assigned_operations(self):
        cid = self.onboard(self.owner).data['id']
        self.grant('view')
        api = login('cashier')
        self.assertEqual(api.user_payload['client_management']['operations'], ['view'])
        self.assertEqual(api.get(f'{URL}{cid}/').status_code, 200)
        self.assertEqual(api.patch(f'{URL}{cid}/', {'owner_name': 'X'}, format='json').status_code, 403)
        self.assertEqual(api.get(f'{URL}{cid}/data/').status_code, 403)
        new_user = {'username': 'lc', 'password': CLIENT_PW, 'role': 'CASHIER'}
        self.assertEqual(api.post(f'{URL}{cid}/users/', new_user, format='json').status_code, 403)

        self.grant('clients')          # `view` comes with it
        self.assertEqual(api.get(URL).status_code, 401)   # changed permissions end the open session
        api = login('cashier')
        self.assertEqual(api.user_payload['client_management']['operations'], ['view', 'clients'])
        self.assertEqual(api.patch(f'{URL}{cid}/', {'owner_name': 'X'}, format='json').status_code, 200)
        self.assertEqual(api.post(f'{URL}{cid}/users/', new_user, format='json').status_code, 403)

        self.grant()
        self.assertEqual(login('cashier').get(URL).status_code, 403)

    def test_delegated_user_cannot_reach_the_installations_own_company(self):
        self.grant('clients', 'users', 'data')
        api = login('cashier')
        self.assertNotIn(1, [t['id'] for t in api.get(URL).json()])
        self.assertIn(1, [t['id'] for t in self.owner.get(URL).json()])
        for method, path in (('get', '1/'), ('get', '1/data/'), ('patch', f'1/users/{self.admin.pk}/'),
                             ('post', f'1/users/{self.admin.pk}/reset-password/')):
            res = getattr(api, method)(URL + path, {'password': 'Hijack-Strong-26'}, format='json')
            self.assertEqual(res.status_code, 404, path)
        self.admin.refresh_from_db()
        self.assertTrue(self.admin.check_password(PW))

    def test_grants_are_not_transferable(self):
        User = get_user_model()
        User.objects.create_user('officeadmin', password=PW, role='ADMINISTRATOR', tenant=self.tenant)
        admin = login('officeadmin')
        self.assertEqual(admin.get(USERS).json()['catalog']['client_operations'], [])
        res = admin.patch(f'{USERS}{self.cashier_id}/', {'client_management': ['view']}, format='json')
        self.assertEqual(res.status_code, 400, res.content)
        # Nor may an administrator take over an account that holds them.
        self.grant('clients')
        self.assertEqual(admin.post(f'{USERS}{self.cashier_id}/reset-password/', {'password': 'Hijack-Strong-26'},
                                    format='json').status_code, 403)
        self.assertEqual(admin.patch(f'{USERS}{self.cashier_id}/', {'is_active': False}, format='json').status_code, 403)
        # A user cannot write it on their own profile; a bad key is refused.
        login('cashier').patch('/api/auth/profile/', {'client_management': ['data']}, format='json')
        self.cashier.refresh_from_db()
        self.assertEqual(self.cashier.client_management, ['view', 'clients'])
        self.grant('everything', expect=400)

    def test_client_company_owner_never_qualifies(self):
        cid = self.onboard(self.owner).data['id']
        client = login('lakeadmin', CLIENT_PW)
        self.assertEqual(client.user_payload['client_management']['operations'], [])
        self.assertEqual(client.get(URL).status_code, 403)
        uid = str(get_user_model().objects.create_user('lc2', password=PW, role='CASHIER', tenant_id=cid).pk)
        self.assertEqual(client.patch(f'{USERS}{uid}/', {'client_management': ['view']}, format='json').status_code, 400)
        # Even a value written straight into the database gives a client's user nothing.
        get_user_model().objects.filter(pk=uid).update(client_management=['view', 'data'])
        self.assertEqual(login('lc2').get(URL).status_code, 403)


class SubscriptionMainPcTests(Base):
    WRITES = (('activate/', {'key': 'x'}), ('import/', {'license': 'x'}), ('checkin/', {}), ('request/', {}),
              ('platform-owner/', {}))

    def test_subscription_changes_refused_on_other_pcs(self):
        run_superadmin({'username': 'localsa', 'password': SA_PW})
        for name, pw in (('owner', PW), ('localsa', SA_PW)):
            api = login(name, pw, ip=LAN)
            for path, body in self.WRITES:
                if name == 'owner' and path == 'platform-owner/':
                    continue
                res = api.post(f'/api/licensing/{path}', body, format='json')
                self.assertEqual((res.status_code, res.json().get('code')), (403, 'main_pc_only'), (name, path))
            # The vendor licence console: the Local Super Admin reads it anywhere, changes it on the
            # main PC only; the installation owner has no access to it at all.
            sa = name == 'localsa'
            for path in ('plans/', 'licences/', 'preview/', 'settings/', 'expiry/run/'):
                res = api.post(f'{VENDOR}{path}', {}, format='json')
                self.assertEqual(res.status_code, 403, (name, path))
                self.assertEqual(res.json().get('code') == 'main_pc_only', sa, (name, path))
            self.assertEqual(api.get(f'{VENDOR}catalog/').status_code, 200 if sa else 403)
        self.assertEqual(self.owner.get(f'{VENDOR}catalog/').status_code, 403)

    def test_forged_headers_do_not_make_a_pc_the_main_pc(self):
        api = login('owner', ip=LAN)
        for header in ('HTTP_X_FORWARDED_FOR', 'HTTP_X_REAL_IP', 'HTTP_FORWARDED', 'HTTP_CLIENT_IP'):
            res = api.post('/api/licensing/request/', {}, format='json', **{header: '127.0.0.1'})
            self.assertEqual(res.status_code, 403, header)
        res = api.post('/api/licensing/request/', {}, format='json', HTTP_HOST='localhost')
        self.assertEqual(res.status_code, 403)
        self.assertEqual(self.owner.post('/api/licensing/request/', {}, format='json').status_code, 200)

    def test_only_the_subscription_owner_even_on_the_main_pc(self):
        get_user_model().objects.create_user('officeadmin', password=PW, role='ADMINISTRATOR', tenant=self.tenant)
        self.grant('view', 'clients', 'users', 'data')
        for name in ('officeadmin', 'cashier'):
            api = login(name)
            res = api.post('/api/licensing/request/', {}, format='json')
            self.assertEqual((res.status_code, res.json()['code']), (403, 'not_subscription_owner'))
            self.assertEqual(api.get(f'{VENDOR}licences/').status_code, 403)
            self.assertFalse(api.get('/api/licensing/status/').json()['can_manage'])

    def test_client_subscription_fields_change_only_on_the_main_pc(self):
        lan = login('owner', ip=LAN)
        dated = {'subscription_plan': 'ANNUAL', 'subscription_expires_on': '2030-01-01'}
        self.assertEqual(self.onboard(lan, **dated).status_code, 403)
        self.assertFalse(Tenant.objects.filter(name='Lakeview Optics').exists())
        cid = self.onboard(lan).data['id']
        # Never the default Perpetual plan from here: a 14-day trial until the owner sets one.
        t = Tenant.objects.get(pk=cid)
        self.assertEqual((t.subscription_plan, (t.subscription_expires_on - t.subscription_starts_on).days), ('TRIAL', 13))
        res = lan.patch(f'{URL}{cid}/', dated, format='json')
        self.assertEqual((res.status_code, res.json()['code']), (403, 'main_pc_only'))
        self.assertEqual(lan.patch(f'{URL}{cid}/', {'owner_name': 'Ravi'}, format='json').status_code, 200)
        self.assertEqual(self.owner.patch(f'{URL}{cid}/', dated, format='json').status_code, 200)

    def test_one_licence_shared_and_renewed_for_every_pc(self):
        """Activate / renew on the main PC; the other PC sees the same licence at once, no second record."""
        lan_owner, lan_staff = login('owner', ip=LAN), login('cashier', ip='192.168.1.56')
        status = lambda api: api.get('/api/licensing/status/').json()  # noqa: E731
        first = status(self.owner)
        for api in (lan_owner, lan_staff):
            s = status(api)
            self.assertEqual((s['status'], s['lic_id'], s['install_id'], s['valid_until'], s['limits']),
                             ('VALID', first['lic_id'], first['install_id'], first['valid_until'], first['limits']))
            self.assertFalse(s['can_manage'])
        self.assertEqual(status(lan_owner)['manage_blocked']['code'], 'main_pc_only')
        renewed = make_license(days=730, limits={'users': 20, 'companies': 1},
                               issued_at=timezone.now() + timezone.timedelta(seconds=5))
        self.assertEqual(lan_owner.post('/api/licensing/import/', {'license': renewed}, format='json').status_code, 403)
        self.assertEqual(status(lan_staff)['valid_until'], first['valid_until'])
        res = self.owner.post('/api/licensing/import/', {'license': renewed}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        for api in (lan_owner, lan_staff):
            s = status(api)
            self.assertNotEqual(s['valid_until'], first['valid_until'])
            self.assertEqual((s['limits']['users'], s['install_id']), (20, first['install_id']))
        self.assertEqual(LicenseState.objects.count(), 1)

    def test_expired_licence_is_read_only_on_every_pc(self):
        self.install(make_license(days=-60, grace=5, issued_at=timezone.now() + timezone.timedelta(seconds=5)))
        self.assertTrue(state.current(force=True).read_only)
        for ip in ('127.0.0.1', LAN):
            api = login('owner', ip=ip)               # signing in still works
            self.assertEqual(self.onboard(api).status_code, 402, ip)
            self.assertEqual(api.get(URL).status_code, 200, ip)

    def test_named_user_limit_applies_whichever_pc_is_used(self):
        self.install(make_license(limits={'users': 3, 'companies': 1}, issued_at=timezone.now() + timezone.timedelta(seconds=5)))
        lan = login('owner', ip=LAN)
        body = {'username': 'third', 'password': 'Third-Strong-Pass-26', 'role': 'CASHIER'}
        self.assertEqual(lan.post(USERS, body, format='json').status_code, 201)
        res = lan.post(USERS, {**body, 'username': 'fourth'}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('licence allows 3', json.dumps(res.json()))


class SessionTests(Base):
    def test_two_pcs_two_users_two_sessions(self):
        lan = login('cashier', ip=LAN)
        self.assertEqual(self.owner.get('/api/auth/profile/').json()['username'], 'owner')
        me = lan.get('/api/auth/profile/').json()
        self.assertEqual((me['username'], me['role']), ('cashier', 'CASHIER'))
        rows = self.owner.get(f'{USERS}{self.cashier_id}/sessions/').json()['sessions']
        self.assertEqual((len(rows), rows[0]['ip_address'], rows[0]['ended_at']), (1, LAN, None))
        self.assertEqual(lan.post('/api/auth/logout/').status_code, 200)
        self.assertEqual(lan.get('/api/auth/profile/').status_code, 401)
        self.assertEqual(self.owner.get('/api/auth/profile/').status_code, 200)   # the other PC is unaffected
        self.assertTrue(self.owner.get(f'{USERS}{self.cashier_id}/sessions/').json()['sessions'][0]['ended_at'])
        self.assertEqual(login('cashier').get(f'{USERS}{self.admin.pk}/sessions/').status_code, 403)

    def test_deactivated_user_is_signed_out_and_kept_out(self):
        api = login('cashier', ip=LAN)
        self.assertEqual(self.owner.patch(f'{USERS}{self.cashier_id}/', {'is_active': False}, format='json').status_code, 200)
        self.assertEqual(api.get('/api/auth/profile/').status_code, 401)
        login('cashier', expect=401)


@override_settings(GTRADE_LICENSE_SIGNING_KEY_FILE='')
class InitialSetupTests(TestCase):
    BODY = {'company_name': 'Sunrise Opticals', 'branch_name': 'MG Road', 'admin_full_name': 'Asha Rao',
            'admin_username': 'asha', 'admin_password': 'Sunrise-Strong-Pass-26', 'confirm_password': 'Sunrise-Strong-Pass-26'}

    def setUp(self):
        cache.clear()
        state.invalidate()
        self.addCleanup(cache.clear)
        self.main, self.lan = APIClient(), APIClient(REMOTE_ADDR=LAN)

    def test_first_owner_is_created_once_on_the_main_pc(self):
        self.assertEqual(self.main.get(SETUP).json(), {'needed': True, 'main_pc': True})
        self.assertEqual(self.lan.get(SETUP).json(), {'needed': True, 'main_pc': False})
        res = self.lan.post(SETUP, self.BODY, format='json')
        self.assertEqual((res.status_code, res.json()['code']), (403, 'main_pc_only'))
        res = self.main.post(SETUP, self.BODY, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        self.assertNotIn(self.BODY['admin_password'], res.content.decode())
        user = get_user_model().objects.get()
        self.assertEqual((user.role, user.is_superuser, user.tenant_id), ('SUPER_ADMIN', False, tenancy.DEFAULT_TENANT_ID))
        self.assertTrue(user.check_password(self.BODY['admin_password']))
        self.assertNotIn(self.BODY['admin_password'], user.password)
        # Once only, on either PC.
        self.assertFalse(self.lan.get(SETUP).json()['needed'])
        res = self.main.post(SETUP, {**self.BODY, 'admin_username': 'second'}, format='json')
        self.assertEqual((res.status_code, get_user_model().objects.count()), (409, 1))
        # The new owner signs in, also from the second PC, and has Client Management.
        api = login('asha', self.BODY['admin_password'], ip=LAN)
        self.assertTrue(client_access.is_owner(user))
        self.assertEqual(api.get(URL).status_code, 200)

    def test_invalid_input_creates_nothing(self):
        res = self.main.post(SETUP, {**self.BODY, 'confirm_password': 'other', 'admin_username': '', 'admin_full_name': '',
                                     'admin_password': '123'}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertEqual(set(res.json()['errors']), {'confirm_password', 'admin_username', 'admin_full_name', 'admin_password'})
        self.assertFalse(get_user_model().objects.exists())

    def test_an_existing_account_of_any_kind_closes_setup(self):
        run_superadmin({'username': 'localsa', 'password': SA_PW})
        self.assertFalse(self.main.get(SETUP).json()['needed'])
        self.assertEqual(self.main.post(SETUP, self.BODY, format='json').status_code, 409)
