"""Self-hosted production settings, release metadata and the VPS migration gate (deploy/vps/)."""
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from unittest import mock

from django.db import migrations, models
from django.db.migrations.state import ModelState, ProjectState
from django.test import SimpleTestCase, TestCase

BACKEND = Path(__file__).resolve().parents[2]
GATE_PATH = BACKEND.parent / 'deploy' / 'vps' / 'migration_gate.py'

_PROBE = """
import json, os
from pathlib import Path
os.environ['DJANGO_SETTINGS_MODULE'] = 'config.settings'
from django.conf import settings as s
keys = ('DEBUG', 'ALLOWED_HOSTS', 'IS_CLOUD', 'IS_SELF_HOSTED_PRODUCTION', 'SECURE_PROXY_SSL_HEADER',
        'SECURE_SSL_REDIRECT', 'SECURE_HSTS_SECONDS', 'SESSION_COOKIE_SECURE', 'CSRF_COOKIE_SECURE',
        'CORS_ALLOW_ALL_ORIGINS', 'CORS_ALLOWED_ORIGINS', 'CORS_ALLOWED_ORIGIN_REGEXES', 'CSRF_TRUSTED_ORIGINS', 'MEDIA_ROOT', 'LOGS_DIR', 'BACKUP_STORAGE',
        'BACKUP_DIR', 'STATIC_ROOT')
print(json.dumps({k: getattr(s, k, None) for k in keys}, default=str))
"""

_CLEAN = ('VERCEL', 'AWS_LAMBDA_FUNCTION_NAME', 'RENDER', 'RENDER_EXTERNAL_HOSTNAME', 'DATABASE_URL', 'POSTGRES_URL',
          'POSTGRES_URL_NON_POOLING', 'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'DB_HOST', 'DB_PORT', 'DEBUG', 'ALLOWED_HOSTS',
          'DEPLOYMENT_ENVIRONMENT', 'FRONTEND_ORIGINS', 'MEDIA_ROOT', 'LOG_DIR', 'BACKUP_DIR', 'BACKUP_STORAGE', 'STATIC_ROOT',
          'SECURE_SSL_REDIRECT', 'SECURE_HSTS_SECONDS', 'AUTO_MIGRATE', 'BACKUP_SCHEDULER')


def _settings_with(_probe=_PROBE, **env_overrides):
    env = {k: v for k, v in os.environ.items() if k not in _CLEAN}
    env.update(SECRET_KEY='test-only', **env_overrides)
    out = subprocess.run([sys.executable, '-c', _probe], env=env, capture_output=True, text=True, timeout=120,
                         cwd=str(BACKEND))
    return out


class SelfHostedProductionSettingsTests(SimpleTestCase):
    VPS = dict(DEPLOYMENT_ENVIRONMENT='production', DEBUG='False', DB_NAME='greensol_optical', DB_USER='app',
               DB_PASSWORD='x', DB_HOST='127.0.0.1', ALLOWED_HOSTS='greensolerp.com, www.greensolerp.com,localhost,127.0.0.1',
               FRONTEND_ORIGINS='https://greensolerp.com,https://www.greensolerp.com')

    def _load(self, **env):
        out = _settings_with(**env)
        self.assertEqual(out.returncode, 0, out.stderr[-1500:])
        return json.loads(out.stdout.strip().splitlines()[-1])

    def test_vps_production_turns_on_tls_hosts_and_cors(self):
        tmp = str(BACKEND / 'logs')  # any existing directory
        s = self._load(**self.VPS, MEDIA_ROOT='/srv/media', LOG_DIR=tmp, BACKUP_DIR='/srv/backups')
        self.assertFalse(s['DEBUG'])
        self.assertTrue(s['IS_SELF_HOSTED_PRODUCTION'])
        self.assertFalse(s['IS_CLOUD'])
        self.assertEqual(s['ALLOWED_HOSTS'], ['greensolerp.com', 'www.greensolerp.com', 'localhost', '127.0.0.1'])
        self.assertEqual(s['SECURE_PROXY_SSL_HEADER'], ['HTTP_X_FORWARDED_PROTO', 'https'])
        self.assertTrue(s['SECURE_SSL_REDIRECT'])
        self.assertEqual(s['SECURE_HSTS_SECONDS'], 86400)
        self.assertTrue(s['SESSION_COOKIE_SECURE'])
        self.assertTrue(s['CSRF_COOKIE_SECURE'])
        self.assertFalse(s['CORS_ALLOW_ALL_ORIGINS'])
        self.assertIn('https://greensolerp.com', s['CORS_ALLOWED_ORIGINS'])
        self.assertEqual(Path(s['MEDIA_ROOT']), Path('/srv/media'))
        self.assertEqual(Path(s['BACKUP_DIR']), Path('/srv/backups'))
        self.assertEqual(Path(s['LOGS_DIR']), Path(tmp))
        # Persistent disk: filesystem backups, as before the pipeline.
        self.assertEqual(s['BACKUP_STORAGE'], 'filesystem')

    def test_vps_trusts_only_its_own_origins(self):
        s = self._load(**self.VPS)
        own = ['https://greensolerp.com', 'https://www.greensolerp.com']
        self.assertEqual((s['CORS_ALLOWED_ORIGINS'], s['CSRF_TRUSTED_ORIGINS']), (own, own))
        self.assertEqual(s['CORS_ALLOWED_ORIGIN_REGEXES'], [])  # no *.vercel.app here
        # Forgetting FRONTEND_ORIGINS must close CORS, not open it to every website.
        s = self._load(**{**self.VPS, 'FRONTEND_ORIGINS': ''})
        self.assertFalse(s['CORS_ALLOW_ALL_ORIGINS'])
        self.assertEqual((s['CORS_ALLOWED_ORIGINS'], s['CSRF_TRUSTED_ORIGINS']), ([], []))

    def test_vps_values_are_overridable(self):
        s = self._load(**self.VPS, SECURE_SSL_REDIRECT='False', SECURE_HSTS_SECONDS='0')
        self.assertFalse(s['SECURE_SSL_REDIRECT'])
        self.assertEqual(s['SECURE_HSTS_SECONDS'], 0)

    def test_production_without_database_refuses_to_start(self):
        out = _settings_with(DEPLOYMENT_ENVIRONMENT='production', DEBUG='False')
        self.assertNotEqual(out.returncode, 0)
        self.assertIn('Refusing to start', out.stderr)

    def test_development_defaults_unchanged(self):
        s = self._load()
        self.assertTrue(s['DEBUG'])
        self.assertFalse(s['IS_SELF_HOSTED_PRODUCTION'])
        self.assertEqual(s['ALLOWED_HOSTS'], ['*'])
        self.assertFalse(s['SECURE_SSL_REDIRECT'])
        self.assertTrue(s['CORS_ALLOW_ALL_ORIGINS'])
        self.assertEqual(Path(s['MEDIA_ROOT']), BACKEND / 'media')
        self.assertEqual(Path(s['STATIC_ROOT']), BACKEND / 'static')

    def test_render_unchanged_even_if_deployment_environment_is_set(self):
        s = self._load(RENDER='1', DEBUG='False', DEPLOYMENT_ENVIRONMENT='production',
                       DATABASE_URL='postgresql://u:p@ep-x.us-east-2.aws.neon.tech/neondb?sslmode=require')
        self.assertTrue(s['IS_CLOUD'])
        self.assertFalse(s['IS_SELF_HOSTED_PRODUCTION'])
        self.assertFalse(s['SECURE_SSL_REDIRECT'])  # Render redirects at its edge
        self.assertEqual(s['ALLOWED_HOSTS'], ['*'])
        self.assertIn('https://*.vercel.app', s['CSRF_TRUSTED_ORIGINS'])
        self.assertEqual(s['BACKUP_STORAGE'], 'database')


    def test_vps_serves_public_media_only(self):
        # nginx proxies /media/ to the app; with DEBUG off the route must still exist.
        probe = '''
import os
os.environ['DJANGO_SETTINGS_MODULE'] = 'config.settings'
import django; django.setup()
from django.test import Client
for p in ('public/t1/company_logos/a.png', 'private/t1/purchase_attachments/a.pdf', 'public/../private/a.png'):
    r = Client().get('/media/' + p, secure=True, HTTP_HOST='greensolerp.com')
    print('RESULT', r.status_code, r.headers.get('X-Content-Type-Options', '') if r.status_code == 200 else '')
'''
        with tempfile.TemporaryDirectory() as media:
            for name in ('public/t1/company_logos/a.png', 'private/t1/purchase_attachments/a.pdf', 'private/a.png'):
                f = Path(media, name)
                f.parent.mkdir(parents=True, exist_ok=True)
                f.write_bytes(b'x')
            out = _settings_with(_probe=probe, **self.VPS, MEDIA_ROOT=media)
        self.assertEqual(out.returncode, 0, out.stderr[-1500:])
        got = [line.split()[1:] for line in out.stdout.splitlines() if line.startswith('RESULT')]
        self.assertEqual(got, [['200', 'nosniff'], ['404'], ['404']])


class DeployFilesTests(SimpleTestCase):
    """The server files must agree with the application they deploy."""

    def _read(self, name):
        path = GATE_PATH.parent / name
        if not path.exists():
            self.skipTest('deploy/vps not in this checkout')
        return path.read_text(encoding='utf-8')

    def test_wrapper_and_app_agree_on_what_turns_auto_migrate_off(self):
        from apps.common import startup
        pattern = re.search(r'auto_migrate_off\(\).*=~ (\S+) \]\]', self._read('greensol-deployctl')).group(1)
        for value in ('False', 'false', '0', 'no', 'NO', 'off', 'disabled', 'True', '1', 'yes', ' False'):
            with mock.patch.dict(os.environ, {'AUTO_MIGRATE': value}):
                app_off = not startup._enabled()
            self.assertEqual(bool(re.search(pattern, value.lower())), app_off, value)

    def test_sudoers_is_one_plain_rule(self):
        # sudo-rs (Ubuntu 26.04): no requiretty, no wildcards in arguments.
        rules = [l for l in self._read('sudoers.greensol-deploy').splitlines() if l.strip() and not l.startswith('#')]
        self.assertEqual(rules, ['greensol-deploy ALL=(root) NOPASSWD: /usr/local/sbin/greensol-deployctl'])


    def test_script_versions_agree(self):
        def version(name, key):
            return re.search(rf'^readonly {key}=(\d+)$', self._read(name), re.M).group(1)
        self.assertEqual(version('deploy-production.sh', 'EXPECTED_WRAPPER_VERSION'),
                         version('greensol-deployctl', 'WRAPPER_VERSION'))

    def test_server_files_have_linux_line_endings(self):
        self._read('greensol-deployctl')
        for path in GATE_PATH.parent.iterdir():
            if path.is_file():
                self.assertNotIn(b'\r', path.read_bytes(), path.name)


class WorkflowTests(SimpleTestCase):
    def setUp(self):
        folder = BACKEND.parent / '.github' / 'workflows'
        if not (folder / 'deploy-production.yml').exists():
            self.skipTest('workflow not in this checkout')
        self.text = (folder / 'deploy-production.yml').read_text(encoding='utf-8')
        self.checks = (folder / 'checks.yml').read_text(encoding='utf-8')

    def test_actions_are_pinned_to_commits(self):
        for text in (self.text, self.checks):
            uses = [u for u in re.findall(r'uses:\s*(\S+)', text) if u != './.github/workflows/checks.yml']
            self.assertTrue(uses)
            for ref in uses:
                self.assertRegex(ref, r'^actions/[a-z-]+@[0-9a-f]{40}$')

    def test_checks_come_before_every_deploy_and_know_no_secret(self):
        deploy = self.text[self.text.index('\n  deploy:\n'):]
        self.assertIn('needs: [checks, test]', deploy)
        self.assertNotRegex(self.checks, r'\$\{\{\s*secrets\b')
        self.assertNotIn('pull_request_target', self.checks)
        jobs = set(re.findall(r'^  (\w+):$', self.checks[self.checks.index('\njobs:\n'):], re.M))
        needed = re.search(r'\n  required:.*?needs: \[([^\]]+)\]', self.checks, re.S).group(1)
        self.assertEqual(jobs - {'required'}, {j.strip() for j in needed.split(',')})

    def test_vps_is_contacted_only_from_main_and_only_for_its_newest_commit(self):
        deploy = self.text[self.text.index('\n  deploy:\n'):]
        self.assertIn("if: github.ref == 'refs/heads/main' && (", deploy)
        self.assertLess(deploy.index('refs/heads/main | cut -f1'), deploy.index('$REMOTE deploy $SHA $MODE'))
        # One queue for the whole workflow, declared before the jobs.
        self.assertLess(self.text.index('\nconcurrency:\n'), self.text.index('\njobs:\n'))
        self.assertNotIn('cancel-in-progress: true', self.text)


class BackupQueryTests(SimpleTestCase):
    def test_server_scripts_use_real_backup_tables_and_columns(self):
        # The guard and the hourly check read these tables with psql, outside Django.
        from django.apps import apps
        expected = {'BackupSchedule': {'enabled', 'next_run_at', 'last_run_at', 'last_run_status', 'frequency'},
                    'TenantBackupSchedule': {'enabled', 'next_run_at'},
                    'BackupRecord': {'status', 'heartbeat_at', 'created_at', 'filename', 'file_size', 'verified',
                                     'storage_location', 'completed_at', 'backup_type', 'client_tenant_id'},
                    'RestoreJob': {'status', 'heartbeat_at', 'created_at'}}
        tables = {}
        for name, columns in expected.items():
            model = apps.get_model('security', name)
            tables[model._meta.db_table] = name
            self.assertLessEqual(columns, {f.column for f in model._meta.concrete_fields}, name)
        for script in ('greensol-deployctl', 'greensol-backup-check'):
            path = GATE_PATH.parent / script
            if not path.exists():
                self.skipTest('deploy/vps not in this checkout')
            used = set(re.findall(r'\bsecurity_\w+', path.read_text(encoding='utf-8')))
            self.assertTrue(used)
            self.assertLessEqual(used, set(tables), script)


class AccountInsertAfterRollbackTests(TestCase):
    def test_code_from_before_is_group_can_still_create_accounts(self):
        from django.db import connection
        from django.db.migrations.loader import MigrationLoader
        old = MigrationLoader(connection).project_state(('financial', '0016_opening_entries')).apps
        Account = old.get_model('financial', 'ChartOfAccount')
        self.assertNotIn('is_group', [f.name for f in Account._meta.get_fields()])
        group = old.get_model('financial', 'AccountGroup').objects.create(name='Rollback group', account_type='Asset')
        row = Account.objects.create(code='RB-1', name='Rollback account', account_group=group)
        from apps.financial.models import ChartOfAccount
        self.assertFalse(ChartOfAccount._base_manager.get(pk=row.pk).is_group)


class AutoMigrateDefaultTests(SimpleTestCase):
    def test_self_hosted_production_never_migrates_on_boot_by_default(self):
        from apps.common import startup
        base = {k: v for k, v in os.environ.items() if k not in _CLEAN}
        with mock.patch.dict(os.environ, dict(base, DEPLOYMENT_ENVIRONMENT='production'), clear=True):
            self.assertFalse(startup._enabled())
        with mock.patch.dict(os.environ, dict(base, DEPLOYMENT_ENVIRONMENT='production', AUTO_MIGRATE='True'), clear=True):
            self.assertTrue(startup._enabled())  # an explicit opt-in still wins
        with mock.patch.dict(os.environ, base, clear=True):
            self.assertTrue(startup._enabled())  # local / desktop default unchanged


class LiveHealthRevisionTests(SimpleTestCase):
    def test_live_health_reports_the_release_revision(self):
        from config import urls
        with mock.patch.object(urls, '_RELEASE_REVISION', 'a' * 40), mock.patch.dict(os.environ, {'RENDER_GIT_COMMIT': ''}):
            res = self.client.get('/api/health/live/')
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json(), {'status': 'ok', 'commit': 'aaaaaaa'})

    def test_revision_file_is_validated(self):
        from config import urls
        with mock.patch.object(urls, '_RELEASE_REVISION', None), \
                mock.patch.object(Path, 'read_text', return_value='not a sha; rm -rf /\n'):
            self.assertEqual(urls._release_revision(), '')


def _load_gate():
    spec = importlib.util.spec_from_file_location('migration_gate', GATE_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class MigrationGateClassificationTests(SimpleTestCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        if not GATE_PATH.exists():
            raise cls.skipTest(cls, 'deploy/vps not in this checkout')
        cls.gate = _load_gate()

    def _state(self):
        state = ProjectState()
        state.add_model(ModelState('shop', 'item', [
            ('id', models.AutoField(primary_key=True)),
            ('name', models.CharField(max_length=50)),
            ('qty', models.IntegerField(default=0)),
        ]))
        return state

    def _level(self, op):
        level, _reason, irreversible = self.gate.classify_operation(op, self._state(), 'shop')
        return level, irreversible

    def test_additive_operations_are_safe(self):
        self.assertEqual(self._level(migrations.AddField('item', 'note', models.TextField(null=True))), ('safe', False))
        self.assertEqual(self._level(migrations.AddField('item', 'flag', models.BooleanField(default=False))), ('safe', False))
        self.assertEqual(self._level(migrations.CreateModel('other', [('id', models.AutoField(primary_key=True))])), ('safe', False))
        self.assertEqual(self._level(migrations.AddIndex('item', models.Index(fields=['name'], name='item_name_idx'))), ('safe', False))
        self.assertEqual(self._level(migrations.AlterField('item', 'name', models.CharField(max_length=120))), ('safe', False))
        self.assertEqual(self._level(migrations.AlterField('item', 'name', models.CharField(max_length=50, help_text='x'))), ('safe', False))

    def test_destructive_and_risky_operations_need_review(self):
        self.assertEqual(self._level(migrations.RemoveField('item', 'qty'))[0], 'destructive')
        self.assertEqual(self._level(migrations.DeleteModel('item'))[0], 'destructive')
        self.assertEqual(self._level(migrations.RenameField('item', 'qty', 'quantity'))[0], 'review')
        self.assertEqual(self._level(migrations.AlterField('item', 'name', models.CharField(max_length=10)))[0], 'review')
        self.assertEqual(self._level(migrations.AlterField('item', 'qty', models.CharField(max_length=10)))[0], 'review')
        self.assertEqual(self._level(migrations.AddField('item', 'code', models.CharField(max_length=5, unique=True, null=True)))[0], 'review')
        self.assertEqual(self._level(migrations.RunSQL('select 1', reverse_sql='select 1')), ('review', False))

    def test_irreversible_data_migration_is_flagged(self):
        level, irreversible = self._level(migrations.RunPython(lambda apps, schema: None))
        self.assertEqual(level, 'review')
        self.assertTrue(irreversible)

    def test_policy_decisions(self):
        safe = {'migration': 'shop.0002_add', 'sha256': 'a' * 64, 'level': 'safe', 'irreversible': False, 'atomic': True}
        risky = {'migration': 'shop.0003_drop', 'sha256': 'b' * 64, 'level': 'destructive', 'irreversible': False, 'atomic': True}
        g = self.gate
        self.assertEqual(g.decide([], 'manual', set()), (g.EXIT_NONE, []))
        self.assertEqual(g.decide([dict(safe)], 'manual', set()), (g.EXIT_BLOCKED, ['shop.0002_add']))
        self.assertEqual(g.decide([dict(safe)], 'safe', set()), (g.EXIT_PERMITTED, []))
        self.assertEqual(g.decide([dict(safe), dict(risky)], 'safe', set()), (g.EXIT_BLOCKED, ['shop.0003_drop']))
        self.assertEqual(g.decide([dict(safe), dict(risky)], 'safe', {('shop.0003_drop', 'b' * 64)}), (g.EXIT_PERMITTED, []))
        # The file changed after it was approved, or cannot be read: blocked again.
        for current in ('c' * 64, ''):
            item = dict(risky, sha256=current)
            self.assertEqual(g.decide([item], 'safe', {('shop.0003_drop', 'b' * 64)})[0], g.EXIT_BLOCKED)
            self.assertIn('not the one that was approved', item['decision'])
        self.assertEqual(g.decide([dict(safe, irreversible=True)], 'safe', set())[0], g.EXIT_BLOCKED)
        self.assertEqual(g.decide([dict(safe, atomic=False)], 'safe', set())[0], g.EXIT_BLOCKED)


class MigrationGateApprovalFileTests(SimpleTestCase):
    def setUp(self):
        if not GATE_PATH.exists():
            self.skipTest('deploy/vps not in this checkout')
        self.gate = _load_gate()

    def test_only_lines_with_a_hash_approve(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch('builtins.print') as said:
            path = Path(tmp, 'approved')
            path.write_text('# reviewed\n'
                            f'inventory.0009_x   sha256:{"a" * 64}   # by owner\n'
                            'inventory.0008_y\n'
                            f'inventory.0007_z sha256:{"a" * 10}\n', encoding='utf-8')
            self.assertEqual(self.gate.load_approvals(str(path)), {('inventory.0009_x', 'a' * 64)})
            self.assertEqual(said.call_count, 2)
        self.assertEqual(self.gate.load_approvals('/does/not/exist'), set())

    def test_hash_is_of_the_file_with_linux_line_endings(self):
        import hashlib
        import importlib
        module = importlib.import_module('apps.inventory.migrations.0008_backfill_opening_stock_lines')
        source = Path(module.__file__).read_bytes().replace(b'\r\n', b'\n')
        migration = module.Migration('0008_backfill_opening_stock_lines', 'inventory')
        self.assertEqual(self.gate.file_hash(migration), hashlib.sha256(source).hexdigest())


class MigrationGateLiveDatabaseTests(TestCase):
    """Against the fully migrated test database: nothing pending, no model drift, no conflicts."""

    def test_fully_migrated_database_has_an_empty_plan(self):
        if not GATE_PATH.exists():
            self.skipTest('deploy/vps not in this checkout')
        gate = _load_gate()
        report, problems, _unknown = gate.build_report()
        self.assertEqual(report, [])
        self.assertEqual(problems, [])
