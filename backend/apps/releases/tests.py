"""Central release service: signed manifests, publish / pause, latest-release selection,
installation reports and the Super Admin dashboard."""

import base64
import copy
import json
import uuid
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.test import SimpleTestCase, TestCase, override_settings
from rest_framework.test import APIClient

from apps.common import tenancy
from apps.common.models import Tenant
from apps.releases import manifest as mf
from apps.releases import service
from apps.releases.models import Installation, Release, UpdateEvent

PASSWORD = 'Rel-Ease-Pass-2026!'
_KEY = Ed25519PrivateKey.generate()
_OTHER = Ed25519PrivateKey.generate()


def _pub(k):
    return base64.b64encode(k.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)).decode('ascii')


KEYS = {'gtr-test-1': _pub(_KEY)}
TOKEN = 'a' * 40


def payload(version='1.0.1', channel='stable', **over):
    p = {
        'product': 'G OPTICALS', 'edition': 'WINDOWS_LOCAL', 'channel': channel, 'version': version,
        'build_id': f'{version}-20261211T000000Z-abcd1234', 'release_id': str(uuid.uuid4()),
        'released_at': '2026-12-11T00:00:00Z', 'title': 'Print engine improvements', 'notes': 'Fixes printing.',
        'min_supported_version': '1.0.0',
        'db': {'requires_migrations': False, 'migration_count': 196, 'migrations_hash': 'f' * 64, 'irreversible': []},
        'package': {'url': f'https://downloads.example.invalid/G-OPTICALS-Setup-{version}.exe', 'sha256': 'ab' * 32,
                    'size': 206_000_000, 'filename': f'G-OPTICALS-Setup-{version}.exe'},
        'rollback': {'app_rollback': True, 'db_restore_from_backup': True}, 'key_id': 'gtr-test-1',
    }
    p.update(over)
    return p


def sign(p, key=_KEY):
    return mf.encode(p, key.sign)


class ManifestFormatTests(SimpleTestCase):
    def test_round_trip(self):
        p = payload()
        self.assertEqual(mf.verify(sign(p), KEYS)['version'], '1.0.1')

    def test_tampered_payload_refused(self):
        blob = sign(payload())
        prefix, body, sig = blob.split('.')
        evil = json.loads(mf.b64u_decode(body))
        evil['package']['url'] = 'https://evil.example.invalid/x.exe'
        forged = f'{prefix}.{mf.b64u_encode(mf.canonical(evil))}.{sig}'
        with self.assertRaisesRegex(mf.ManifestError, 'signature is not valid'):
            mf.verify(forged, KEYS)

    def test_wrong_key_and_unknown_key_refused(self):
        with self.assertRaisesRegex(mf.ManifestError, 'signature is not valid'):
            mf.verify(sign(payload(), _OTHER), KEYS)
        with self.assertRaisesRegex(mf.ManifestError, 'unknown key'):
            mf.verify(sign(payload(key_id='gtr-nobody')), KEYS)
        with self.assertRaisesRegex(mf.ManifestError, 'unknown key'):
            mf.verify(sign(payload()), {})

    def test_licence_key_cannot_pose_as_release(self):
        with self.assertRaisesRegex(mf.ManifestError, 'not a G OPTICALS release manifest'):
            mf.verify('GTL1.e30.AAAA', KEYS)

    def test_signing_refuses_bad_payloads(self):
        for bad in (payload(package={'url': 'http://x.invalid/a.exe', 'sha256': 'ab' * 32, 'size': 1}),
                    payload(package={'url': 'https://x.invalid/a.exe', 'sha256': 'XYZ', 'size': 1}),
                    payload(min_supported_version='2.0.0'),
                    payload(build_id='0.9.0-x'), payload(channel='nightly'), payload(version='1.0')):
            with self.assertRaises(mf.ManifestError):
                sign(bad)

    def test_compatibility(self):
        p = payload(version='1.2.0', min_supported_version='1.1.0')
        self.assertTrue(mf.compatibility(p, '1.1.5')['update_available'])
        old = mf.compatibility(p, '1.0.9')
        self.assertFalse(old['update_available'])
        self.assertIn('intermediate release', old['reasons'][0])
        self.assertFalse(mf.compatibility(p, '1.2.0')['update_available'])
        self.assertFalse(mf.compatibility(payload(version='1.3.0', channel='beta'), '1.2.0', 'stable')['update_available'])
        self.assertTrue(mf.compatibility(payload(version='1.3.0', channel='beta'), '1.2.0', 'beta')['update_available'])

    def test_desktop_and_server_trust_the_same_keys(self):
        root = Path(__file__).resolve().parents[3]
        desk = root / 'windows' / 'desktop' / 'lib' / 'release-keys.json'
        if desk.exists():
            self.assertEqual(json.loads(desk.read_text(encoding='utf-8'))['keys'], mf.trusted_keys())


@override_settings(RELEASE_TRUSTED_KEYS=KEYS)
class ReleaseServiceTests(TestCase):
    def setUp(self):
        cache.clear()
        self.addCleanup(cache.clear)
        User = get_user_model()
        self.t1 = Tenant.objects.get(pk=tenancy.DEFAULT_TENANT_ID)
        User.objects.create_superuser('platform', password=PASSWORD, tenant=self.t1)
        self.shop = Tenant.objects.create(name='Shop', code='shop')
        User.objects.create_user('shopowner', password=PASSWORD, role='SUPER_ADMIN', tenant=self.shop)
        self.api = self.login('platform')

    def login(self, username):
        c = APIClient()
        res = c.post('/api/auth/login/', {'username': username, 'password': PASSWORD}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        c.credentials(HTTP_AUTHORIZATION=f"Bearer {res.data['access']}")
        c.post('/api/security/reauth/', {'password': PASSWORD}, format='json')
        return c

    def publish(self, p):
        return self.api.post('/api/superadmin/releases/releases/', {'signed_manifest': sign(p)}, format='json')

    def test_publish_verifies_and_serves_the_manifest_unchanged(self):
        p = payload()
        res = self.publish(p)
        self.assertEqual(res.status_code, 201, res.content)
        latest = APIClient().get('/api/updates/v1/latest?channel=stable')
        self.assertEqual(latest.status_code, 200)
        self.assertEqual(mf.verify(latest.data['manifest'], KEYS)['release_id'], p['release_id'])

    def test_unsigned_or_forged_manifest_is_refused(self):
        res = self.api.post('/api/superadmin/releases/releases/', {'signed_manifest': sign(payload(), _OTHER)}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertFalse(Release.objects.exists())

    def test_duplicate_version_refused(self):
        self.assertEqual(self.publish(payload()).status_code, 201)
        self.assertEqual(self.publish(payload()).status_code, 400)

    def test_latest_ignores_paused_and_beta_for_stable(self):
        self.publish(payload('1.0.1'))
        self.publish(payload('1.0.3', channel='beta'))
        r2 = self.publish(payload('1.0.2'))
        c = APIClient()
        self.assertEqual(c.get('/api/updates/v1/latest?channel=stable').data['release']['version'], '1.0.2')
        self.assertEqual(c.get('/api/updates/v1/latest?channel=beta').data['release']['version'], '1.0.3')
        self.assertEqual(self.api.post(f"/api/superadmin/releases/releases/{r2.data['id']}/pause/", {}, format='json').status_code, 400)
        res = self.api.post(f"/api/superadmin/releases/releases/{r2.data['id']}/pause/", {'reason': 'printer bug'}, format='json')
        self.assertEqual(res.data['status'], 'PAUSED')
        self.assertEqual(c.get('/api/updates/v1/latest?channel=stable').data['release']['version'], '1.0.1')
        self.api.post(f"/api/superadmin/releases/releases/{r2.data['id']}/resume/", {}, format='json')
        self.assertEqual(c.get('/api/updates/v1/latest?channel=stable').data['release']['version'], '1.0.2')

    def test_no_release_yet(self):
        res = APIClient().get('/api/updates/v1/latest')
        self.assertEqual(res.status_code, 200)
        self.assertIsNone(res.data['manifest'])

    def test_reports_and_dashboard(self):
        self.publish(payload('1.0.1'))
        c = APIClient()
        self.assertEqual(c.post('/api/updates/v1/report', {'token': 'short'}, format='json').status_code, 400)
        self.assertEqual(c.post('/api/updates/v1/report', {'token': TOKEN, 'kind': 'HACK'}, format='json').status_code, 400)
        c.post('/api/updates/v1/report', {'token': TOKEN, 'version': '1.0.0', 'kind': 'CHECK'}, format='json')
        c.post('/api/updates/v1/report', {'token': 'b' * 40, 'version': '1.0.0', 'kind': 'FAILED', 'to_version': '1.0.1',
                                          'message': 'health check failed; rolled back'}, format='json')
        c.post('/api/updates/v1/report', {'token': 'c' * 40, 'version': '1.0.1', 'kind': 'SUCCEEDED', 'to_version': '1.0.1'}, format='json')
        self.assertEqual(Installation.objects.count(), 3)
        self.assertFalse(Installation.objects.filter(token_hash=TOKEN).exists())  # stored hashed only
        d = self.api.get('/api/superadmin/releases/dashboard/').data
        self.assertEqual(d['latest_stable'], '1.0.1')
        self.assertEqual(d['active_installations'], 3)
        self.assertEqual(d['installations_needing_update'], 2)
        self.assertEqual((d['update_success_count'], d['update_failure_count']), (1, 1))
        failed = Installation.objects.get(failure_count=1)
        ev = self.api.get(f'/api/superadmin/releases/installations/{failed.id}/events/').data
        self.assertEqual(ev['results'][0]['kind'], 'FAILED')
        self.assertEqual(UpdateEvent.objects.count(), 2)  # CHECKs are not logged as events

    def test_console_is_platform_owner_only(self):
        tenant_admin = self.login('shopowner')
        self.assertEqual(tenant_admin.get('/api/superadmin/releases/dashboard/').status_code, 403)
        self.assertEqual(tenant_admin.post('/api/superadmin/releases/releases/', {'signed_manifest': sign(payload())}, format='json').status_code, 403)
        self.assertEqual(APIClient().get('/api/superadmin/releases/releases/').status_code, 401)


class ServiceUnitTests(SimpleTestCase):
    def test_version_key_orders_numerically(self):
        self.assertLess(service.version_key('1.9.0'), service.version_key('1.10.0'))

    def test_payload_copy_is_not_mutated_by_encode(self):
        p = payload()
        before = copy.deepcopy(p)
        sign(p)
        self.assertEqual(p, before)
