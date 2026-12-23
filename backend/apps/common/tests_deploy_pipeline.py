"""Self-hosted production settings, release metadata and the VPS migration gate (deploy/vps/)."""
import importlib.util
import json
import os
import subprocess
import sys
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
        'CORS_ALLOW_ALL_ORIGINS', 'CORS_ALLOWED_ORIGINS', 'MEDIA_ROOT', 'LOGS_DIR', 'BACKUP_STORAGE',
        'BACKUP_DIR', 'STATIC_ROOT')
print(json.dumps({k: getattr(s, k, None) for k in keys}, default=str))
"""

_CLEAN = ('VERCEL', 'AWS_LAMBDA_FUNCTION_NAME', 'RENDER', 'RENDER_EXTERNAL_HOSTNAME', 'DATABASE_URL', 'POSTGRES_URL',
          'POSTGRES_URL_NON_POOLING', 'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'DB_HOST', 'DB_PORT', 'DEBUG', 'ALLOWED_HOSTS',
          'DEPLOYMENT_ENVIRONMENT', 'FRONTEND_ORIGINS', 'MEDIA_ROOT', 'LOG_DIR', 'BACKUP_DIR', 'STATIC_ROOT',
          'SECURE_SSL_REDIRECT', 'SECURE_HSTS_SECONDS', 'AUTO_MIGRATE')


def _settings_with(**env_overrides):
    env = {k: v for k, v in os.environ.items() if k not in _CLEAN}
    env.update(SECRET_KEY='test-only', **env_overrides)
    out = subprocess.run([sys.executable, '-c', _PROBE], env=env, capture_output=True, text=True, timeout=120,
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
        self.assertEqual(s['BACKUP_STORAGE'], 'database')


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
        safe = {'migration': 'shop.0002_add', 'level': 'safe', 'irreversible': False, 'atomic': True}
        risky = {'migration': 'shop.0003_drop', 'level': 'destructive', 'irreversible': False, 'atomic': True}
        g = self.gate
        self.assertEqual(g.decide([], 'manual', set()), (g.EXIT_NONE, []))
        self.assertEqual(g.decide([dict(safe)], 'manual', set()), (g.EXIT_BLOCKED, ['shop.0002_add']))
        self.assertEqual(g.decide([dict(safe)], 'safe', set()), (g.EXIT_PERMITTED, []))
        self.assertEqual(g.decide([dict(safe), dict(risky)], 'safe', set()), (g.EXIT_BLOCKED, ['shop.0003_drop']))
        self.assertEqual(g.decide([dict(safe), dict(risky)], 'safe', {'shop.0003_drop'}), (g.EXIT_PERMITTED, []))
        self.assertEqual(g.decide([dict(safe, irreversible=True)], 'safe', set())[0], g.EXIT_BLOCKED)
        self.assertEqual(g.decide([dict(safe, atomic=False)], 'safe', set())[0], g.EXIT_BLOCKED)


class MigrationGateLiveDatabaseTests(TestCase):
    """Against the fully migrated test database: nothing pending, no model drift, no conflicts."""

    def test_fully_migrated_database_has_an_empty_plan(self):
        if not GATE_PATH.exists():
            self.skipTest('deploy/vps not in this checkout')
        gate = _load_gate()
        report, problems, _unknown = gate.build_report()
        self.assertEqual(report, [])
        self.assertEqual(problems, [])
