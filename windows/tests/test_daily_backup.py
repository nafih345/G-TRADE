"""Automatic daily backup (gtrade_ctl/daily_backup.py).

* Scheduler decisions (pure): 2 PM slot, missed slot after the PC was off, refresh, retry, disabled.
* Engine against a REAL disposable PostgreSQL 17 cluster (scratch folder + free port; never the dev
  or live database): create, same-file update with new transactions, up-to-date detection, the
  application write marker, failure paths that must keep the previous file (database unreachable,
  corrupted temporary file, disk full, interruption before the swap, stale lock of a dead process),
  close/shutdown flush, verification, and a real restore of the updated file.
* Settings validation (2 PM default, cloud-sync folders refused) and the wake-timer task XML.
"""

import datetime as dt
import json
import os
import shutil
import subprocess
import sys
import time
import unittest
import zipfile
from pathlib import Path
from unittest import mock

from tests.helpers import PG_BIN, TempRoots, requires_pg

from gtrade_ctl import backup as l2
from gtrade_ctl import daily_backup as d
from gtrade_ctl import install_config, secrets_store
from gtrade_ctl.pg import PgRuntime, find_free_port

TZ = dt.timezone(dt.timedelta(hours=5, minutes=30))  # IST, like the owner's PC


def at(y, mo, da, h, mi=0):
    return dt.datetime(y, mo, da, h, mi, tzinfo=TZ)


BASE = dict(d.DEFAULTS, enabled_at=at(2026, 12, 1, 9).isoformat())


# ---- scheduler decisions -------------------------------------------------------------------------

class DecideTests(unittest.TestCase):
    def test_not_due_before_two_pm(self):
        reason, _ = d.decide(BASE, {'slot_done': '2026-12-10'}, at(2026, 12, 11, 13, 59), today_file_exists=False)
        self.assertIsNone(reason)

    def test_due_at_two_pm(self):
        reason, _ = d.decide(BASE, {'slot_done': '2026-12-10'}, at(2026, 12, 11, 14, 0), today_file_exists=False)
        self.assertEqual(reason, 'scheduled')

    def test_laptop_off_at_1330_started_at_1700_is_a_missed_backup(self):
        reason, _ = d.decide(BASE, {'slot_done': '2026-12-10'}, at(2026, 12, 11, 17, 0), today_file_exists=False)
        self.assertEqual(reason, 'missed')

    def test_done_today_then_only_refresh_when_due(self):
        st = {'slot_done': '2026-12-11', 'last_success_at': at(2026, 12, 11, 14, 1).isoformat()}
        self.assertIsNone(d.decide(BASE, st, at(2026, 12, 11, 14, 30), today_file_exists=True)[0])
        self.assertEqual(d.decide(BASE, st, at(2026, 12, 11, 15, 2), today_file_exists=True)[0], 'data-changed')
        # an up-to-date check also resets the refresh interval
        st['last_check_at'] = at(2026, 12, 11, 15, 2).isoformat()
        self.assertIsNone(d.decide(BASE, st, at(2026, 12, 11, 15, 30), today_file_exists=True)[0])

    def test_first_check_after_restart_refreshes_at_once(self):
        st = {'slot_done': '2026-12-11', 'last_success_at': at(2026, 12, 11, 14, 1).isoformat()}
        self.assertEqual(d.decide(BASE, st, at(2026, 12, 11, 14, 10), today_file_exists=True, startup=True)[0],
                         'data-changed')

    def test_pc_off_all_afternoon_yesterday_runs_next_morning(self):
        reason, why = d.decide(BASE, {'slot_done': '2026-12-09'}, at(2026, 12, 11, 9, 0), today_file_exists=False)
        self.assertEqual(reason, 'missed')
        self.assertIn('2026-12-10', why)

    def test_yesterday_done_next_morning_waits_for_two_pm(self):
        self.assertIsNone(d.decide(BASE, {'slot_done': '2026-12-10'}, at(2026, 12, 11, 9, 0), today_file_exists=False)[0])

    def test_slots_before_enabling_are_not_missed(self):
        s = dict(BASE, enabled_at=at(2026, 12, 11, 8, 0).isoformat())
        self.assertIsNone(d.decide(s, {}, at(2026, 12, 11, 9, 0), today_file_exists=False)[0])
        # ...but enabling after 2 PM protects today at once
        s = dict(BASE, enabled_at=at(2026, 12, 11, 16, 0).isoformat())
        self.assertEqual(d.decide(s, {}, at(2026, 12, 11, 16, 5), today_file_exists=False)[0], 'missed')

    def test_disabled_never_runs(self):
        self.assertIsNone(d.decide(dict(BASE, enabled=False), {}, at(2026, 12, 11, 15, 0), today_file_exists=False)[0])

    def test_failure_waits_retry_minutes_but_not_after_restart(self):
        st = {'slot_done': '2026-12-10', 'last_status': 'failed', 'last_attempt_at': at(2026, 12, 11, 14, 0).isoformat()}
        self.assertIsNone(d.decide(BASE, st, at(2026, 12, 11, 14, 10), today_file_exists=False)[0])
        self.assertEqual(d.decide(BASE, st, at(2026, 12, 11, 14, 16), today_file_exists=False)[0], 'scheduled')
        self.assertEqual(d.decide(BASE, st, at(2026, 12, 11, 14, 5), today_file_exists=False, startup=True)[0],
                         'scheduled')

    def test_custom_time(self):
        s = dict(BASE, time='18:30')
        self.assertIsNone(d.decide(s, {'slot_done': '2026-12-10'}, at(2026, 12, 11, 14, 0), today_file_exists=False)[0])
        self.assertEqual(d.decide(s, {'slot_done': '2026-12-10'}, at(2026, 12, 11, 18, 30), today_file_exists=False)[0],
                         'scheduled')

    def test_next_run(self):
        self.assertEqual(d.next_run(BASE, {'slot_done': '2026-12-10'}, at(2026, 12, 11, 10)), at(2026, 12, 11, 14))
        self.assertEqual(d.next_run(BASE, {'slot_done': '2026-12-11'}, at(2026, 12, 11, 15)), at(2026, 12, 12, 14))
        self.assertIsNone(d.next_run(dict(BASE, enabled=False), {}, at(2026, 12, 11, 10)))


# ---- settings + task -------------------------------------------------------------------------------

class SettingsTests(TempRoots):
    def test_defaults_are_enabled_at_two_pm(self):
        s = d.ensure_settings(self.layout)
        self.assertTrue(s['enabled'])
        self.assertEqual(s['time'], '14:00')
        self.assertTrue(s['enabled_at'])
        self.assertEqual(d.location(self.layout), self.layout.backups_dir / 'daily')

    def test_validation(self):
        with self.assertRaises(d.SettingsError) as ctx:
            d.save_settings(self.layout, {'time': '25:00', 'retention_days': 2, 'enabled': 'yes'})
        self.assertEqual(set(ctx.exception.errors), {'time', 'retention_days', 'enabled'})
        with self.assertRaises(d.SettingsError) as ctx:
            d.save_settings(self.layout, {'location': 'relative\\folder'})
        self.assertIn('location', ctx.exception.errors)
        with self.assertRaises(d.SettingsError) as ctx:
            d.save_settings(self.layout, {'location': str(self._tmp / 'Users' / 'x' / 'OneDrive' / 'Backups')})
        self.assertIn('OneDrive', ctx.exception.errors['location'])
        with self.assertRaises(d.SettingsError):
            d.save_settings(self.layout, {'location': str(self.install_root / 'b')})
        good = self._tmp / 'USB' / 'G-OPTICALS-Backups'
        s = d.save_settings(self.layout, {'location': str(good), 'time': '18:30'}, actor='owner')
        self.assertEqual(s['time'], '18:30')
        self.assertEqual(d.location(self.layout), good)
        self.assertTrue(good.is_dir())
        self.assertFalse(list(good.iterdir()))  # the write probe left nothing behind
        hist = d.read_history(self.layout)
        self.assertEqual(hist[0]['event'], 'settings')
        self.assertEqual(hist[0]['actor'], 'owner')

    def test_sync_folder_detection(self):
        self.assertEqual(d.is_sync_folder(Path(r'C:\Users\a\Dropbox\x')), 'Dropbox')
        self.assertEqual(d.is_sync_folder(Path(r'C:\Users\a\Google Drive\x')), 'Google Drive')
        self.assertIsNone(d.is_sync_folder(Path(r'D:\G-OPTICALS-Backups')))
        with mock.patch.dict(os.environ, {'OneDrive': r'C:\Users\a\Work Files'}):
            self.assertEqual(d.is_sync_folder(Path(r'C:\Users\a\Work Files\b')), 'OneDrive')

    def test_task_xml_wakes_and_catches_up(self):
        xml = d.task_xml(Path(r'C:\Program Files\G-TRADE\resources\server'), Path(r'C:\ProgramData\G-TRADE'), '14:00')
        self.assertIn('<WakeToRun>true</WakeToRun>', xml)
        self.assertIn('<StartWhenAvailable>true</StartWhenAvailable>', xml)
        self.assertIn('T14:00:00', xml)
        self.assertIn('<UserId>S-1-5-18</UserId>', xml)
        self.assertIn('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>', xml)
        self.assertIn('daily-backup run --source task', xml)
        self.assertIn('--data-root "C:\\ProgramData\\G-TRADE" daily-backup', xml)

    def test_register_and_sync_task(self):
        calls = []

        def runner(cmd, **kw):
            calls.append(cmd)
            if '/XML' in cmd:
                text = Path(cmd[cmd.index('/XML') + 1]).read_text(encoding='utf-16')
                calls.append(text)
            return subprocess.CompletedProcess(cmd, 0, 'SUCCESS', '')
        rep = d.register_task(self.layout, runner=runner)
        self.assertTrue(rep['registered'])
        self.assertIn('/XML', calls[0])
        self.assertIn('T14:00:00', calls[1])
        self.assertFalse((self.layout.run_dir / 'daily-backup-task.xml').exists())
        self.assertIsNone(d.sync_task(self.layout, runner=runner))  # same time: nothing to do
        d.save_settings(self.layout, {'time': '17:15'})
        rep = d.sync_task(self.layout, runner=runner)
        self.assertEqual(rep['time'], '17:15')
        self.assertIn('T17:15:00', calls[-1])


# ---- engine on a real PostgreSQL ---------------------------------------------------------------

class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


@requires_pg
class EngineTests(TempRoots):
    @classmethod
    def setUpClass(cls):
        cls.port = find_free_port(56610)

    def setUp(self):
        super().setUp()
        os.environ['GTRADE_PG_BIN'] = str(PG_BIN)
        self.secrets = secrets_store.generate_all()
        self.layout.ensure_data_tree()
        secrets_store.save(self.layout.secrets_file, self.secrets)
        self.pg = PgRuntime(PG_BIN, self.layout.pg_data, self.port, self.layout.logs_dir / 'db')
        self.pg.initdb(self.secrets['db_superuser_password'])
        self.pg.start()
        self.pg.wait_ready()
        self.pg.provision(superuser_password=self.secrets['db_superuser_password'], app_user='gtrade',
                          app_password=self.secrets['db_app_password'], db_name='gtrade')
        self.cfg = install_config.InstallConfig(mode='standalone', version='1.0.4', db_port=self.port)
        self.sql("""CREATE TABLE django_migrations (id serial PRIMARY KEY, app text, name text, applied timestamptz);
                    INSERT INTO django_migrations (app, name, applied) VALUES ('sales', '0043_invoice_prescription', now()),
                                                                              ('security', '0003_five_hour_session_timeout', now());
                    CREATE TABLE sales_invoice (id serial PRIMARY KEY, number text, total numeric(12,2));
                    CREATE TABLE security_authsession (id serial PRIMARY KEY, last_activity_at timestamptz);
                    INSERT INTO sales_invoice (number, total) VALUES ('INV-0001', 1500.00), ('INV-0002', 780.50);""")
        (self.layout.media_dir / 'logos').mkdir(parents=True, exist_ok=True)
        (self.layout.media_dir / 'logos' / 'store.png').write_bytes(b'\x89PNG fake logo')
        self.clock = Clock(at(2026, 12, 11, 14, 0))
        d._last_write = 0.0
        d.ensure_settings(self.layout)

    def tearDown(self):
        os.environ.pop('GTRADE_PG_BIN', None)
        try:
            self.pg.stop('immediate')
        except Exception:
            pass
        super().tearDown()

    def sql(self, text, db='gtrade'):
        return self.pg.psql(text, user='gtrade', password=self.secrets['db_app_password'], db=db)

    def engine(self, **kw):
        return d.DailyBackup(self.layout, self.cfg, clock=self.clock, **kw)

    def folder(self):
        return self.layout.backups_dir / 'daily'

    def daily_files(self):
        return sorted(p.name for p in self.folder().iterdir() if p.suffix == '.gbackup')

    def wait_stats(self):
        time.sleep(1.2)  # psql backends report their counters on exit; give the stats system a moment

    # 1 + 2: 2 PM backup, then new transactions go into the SAME file
    def test_create_then_update_same_file_with_new_transactions(self):
        res = d.tick(self.engine())
        self.assertEqual(res['status'], 'created', res)
        self.assertEqual(res['decision'], 'scheduled')
        self.assertEqual(self.daily_files(), ['G-OPTICALS-DAILY-BACKUP-2026-12-11.gbackup'])
        self.assertEqual(res['verification'], 'test-restore')
        first_sha = res['sha256']
        check = d.verify_container(self.folder() / res['file'])
        self.assertTrue(check['ok'], check)
        m = check['manifest']
        self.assertEqual(m['app_version'], '1.0.4')
        self.assertEqual(m['pg_major'], 17)
        self.assertEqual(m['tables'], 3)
        self.assertEqual(m['migrations']['security'], '0003_five_hour_session_timeout')
        st = d.load_state(self.layout)
        self.assertEqual(st['slot_done'], '2026-12-11')

        # after 2 PM the shop keeps working
        self.sql("INSERT INTO sales_invoice (number, total) VALUES ('INV-0003', 4200.00), ('INV-0004', 99.00);")
        self.wait_stats()
        self.clock.t = at(2026, 12, 11, 19, 45)
        res = d.flush(self.engine(), reason='app-close', actor='desktop app')
        self.assertEqual(res['status'], 'updated', res)
        self.assertEqual(self.daily_files(), ['G-OPTICALS-DAILY-BACKUP-2026-12-11.gbackup'])  # same name, one file
        self.assertEqual(res['previous_sha256'], first_sha)
        self.assertNotEqual(res['sha256'], first_sha)
        self.assertFalse([p for p in self.folder().iterdir() if p.name.startswith('.')])  # no temp left

        hist = [h for h in d.read_history(self.layout) if h.get('event') == 'backup']
        self.assertEqual([h['status'] for h in hist[:2]], ['updated', 'created'])
        self.assertEqual(hist[0]['previous_sha256'], first_sha)
        self.assertEqual(hist[0]['new_sha256'], res['sha256'])
        for key in ('date', 'scheduled_time', 'executed_at', 'file', 'bytes', 'seconds', 'reason'):
            self.assertIn(key, hist[0])

        # restore the UPDATED file into a scratch database: the 2 later invoices are there
        out = self._restore_rows(self.folder() / res['file'])
        self.assertEqual(out, 'INV-0001,INV-0002,INV-0003,INV-0004')

    def _restore_rows(self, path):
        work = self._tmp / 'unpacked'
        d.extract(path, work)
        su = self.secrets['db_superuser_password']
        self.pg.psql('CREATE DATABASE scratch_restore OWNER gtrade TEMPLATE template0', user='postgres', password=su)
        self.pg.run('pg_restore', '-h', '127.0.0.1', '-p', str(self.port), '-U', 'postgres', '-d', 'scratch_restore',
                    '--no-owner', '--role=gtrade', '--exit-on-error', str(work / 'db.dump'), password=su)
        rows = self.pg.psql("SELECT string_agg(number, ',' ORDER BY number) FROM sales_invoice",
                            user='postgres', password=su, db='scratch_restore')
        self.pg.psql('DROP DATABASE scratch_restore WITH (FORCE)', user='postgres', password=su)
        with zipfile.ZipFile(work / 'media.zip') as z:
            self.assertIn('logos/store.png', z.namelist())
        shutil.rmtree(work)
        return rows

    # 3: nothing changed -> no rewrite (session/sign-in activity is not business data)
    def test_unchanged_database_is_up_to_date_and_not_rewritten(self):
        res = self.engine().ensure_current(reason='scheduled')
        path = self.folder() / res['file']
        mtime = path.stat().st_mtime_ns
        self.sql("INSERT INTO security_authsession (last_activity_at) VALUES (now()); "
                 "UPDATE security_authsession SET last_activity_at = now();")
        self.wait_stats()
        res2 = self.engine().ensure_current(reason='app-close')
        self.assertEqual(res2['status'], 'up_to_date', res2)
        self.assertEqual(path.stat().st_mtime_ns, mtime)

    # the application marker catches a save the statistics have not reported yet
    def test_write_marker_forces_refresh(self):
        res = self.engine().ensure_current(reason='scheduled')
        snap = d._parse(d.load_state(self.layout)['files'][res['file']]['snapshot_at'])
        d.note_write(self.layout, when=snap.timestamp() + 5)
        self.clock.t = at(2026, 12, 11, 18)
        res2 = self.engine().ensure_current(reason='app-close')
        self.assertEqual(res2['status'], 'updated', res2)

    # failure paths: the previous file must survive byte for byte
    def _make_first(self):
        res = self.engine().ensure_current(reason='scheduled')
        path = self.folder() / res['file']
        self.sql("INSERT INTO sales_invoice (number, total) VALUES ('INV-0009', 10);")
        self.wait_stats()
        return path, l2._sha256(path)

    def _assert_kept(self, path, sha, res, text):
        self.assertEqual(res['status'], 'failed', res)
        self.assertIn(text, res['error'])
        self.assertEqual(l2._sha256(path), sha)
        self.assertEqual(self.daily_files(), [path.name])
        self.assertFalse([p for p in self.folder().iterdir() if p.name.startswith('.')], 'temp files left')
        st = d.load_state(self.layout)
        self.assertEqual(st['last_status'], 'failed')
        self.assertTrue(st['last_error'])
        self.assertFalse((self.layout.run_dir / 'backup.lock').exists())

    def test_database_unreachable_keeps_previous_file(self):
        path, sha = self._make_first()
        bad = self.engine(creds=lambda lay, use_superuser=False: (('postgres', 'x') if use_superuser else ('gtrade', 'wrong-password')))
        res = bad.ensure_current(reason='scheduled')
        self._assert_kept(path, sha, res, 'cannot reach the database')
        hist = d.read_history(self.layout)[0]
        self.assertEqual(hist['status'], 'failed')

    def test_corrupted_temporary_file_is_rejected(self):
        path, sha = self._make_first()
        real_pack = d._pack

        def corrupt(work, target):
            real_pack(work, target)
            data = bytearray(target.read_bytes())
            mid = len(data) // 2
            data[mid:mid + 64] = b'\x00' * 64
            target.write_bytes(bytes(data))
        with mock.patch.object(d, '_pack', corrupt):
            res = self.engine().ensure_current(reason='app-close')
        self._assert_kept(path, sha, res, 'failed verification')

    def test_disk_full_keeps_previous_file(self):
        path, sha = self._make_first()
        res = self.engine(free_bytes=lambda p: 10 * 1024 * 1024).ensure_current(reason='scheduled')
        self._assert_kept(path, sha, res, 'not enough free disk space')

    def test_disk_full_during_write_keeps_previous_file(self):
        path, sha = self._make_first()

        def full(work, target):
            target.write_bytes(b'PK partial')
            raise OSError(28, 'There is not enough space on the disk')
        with mock.patch.object(d, '_pack', full):
            res = self.engine().ensure_current(reason='scheduled')
        self._assert_kept(path, sha, res, 'not enough space')

    def test_interrupted_before_swap_then_recovered(self):
        path, sha = self._make_first()

        class PowerCut(BaseException):
            pass
        real_check = d.verify_container

        def cut_before_swap(p):
            rep = real_check(p)
            if str(p).endswith('.partial'):  # verified, about to replace the day's file: power goes off
                raise PowerCut()
            return rep
        with mock.patch.object(d, 'verify_container', cut_before_swap):
            with self.assertRaises(PowerCut):
                self.engine().ensure_current(reason='scheduled')
        self.assertEqual(l2._sha256(path), sha)  # old file intact
        # simulate what a killed process leaves: a partial and the lock file of a dead PID
        (self.folder() / f'.{path.name}.partial').write_bytes(b'half written')
        dead = subprocess.Popen([sys.executable, '-c', 'pass'])
        dead.wait()
        (self.layout.run_dir / 'backup.lock').write_text(str(dead.pid))
        res = self.engine().ensure_current(reason='scheduled')
        self.assertEqual(res['status'], 'updated', res)
        self.assertEqual(self.daily_files(), [path.name])
        self.assertFalse([p for p in self.folder().iterdir() if p.name.startswith('.')])

    def test_live_lock_means_busy_not_parallel(self):
        (self.layout.run_dir).mkdir(parents=True, exist_ok=True)
        (self.layout.run_dir / 'backup.lock').write_text(str(os.getppid()))  # a running process
        res = self.engine().ensure_current(reason='scheduled')
        self.assertEqual(res['status'], 'busy')
        (self.layout.run_dir / 'backup.lock').unlink()

    def test_missed_schedule_recovered_on_startup(self):
        # laptop switched off at 13:30, back at 17:00
        st = d.load_state(self.layout)
        st['slot_done'] = '2026-12-10'
        d.save_state(self.layout, st)
        self.clock.t = at(2026, 12, 11, 17, 0)
        res = d.tick(self.engine(), startup=True)
        self.assertEqual(res['decision'], 'missed')
        self.assertEqual(res['status'], 'created')
        self.assertEqual(d.load_state(self.layout)['slot_done'], '2026-12-11')
        hist = d.read_history(self.layout)
        self.assertTrue(any(h.get('status') == 'missed-recovered' for h in hist))
        # nothing more to do until the data changes / tomorrow
        self.clock.t = at(2026, 12, 11, 17, 5)
        self.assertEqual(d.tick(self.engine())['status'], 'idle')

    def test_flush_with_no_new_data_creates_no_extra_file(self):
        self.engine().ensure_current(reason='scheduled', day=dt.date(2026, 12, 10))
        self.clock.t = at(2026, 12, 11, 11, 0)  # next morning, closed again before 2 PM, nothing entered
        res = d.flush(self.engine())
        self.assertEqual(res['status'], 'up_to_date')
        self.assertEqual(self.daily_files(), ['G-OPTICALS-DAILY-BACKUP-2026-12-10.gbackup'])
        # a sale this morning -> closing creates today's file
        self.sql("INSERT INTO sales_invoice (number, total) VALUES ('INV-0100', 1);")
        self.wait_stats()
        res = d.flush(self.engine())
        self.assertEqual(res['status'], 'created')
        self.assertEqual(len(self.daily_files()), 2)

    def test_shutdown_defers_when_too_slow_and_runs_when_fast(self):
        self.engine().ensure_current(reason='scheduled')
        self.sql("INSERT INTO sales_invoice (number, total) VALUES ('INV-0200', 1);")
        self.wait_stats()
        st = d.load_state(self.layout)
        st['last_seconds'] = 60
        d.save_state(self.layout, st)
        self.assertEqual(d.shutdown_flush(self.engine(), 8)['status'], 'deferred')
        self.assertTrue(d.load_state(self.layout)['pending_at_shutdown'])
        st = d.load_state(self.layout)
        st['last_seconds'] = 1
        d.save_state(self.layout, st)
        self.assertEqual(d.shutdown_flush(self.engine(), 8)['status'], 'updated')

    def test_verify_file_and_tamper_detection(self):
        res = self.engine().ensure_current(reason='scheduled')
        path = self.folder() / res['file']
        rep = d.verify_file(self.layout, self.cfg, path, deep=True)
        self.assertTrue(rep['ok'], rep)
        self.assertEqual(rep['restored_tables'], 3)
        tampered = self._tmp / 'tampered.gbackup'
        with zipfile.ZipFile(path) as src, zipfile.ZipFile(tampered, 'w') as dst:
            for item in src.infolist():
                data = src.read(item.filename)
                if item.filename == 'media.zip':
                    data = data + b'extra'
                dst.writestr(item, data)
        rep = d.verify_file(self.layout, self.cfg, tampered)
        self.assertFalse(rep['ok'])
        self.assertTrue(any('checksum mismatch' in e for e in rep['errors']), rep)

    def test_restore_of_daily_file_through_the_l2_restore(self):
        res = self.engine().ensure_current(reason='scheduled')
        self.sql("DELETE FROM sales_invoice WHERE number = 'INV-0001';")  # "a mistake" after the backup
        work = self._tmp / 'restore-src'
        d.extract(self.folder() / res['file'], work)
        rep = l2.restore_backup(self.layout, self.cfg, work, stop_app=lambda: None, start_app=lambda: None)
        self.assertTrue(rep['previous_database_kept_as'].startswith('gtrade_pre_restore_'))
        self.assertEqual(self.sql("SELECT string_agg(number, ',' ORDER BY number) FROM sales_invoice"),
                         'INV-0001,INV-0002')

    def test_retention_keeps_recent_and_newest(self):
        for day in (dt.date(2026, 10, 1), dt.date(2026, 12, 1), dt.date(2026, 12, 10)):
            self.engine().ensure_current(reason='scheduled', day=day, force=True)
        self.engine().ensure_current(reason='scheduled', force=True)  # today: retention runs after it
        self.assertEqual(self.daily_files(), ['G-OPTICALS-DAILY-BACKUP-2026-12-01.gbackup',
                                              'G-OPTICALS-DAILY-BACKUP-2026-12-10.gbackup',
                                              'G-OPTICALS-DAILY-BACKUP-2026-12-11.gbackup'])

    def test_status_for_dashboard(self):
        self.assertEqual(d.tick(self.engine())['status'], 'created')
        with mock.patch.object(d, '_now', lambda: self.clock.t):
            s = d.status(self.layout, self.engine())
        self.assertTrue(s['enabled'])
        self.assertEqual(s['time'], '14:00')
        self.assertEqual(s['today_file']['name'], 'G-OPTICALS-DAILY-BACKUP-2026-12-11.gbackup')
        self.assertIsNone(s['pending'])
        self.assertFalse(s['attention'])
        # Rendered in the machine's own zone (a CI runner is UTC); compare the instant, not the text.
        self.assertEqual(dt.datetime.fromisoformat(s['next_run_at']), at(2026, 12, 12, 14, 0))
        json.dumps(s)  # serialisable for the API


if __name__ == '__main__':
    unittest.main()
