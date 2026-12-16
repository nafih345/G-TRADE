"""Windows edition, UNCHANGED customer-side code: keys from the vendor cloud's new Windows Local
Subscriptions (apps/vendor_licensing/subscriptions.py) activate exactly like the earlier keys.

The payloads are made by the cloud's own builders (service.payload_for / payload_for_installation)
from in-memory subscription records: Custom duration (months + days), Free without expiry, trial,
customer edition, feature switches, installation limits, and an ADDITIONAL installation's key (the
same licence bound to a second PC). They are signed with the test key and pasted into Licence
Details → Activate. Then the licensed modules are enforced by the existing Windows module gate: a
module the subscription does not include is refused by the API (403 module_disabled).
Runs under config.settings_local."""

import datetime as dt
import unittest

from django.conf import settings

if 'apps.licensing' not in settings.INSTALLED_APPS or 'apps.vendor_licensing' not in settings.INSTALLED_APPS:
    raise unittest.SkipTest('Windows local edition with the vendor console code')

from django.utils import timezone  # noqa: E402

from apps.common import hot_cache  # noqa: E402
from apps.licensing import licfmt, state  # noqa: E402
from apps.licensing.tests import _DEV_KEY, INSTALL_ID, LicensingBase, fp_hashes  # noqa: E402
from apps.vendor_licensing import service as vendor  # noqa: E402
from apps.vendor_licensing import tokens  # noqa: E402
from apps.vendor_licensing.models import ClientLicense, LicensedClient, LicenseInstallation  # noqa: E402

OTHER_PC = '5b0c1f7e-9999-4222-8333-444455556666'
SALES_ONLY = ['sales', 'inventory', 'reports', 'settings']


def cloud_subscription(*, cycle='CUSTOM', duration=0, days=45, starts_on=None, modules=SALES_ONLY, tier='PROFESSIONAL',
                       features=None, trial=False, install_id=INSTALL_ID, limits=None):
    """An in-memory subscription as the vendor cloud stores it (nothing is saved)."""
    starts_on = starts_on or timezone.localdate()
    client = LicensedClient(client_code='CL-000777', name='Sunrise Opticals', edition=tokens.WINDOWS_LOCAL)
    return ClientLicense(
        lic_id='GOL-2026-C10UD001', client=client, revision=1, edition=tokens.WINDOWS_LOCAL,
        plan_snapshot={'code': 'win-custom', 'name': 'Windows Custom', 'tier': tier},
        billing_cycle=cycle, duration=duration, duration_days=days, starts_on=starts_on,
        expires_on=tokens.compute_expiry(cycle, duration, starts_on, days),
        limits=limits or {'clients': 0, 'companies': 1, 'branches': 2, 'branches_per_company': 2, 'users': 5,
                          'installations': 2, 'storage_gb': None},
        modules=list(modules), settings_features=None, features=features or {'wholesale_order_status': False},
        is_trial=trial, grace_days=0, status=tokens.ACTIVE, install_id=install_id, install_fp={})


def sign(payload):
    return licfmt.encode({**payload, 'key_id': 'gtl-dev-test'}, 'GTL1', _DEV_KEY.sign)


class CloudSubscriptionKeyTests(LicensingBase):
    def activate(self, key):
        self.api.force_authenticate(self.admin)
        r = self.api.post('/api/licensing/activate/', {'key': key}, format='json')
        hot_cache.clear()
        state.invalidate()
        return r

    def test_custom_duration_trial_key_with_features_activates(self):
        lic = cloud_subscription(days=45, trial=True, features={'wholesale_order_status': True, 'multi_branch': True})
        payload = vendor.payload_for(lic, timezone.now())
        self.assertEqual((payload['plan']['cycle'], payload['plan']['days'], payload['trial']), ('CUSTOM', 45, True))
        r = self.activate(sign(payload))
        self.assertEqual(r.status_code, 200, r.content)
        d = r.json()
        self.assertEqual((d['status'], d['lic_id'], d['client']['id']), ('VALID', 'GOL-2026-C10UD001', 'CL-000777'))
        self.assertIn(d['days_left'], (44, 45, 46))   # to the end of the expiry day (UTC-12)
        self.assertEqual(d['limits']['branches_per_company'], 2)
        self.assertEqual(sorted(d['modules']), sorted(SALES_ONLY))

    def test_free_plan_without_expiry_is_lifetime_and_six_month_custom_expires(self):
        r = self.activate(sign(vendor.payload_for(cloud_subscription(cycle='FREE', duration=0, days=0), timezone.now())))
        self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(r.json()['status'], 'VALID')
        self.assertIsNone(r.json()['valid_until'])
        today = timezone.localdate()
        r = self.activate(sign(vendor.payload_for(cloud_subscription(cycle='CUSTOM', duration=6, days=0,
                                                                     starts_on=today), timezone.now())))
        self.assertEqual(r.status_code, 200, r.content)
        self.assertTrue(r.json()['valid_until'].startswith(tokens.add_months(today, 6).isoformat()))
        # A subscription that has already ended is refused with the renewal message.
        start = today - dt.timedelta(days=200)
        r = self.activate(sign({**vendor.payload_for(cloud_subscription(cycle='CUSTOM', duration=6, days=0,
                                                                        starts_on=start), timezone.now()), 'rev': 9}))
        self.assertEqual(r.status_code, 400)
        self.assertIn('expired', r.json()['error'])

    def test_additional_installation_key_activates_on_its_own_pc_only(self):
        lic = cloud_subscription(install_id=OTHER_PC)      # primary installation is another PC
        here = LicenseInstallation(install_id=INSTALL_ID, install_fp=fp_hashes())
        r = self.activate(sign(vendor.payload_for_installation(lic, here, timezone.now())))
        self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(r.json()['status'], 'VALID')
        elsewhere = self.activate(sign(vendor.payload_for(lic, timezone.now())))
        self.assertEqual(elsewhere.status_code, 400, 'the primary PC\'s key is refused on this installation')

    def test_modules_not_in_the_subscription_are_refused_by_the_api(self):
        from rest_framework_simplejwt.tokens import RefreshToken
        from apps.common.module_access import subscribed_modules
        r = self.activate(sign(vendor.payload_for(cloud_subscription(modules=SALES_ONLY), timezone.now())))
        self.assertEqual(r.status_code, 200, r.content)
        self.assertNotIn('wholesale', subscribed_modules(self.tenant))
        tok = RefreshToken.for_user(self.admin).access_token
        tok['tenant_id'] = self.tenant.pk
        auth = {'HTTP_AUTHORIZATION': f'Bearer {tok}'}
        r = self.api.post('/api/sales/wholesale/dealers/', {'name': 'Dealer'}, format='json', **auth)
        self.assertEqual(r.status_code, 403, r.content)
        self.assertEqual(r.json().get('code'), 'module_disabled')
        # The same request is not refused by the module gate once the subscription includes Wholesale.
        r = self.activate(sign({**vendor.payload_for(cloud_subscription(modules=SALES_ONLY + ['wholesale']),
                                                     timezone.now()), 'rev': 2}))
        self.assertEqual(r.status_code, 200, r.content)
        self.assertIn('wholesale', subscribed_modules(self.tenant))
        r = self.api.post('/api/sales/wholesale/dealers/', {'name': 'Dealer'}, format='json', **auth)
        self.assertNotEqual((r.status_code, (r.json() if r.content else {}).get('code')), (403, 'module_disabled'))
