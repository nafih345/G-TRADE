"""Windows local edition: automatic daily backup API (/api/local/daily-backup/...) and the write
marker middleware. The backup engine itself is tested against a real PostgreSQL in
windows/tests/test_daily_backup.py; here the layout is a temp folder and the engine calls that need a
database are replaced, so only the API rules are under test.

Runs only under config.settings_local (windows/tests/run_local_django_tests.py).
"""

import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from django.conf import settings

if 'apps.licensing' not in settings.INSTALLED_APPS:  # cloud settings: nothing to test here
    raise unittest.SkipTest('local edition only')

from django.test import SimpleTestCase  # noqa: E402
from rest_framework.test import APIClient  # noqa: E402

from apps.licensing.tests import LicensingBase  # noqa: E402
from gtrade_ctl import daily_backup  # noqa: E402
from gtrade_ctl import install_config  # noqa: E402
from gtrade_ctl.paths import layout  # noqa: E402

PW = 'x-Very-Long-Pass-1'
BASE = '/api/local/daily-backup/'


class DailyBackupApiTests(LicensingBase):
    def setUp(self):
        super().setUp()
        from apps.common.organizations import ensure_organization
        ensure_organization(self.tenant)
        self.tmp = Path(tempfile.mkdtemp(prefix='gtrade-dbapi-'))
        (self.tmp / 'install').mkdir()
        self.lay = layout(self.tmp / 'install', self.tmp / 'data')
        self.lay.ensure_data_tree()
        self.cfg = install_config.InstallConfig(mode='standalone', version='1.0.4')
        self.engine = daily_backup.DailyBackup(self.lay, self.cfg)
        patches = [mock.patch('apps.common.local_views._layout', return_value=self.lay),
                   mock.patch('apps.common.local_views._engine', return_value=self.engine)]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def login(self, username):
        c = APIClient()
        res = c.post('/api/auth/login/', {'username': username, 'password': PW}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        c.credentials(HTTP_AUTHORIZATION=f"Bearer {res.data['access']}")
        return c

    def test_admin_sees_the_dashboard_with_the_two_pm_default(self):
        res = self.login('owner').get(BASE)
        self.assertEqual(res.status_code, 200, res.content)
        self.assertTrue(res.data['enabled'])
        self.assertEqual(res.data['time'], '14:00')
        self.assertEqual(res.data['files'], [])
        self.assertTrue(res.data['attention'])  # enabled but no file yet
        self.assertEqual(res.data['file_pattern'], 'G-OPTICALS-DAILY-BACKUP-YYYY-MM-DD.gbackup')

    def test_staff_cannot_see_or_change_backups(self):
        cashier = self.login('cashier')
        self.assertEqual(cashier.get(BASE).status_code, 403)
        self.assertEqual(cashier.patch(f'{BASE}settings/', {'time': '09:00'}, format='json').status_code, 403)
        self.assertEqual(cashier.post(f'{BASE}run/', {}, format='json').status_code, 403)
        self.assertEqual(cashier.get(f'{BASE}history/').status_code, 403)
        self.assertEqual(daily_backup.load_settings(self.lay)['time'], '14:00')

    def test_settings_change_is_validated_recorded_and_audited(self):
        owner = self.login('owner')
        res = owner.patch(f'{BASE}settings/', {'time': '25:61'}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('time', res.data['errors'])
        res = owner.patch(f'{BASE}settings/', {'time': '18:30', 'retention_days': 60}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(res.data['time'], '18:30')
        s = daily_backup.load_settings(self.lay)
        self.assertEqual((s['time'], s['retention_days'], s['updated_by']), ('18:30', 60, 'owner'))
        hist = owner.get(f'{BASE}history/').data['history']
        self.assertEqual(hist[0]['event'], 'settings')
        from apps.security.models import SecurityAuditLog
        self.assertTrue(SecurityAuditLog.objects.filter(event='DAILY_BACKUP_SETTINGS_UPDATED').exists())

    def test_backup_now_starts_a_forced_job(self):
        seen = {}

        def fake(**kw):
            seen.update(kw)
            return {'status': 'created', 'file': 'G-OPTICALS-DAILY-BACKUP-2026-12-11.gbackup', 'bytes': 10}
        owner = self.login('owner')
        with mock.patch.object(self.engine, 'ensure_current', side_effect=fake):
            res = owner.post(f'{BASE}run/', {}, format='json')
            self.assertEqual(res.status_code, 202)
            job = res.data['job']
            for _ in range(50):
                st = owner.get(f'{BASE}run/', {'job': job}).data
                if st['status'] == 'done':
                    break
                import time
                time.sleep(0.05)
        self.assertEqual(st['result']['status'], 'created')
        self.assertTrue(seen['force'])
        self.assertEqual(seen['actor'], 'owner')

    def test_flush_is_loopback_only_and_needs_no_sign_in(self):
        with mock.patch('gtrade_ctl.daily_backup.flush', return_value={'status': 'up_to_date', 'file': 'x.gbackup'}) as fl:
            lan = APIClient(REMOTE_ADDR='192.168.1.20')
            self.assertEqual(lan.post(f'{BASE}flush/', {'reason': 'app-close'}, format='json').status_code, 403)
            local = APIClient(REMOTE_ADDR='127.0.0.1')
            res = local.post(f'{BASE}flush/', {'reason': 'windows-shutdown'}, format='json')
            self.assertEqual(res.status_code, 202, res.content)
            for _ in range(50):
                st = local.get(f'{BASE}flush/', {'job': res.data['job']}).data
                if st['status'] == 'done':
                    break
                import time
                time.sleep(0.05)
            self.assertEqual(st['outcome'], 'up_to_date')
            self.assertEqual(fl.call_args.kwargs['reason'], 'windows-shutdown')
            # a spoofed forwarding header from the LAN does not make the caller local
            spoof = APIClient(REMOTE_ADDR='192.168.1.20', HTTP_X_FORWARDED_FOR='127.0.0.1')
            self.assertEqual(spoof.post(f'{BASE}flush/', {}, format='json').status_code, 403)
            ipv6 = APIClient(REMOTE_ADDR='::1')
            self.assertEqual(ipv6.post(f'{BASE}flush/', {}, format='json').status_code, 202)


class WriteMarkerTests(SimpleTestCase):
    """LocalWriteMarkerMiddleware marks successful data-changing API requests only."""

    def run_mw(self, method, path, status):
        from django.http import HttpResponse
        from django.test import RequestFactory

        from apps.common.local_write_marker import LocalWriteMarkerMiddleware
        calls = []
        mw = LocalWriteMarkerMiddleware(lambda req: HttpResponse(status=status))
        with mock.patch.object(LocalWriteMarkerMiddleware, '_note', lambda self_: calls.append(1)):
            mw(getattr(RequestFactory(), method.lower())(path))
        return len(calls)

    def test_marks_successful_business_writes(self):
        self.assertEqual(self.run_mw('POST', '/api/sales/invoices/', 201), 1)
        self.assertEqual(self.run_mw('PATCH', '/api/inventory/products/5/', 200), 1)
        self.assertEqual(self.run_mw('DELETE', '/api/sales/professionals/1/', 204), 1)

    def test_ignores_reads_failures_and_session_traffic(self):
        self.assertEqual(self.run_mw('GET', '/api/sales/invoices/', 200), 0)
        self.assertEqual(self.run_mw('POST', '/api/sales/invoices/', 400), 0)
        self.assertEqual(self.run_mw('POST', '/api/auth/login/', 200), 0)
        self.assertEqual(self.run_mw('POST', '/api/security/session/heartbeat/', 204), 0)
        self.assertEqual(self.run_mw('POST', '/api/local/daily-backup/flush/', 202), 0)
        self.assertEqual(self.run_mw('POST', '/media/x', 200), 0)

    def test_real_note_updates_the_marker_file(self):
        tmp = Path(tempfile.mkdtemp(prefix='gtrade-mark-'))
        self.addCleanup(shutil.rmtree, tmp, True)
        (tmp / 'install').mkdir()
        lay = layout(tmp / 'install', tmp / 'data')
        self.addCleanup(setattr, daily_backup, '_last_write', 0.0)
        self.addCleanup(setattr, daily_backup, '_last_write_flushed', 0.0)
        daily_backup.note_write(lay, when=2_000_000_000.0)
        self.assertGreaterEqual(daily_backup.last_write(lay), 2_000_000_000.0)
        self.assertTrue((lay.run_dir / 'last-write.json').exists())
