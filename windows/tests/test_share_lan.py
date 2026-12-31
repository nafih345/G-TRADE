"""`gtrade-ctl share-lan`: Standalone -> LAN Server in place, on real config files and certificates in
a temp folder. Services, firewall and health are replaced by recorders (no elevation needed)."""

import io
import json
import shutil
import socket
import ssl
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from gtrade_ctl import certs, cli, firewall, health, install_config, installer_cmds, services
from gtrade_ctl.paths import Layout


REAL_CHECK_LOCAL = health.check_local


class InterceptorDetection(unittest.TestCase):
    """Real TLS on loopback. server.crt holds server + CA certificate; several fresh ones, because reading
    the chain as one certificate failed or not depending on its length (CI build 8/9, 2026-12-31)."""

    def answer_with(self, tls_dir):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(tls_dir / 'server.crt', tls_dir / 'server.key')
        sock = socket.create_server(('127.0.0.1', 0))
        self.addCleanup(sock.close)

        def serve():
            while True:
                try:
                    conn, _ = sock.accept()
                except OSError:
                    return
                try:
                    ctx.wrap_socket(conn, server_side=True).close()
                except OSError:
                    conn.close()
        threading.Thread(target=serve, daemon=True).start()
        return SimpleNamespace(https_port=sock.getsockname()[1])

    def test_own_certificate_is_not_an_interceptor_and_a_foreign_one_is(self):
        tmp = Path(tempfile.mkdtemp(prefix='gtrade-shield-'))
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        with mock.patch.dict('os.environ', {'GTRADE_SKIP_ACL': '1'}):
            for i, extra in enumerate(('a', 'pc-22', 'MAINPC-333', 'counter-4444.shop', 'x' * 40)):
                own, foreign = tmp / f'own{i}', tmp / f'foreign{i}'
                certs.ensure(own, f'install-{i}', ['localhost', extra])
                certs.ensure(foreign, 'some-shield', ['localhost'])
                self.assertEqual((own / 'server.crt').read_text().count('BEGIN CERTIFICATE'), 2)
                lay = SimpleNamespace(tls_dir=own)
                self.assertIsNone(health.tls_interceptor(lay, self.answer_with(own)))
                self.assertTrue(health.tls_interceptor(lay, self.answer_with(foreign)))


class ShareLanTests(unittest.TestCase):
    def setUp(self):
        cli._load_extensions()
        self.tmp = Path(tempfile.mkdtemp(prefix='gtrade-lan-'))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        (self.tmp / 'root').mkdir()
        self.args = ['--install-root', str(self.tmp / 'root'), '--data-root', str(self.tmp / 'data')]
        self.calls = []
        self.healthy = [True]
        p = mock.patch.object
        for m in (p(installer_cmds, '_config_access_refusal', return_value=None),
                  p(installer_cmds, '_client_dir', return_value=self.tmp / 'client'),
                  p(install_config, 'default_hostnames', return_value=(['MAINPC'], ['192.168.1.20'])),
                  p(services, 'is_elevated', return_value=True),
                  p(services, 'stop_all', side_effect=lambda *a, **k: self.calls.append(('stop', k.get('include_db')))),
                  p(services, 'start_all', side_effect=lambda *a, **k: self.calls.append('start')),
                  p(firewall, 'exists', return_value=False),
                  p(firewall, 'ensure', side_effect=lambda port, **k: self.calls.append(('fw', port))),
                  p(firewall, 'remove', side_effect=lambda **k: self.calls.append('fw-remove')),
                  p(firewall, 'active_profiles', return_value='Private'),
                  p(health, 'check_local', side_effect=lambda *a, **k: {'ok': self.healthy.pop(0) if len(self.healthy) > 1
                                                                       else self.healthy[0]}),
                  mock.patch('gtrade_ctl.django_bridge.active_app_dir', return_value=self.tmp / 'app')):
            m.start()
        self.addCleanup(mock.patch.stopall)

    def run_ctl(self, *argv):
        with mock.patch('sys.stdout', new_callable=io.StringIO) as o:
            code = cli.main([*self.args, *argv])
        return code, json.loads(o.getvalue())

    def install(self, mode='standalone'):
        extra = ['--server-url', 'https://MAINPC:8443', '--ca-fingerprint', 'AA'] if mode == 'workstation' else []
        code, rep = self.run_ctl('configure', '--mode', mode, '--version', '1.0.5', *extra)
        self.assertEqual(code, 0, rep)
        self.lay = Layout(install_root=self.tmp / 'root', data_root=self.tmp / 'data')
        return install_config.read(self.lay.install_json)

    def test_standalone_becomes_server_and_keeps_its_identity(self):
        before = self.install()
        self.assertEqual(before.bind_address, '127.0.0.1')
        code, rep = self.run_ctl('share-lan')
        self.assertEqual(code, 0, rep)
        after = install_config.read(self.lay.install_json)
        self.assertEqual((after.mode, after.install_id), ('server', before.install_id))
        self.assertEqual((after.db_name, after.db_port, after.https_port), (before.db_name, before.db_port, before.https_port))
        env = install_config.read_env(self.lay.env_file)
        self.assertEqual((env['GTRADE_MODE'], env['GTRADE_INSTALL_ID']), ('server', before.install_id))
        self.assertEqual((env['GTRADE_DB_HOST'], env['GTRADE_APP_BIND']), ('127.0.0.1', '127.0.0.1'))
        self.assertIn('192.168.1.20', env['GTRADE_ALLOWED_HOSTS'])
        conf = self.lay.nginx_conf.read_text()
        self.assertIn('listen 0.0.0.0:8443', conf)
        self.assertIn('X-Forwarded-For $remote_addr', conf)   # what makes "main PC only" trustworthy
        self.assertEqual((self.lay.config_dir / 'install.mode').read_text(), 'server')  # later upgrades keep it
        self.assertEqual(self.calls, [('fw', 8443), ('stop', False), 'start'])           # the database is not stopped
        self.assertRegex(rep['pairing_code'], r'^[0-9A-F]{4}-[0-9A-F]{4}$')

        # Again (e.g. a new IP address): same CA, so PCs that are already paired keep working.
        with mock.patch.object(install_config, 'default_hostnames', return_value=(['MAINPC'], ['192.168.1.77'])):
            code, again = self.run_ctl('share-lan')
        self.assertEqual((code, again['pairing_code'], again['install_id']), (0, rep['pairing_code'], before.install_id))
        self.assertIn('192.168.1.77:8443', again['addresses'])
        self.assertIn('192.168.1.20:8443', again['addresses'])

    def test_unhealthy_server_is_rolled_back(self):
        before = self.install()
        self.healthy = [False, True]
        with mock.patch('gtrade_ctl.lan_cmds._wait_healthy', side_effect=lambda lay, cfg: health.check_local(lay, cfg)):
            code, rep = self.run_ctl('share-lan')
        self.assertNotEqual(code, 0)
        self.assertEqual(rep['recovery'], 'previous configuration restored')
        after = install_config.read(self.lay.install_json)
        self.assertEqual((after.mode, after.install_id), ('standalone', before.install_id))
        self.assertIn('listen 127.0.0.1:8443', self.lay.nginx_conf.read_text())
        self.assertIn('fw-remove', self.calls)

    def test_antivirus_replacing_the_certificate_is_named_not_rolled_back(self):
        self.install()
        for app_ok, expected in ((True, 0), (False, None)):
            def get_json(url, *a, **k):
                if url.startswith('https:'):
                    raise OSError('CERTIFICATE_VERIFY_FAILED')
                return 200, {'status': 'ok' if app_ok else 'error', 'edition': 'local', 'debug': False}
            with mock.patch.object(health, 'check_local', side_effect=REAL_CHECK_LOCAL), \
                    mock.patch.object(health, 'tls_interceptor', return_value='Some Shield'), \
                    mock.patch('gtrade_ctl.lan_cmds.time.monotonic', side_effect=range(0, 10**6, 1000)), \
                    mock.patch.object(health, 'get_json', side_effect=get_json):
                code, rep = self.run_ctl('share-lan')
            if app_ok:
                self.assertEqual(code, expected, rep)
                self.assertIn('Some Shield', rep['antivirus'])
            else:                                      # interception never hides a server that is really down
                self.assertNotEqual(code, 0)
                self.assertIn('error', rep)

    def test_workstation_refused(self):
        self.install('workstation')
        code, rep = self.run_ctl('share-lan')
        self.assertNotEqual(code, 0)
        self.assertIn('LAN Workstation', rep['error'])
        self.assertEqual(self.calls, [])


if __name__ == '__main__':
    unittest.main()
