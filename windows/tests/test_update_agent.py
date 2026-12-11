"""Unattended Update Agent (gtrade_ctl/update_agent.py): signature, hash, safety gates, settle.

Network, scheduled tasks and the database are injected; signing is real Ed25519 through the same
apps/releases/manifest.py the cloud service and the installed agent use.
"""

import base64
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'windows'))
sys.path.insert(0, str(ROOT / 'backend'))

from cryptography.hazmat.primitives import serialization  # noqa: E402
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey  # noqa: E402

from apps.releases import manifest as mf  # noqa: E402
from gtrade_ctl import update_agent as ua  # noqa: E402
from gtrade_ctl.paths import layout  # noqa: E402

PACKAGE = b'MZ fake installer bytes ' * 1000
SHA = hashlib.sha256(PACKAGE).hexdigest()


def keypair():
    k = Ed25519PrivateKey.generate()
    raw = k.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    return k, base64.b64encode(raw).decode()


def payload(version='1.0.2', channel='stable', sha=SHA, size=len(PACKAGE), minimum='1.0.0', release_id=None):
    return {
        'product': 'G OPTICALS', 'edition': 'WINDOWS_LOCAL', 'channel': channel, 'version': version,
        'build_id': f'{version}-20261211T000000Z-abcdef12', 'release_id': release_id or str(uuid.uuid4()),
        'released_at': '2026-12-11T00:00:00Z', 'title': 't', 'notes': '', 'min_supported_version': minimum,
        'db': {'requires_migrations': False, 'irreversible': []}, 'key_id': 'k1',
        'package': {'url': 'https://releases.example.test/G-OPTICALS-Setup-1.0.2.exe', 'sha256': sha, 'size': size,
                    'filename': 'G-OPTICALS-Setup-1.0.2.exe'},
        'rollback': {'app_rollback': True, 'db_restore_from_backup': True},
    }


class FakeTasks:
    def __init__(self, running=False):
        self.calls = []
        self.running = running

    def __call__(self, argv, **kw):
        self.calls.append(argv[1:])
        if argv[1] == '/Query':
            return subprocess.CompletedProcess(argv, 0 if self.running else 1,
                                               '"\\G-TRADE\\UpdateInstall","N/A","Running"\n' if self.running else '', '')
        return subprocess.CompletedProcess(argv, 0, 'SUCCESS', '')

    def verbs(self):
        return [c[0] for c in self.calls]


class AgentTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.install = base / 'server'
        self.data = base / 'data'
        app = self.install / 'app' / '1.0.1'
        app.mkdir(parents=True)
        (app / 'BUILD_ID').write_text('1.0.1-20261211T000000Z-11111111', encoding='ascii')
        (self.install / 'app' / 'current.json').write_text(json.dumps({'version': '1.0.1'}), encoding='utf-8')
        self.data.mkdir()
        self.lay = layout(self.install, self.data)
        (self.data / 'config').mkdir()
        (self.data / 'config' / 'update-agent.json').write_text(json.dumps({'serviceUrl': 'https://svc.example.test/api/updates'}))
        self.key, self.pub = keypair()
        self.reports = []
        self.downloads = []
        self.latest = None

    def tearDown(self):
        self.tmp.cleanup()

    def sign(self, p, key=None):
        return mf.encode(p, (key or self.key).sign)

    def http(self, method, url, body=None, timeout=30):
        if method == 'POST':
            self.reports.append(body['kind'])
            return {'ok': True}
        self.assertIn('/v1/latest?channel=stable', url)
        return {'manifest': self.latest}

    def download(self, url, dest, *, expected_size, data=PACKAGE):
        self.downloads.append(url)
        Path(dest).write_bytes(data)

    def agent(self, tasks=None, users=lambda lay, m: 0, keys='default', download=None):
        return ua.Agent(self.lay, http=self.http, download=download or self.download, users=users,
                        schtasks_runner=tasks or FakeTasks(), keys={'k1': self.pub} if keys == 'default' else keys,
                        free=lambda p: 50 * 1024 ** 3)

    # ---- trust ----
    def test_no_trusted_key_means_nothing_is_fetched(self):
        self.latest = self.sign(payload())
        r = self.agent(keys={}).run()
        self.assertEqual(r['phase'], 'no-keys')
        self.assertEqual(self.downloads, [])

    def test_manifest_signed_by_unknown_key_is_refused(self):
        other, _ = keypair()
        self.latest = self.sign(payload(), key=other)
        tasks = FakeTasks()
        r = self.agent(tasks=tasks).run()
        self.assertEqual(r['phase'], 'verify-failed')
        self.assertEqual(self.downloads, [])
        self.assertNotIn('/Run', tasks.verbs())
        self.assertIn('VERIFY_FAILED', self.reports)

    def test_tampered_manifest_is_refused(self):
        blob = self.sign(payload())
        head, body, sig = blob.split('.')
        p = json.loads(mf.b64u_decode(body))
        p['package']['url'] = 'https://evil.example.test/x.exe'
        self.latest = '.'.join([head, mf.b64u_encode(mf.canonical(p)), sig])
        self.assertEqual(self.agent().run()['phase'], 'verify-failed')
        self.assertEqual(self.downloads, [])

    def test_sha_mismatch_deletes_the_download_and_installs_nothing(self):
        self.latest = self.sign(payload())
        tasks = FakeTasks()
        bad = lambda url, dest, *, expected_size: Path(dest).write_bytes(b'X' * len(PACKAGE))  # noqa: E731
        r = self.agent(tasks=tasks, download=bad).run()
        self.assertEqual(r['phase'], 'verify-failed')
        self.assertEqual(list((ua.agent_dir(self.lay) / 'downloads').iterdir()), [])
        self.assertNotIn('/Run', tasks.verbs())

    def test_non_https_is_refused(self):
        with self.assertRaises(ua.AgentError):
            ua.http_json('GET', 'http://svc.example.test/v1/latest')
        with self.assertRaises(ua.AgentError):
            ua.http_download('http://x.test/a.exe', Path(self.tmp.name) / 'a.exe', expected_size=1)

    # ---- the happy path ----
    def test_verified_release_installs_silently_as_system_when_idle(self):
        self.latest = self.sign(payload())
        tasks = FakeTasks()
        r = self.agent(tasks=tasks).run()
        self.assertEqual(r['phase'], 'installing', r)
        create = next(c for c in tasks.calls if c[0] == '/Create')
        self.assertIn(ua.INSTALL_TASK, create)
        self.assertEqual(create[create.index('/RU') + 1], 'SYSTEM')
        cmd = create[create.index('/TR') + 1]
        self.assertTrue(cmd.endswith('" /S'), cmd)
        self.assertNotIn('--force-run', cmd)
        self.assertIn(['/Run', '/TN', ua.INSTALL_TASK], tasks.calls)
        st = ua.load_state(self.lay)
        self.assertEqual(st['pending']['to_version'], '1.0.2')
        self.assertEqual(self.reports, ['CHECK', 'DOWNLOADED', 'INSTALL_STARTED'])
        self.assertTrue(str(self.data) in st['pending']['file'])  # under the protected data root

    def test_waits_while_users_are_active(self):
        self.latest = self.sign(payload())
        tasks = FakeTasks()
        r = self.agent(tasks=tasks, users=lambda lay, m: 2).run()
        self.assertEqual(r['phase'], 'waiting')
        self.assertIn('2 user(s) active', r['message'])
        self.assertNotIn('/Run', tasks.verbs())
        # already downloaded + verified: the next idle run does not download again
        self.agent(tasks=tasks).run()
        self.assertEqual(len(self.downloads), 1)

    def test_waits_when_activity_cannot_be_checked(self):
        self.latest = self.sign(payload())

        def broken(lay, m):
            raise RuntimeError('db down')
        tasks = FakeTasks()
        self.assertEqual(self.agent(tasks=tasks, users=broken).run()['phase'], 'waiting')
        self.assertNotIn('/Run', tasks.verbs())

    def test_auto_install_off_only_downloads(self):
        (self.data / 'config' / 'update-agent.json').write_text(json.dumps(
            {'serviceUrl': 'https://svc.example.test/api/updates', 'autoInstall': False}))
        self.latest = self.sign(payload())
        tasks = FakeTasks()
        self.assertEqual(self.agent(tasks=tasks).run()['phase'], 'ready')
        self.assertNotIn('/Run', tasks.verbs())

    def test_update_already_running_blocks_install(self):
        self.latest = self.sign(payload())
        self.lay.run_dir.mkdir(parents=True, exist_ok=True)
        (self.lay.run_dir / 'update-state.json').write_text('{}')
        tasks = FakeTasks()
        self.assertEqual(self.agent(tasks=tasks).run()['phase'], 'waiting')
        self.assertNotIn('/Run', tasks.verbs())

    # ---- compatibility ----
    def test_not_newer_or_beta_or_too_old_is_not_installed(self):
        for p in (payload(version='1.0.1'), payload(version='1.0.0', minimum='1.0.0'),
                  payload(channel='beta'), payload(version='2.0.0', minimum='1.5.0')):
            self.latest = self.sign(p)
            self.assertEqual(self.agent().run()['phase'], 'up-to-date', p['version'])
        self.assertEqual(self.downloads, [])

    def test_nothing_published(self):
        self.latest = None
        self.assertEqual(self.agent().run()['phase'], 'up-to-date')

    # ---- after setup ran ----
    def _start(self, rid):
        self.latest = self.sign(payload(release_id=rid))
        self.assertEqual(self.agent().run()['phase'], 'installing')
        self.reports.clear()

    def test_settle_success(self):
        self._start('r-ok')
        (self.install / 'app' / '1.0.2').mkdir()
        (self.install / 'app' / '1.0.2' / 'BUILD_ID').write_text('1.0.2-20261211T000000Z-abcdef12')
        (self.install / 'app' / 'current.json').write_text(json.dumps({'version': '1.0.2'}))
        tasks = FakeTasks()
        r = self.agent(tasks=tasks).run()
        self.assertEqual(r['phase'], 'up-to-date')
        self.assertEqual(self.reports[0], 'SUCCEEDED')
        self.assertIn(['/Delete', '/F', '/TN', ua.INSTALL_TASK], tasks.calls)
        self.assertEqual(ua.load_state(self.lay)['last_outcome']['outcome'], 'SUCCEEDED')

    def test_settle_rollback_holds_that_release(self):
        self._start('r-bad')
        r = self.agent().run()  # installer finished, version unchanged = update engine rolled back
        self.assertEqual(self.reports[0], 'ROLLED_BACK')
        self.assertEqual(r['phase'], 'held')
        self.assertEqual(ua.load_state(self.lay)['last_outcome']['outcome'], 'ROLLED_BACK')

    def test_installer_still_running_is_left_alone(self):
        self._start('r-run')
        tasks = FakeTasks(running=True)
        self.assertEqual(self.agent(tasks=tasks).run()['phase'], 'installing')
        self.assertEqual(self.reports, [])

    # ---- registration / shipping ----
    def test_agent_task_runs_as_system_through_gtrade_ctl(self):
        a = ua.agent_task_args(Path(r'C:\Program Files\G-TRADE\resources\server'), 6)
        self.assertEqual(a[a.index('/RU') + 1], 'SYSTEM')
        self.assertEqual(a[a.index('/RL') + 1], 'HIGHEST')
        self.assertEqual(a[a.index('/TR') + 1],
                         '"C:\\Program Files\\G-TRADE\\resources\\server\\gtrade-ctl.cmd" update-agent run')
        self.assertEqual(ua.agent_task_args(Path('C:/x'), 99)[ua.agent_task_args(Path('C:/x'), 99).index('/MO') + 1], '23')
        d = ua.agent_task_args(Path(r'C:\Program Files\G-TRADE\resources\server'), 6, Path(r'D:\GT Data'))
        self.assertEqual(d[d.index('/TR') + 1], '"C:\\Program Files\\G-TRADE\\resources\\server\\gtrade-ctl.cmd" '
                                                '--data-root "D:\\GT Data" update-agent run')

    def test_register_passes_this_installations_data_root(self):
        tasks = FakeTasks()
        self.assertTrue(ua.register(self.lay, runner=tasks)['registered'])
        tr = tasks.calls[0][tasks.calls[0].index('/TR') + 1]
        self.assertIn(f'--data-root "{self.data}"', tr)
        self.assertIn(ua.AGENT_TASK, tasks.calls[0])

    def test_defaults_match_the_desktop_app(self):
        desk = json.loads((ROOT / 'windows' / 'desktop' / 'lib' / 'update-config.json').read_text(encoding='utf-8'))
        mine = ua.defaults()
        self.assertEqual((mine['serviceUrl'], mine['channel']), (desk['serviceUrl'], desk['channel']))

    def test_installation_trusts_the_same_keys_as_cloud_and_desktop(self):
        desk = json.loads((ROOT / 'windows' / 'desktop' / 'lib' / 'release-keys.json').read_text(encoding='utf-8'))
        self.assertEqual(ua.trusted_keys(), {k: v for k, v in desk.get('keys', {}).items() if v})


if __name__ == '__main__':
    unittest.main()
