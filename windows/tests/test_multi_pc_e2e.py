"""Main PC + second PC on a real Windows stack (staged payload: nginx, Waitress, PostgreSQL).

install without an administrator -> first-run setup in the app (main PC only) -> `share-lan` turns
Standalone into LAN Server in place -> the owner and a cashier work from a second PC on the same
accounts, the same Installation ID and the same licence, and cannot change the subscription there.

The second PC: on CI the server's real network address is used through nginx. Elsewhere listening on
the network would raise a Windows Firewall prompt on somebody's screen, so nginx stays on loopback and
the request goes to the application server exactly as nginx forwards a LAN client's request.

Opt-in (slow: full migration): GTRADE_E2E=1, after staging a build (GTRADE_STAGE = another stage).
"""

import json
import os
import shutil
import socket
import ssl
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request
import uuid
from pathlib import Path

from tests.stack import STAGE, STAGE_VERSION, Stack

PORTS = dict(https_port=18503, app_port=18061, db_port=15604)
OWNER_PW, CASHIER_PW = ('Mp-' + uuid.uuid4().hex[:14] + '!9' for _ in range(2))
SECOND_PC = '192.168.1.50'
REAL_LAN = os.environ.get('GITHUB_ACTIONS') == 'true'


def lan_address():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.connect(('192.0.2.1', 9))  # no packet is sent; picks the outgoing interface
        return s.getsockname()[0]


@unittest.skipUnless(os.environ.get('GTRADE_E2E') == '1' and (STAGE / 'runtime' / 'python' / 'python.exe').exists(),
                     'set GTRADE_E2E=1 after building windows/out/stage')
class MultiPcE2E(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix='gtrade-mp-'))
        cls.addClassCleanup(shutil.rmtree, cls.tmp, ignore_errors=True)
        cls.stack = Stack(cls.tmp / 'data', **PORTS)
        cls.addClassCleanup(cls.stack.down)
        cls.install = cls.ctl('install', '--mode', 'standalone', '--version', STAGE_VERSION, '--https-port',
                              str(PORTS['https_port']), '--app-port', str(PORTS['app_port']), '--db-port',
                              str(PORTS['db_port']), '--no-services', '--no-firewall', '--no-acl')
        cls.restart()

    @classmethod
    def restart(cls):
        cls.stack.stop_web()
        cls.stack.stop_app()
        cls.stack.start_app()
        cls.stack.start_web()
        deadline = time.monotonic() + 90
        while True:
            try:
                urllib.request.urlopen(f'http://127.0.0.1:{PORTS["app_port"]}/api/health/live/', timeout=5).read()
                return
            except urllib.error.HTTPError:
                return      # answering (HTTPS required): it is up
            except OSError:
                if time.monotonic() > deadline:
                    raise
                time.sleep(1)

    @classmethod
    def tls(cls):
        """Verified against the installation's CA. Only where an antivirus on this PC replaces the
        certificate of localhost is this disposable loopback server used unverified."""
        ca = cls.stack.data_root / 'config' / 'tls' / 'ca.crt'
        own = (cls.stack.data_root / 'config' / 'tls' / 'server.crt').read_text().strip()
        seen = ssl.get_server_certificate(('localhost', PORTS['https_port'])).strip()
        if seen != own and not REAL_LAN:
            return ssl._create_unverified_context()
        return ssl.create_default_context(cafile=str(ca))

    @classmethod
    def ctl(cls, *args):
        env = {**cls.stack.env(), 'GTRADE_CLIENT_DIR': str(cls.tmp / 'client')}
        p = subprocess.run([str(cls.stack.python), '-m', 'gtrade_ctl', '--install-root', str(STAGE), '--data-root',
                            str(cls.stack.data_root), *args], env=env, capture_output=True, text=True, timeout=1800,
                           encoding='utf-8', errors='replace')
        try:
            data = json.loads(p.stdout)
        except ValueError:
            data = {'raw': p.stdout[-1500:]}
        return p.returncode, data, p.stderr[-1500:]

    def call(self, pc, method, path, body=None, token=None, headers=None):
        """pc: 'main' (https://localhost, as the server's desktop app) or 'second'."""
        head = {'Content-Type': 'application/json', **(headers or {})}
        if token:
            head['Authorization'] = f'Bearer {token}'
        ctx = self.tls()
        if pc == 'main' or REAL_LAN:
            base = f'https://{"localhost" if pc == "main" else lan_address()}:{PORTS["https_port"]}'
        else:
            base, ctx = f'http://127.0.0.1:{PORTS["app_port"]}', None
            head.update({'X-Forwarded-For': SECOND_PC, 'X-Forwarded-Proto': 'https',
                         'X-Forwarded-Host': f'localhost:{PORTS["https_port"]}'})
        req = urllib.request.Request(base + path, data=None if body is None else json.dumps(body).encode(),
                                     method=method, headers=head)
        try:
            with urllib.request.urlopen(req, context=ctx, timeout=120) as r:
                code, raw = r.status, r.read()
        except urllib.error.HTTPError as e:
            code, raw = e.code, e.read()
        try:
            return code, json.loads(raw) if raw else None
        except ValueError:
            return code, raw[:300]

    def login(self, pc, username, password):
        code, res = self.call(pc, 'POST', '/api/auth/login/', {'username': username, 'password': password})
        self.assertEqual(code, 200, res)
        self.call(pc, 'POST', '/api/security/reauth/', {'password': password}, res['access'])
        return res['access'], res['user']

    def test_first_run_then_two_pcs(self):
        self.assertEqual(self.install[0], 0, self.install)
        setup = '/api/local/setup/'
        body = {'company_name': 'Sunrise Opticals', 'branch_name': 'MG Road', 'admin_full_name': 'Asha Rao',
                'admin_username': 'asha', 'admin_password': OWNER_PW, 'confirm_password': OWNER_PW}

        # 1. first run: only the main PC may create the owner, once
        self.assertEqual(self.call('main', 'GET', setup), (200, {'needed': True, 'main_pc': True}))
        if not REAL_LAN:    # a standalone server is not reachable over the network at all yet
            self.assertEqual(self.call('second', 'GET', setup), (200, {'needed': True, 'main_pc': False}))
            code, res = self.call('second', 'POST', setup, body)
            self.assertEqual((code, res.get('code')), (403, 'main_pc_only'))
        code, res = self.call('main', 'POST', setup, body)
        self.assertEqual(code, 201, res)
        self.assertEqual(self.call('main', 'POST', setup, {**body, 'admin_username': 'two'})[0], 409)
        owner, profile = self.login('main', 'asha', OWNER_PW)
        self.assertEqual(profile['client_management'], {'operations': ['view', 'clients', 'users', 'data'], 'owner': True,
                                                        'main_pc': True, 'manage_subscription': True, 'open_workspace': False,
                                                        'licence_console': False})
        before = self.call('main', 'GET', '/api/licensing/status/', token=owner)[1]

        # 2. Standalone -> LAN server, in place
        code, rep, err = self.ctl('share-lan', '--no-services')
        self.assertEqual(code, 0, (rep, err))
        self.assertEqual(rep['install_id'], before['install_id'])
        conf = self.stack.data_root / 'config' / 'nginx.conf'
        text = conf.read_text()
        self.assertIn(f'listen 0.0.0.0:{PORTS["https_port"]}', text)
        if not REAL_LAN:
            conf.write_text(text.replace('0.0.0.0:', '127.0.0.1:'))
        self.restart()

        # 3. the second PC: same accounts, no second owner, Client Management, own session
        self.assertEqual(self.call('second', 'GET', setup), (200, {'needed': False, 'main_pc': False}))
        self.assertEqual(self.call('second', 'POST', setup, body)[0], 403)
        owner, _ = self.login('main', 'asha', OWNER_PW)
        owner2, profile2 = self.login('second', 'asha', OWNER_PW)
        self.assertEqual(profile2['id'], profile['id'])
        self.assertFalse(profile2['client_management']['manage_subscription'])
        code, res = self.call('second', 'POST', '/api/superadmin/tenants/', {
            'tenant_name': 'Lakeview Optics', 'admin_username': 'lake', 'password': CASHIER_PW, 'max_users': 3}, owner2)
        self.assertEqual(code, 201, res)
        self.assertIn('Lakeview Optics', json.dumps(self.call('main', 'GET', '/api/superadmin/tenants/', token=owner)[1]))
        code, res = self.call('main', 'POST', '/api/auth/users/', {'username': 'cash', 'password': CASHIER_PW, 'role': 'CASHIER'}, owner)
        self.assertEqual(code, 201, res)
        cash, me = self.login('second', 'cash', CASHIER_PW)
        self.assertEqual((me['username'], me['role'], me['client_management']['operations']), ('cash', 'CASHIER', []))
        self.assertEqual(self.call('second', 'GET', '/api/superadmin/tenants/', token=cash)[0], 403)
        self.assertEqual(self.call('main', 'GET', '/api/auth/profile/', token=owner)[1]['username'], 'asha')

        # 4. one licence for both PCs; subscription changes on the main PC only, whatever headers are sent
        for token in (owner2, cash):
            s = self.call('second', 'GET', '/api/licensing/status/', token=token)[1]
            self.assertEqual([s[k] for k in ('install_id', 'status', 'valid_until', 'modules')],
                             [before[k] for k in ('install_id', 'status', 'valid_until', 'modules')])
            self.assertFalse(s['can_manage'])
        for path in ('request/', 'activate/', 'import/', 'checkin/'):
            code, res = self.call('second', 'POST', f'/api/licensing/{path}', {'key': 'x', 'license': 'x'}, owner2)
            self.assertEqual((code, res.get('code')), (403, 'main_pc_only'), path)
        if REAL_LAN:
            code, _ = self.call('second', 'POST', '/api/licensing/request/', {}, owner2, {'X-Forwarded-For': '127.0.0.1', 'X-Real-IP': '127.0.0.1'})
            self.assertEqual(code, 403)
        # nginx replaces the header, so a client cannot choose its own address in either direction
        code, res = self.call('main', 'POST', '/api/licensing/request/', {}, owner, {'X-Forwarded-For': SECOND_PC})
        self.assertEqual(code, 200, res)

        # 5. nothing secret in the logs
        for log in (self.stack.data_root / 'logs').rglob('*'):
            if log.is_file():
                data = log.read_bytes()
                self.assertFalse(OWNER_PW.encode() in data or CASHIER_PW.encode() in data, log)


if __name__ == '__main__':
    unittest.main()
