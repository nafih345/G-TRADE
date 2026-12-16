"""Automatic daily backup: ONE file per day, kept current by safe in-place replacement.

    <location>\\G-OPTICALS-DAILY-BACKUP-2026-12-11.gbackup

The file is a zip container holding the standard L2 backup (backup.py): ``manifest.json`` (SHA-256 +
size of every member, app version, install id, PostgreSQL major, applied migrations, change
fingerprint), ``db.dump`` (``pg_dump -Fc``, one consistent snapshot of the whole database) and
``media.zip`` (uploaded documents). Extracted, it is an ordinary L2 backup folder, so restore goes
through the existing, proven ``backup.restore_backup`` (new database, verify, swap; the old database is
kept).

When the file is created or refreshed (2 PM schedule, missed-schedule catch-up, ERP close, Windows
shutdown, "Backup now"), a complete NEW snapshot is taken. Nothing is ever appended to an old archive:

1. dump + documents + manifest into a private work folder next to the target (same volume);
2. verify: checksums, ``pg_restore --list`` readable, one TABLE DATA entry per live table (the dump is
   complete), documents archive CRC, the app/PostgreSQL versions; plus a full test restore into a
   throwaway database whenever the PostgreSQL superuser is available (SYSTEM task / gtrade-ctl);
3. pack the container as ``.<name>.partial`` and verify the container itself (zip CRC + every
   member's SHA-256 against the manifest);
4. ``os.replace`` the partial over the day's file (atomic on NTFS, same folder) and re-hash it;
5. record the result (state.json) and append one line to history.jsonl.

If ANY step fails the previous file of the day is untouched, the partial and work folder are deleted,
the error is recorded and the scheduler retries. A crash or power loss at any point leaves either the
old file or the new one, never a mix (stale partials are swept on the next run).

Runners: the GTrade-App service thread (gtrade_server: schedule + catch-up at boot + periodic refresh),
the SYSTEM scheduled task ``G-TRADE\\DailyBackup`` (wake timer + StartWhenAvailable), and the desktop app
(``flush`` on close / Windows shutdown, through /api/local/daily-backup/flush/). All of them share the
one backup lock in ``run\\backup.lock``, so two backups never run at the same time.

Settings, state and history live in ``<data>\\backups\\daily`` whatever the backup location is.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import re
import shutil
import threading
import time
import uuid
import zipfile
from pathlib import Path

from . import backup as l2

FILE_PREFIX = 'G-OPTICALS-DAILY-BACKUP-'
FILE_SUFFIX = '.gbackup'
FORMAT = 'g-opticals-daily-backup/1'
FILE_RE = re.compile(r'^G-OPTICALS-DAILY-BACKUP-(\d{4}-\d{2}-\d{2})\.gbackup$')
TASK_NAME = r'G-TRADE\DailyBackup'

DEFAULTS = {
    'enabled': True,
    'time': '14:00',          # local Windows time
    'location': '',           # '' = <data>\backups\daily
    'retention_days': 30,     # daily files older than this are removed (never the newest good one)
    'refresh_minutes': 60,    # after the day's file exists: refresh it when data changed, at most this often
    'retry_minutes': 15,      # after a failure
}
MISSED_GRACE = dt.timedelta(minutes=30)   # later than slot + this = "missed" (PC was off / asleep)
HISTORY_KEEP = 3000
# Tables that change without anyone entering business data: sign-in sessions (touched every minute
# while someone is signed in), the security audit/backup bookkeeping, the licence heartbeat.
NOISE_TABLES_SQL = "relname NOT LIKE 'security\\_%' AND relname NOT IN ('django_session', 'licensing_licensestate')"
SYNC_FOLDER_MARKERS = {'onedrive': 'OneDrive', 'dropbox': 'Dropbox', 'google drive': 'Google Drive',
                       'googledrive': 'Google Drive', 'my drive': 'Google Drive', 'icloud': 'iCloud',
                       'icloud drive': 'iCloud', 'icloudrive': 'iCloud', 'box sync': 'Box', 'mega': 'MEGA',
                       'pcloud': 'pCloud', 'sync.com': 'Sync.com', 'yandex.disk': 'Yandex.Disk'}


class DailyBackupError(RuntimeError):
    pass


class SettingsError(ValueError):
    def __init__(self, errors: dict):
        super().__init__('; '.join(f'{k}: {v}' for k, v in errors.items()))
        self.errors = errors


# ---- small file helpers -----------------------------------------------------------------------

def _now() -> dt.datetime:
    return dt.datetime.now().astimezone()


def _iso(t: dt.datetime | None) -> str | None:
    return t.astimezone().isoformat(timespec='seconds') if t else None


def _parse(s: str | None) -> dt.datetime | None:
    if not s:
        return None
    try:
        t = dt.datetime.fromisoformat(s)
    except ValueError:
        return None
    return t if t.tzinfo else t.astimezone()


def _sha256(path: Path) -> str:
    return l2._sha256(path)


def _read_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return default
    except Exception:
        return default


def _write_json_atomic(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f'.{path.name}.{os.getpid()}.{uuid.uuid4().hex[:6]}.tmp')
    with tmp.open('w', encoding='utf-8') as fh:
        json.dump(data, fh, indent=1)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)


def file_name(day: dt.date) -> str:
    return f'{FILE_PREFIX}{day.isoformat()}{FILE_SUFFIX}'


def state_dir(lay) -> Path:
    return lay.backups_dir / 'daily'


# ---- application write marker -----------------------------------------------------------------
# The GTrade-App process records the time of every successful data-changing API request
# (apps/common/local_write_marker.py). PostgreSQL's own change counters reach the statistics view up
# to ~10 s late, so without this marker a sale saved just before closing the app could look "already
# backed up". Kept in memory (exact, same process as the service runner) and in run\last-write.json
# (for the SYSTEM task), written at most every few seconds.

_write_lock = threading.Lock()
_last_write = 0.0
_last_write_flushed = 0.0


def note_write(lay=None, when: float | None = None) -> None:
    global _last_write, _last_write_flushed
    t = when or time.time()
    with _write_lock:
        _last_write = max(_last_write, t)
        if lay is None or t - _last_write_flushed < 5:
            return
        _last_write_flushed = t
    try:
        _write_json_atomic(lay.run_dir / 'last-write.json', {'at': _last_write})
    except OSError:
        pass


def last_write(lay) -> float:
    on_disk = _read_json(lay.run_dir / 'last-write.json', {}).get('at') or 0.0
    return max(_last_write, float(on_disk))


# ---- settings ---------------------------------------------------------------------------------

def default_location(lay) -> Path:
    return state_dir(lay)


def load_settings(lay) -> dict:
    s = dict(DEFAULTS)
    stored = _read_json(state_dir(lay) / 'settings.json', {})
    if isinstance(stored, dict):
        s.update({k: v for k, v in stored.items() if k in DEFAULTS or k in ('enabled_at', 'updated_at', 'updated_by')})
    if not s.get('enabled_at'):
        s['enabled_at'] = None
    return s


def location(lay, settings: dict | None = None) -> Path:
    s = settings or load_settings(lay)
    return Path(s['location']) if s.get('location') else default_location(lay)


def is_sync_folder(path: Path) -> str | None:
    """The name of the cloud-sync service whose folder `path` is in, else None. Backups do not go
    there: a sync client locks / uploads files while they are written and replaced, and the backup
    holds every customer's data."""
    low = str(path).replace('/', '\\').lower()
    for var in ('OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'):
        root = os.environ.get(var)
        if root and (low + '\\').startswith(root.lower().rstrip('\\') + '\\'):
            return 'OneDrive'
    for part in low.split('\\'):
        for marker, label in SYNC_FOLDER_MARKERS.items():
            if part == marker or part.startswith(marker + ' ') or part.startswith(marker + '-'):
                return label
    return None


def _probe_writable(folder: Path) -> str | None:
    try:
        folder.mkdir(parents=True, exist_ok=True)
        probe = folder / f'.write-probe-{uuid.uuid4().hex[:8]}'
        probe.write_bytes(b'ok')
        os.replace(probe, probe.with_suffix('.moved'))
        probe.with_suffix('.moved').unlink()
    except OSError as exc:
        return f'the backup service cannot write there ({exc.strerror or exc})'
    return None


def validate_settings(lay, changes: dict) -> dict:
    """Return the cleaned changes or raise SettingsError({field: message})."""
    errors, clean = {}, {}
    if 'enabled' in changes:
        if not isinstance(changes['enabled'], bool):
            errors['enabled'] = 'must be true or false'
        else:
            clean['enabled'] = changes['enabled']
    if 'time' in changes:
        m = re.fullmatch(r'([01]\d|2[0-3]):([0-5]\d)', str(changes['time'] or ''))
        if not m:
            errors['time'] = 'use HH:MM (24-hour), for example 14:00'
        else:
            clean['time'] = m.group(0)
    if 'retention_days' in changes:
        try:
            n = int(changes['retention_days'])
            if not 7 <= n <= 3650:
                raise ValueError
            clean['retention_days'] = n
        except (TypeError, ValueError):
            errors['retention_days'] = 'between 7 and 3650 days'
    if 'location' in changes:
        raw = str(changes['location'] or '').strip()
        if not raw:
            clean['location'] = ''
        else:
            p = Path(raw)
            sync = is_sync_folder(p)
            if not p.is_absolute() or not (p.drive or str(p).startswith('\\\\')):
                errors['location'] = 'give a full folder path, for example D:\\G-OPTICALS-Backups'
            elif sync:
                errors['location'] = (f'{sync} folders are not allowed for backups (the sync client locks and uploads '
                                      'files while they are replaced). Choose a local or USB drive folder.')
            elif _inside(p, lay.install_root):
                errors['location'] = 'not inside the program folder (it is replaced on every update)'
            elif _inside(p, lay.pg_data):
                errors['location'] = 'not inside the database folder'
            else:
                problem = _probe_writable(p)
                if problem:
                    errors['location'] = (f'{problem}. Choose another folder, or have an administrator run '
                                          '"gtrade-ctl daily-backup set-location" for it.')
                else:
                    clean['location'] = str(p)
    if errors:
        raise SettingsError(errors)
    return clean


def _inside(child: Path, parent: Path) -> bool:
    try:
        Path(os.path.abspath(child)).relative_to(Path(os.path.abspath(parent)))
        return True
    except ValueError:
        return False


def save_settings(lay, changes: dict, actor: str = '') -> dict:
    clean = validate_settings(lay, changes)
    s = load_settings(lay)
    was_enabled = s['enabled'] and s.get('enabled_at')
    s.update(clean)
    if s['enabled'] and not was_enabled:
        s['enabled_at'] = _iso(_now())   # schedules before this moment are never "missed"
    s['updated_at'] = _iso(_now())
    s['updated_by'] = actor
    _write_json_atomic(state_dir(lay) / 'settings.json', s)
    append_history(lay, {'event': 'settings', 'status': 'changed', 'changes': clean, 'actor': actor})
    return s


def ensure_settings(lay) -> dict:
    """First run: store the defaults (2 PM, enabled) so 'enabled_at' marks the start of the schedule."""
    path = state_dir(lay) / 'settings.json'
    if not path.exists():
        s = dict(DEFAULTS, enabled_at=_iso(_now()), updated_at=_iso(_now()), updated_by='install')
        _write_json_atomic(path, s)
        return s
    s = load_settings(lay)
    if s['enabled'] and not s.get('enabled_at'):
        s['enabled_at'] = _iso(_now())
        _write_json_atomic(path, s)
    return s


# ---- state + history --------------------------------------------------------------------------

def load_state(lay) -> dict:
    st = _read_json(state_dir(lay) / 'state.json', {})
    return st if isinstance(st, dict) else {}


def save_state(lay, st: dict) -> None:
    _write_json_atomic(state_dir(lay) / 'state.json', st)


def append_history(lay, entry: dict) -> None:
    entry = {'at': _iso(_now()), **entry}
    path = state_dir(lay) / 'history.jsonl'
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a', encoding='utf-8') as fh:
        fh.write(json.dumps(entry, sort_keys=True) + '\n')
        fh.flush()
        os.fsync(fh.fileno())
    try:
        if path.stat().st_size > 2_000_000:
            lines = path.read_text(encoding='utf-8').splitlines()[-HISTORY_KEEP:]
            _write_json_lines_atomic(path, lines)
    except OSError:
        pass


def _write_json_lines_atomic(path: Path, lines: list[str]) -> None:
    tmp = path.with_name(f'.{path.name}.{os.getpid()}.tmp')
    tmp.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    os.replace(tmp, path)


def read_history(lay, limit: int = 200) -> list[dict]:
    path = state_dir(lay) / 'history.jsonl'
    try:
        lines = path.read_text(encoding='utf-8').splitlines()
    except FileNotFoundError:
        return []
    out = []
    for line in reversed(lines):
        try:
            out.append(json.loads(line))
        except ValueError:
            continue
        if len(out) >= limit:
            break
    return out


# ---- the container ----------------------------------------------------------------------------

def read_manifest(path: Path) -> dict:
    with zipfile.ZipFile(path) as z:
        return json.loads(z.read('manifest.json').decode('utf-8'))


def verify_container(path: Path) -> dict:
    """Zip CRC of every member + SHA-256 of each member against the manifest + format. Cheap enough
    to run on every check (it reads the file once)."""
    path = Path(path)
    errors: list[str] = []
    result = {'ok': False, 'errors': errors, 'file': path.name}
    if not path.exists():
        errors.append('file missing')
        return result
    try:
        with zipfile.ZipFile(path) as z:
            bad = z.testzip()
            if bad:
                errors.append(f'archive damaged at {bad}')
                return result
            manifest = json.loads(z.read('manifest.json').decode('utf-8'))
            if manifest.get('format') != FORMAT:
                errors.append(f'not a G OPTICALS daily backup (format {manifest.get("format")!r})')
                return result
            names = set(z.namelist())
            for fname, meta in manifest.get('files', {}).items():
                if fname not in names:
                    errors.append(f'{fname} missing from the archive')
                    continue
                h, size = hashlib.sha256(), 0
                with z.open(fname) as fh:
                    for chunk in iter(lambda: fh.read(1 << 20), b''):
                        h.update(chunk)
                        size += len(chunk)
                if h.hexdigest() != meta['sha256'] or size != meta['bytes']:
                    errors.append(f'{fname} checksum mismatch (file damaged or altered)')
            if 'db.dump' not in manifest.get('files', {}):
                errors.append('no database dump in the archive')
    except (zipfile.BadZipFile, OSError, KeyError, ValueError) as exc:
        errors.append(f'archive unreadable: {exc}')
        return result
    result['manifest'] = manifest
    result['bytes'] = path.stat().st_size
    result['ok'] = not errors
    return result


def extract(path: Path, dest: Path) -> Path:
    """Unpack a verified container into `dest` (an L2 backup folder). Refuses unsafe member names."""
    check = verify_container(path)
    if not check['ok']:
        raise DailyBackupError(f'{Path(path).name} failed verification: {check["errors"]}')
    dest.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path) as z:
        for member in z.namelist():
            if member not in ('manifest.json', 'db.dump', 'media.zip'):
                raise DailyBackupError(f'unexpected file in backup: {member}')
        z.extractall(dest)
    return dest


def _pack(work: Path, target: Path) -> None:
    with zipfile.ZipFile(target, 'w', allowZip64=True) as z:
        z.write(work / 'manifest.json', 'manifest.json', compress_type=zipfile.ZIP_DEFLATED)
        z.write(work / 'db.dump', 'db.dump', compress_type=zipfile.ZIP_STORED)   # already compressed
        if (work / 'media.zip').exists():
            z.write(work / 'media.zip', 'media.zip', compress_type=zipfile.ZIP_STORED)
    with open(target, 'rb+') as fh:
        os.fsync(fh.fileno())


# ---- the engine -------------------------------------------------------------------------------

class DailyBackup:
    """Every outside effect is injectable for tests: `pg` (PgRuntime), `creds(lay, use_superuser)`,
    `clock()` (aware local datetime), `free_bytes(path)`."""

    def __init__(self, lay, cfg, *, pg=None, creds=None, clock=_now, free_bytes=None, deep_verify='auto'):
        self.lay, self.cfg = lay, cfg
        self.pg = pg
        self.creds = creds or l2._creds
        self.clock = clock
        self.free_bytes = free_bytes or (lambda p: shutil.disk_usage(p).free)
        self.deep_verify = deep_verify  # 'auto' (when the superuser is available) | True | False

    # -- database facts --
    def _pg(self):
        if self.pg is None:
            l2._require_backup_tools(self.lay)
            self.pg = l2._pg(self.lay, self.cfg)
        return self.pg

    def _app_creds(self):
        user, password = self.creds(self.lay)
        return user or self.cfg.db_user, password

    def fingerprint(self) -> str:
        user, pw = self._app_creds()
        sql = ("SELECT coalesce(sum(n_tup_ins + n_tup_upd + n_tup_del), 0)::text || '|' || count(*)::text || '|' || "
               "coalesce((SELECT stats_reset::text FROM pg_stat_database WHERE datname = current_database()), '-') "
               f"FROM pg_stat_user_tables WHERE schemaname = 'public' AND {NOISE_TABLES_SQL}")
        return self._pg().psql(sql, user=user, password=pw, db=self.cfg.db_name).strip()

    def _table_count(self, user, pw) -> int:
        sql = ("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
               "WHERE n.nspname = 'public' AND c.relkind = 'r'")
        return int(self._pg().psql(sql, user=user, password=pw, db=self.cfg.db_name) or 0)

    # -- what exists --
    def target(self, day: dt.date, settings=None) -> Path:
        return location(self.lay, settings) / file_name(day)

    def files(self, settings=None) -> list[Path]:
        loc = location(self.lay, settings)
        if not loc.exists():
            return []
        return sorted((p for p in loc.iterdir() if FILE_RE.match(p.name)), key=lambda p: p.name, reverse=True)

    def file_info(self, path: Path, st: dict | None = None) -> dict | None:
        st = st if st is not None else load_state(self.lay)
        info = (st.get('files') or {}).get(path.name)
        if not path.exists():
            return None
        stat = path.stat()
        if info and info.get('bytes') == stat.st_size and info.get('mtime') == int(stat.st_mtime):
            return info
        try:  # state lost or file copied in: read its manifest
            m = read_manifest(path)
        except Exception:
            return {'name': path.name, 'bytes': stat.st_size, 'mtime': int(stat.st_mtime), 'unreadable': True}
        return {'name': path.name, 'bytes': stat.st_size, 'mtime': int(stat.st_mtime), 'sha256': None,
                'snapshot_at': m.get('snapshot_at'), 'fingerprint': m.get('fingerprint'),
                'created_at': m.get('first_created_at') or m.get('created_at'), 'updated_at': m.get('created_at'),
                'verification': m.get('verification_level'), 'app_version': m.get('app_version')}

    def is_current(self, info: dict | None) -> tuple[bool, str]:
        """(current?, why) for a day's file against the live database."""
        if not info or info.get('unreadable'):
            return False, 'no usable backup file'
        snap = _parse(info.get('snapshot_at'))
        if snap is None:
            return False, 'backup time unknown'
        if last_write(self.lay) > snap.timestamp():
            return False, 'data was saved after the backup was taken'
        try:
            fp = self.fingerprint()
        except Exception as exc:
            raise DailyBackupError(f'cannot reach the database: {exc}') from exc
        if fp != info.get('fingerprint'):
            return False, 'database changed since the backup was taken'
        return True, 'up to date'

    # -- build --
    def _sweep(self, folder: Path) -> None:
        """Remove partials / work folders left by an interrupted run (power cut, shutdown)."""
        if not folder.exists():
            return
        for p in folder.iterdir():
            if p.name.startswith(f'.{FILE_PREFIX}') and (p.name.endswith('.partial') or '.work-' in p.name):
                try:
                    shutil.rmtree(p) if p.is_dir() else p.unlink()
                except OSError:
                    pass

    def _deep_possible(self):
        if self.deep_verify is False:
            return None
        try:
            su = self.creds(self.lay, use_superuser=True)
        except Exception:
            if self.deep_verify is True:
                raise DailyBackupError('a full test restore needs the PostgreSQL superuser (run as Administrator)')
            return None
        return su

    def build(self, day: dt.date, *, reason: str, actor: str = '', settings=None, st=None) -> dict:
        """Take a fresh snapshot for `day` and atomically put it in place. Caller holds the lock."""
        settings = settings or load_settings(self.lay)
        st = st if st is not None else load_state(self.lay)
        loc = location(self.lay, settings)
        loc.mkdir(parents=True, exist_ok=True)
        self._sweep(loc)
        final = loc / file_name(day)
        previous = self.file_info(final, st) if final.exists() else None
        prev_sha = (previous or {}).get('sha256') or (_sha256(final) if final.exists() else None)

        # Space: the new file is written next to the old one before it replaces it.
        need = max(int((previous or {}).get('bytes') or 0) * 2, 64 * 1024 * 1024)
        free = self.free_bytes(loc)
        if free < need:
            raise DailyBackupError(f'not enough free disk space in {loc} ({free // (1 << 20)} MB free, '
                                   f'about {need // (1 << 20)} MB needed); the previous backup was kept')

        user, pw = self._app_creds()
        pg = self._pg()
        work = loc / f'.{FILE_PREFIX}{day.isoformat()}.work-{os.getpid()}-{uuid.uuid4().hex[:6]}'
        partial = loc / f'.{file_name(day)}.partial'
        started = time.monotonic()
        try:
            work.mkdir()
            fp = self.fingerprint()
            tables = self._table_count(user, pw)
            snapshot_at = self.clock()
            dump = work / 'db.dump'
            # One pg_dump = one consistent (repeatable-read) snapshot of every table.
            pg.run('pg_dump', '-h', '127.0.0.1', '-p', str(self.cfg.db_port), '-U', user, '-d', self.cfg.db_name,
                   '-Fc', '-Z', '6', '--no-password', '-f', str(dump), password=pw, timeout=6 * 3600)
            manifest = {
                'format': FORMAT, 'name': file_name(day)[:-len(FILE_SUFFIX)], 'kind': 'daily', 'date': day.isoformat(),
                'reason': reason, 'actor': actor, 'snapshot_at': _iso(snapshot_at),
                'created_at': dt.datetime.now(dt.timezone.utc).isoformat(),
                'first_created_at': (previous or {}).get('created_at') or _iso(snapshot_at),
                'scheduled_time': settings['time'], 'app_version': self.cfg.version, 'install_id': self.cfg.install_id,
                'db_name': self.cfg.db_name, 'pg_major': pg.binary_major(),
                'migrations': l2._applied_migrations(pg, user, pw, self.cfg.db_name),
                'fingerprint': fp, 'tables': tables,
                'files': {'db.dump': {'sha256': _sha256(dump), 'bytes': dump.stat().st_size}},
            }
            media = self.lay.media_dir
            mz = work / 'media.zip'
            with zipfile.ZipFile(mz, 'w', zipfile.ZIP_DEFLATED) as z:
                if media.exists():
                    for f in sorted(media.rglob('*')):
                        if f.is_file():
                            z.write(f, f.relative_to(media).as_posix())
            manifest['files']['media.zip'] = {'sha256': _sha256(mz), 'bytes': mz.stat().st_size}
            (work / 'manifest.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')

            # Verify the snapshot BEFORE it can replace anything.
            check = l2.verify_backup(work, lay=self.lay, cfg=self.cfg, deep=False)
            errors = list(check.get('errors') or [])
            if not errors:
                listing = pg.run('pg_restore', '--list', str(dump), check=False)
                data_entries = sum(1 for line in listing.stdout.splitlines() if ' TABLE DATA public ' in line)
                if data_entries != tables:
                    errors.append(f'dump incomplete: {data_entries} table data sections for {tables} tables')
            if manifest['pg_major'] != pg.binary_major():
                errors.append('PostgreSQL version changed during the backup')
            level = 'quick'
            if not errors:
                su = self._deep_possible()
                if su:
                    deep = self._deep_restore_check(work, su, tables)
                    errors += deep
                    level = 'test-restore' if not deep else level
            if errors:
                raise DailyBackupError('the new backup failed verification, previous file kept: ' + '; '.join(errors))
            manifest['verification_level'] = level
            manifest['seconds'] = round(time.monotonic() - started, 1)
            (work / 'manifest.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')
            # verify_backup re-reads the manifest: its own checksums are unchanged by these two keys.

            _pack(work, partial)
            cont = verify_container(partial)
            if not cont['ok']:
                raise DailyBackupError('the new backup file failed verification, previous file kept: '
                                       + '; '.join(cont['errors']))
            new_sha = _sha256(partial)
            os.replace(partial, final)           # atomic: old file until here, new file after
            if _sha256(final) != new_sha:
                raise DailyBackupError('the backup file changed after it was put in place')
        except Exception:
            try:
                partial.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        finally:
            shutil.rmtree(work, ignore_errors=True)

        stat = final.stat()
        info = {'name': final.name, 'date': day.isoformat(), 'sha256': new_sha, 'bytes': stat.st_size,
                'mtime': int(stat.st_mtime), 'snapshot_at': manifest['snapshot_at'], 'fingerprint': fp,
                'created_at': manifest['first_created_at'], 'updated_at': _iso(self.clock()),
                'verification': level, 'seconds': manifest['seconds'], 'app_version': self.cfg.version,
                'tables': tables}
        return {'info': info, 'previous_sha256': prev_sha, 'replaced': previous is not None, 'path': str(final)}

    def _deep_restore_check(self, work: Path, su, tables: int) -> list[str]:
        su_user, su_pw = su
        pg = self._pg()
        scratch = f'gtrade_dailycheck_{int(time.time())}_{os.getpid()}'
        errors = []
        try:
            pg.psql(f'CREATE DATABASE "{scratch}" OWNER "{self.cfg.db_user}" TEMPLATE template0', user=su_user, password=su_pw)
            pg.run('pg_restore', '-h', '127.0.0.1', '-p', str(self.cfg.db_port), '-U', su_user, '-d', scratch, '--no-owner',
                   f'--role={self.cfg.db_user}', '--exit-on-error', str(work / 'db.dump'), password=su_pw, timeout=6 * 3600)
            got = int(pg.psql("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
                              "WHERE n.nspname = 'public' AND c.relkind = 'r'", user=su_user, password=su_pw, db=scratch) or 0)
            if got != tables:
                errors.append(f'test restore produced {got} tables, expected {tables}')
            manifest = json.loads((work / 'manifest.json').read_text(encoding='utf-8'))
            if l2._applied_migrations(pg, su_user, su_pw, scratch) != manifest.get('migrations'):
                errors.append('test restore migration state differs from the manifest')
        except Exception as exc:
            errors.append(f'test restore failed: {exc}')
        finally:
            pg.psql(f'DROP DATABASE IF EXISTS "{scratch}" WITH (FORCE)', user=su_user, password=su_pw, check=False)
        return errors

    # -- the one entry point every runner uses --
    def ensure_current(self, *, reason: str, actor: str = '', force=False, day: dt.date | None = None,
                       wait_lock: float = 0, settings=None) -> dict:
        """Bring the day's file up to date. Returns {'status': created|updated|up_to_date|busy|failed, ...}."""
        settings = settings or load_settings(self.lay)
        now = self.clock()
        day = day or now.date()
        deadline = time.monotonic() + wait_lock
        while True:
            try:
                lock = l2._Lock(self.lay.run_dir / 'backup.lock')
                lock.__enter__()
                break
            except l2.BackupError:
                if time.monotonic() >= deadline:
                    return {'status': 'busy', 'message': 'Another backup or restore is running.'}
                time.sleep(2)
        try:
            set_running(self.lay, reason)
            st = load_state(self.lay)
            final = self.target(day, settings)
            info = self.file_info(final, st) if final.exists() else None
            if not force and info:
                try:
                    current, why = self.is_current(info)
                except DailyBackupError as exc:
                    return self._failed(str(exc), reason, actor, day, settings, final, info, now, now)
                if current:
                    st['last_check_at'] = _iso(now)
                    st['last_status'] = 'up_to_date'
                    save_state(self.lay, st)
                    return {'status': 'up_to_date', 'file': final.name, 'reason': reason, 'detail': why}
            t0 = self.clock()
            try:
                res = self.build(day, reason=reason, actor=actor, settings=settings, st=st)
            except Exception as exc:
                return self._failed(str(exc), reason, actor, day, settings, final, info, now, t0)
            info = res['info']
            status = 'updated' if res['replaced'] else 'created'
            st = load_state(self.lay)
            st.setdefault('files', {})[info['name']] = info
            st.update(last_status=status, last_success_at=info['updated_at'], last_file=info['name'],
                      last_attempt_at=_iso(t0), last_error=None, last_check_at=info['updated_at'],
                      last_seconds=info['seconds'], failures_today=0)
            if not res['replaced']:
                st['last_created_at'] = info['updated_at']
            st['files'] = {k: v for k, v in st['files'].items() if (location(self.lay, settings) / k).exists()}
            save_state(self.lay, st)
            append_history(self.lay, {'event': 'backup', 'status': status, 'reason': reason, 'actor': actor,
                                      'date': day.isoformat(), 'scheduled_time': settings['time'],
                                      'executed_at': _iso(t0), 'file': info['name'],
                                      'previous_sha256': res['previous_sha256'], 'new_sha256': info['sha256'],
                                      'bytes': info['bytes'], 'seconds': info['seconds'],
                                      'verification': info['verification']})
            try:
                removed = self.apply_retention(settings)
            except Exception:
                removed = []
            return {'status': status, 'file': info['name'], 'bytes': info['bytes'], 'sha256': info['sha256'],
                    'previous_sha256': res['previous_sha256'], 'verification': info['verification'],
                    'seconds': info['seconds'], 'reason': reason, 'retention_removed': removed}
        finally:
            set_running(self.lay, None)
            lock.__exit__(None, None, None)

    def _failed(self, msg, reason, actor, day, settings, final, info, now, t0) -> dict:
        """Record a failed attempt (state + history). The previous file was never touched."""
        st = load_state(self.lay)
        st.update(last_status='failed', last_error=msg, last_error_at=_iso(self.clock()),
                  last_attempt_at=_iso(t0), failures_today=_count_today(st, now) + 1, failures_day=now.date().isoformat())
        save_state(self.lay, st)
        append_history(self.lay, {'event': 'backup', 'status': 'failed', 'reason': reason, 'actor': actor,
                                  'date': day.isoformat(), 'scheduled_time': settings['time'],
                                  'executed_at': _iso(t0), 'file': final.name, 'error': msg,
                                  'previous_sha256': (info or {}).get('sha256')})
        return {'status': 'failed', 'error': msg, 'file': final.name, 'reason': reason}

    def apply_retention(self, settings=None) -> list[str]:
        settings = settings or load_settings(self.lay)
        keep_days = int(settings.get('retention_days') or DEFAULTS['retention_days'])
        files = self.files(settings)
        if len(files) <= 1:
            return []
        cutoff = self.clock().date() - dt.timedelta(days=keep_days)
        newest = files[0].name
        removed = []
        for p in files:
            day = dt.date.fromisoformat(FILE_RE.match(p.name).group(1))
            if p.name != newest and day < cutoff:
                try:
                    p.unlink()
                    removed.append(p.name)
                except OSError:
                    pass
        if removed:
            append_history(self.lay, {'event': 'retention', 'status': 'removed', 'files': removed,
                                      'retention_days': keep_days})
        return removed


def _count_today(st: dict, now: dt.datetime) -> int:
    return int(st.get('failures_today') or 0) if st.get('failures_day') == now.date().isoformat() else 0


# ---- "is a backup running" (for the dashboard), across processes ------------------------------

def set_running(lay, reason: str | None) -> None:
    path = lay.run_dir / 'daily-backup.running.json'
    try:
        if reason is None:
            path.unlink(missing_ok=True)
        else:
            _write_json_atomic(path, {'reason': reason, 'since': _iso(_now()), 'pid': os.getpid()})
    except OSError:
        pass


def running(lay) -> dict | None:
    info = _read_json(lay.run_dir / 'daily-backup.running.json', None)
    if not info:
        return None
    if not (lay.run_dir / 'backup.lock').exists():
        return None  # the lock went away with its process: nothing is running
    return info


# ---- the schedule ------------------------------------------------------------------------------

def slot(settings: dict, day: dt.date, tz) -> dt.datetime:
    hh, mm = (int(x) for x in settings['time'].split(':'))
    return dt.datetime.combine(day, dt.time(hh, mm), tzinfo=tz)


def decide(settings: dict, st: dict, now: dt.datetime, *, today_file_exists: bool, startup=False) -> tuple[str | None, str]:
    """What the scheduler should do now: (reason or None, explanation). Pure, for tests.

    * the day's slot has passed and was not done            -> 'scheduled' (or 'missed' when late)
    * before the slot, but yesterday's slot was never done   -> 'missed' (PC off / asleep at that time)
    * the day's file exists and data changed since           -> 'data-changed' (at most every refresh_minutes;
      right away at the first check after a restart)
    * the last attempt failed                                -> wait retry_minutes, then try again
    """
    if not settings.get('enabled'):
        return None, 'automatic backup is disabled'
    tz = now.tzinfo
    today_slot = slot(settings, now.date(), tz)
    enabled_at = _parse(settings.get('enabled_at')) or now
    done = st.get('slot_done') or ''
    last_attempt = _parse(st.get('last_attempt_at'))
    # A failure before a restart is retried at once; within one running process, wait retry_minutes.
    if not startup and st.get('last_status') == 'failed' and last_attempt and \
            now - last_attempt < dt.timedelta(minutes=int(settings.get('retry_minutes') or 15)):
        return None, 'waiting to retry after a failure'
    if now >= today_slot and done < now.date().isoformat():
        # (Also on the day automatic backup is first enabled after the slot: protect today at once.)
        return ('scheduled' if now - today_slot <= MISSED_GRACE else 'missed'), f'{settings["time"]} backup due'
    prev_slot = today_slot - dt.timedelta(days=1)
    if now < today_slot and prev_slot >= enabled_at and done < prev_slot.date().isoformat():
        return 'missed', f'the {prev_slot.date().isoformat()} {settings["time"]} backup did not run'
    if today_file_exists:
        seen = [t for t in (_parse(st.get('last_success_at')), _parse(st.get('last_check_at'))) if t]
        last_ok = max(seen) if seen else None
        every = dt.timedelta(minutes=int(settings.get('refresh_minutes') or 60))
        if startup or not last_ok or now - last_ok >= every:
            return 'data-changed', 'check whether new data needs backing up'
    return None, 'nothing due'


def next_run(settings: dict, st: dict, now: dt.datetime) -> dt.datetime | None:
    if not settings.get('enabled'):
        return None
    today_slot = slot(settings, now.date(), now.tzinfo)
    if now < today_slot or (st.get('slot_done') or '') < now.date().isoformat():
        return max(today_slot, now) if now >= today_slot else today_slot
    return slot(settings, now.date() + dt.timedelta(days=1), now.tzinfo)


def tick(engine: DailyBackup, *, startup=False, actor='scheduler') -> dict:
    """One scheduler pass (service thread every few minutes; the SYSTEM task on its triggers)."""
    lay = engine.lay
    settings = ensure_settings(lay)
    st = load_state(lay)
    now = engine.clock()
    today_exists = engine.target(now.date(), settings).exists()
    reason, why = decide(settings, st, now, today_file_exists=today_exists, startup=startup)
    if not reason:
        return {'status': 'idle', 'detail': why}
    res = engine.ensure_current(reason=reason, actor=actor, settings=settings)
    if res['status'] in ('created', 'updated', 'up_to_date') and reason in ('scheduled', 'missed'):
        st = load_state(lay)
        today_slot = slot(settings, now.date(), now.tzinfo)
        # 'missed' before today's slot recovers yesterday's slot; otherwise today's slot is done.
        st['slot_done'] = (now.date() if now >= today_slot else now.date() - dt.timedelta(days=1)).isoformat()
        st['slot_done_at'] = _iso(engine.clock())
        save_state(lay, st)
        if reason == 'missed':
            append_history(lay, {'event': 'schedule', 'status': 'missed-recovered', 'detail': why,
                                 'executed_at': _iso(now), 'file': res.get('file')})
    res['decision'] = reason
    return res


def flush(engine: DailyBackup, *, reason='app-close', actor='', wait_lock=600) -> dict:
    """ERP close / Windows shutdown: make sure nothing entered today is missing from a daily backup.
    Today's file is created or refreshed only when the data changed since the newest daily file."""
    settings = load_settings(engine.lay)
    if not settings.get('enabled'):
        return {'status': 'disabled'}
    today = engine.clock().date()
    if not engine.target(today, settings).exists():
        files = engine.files(settings)
        newest = engine.file_info(files[0]) if files else None
        if newest:
            current, _why = engine.is_current(newest)
            if current:
                return {'status': 'up_to_date', 'file': files[0].name, 'reason': reason}
    return engine.ensure_current(reason=reason, actor=actor, wait_lock=wait_lock, settings=settings)


# ---- status for the dashboard -------------------------------------------------------------------

def status(lay, engine: DailyBackup | None = None) -> dict:
    settings = load_settings(lay)
    st = load_state(lay)
    now = _now()
    loc = location(lay, settings)
    files = []
    if loc.exists():
        for p in sorted((p for p in loc.iterdir() if FILE_RE.match(p.name)), key=lambda p: p.name, reverse=True)[:60]:
            info = (st.get('files') or {}).get(p.name) or {}
            stat = p.stat()
            files.append({'name': p.name, 'date': FILE_RE.match(p.name).group(1), 'bytes': stat.st_size,
                          'updated_at': info.get('updated_at') or dt.datetime.fromtimestamp(stat.st_mtime).astimezone().isoformat(timespec='seconds'),
                          'created_at': info.get('created_at'), 'snapshot_at': info.get('snapshot_at'),
                          'verification': info.get('verification'), 'sha256': info.get('sha256')})
    today = next((f for f in files if f['date'] == now.date().isoformat()), None)
    pending = None
    if engine is not None and settings.get('enabled'):
        try:
            newest = engine.file_info(loc / files[0]['name'], st) if files else None
            current, why = engine.is_current(newest)
            pending = None if current else why
        except Exception as exc:
            pending = f'unknown ({exc})'
    nxt = next_run(settings, st, now)
    out = {
        'enabled': settings['enabled'], 'time': settings['time'], 'location': str(loc),
        'location_is_default': not settings.get('location'), 'retention_days': settings['retention_days'],
        'refresh_minutes': settings['refresh_minutes'],
        'last_success_at': st.get('last_success_at'), 'last_created_at': st.get('last_created_at'),
        'last_status': st.get('last_status'), 'last_error': st.get('last_error'),
        'last_error_at': st.get('last_error_at'), 'last_seconds': st.get('last_seconds'),
        'slot_done': st.get('slot_done'), 'next_run_at': _iso(nxt) if nxt else None,
        'today_file': today, 'files': files, 'running': running(lay), 'pending': pending,
        'task': st.get('task'), 'settings_updated_at': settings.get('updated_at'),
        'settings_updated_by': settings.get('updated_by'), 'file_pattern': f'{FILE_PREFIX}YYYY-MM-DD{FILE_SUFFIX}',
    }
    out['attention'] = bool(settings['enabled'] and (st.get('last_status') == 'failed' or not files))
    return out


def verify_file(lay, cfg, path: Path, *, deep=False, creds=None) -> dict:
    """Container check + the L2 checks on the unpacked copy (pg_restore --list; deep = test restore)."""
    rep = verify_container(path)
    if not rep['ok']:
        return rep
    tmp = lay.temp_dir / f'daily-verify-{uuid.uuid4().hex[:8]}'
    try:
        extract(path, tmp)
        inner = l2.verify_backup(tmp, lay=lay, cfg=cfg, deep=deep)
        rep['errors'] += inner.get('errors') or []
        rep['objects'] = inner.get('objects')
        rep['media_files'] = inner.get('media_files')
        if deep:
            rep['restored_tables'] = inner.get('restored_tables')
        rep['deep'] = deep
    except Exception as exc:
        rep['errors'].append(str(exc))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    rep['ok'] = not rep['errors']
    rep.pop('manifest', None)
    return rep


# ---- Windows scheduled task (wake timer + run-when-available) -------------------------------------

def task_xml(install_root: Path, data_root: Path, hhmm: str) -> str:
    """SYSTEM task: daily at the backup time with WakeToRun (wakes a sleeping PC only where Windows
    'Allow wake timers' is on: this never changes power settings) and StartWhenAvailable (a run missed
    while the PC was off starts as soon as it is back), plus a boot trigger for catch-up."""
    from xml.sax.saxutils import escape
    hh, mm = hhmm.split(':')
    cmd = escape(str(Path(install_root) / 'gtrade-ctl.cmd'))
    args = escape(f'--data-root "{data_root}" daily-backup run --source task')
    return f'''<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>G OPTICALS automatic daily backup (one verified file per day).</Description></RegistrationInfo>
  <Triggers>
    <CalendarTrigger><StartBoundary>2026-01-01T{hh}:{mm}:00</StartBoundary><Enabled>true</Enabled>
      <ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger>
    <BootTrigger><Enabled>true</Enabled><Delay>PT10M</Delay></BootTrigger>
  </Triggers>
  <Principals><Principal id="Author"><UserId>S-1-5-18</UserId><RunLevel>HighestAvailable</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>true</WakeToRun>
    <ExecutionTimeLimit>PT3H</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure><Interval>PT15M</Interval><Count>3</Count></RestartOnFailure>
  </Settings>
  <Actions Context="Author"><Exec><Command>{cmd}</Command><Arguments>{args}</Arguments></Exec></Actions>
</Task>
'''


def register_task(lay, runner=None) -> dict:
    import subprocess
    from .update_agent import _schtasks
    runner = runner or subprocess.run
    settings = ensure_settings(lay)
    xml = lay.run_dir / 'daily-backup-task.xml'
    xml.parent.mkdir(parents=True, exist_ok=True)
    xml.write_text(task_xml(lay.install_root, lay.data_root, settings['time']), encoding='utf-16')
    try:
        r = _schtasks('/Create', '/F', '/TN', TASK_NAME, '/XML', str(xml), runner=runner)
    finally:
        xml.unlink(missing_ok=True)
    ok = r.returncode == 0
    st = load_state(lay)
    st['task'] = {'registered': ok, 'time': settings['time'], 'at': _iso(_now()),
                  'output': (r.stdout or r.stderr or '').strip()[:300]}
    save_state(lay, st)
    return {'task': TASK_NAME, 'registered': ok, 'time': settings['time'], 'output': st['task']['output']}


def sync_task(lay, runner=None) -> dict | None:
    """Re-register the task when the dashboard changed the backup time (runs as SYSTEM: the daily task
    itself and the update agent call it; the web service cannot change a SYSTEM task)."""
    settings = load_settings(lay)
    task = load_state(lay).get('task') or {}
    if task.get('registered') and task.get('time') == settings['time']:
        return None
    return register_task(lay, runner=runner)


def unregister_task(runner=None) -> dict:
    import subprocess
    from .update_agent import _schtasks
    r = _schtasks('/Delete', '/F', '/TN', TASK_NAME, runner=runner or subprocess.run)
    return {'task': TASK_NAME, 'removed': r.returncode == 0}


def shutdown_flush(engine: DailyBackup, budget_seconds: float) -> dict:
    """Windows is shutting down (service stop). Try the final refresh only when the last backup took
    clearly less than the time Windows allows; otherwise leave it for the next start (the catch-up
    refresh runs at the first check after boot). Either way the existing file stays intact: an
    interrupted run only ever leaves a partial that is swept later."""
    st = load_state(engine.lay)
    last = float(st.get('last_seconds') or 0)
    if not last or last * 1.5 > budget_seconds:
        st['pending_at_shutdown'] = _iso(engine.clock())
        save_state(engine.lay, st)
        append_history(engine.lay, {'event': 'shutdown', 'status': 'deferred',
                                    'detail': f'last backup took {last or "?"} s; shutdown allows about {budget_seconds:.0f} s'})
        return {'status': 'deferred'}
    res = flush(engine, reason='shutdown', wait_lock=0)
    if res.get('status') not in ('created', 'updated', 'up_to_date', 'disabled'):
        st = load_state(engine.lay)
        st['pending_at_shutdown'] = _iso(engine.clock())
        save_state(engine.lay, st)
    return res
