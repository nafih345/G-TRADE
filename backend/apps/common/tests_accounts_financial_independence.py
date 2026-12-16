"""Accounts (basic) and Financial (enterprise) are independent client modules (2026-12-12 ticket).

Accounts ON + Financial OFF must open every Accounts screen's API, sidebar entry and route; the
Financial-only endpoints stay refused; the reverse holds for Financial ON + Accounts OFF; both OFF
refuses both. The workflow runs through the real Client Management API and a real sign-in, on the
cloud settings (SuperAdminFixture) and, under config.settings_local, as the Windows Local Super
Admin with a signed licence (LocalAccountsIndependenceTests).
"""
from types import SimpleNamespace
from unittest import mock

from django.conf import settings
from django.test import SimpleTestCase
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from apps.common import hot_cache
from apps.common.models import Tenant
from apps.common.tests_superadmin import URL, SuperAdminFixture

CLIENT_PW = 'Ledger-Owner-Strong-26'
OPS = ['optical', 'sales', 'inventory', 'purchase']

# Every endpoint the Accounts screens (pages/AccountsVouchers, AccountsCOA, AccountsProfitLoss and
# the components they load) read. A report may answer 400 for missing dates; it must never be 403.
ACCOUNTS_READS = (
    '/api/financial/accounts/', '/api/financial/journals/', '/api/financial/cheques/',
    '/api/financial/reports/vouchers/', '/api/financial/reports/expenses/',
    '/api/financial/reports/customer-outstanding/', '/api/financial/reports/supplier-outstanding/',
    '/api/financial/reports/accounts-activity/', '/api/financial/reports/transactions/',
    '/api/financial/reports/transactions/options/', '/api/financial/reports/profit-loss-statement/',
    '/api/financial/reports/general-ledger/', '/api/financial/statements/options/',
    '/api/financial/settlements/parties/', '/api/financial/settlements/statement/',
    '/api/financial/bank-accounts/', '/api/financial/banks/',
    '/api/purchase/suppliers/', '/api/sales/customers/', '/api/sales/wholesale/dealers/',
)
# Endpoints only the Financial (enterprise) screens use.
FINANCIAL_ONLY_READS = (
    '/api/financial/groups/', '/api/financial/reports/trial-balance/', '/api/financial/reports/balance-sheet/',
    '/api/financial/reports/daybook/', '/api/financial/reports/cashbook/', '/api/financial/integration/status/',
)
# Endpoints only the Accounts (basic) screens use.
ACCOUNTS_ONLY_READS = (
    '/api/financial/reports/vouchers/', '/api/financial/reports/expenses/', '/api/financial/reports/transactions/',
    '/api/financial/reports/profit-loss-statement/',
)
SHARED_BOOKS = ('/api/financial/accounts/', '/api/financial/journals/')


class AccountsIndependenceScenarios:
    """Shared scenarios; subclasses provide self.console (platform / Local Super Admin client),
    _login(username, password) and _create_body(username, modules)."""

    def _create(self, username, modules):
        res = self.console.post(URL, self._create_body(username, modules), format='json')
        self.assertEqual(res.status_code, 201, res.content)
        tenant = Tenant.objects.get(pk=res.data['id'])
        self.assertEqual(sorted(tenant.modules), sorted(modules))  # saved exactly as chosen
        return tenant

    def _status(self, client, path, method='get'):
        return getattr(client, method)(path, {}, format='json') if method != 'get' else client.get(path)

    def assert_accounts_open(self, client, user):
        access = user['module_access']
        self.assertEqual(access['accounts'], 'full')
        for path in ACCOUNTS_READS:
            res = client.get(path)
            self.assertNotEqual(res.status_code, 403, f'{path}: {getattr(res, "data", "")}')
            self.assertLess(res.status_code, 500, path)
        # Writes the Accounts voucher / expense screens make: never refused by the module gate.
        for path in ('/api/financial/journals/', '/api/financial/accounts/expense-category/'):
            res = client.post(path, {}, format='json')
            self.assertNotEqual(res.status_code, 403, f'{path}: {getattr(res, "data", "")}')

    def assert_financial_closed(self, client, user):
        self.assertEqual(user['module_access']['financial'], 'none')
        for path in FINANCIAL_ONLY_READS:
            res = client.get(path)
            self.assertEqual(res.status_code, 403, path)
            self.assertEqual(res.data['code'], 'module_disabled', path)
        res = client.post('/api/financial/groups/', {'name': 'X'}, format='json')
        self.assertEqual(res.status_code, 403)

    def assert_financial_open(self, client, user):
        self.assertEqual(user['module_access']['financial'], 'full')
        for path in FINANCIAL_ONLY_READS + SHARED_BOOKS:
            self.assertNotEqual(client.get(path).status_code, 403, path)

    def assert_accounts_closed(self, client, user):
        self.assertEqual(user['module_access']['accounts'], 'none')
        for path in ACCOUNTS_ONLY_READS:
            res = client.get(path)
            self.assertEqual(res.status_code, 403, path)
            self.assertEqual(res.data['code'], 'module_disabled', path)

    def _profile(self, client):
        res = client.get('/api/auth/profile/')
        self.assertEqual(res.status_code, 200, res.content)
        return res.data

    # TEST 1
    def test_accounts_on_financial_off(self):
        self._create('acconly', OPS + ['accounts'])
        client = self._login('acconly', CLIENT_PW)
        self.assert_accounts_open(client, client.login_payload['user'])
        self.assert_financial_closed(client, self._profile(client))

    def test_accounts_alone_without_admin_reports_settings(self):
        # Live client "Opticals" (tenant 3) has exactly this set: no admin / reports / settings.
        self._create('accbare', ['accounts'])
        client = self._login('accbare', CLIENT_PW)
        self.assert_accounts_open(client, self._profile(client))
        self.assert_financial_closed(client, self._profile(client))

    # TEST 2
    def test_financial_on_accounts_off(self):
        self._create('finonly', OPS + ['financial'])
        client = self._login('finonly', CLIENT_PW)
        user = self._profile(client)
        self.assert_financial_open(client, user)
        self.assert_accounts_closed(client, user)

    # TEST 3 — a client gets one accounting tier; the platform / installation account has both.
    def test_both_on(self):
        res = self.console.post(URL, self._create_body('bothtiers', OPS + ['accounts', 'financial']), format='json')
        self.assertEqual(res.status_code, 400, res.content)
        self.assertFalse(get_user_model().objects.filter(username='bothtiers').exists())
        owner = self._profile(self.console)
        self.assertEqual((owner['module_access']['accounts'], owner['module_access']['financial']), ('full', 'full'))

    # TEST 4
    def test_both_off(self):
        self._create('notiers', OPS)
        client = self._login('notiers', CLIENT_PW)
        user = self._profile(client)
        self.assertEqual((user['module_access']['accounts'], user['module_access']['financial']), ('none', 'none'))
        for path in SHARED_BOOKS + FINANCIAL_ONLY_READS + ACCOUNTS_ONLY_READS:
            res = client.get(path)
            self.assertEqual(res.status_code, 403, path)
        self.assertEqual(client.post('/api/financial/journals/', {}, format='json').status_code, 403)

    # TEST 5 — edit an existing client, sign out, sign in again.
    def test_edit_tier_then_relogin(self):
        tenant = self._create('switcher', OPS + ['financial'])
        res = self.console.patch(f'{URL}{tenant.pk}/', {'package': 'CUSTOM', 'modules': OPS + ['accounts']},
                                 format='json')
        self.assertEqual(res.status_code, 200, res.content)
        tenant.refresh_from_db()
        self.assertIn('accounts', tenant.modules)
        self.assertNotIn('financial', tenant.modules)
        client = self._login('switcher', CLIENT_PW)
        client.post('/api/auth/logout/', {}, format='json')
        hot_cache.clear()  # an application restart starts with an empty cache
        client = self._login('switcher', CLIENT_PW)
        user = self._profile(client)
        self.assert_accounts_open(client, user)
        self.assert_financial_closed(client, user)
        # And back: Accounts off, nothing else touched.
        res = self.console.patch(f'{URL}{tenant.pk}/', {'package': 'CUSTOM', 'modules': OPS}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        tenant.refresh_from_db()
        self.assertEqual(sorted(tenant.modules), sorted(OPS))
        hot_cache.clear()
        client = self._login('switcher', CLIENT_PW)
        self.assertEqual(self._profile(client)['module_access']['accounts'], 'none')

    # TEST 6 — direct API calls can't reach a switched-off tier, by any role.
    def test_direct_api_cannot_bypass(self):
        tenant = self._create('nobypass', OPS + ['accounts'])
        client = self._login('nobypass', CLIENT_PW)
        for path in FINANCIAL_ONLY_READS:
            self.assertEqual(client.get(path).status_code, 403, path)
        for path in ('/api/financial/groups/', '/api/financial/integration/mappings/',
                     '/api/financial/integration/backfill/'):
            self.assertEqual(client.post(path, {}, format='json').status_code, 403, path)
        # A forged X-Tenant / company header doesn't change the tenant.
        res = client.get('/api/financial/reports/trial-balance/', HTTP_X_TENANT_ID='1')
        self.assertEqual(res.status_code, 403)
        # A role with no Accounts access is refused even with the module on.
        add = self.console.post(f'{URL}{tenant.pk}/users/', {'username': 'nobypasscash', 'password': CLIENT_PW,
                                                            'role': 'CASHIER', 'access_all_branches': True},
                                format='json')
        self.assertEqual(add.status_code, 201, add.content)
        cashier = self._login('nobypasscash', CLIENT_PW)
        self.assertEqual(cashier.get('/api/financial/journals/').status_code, 403)

    # TEST 8 — existing clients keep what they had.
    def test_existing_clients_untouched(self):
        fin = self._create('keepfin', OPS + ['financial'])
        acc = self._create('keepacc', OPS + ['accounts'])
        before = {t.pk: list(t.modules) for t in Tenant.objects.all()}
        self._create('newcomer', OPS + ['accounts'])
        for t in Tenant.objects.filter(pk__in=before):
            self.assertEqual(list(t.modules), before[t.pk], t.name)
        self.assertNotIn('accounts', Tenant.objects.get(pk=fin.pk).modules)
        self.assertNotIn('financial', Tenant.objects.get(pk=acc.pk).modules)


class AccountsIndependenceTests(AccountsIndependenceScenarios, SuperAdminFixture):
    """Cloud edition (config.settings)."""

    def setUp(self):
        if 'apps.licensing' in settings.INSTALLED_APPS:
            self.skipTest('cloud console flow; the local edition runs LocalAccountsIndependenceTests')
        super().setUp()
        hot_cache.clear()
        self.addCleanup(hot_cache.clear)
        self.console = self.api

    def _create_body(self, username, modules):
        return {'tenant_name': f'{username} opticals', 'admin_username': username, 'password': CLIENT_PW,
                'admin_email': f'{username}@example.com', 'contact_phone': '+971500000000', 'branch_name': 'Main',
                'package': 'CUSTOM', 'modules': list(modules), 'max_users': 5}


if 'apps.licensing' in settings.INSTALLED_APPS:  # Windows Local edition (config.settings_local)
    from apps.licensing.tests import LicensingBase, make_license
    from apps.licensing.tests_local_client_management import SA_PW, _NoNetwork, run_superadmin

    class LocalAccountsIndependenceTests(AccountsIndependenceScenarios, LicensingBase):
        """TEST 7: the same workflow as the Windows Local Super Admin, offline, with a signed
        installation licence (modules unrestricted, like the owner PC) and with one that names its
        modules (a customer PC licensed for the Accounts tier)."""
        licence_modules = None

        def setUp(self):
            super().setUp()
            from django.core.cache import cache
            cache.clear()
            self.addCleanup(cache.clear)
            hot_cache.clear()
            self.addCleanup(hot_cache.clear)
            res = self.install(make_license(limits={'users': 50, 'companies': 10, 'branches_total': 20,
                                                    'branches_per_company': 5, 'clients': 20},
                                            modules=self.licence_modules))
            self.assertTrue(res, res)
            from apps.licensing import state
            state.invalidate()
            from apps.common.organizations import ensure_organization
            ensure_organization(self.tenant)
            run_superadmin({'username': 'localsa', 'password': SA_PW})
            self.net = _NoNetwork().__enter__()
            self.addCleanup(self.net.__exit__, None, None, None)
            self.console = self._login('localsa', SA_PW, portal='platform')

        def _login(self, username, password, portal=None):
            client = APIClient()
            body = {'username': username, 'password': password}
            if portal:
                body['portal'] = portal
            res = client.post('/api/auth/login/', body, format='json')
            self.assertEqual(res.status_code, 200, res.content)
            client.credentials(HTTP_AUTHORIZATION=f"Bearer {res.data['access']}")
            client.post('/api/security/reauth/', {'password': password}, format='json')
            client.login_payload = res.data
            return client

        def _create_body(self, username, modules):
            return {'tenant_name': f'{username} opticals', 'admin_username': username, 'password': CLIENT_PW,
                    'branch_name': 'Main', 'package': 'CUSTOM', 'modules': list(modules), 'max_users': 3}

    class LocalAccountsTierLicenceTests(LocalAccountsIndependenceTests):
        """A customer installation licensed for the Accounts tier (no Financial)."""
        licence_modules = OPS + ['accounts', 'admin', 'reports', 'settings']

        def test_financial_on_accounts_off(self):
            # The licence has no Financial: a client switched to Financial gets neither tier.
            self._create('finonly', OPS + ['financial'])
            client = self._login('finonly', CLIENT_PW)
            user = self._profile(client)
            self.assertEqual((user['module_access']['accounts'], user['module_access']['financial']),
                             ('none', 'none'))

        def test_both_on(self):
            owner = self._profile(self.console)
            self.assertEqual((owner['module_access']['accounts'], owner['module_access']['financial']),
                             ('full', 'none'))


class LicenceModuleFilterTierTests(SimpleTestCase):
    """2026-12-16: the standard Windows Local plans are signed with FULL_SUITE (financial, no accounts).
    The licence filter used to strip Accounts from a client set to the Accounts tier, so the client had
    no Accounts menu even though Client Management enabled it. Financial now entitles Accounts (lower
    tier); an Accounts licence still never unlocks Financial."""

    def _filter(self, licence_modules, company_modules):
        from apps.licensing import enforcement
        v = SimpleNamespace(modules=licence_modules)
        with mock.patch.object(enforcement.state, 'current', return_value=v):
            return enforcement.filter_modules(company_modules)

    def test_full_suite_licence_keeps_accounts_tier(self):
        from apps.common import module_access
        full = list(module_access.PACKAGE_MODULES[module_access.FULL_SUITE])
        self.assertIn('financial', full)
        self.assertNotIn('accounts', full)
        self.assertEqual(self._filter(full, ['optical', 'sales', 'accounts']), ['optical', 'sales', 'accounts'])

    def test_accounts_licence_never_unlocks_financial(self):
        self.assertEqual(self._filter(['optical', 'accounts'], ['optical', 'financial']), ['optical'])

    def test_company_selection_still_wins(self):
        # The filter only narrows: a client without Accounts selected does not get it from the licence.
        self.assertEqual(self._filter(['optical', 'financial'], ['optical']), ['optical'])
        self.assertEqual(self._filter(None, ['optical', 'accounts']), ['optical', 'accounts'])

    def test_licence_without_either_tier_strips_both(self):
        self.assertEqual(self._filter(['optical'], ['optical', 'accounts', 'financial']), ['optical'])
