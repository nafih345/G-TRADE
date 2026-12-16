"""/api/local/ (Windows local edition only): server backup status and "Back up now", and the
automatic daily backup (gtrade_ctl/daily_backup.py): status, settings, run, verify, history, and the
close/shutdown flush the desktop app calls.

The heavy lifting is gtrade_ctl.backup (shipped next to the backend). The app connects with its own
database role, which owns the database, so it can dump it; restoring needs Administrator rights and
is done with gtrade-ctl only (Server Manager / command line), never from the browser.
"""

import json
import threading
import time

from rest_framework import permissions, status
from rest_framework.response import Response
from rest_framework.views import APIView

_running = threading.Lock()


class IsServerAdmin(permissions.BasePermission):
    """A server backup holds every client on this installation, so only the Local Super Admin or an
    owner / administrator of the installation owner's organization may see or start one
    (edition.installation_admin). A client company's administrator may not."""
    message = 'Only the Local Super Admin or the installation owner\'s administrator can manage server backups.'

    def has_permission(self, request, view):
        from apps.common.edition import installation_admin
        return installation_admin(request.user)


def _layout():
    from gtrade_ctl.paths import layout
    return layout()


class ServerBackupsView(APIView):
    permission_classes = [permissions.IsAuthenticated, IsServerAdmin]

    def get(self, request):
        from gtrade_ctl import backup
        lay = _layout()
        idx_path = lay.backups_dir / 'db' / 'index.json'
        index = json.loads(idx_path.read_text(encoding='utf-8')) if idx_path.exists() else backup.write_index(lay)
        for b in index.get('backups', []):
            b.pop('path', None)  # no server paths to the browser
        index['running'] = _running.locked()
        try:
            from gtrade_ctl import daily_backup
            index['schedule'] = daily_backup.load_settings(lay)['time']
        except Exception:
            index['schedule'] = None
        return Response(index)

    def post(self, request):
        from gtrade_ctl import backup, install_config
        if not _running.acquire(blocking=False):
            return Response({'error': 'A backup is already running.'}, status=status.HTTP_409_CONFLICT)
        try:
            lay = _layout()
            cfg = install_config.read(lay.install_json)
            m = backup.create_backup(lay, cfg, kind='manual', include_media=True, actor=request.user.username)
        except Exception as exc:
            try:
                backup.write_index(_layout(), last_error=str(exc))
            except Exception:
                pass
            return Response({'error': f'Backup failed: {exc}'}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)
        finally:
            _running.release()
        return Response({'name': m['name'], 'verified': m['verified'],
                         'bytes': sum(f['bytes'] for f in m['files'].values())}, status=status.HTTP_201_CREATED)


# ---- automatic daily backup ----------------------------------------------------------------------

import ipaddress  # noqa: E402
import uuid  # noqa: E402

_jobs = {}            # job id -> {'kind', 'status': running|done, 'result', 'started_at'}
_jobs_lock = threading.Lock()


def _engine():
    from gtrade_ctl import daily_backup, install_config
    lay = _layout()
    return daily_backup.DailyBackup(lay, install_config.read(lay.install_json))


def _start_job(kind, fn):
    """Run `fn` on a thread; at most one job of a kind at a time (the backup lock serialises the rest)."""
    with _jobs_lock:
        for jid, job in _jobs.items():
            if job['kind'] == kind and job['status'] == 'running':
                return jid, False
        jid = uuid.uuid4().hex[:12]
        _jobs[jid] = {'kind': kind, 'status': 'running', 'result': None, 'started_at': time.time()}
        # keep the table small
        for old in [k for k, j in _jobs.items() if j['status'] == 'done' and time.time() - j['started_at'] > 3600]:
            _jobs.pop(old, None)

    def run():
        try:
            result = fn()
        except Exception as exc:  # recorded for the caller; the engine records its own history
            result = {'status': 'failed', 'error': str(exc)}
        with _jobs_lock:
            _jobs[jid].update(status='done', result=result)

    threading.Thread(target=run, name=f'daily-backup-{kind}', daemon=True).start()
    return jid, True


def _job(jid):
    with _jobs_lock:
        job = _jobs.get(jid)
        return dict(job) if job else None


class DailyBackupView(APIView):
    """GET: the dashboard (settings, last success / update, next run, today's file, files, errors)."""
    permission_classes = [permissions.IsAuthenticated, IsServerAdmin]

    def get(self, request):
        from gtrade_ctl import daily_backup
        engine = _engine()
        data = daily_backup.status(engine.lay, engine)
        with _jobs_lock:
            data['jobs'] = {j['kind']: jid for jid, j in _jobs.items() if j['status'] == 'running'}
        return Response(data)


class DailyBackupSettingsView(APIView):
    """PATCH {enabled, time, location, retention_days}. The schedule default (2 PM) only changes here."""
    permission_classes = [permissions.IsAuthenticated, IsServerAdmin]

    def patch(self, request):
        from gtrade_ctl import daily_backup
        lay = _layout()
        allowed = {k: v for k, v in (request.data or {}).items() if k in ('enabled', 'time', 'location', 'retention_days')}
        if not allowed:
            return Response({'error': 'Nothing to change.'}, status=status.HTTP_400_BAD_REQUEST)
        try:
            daily_backup.save_settings(lay, allowed, actor=request.user.username)
        except daily_backup.SettingsError as exc:
            return Response({'errors': exc.errors}, status=status.HTTP_400_BAD_REQUEST)
        _audit(request, 'DAILY_BACKUP_SETTINGS_UPDATED', allowed)
        return Response(daily_backup.status(lay, _engine()))


class DailyBackupRunView(APIView):
    """POST: Backup Now (fresh snapshot of today's file even if nothing changed). GET ?job=: progress."""
    permission_classes = [permissions.IsAuthenticated, IsServerAdmin]

    def post(self, request):
        engine = _engine()
        actor = request.user.username
        jid, started = _start_job('run', lambda: engine.ensure_current(reason='manual', actor=actor, force=True,
                                                                       wait_lock=900))
        return Response({'job': jid, 'started': started}, status=status.HTTP_202_ACCEPTED)

    def get(self, request):
        job = _job(request.query_params.get('job', ''))
        if not job:
            return Response({'error': 'Unknown job.'}, status=status.HTTP_404_NOT_FOUND)
        return Response(job)


class DailyBackupVerifyView(APIView):
    """POST {date?: 'YYYY-MM-DD'}: verify that day's file (container checksums + database archive)."""
    permission_classes = [permissions.IsAuthenticated, IsServerAdmin]

    def post(self, request):
        import datetime as dt
        from gtrade_ctl import daily_backup
        engine = _engine()
        raw = (request.data or {}).get('date') or ''
        try:
            day = dt.date.fromisoformat(raw) if raw else dt.date.today()
        except ValueError:
            return Response({'error': 'date must be YYYY-MM-DD'}, status=status.HTTP_400_BAD_REQUEST)
        path = engine.target(day)
        rep = daily_backup.verify_file(engine.lay, engine.cfg, path, deep=False)
        daily_backup.append_history(engine.lay, {'event': 'verify', 'status': 'ok' if rep['ok'] else 'failed',
                                                 'file': path.name, 'actor': request.user.username,
                                                 'errors': rep.get('errors')})
        return Response(rep)


class DailyBackupHistoryView(APIView):
    permission_classes = [permissions.IsAuthenticated, IsServerAdmin]

    def get(self, request):
        from gtrade_ctl import daily_backup
        try:
            limit = max(1, min(1000, int(request.query_params.get('limit', 200))))
        except ValueError:
            limit = 200
        return Response({'history': daily_backup.read_history(_layout(), limit)})


class LoopbackOnly(permissions.BasePermission):
    """The desktop app on THIS computer. Behind nginx, waitress sets REMOTE_ADDR from the
    X-Forwarded-For that nginx itself writes ($remote_addr), so it cannot be spoofed by a client."""
    message = 'Only the G OPTICALS app on the server computer can request this.'

    def has_permission(self, request, view):
        try:
            return ipaddress.ip_address(request.META.get('REMOTE_ADDR', '')).is_loopback
        except ValueError:
            return False


class DailyBackupFlushView(APIView):
    """The desktop app is closing (or Windows is shutting down): bring today's backup up to date if
    data changed since the newest daily file. POST starts it (or joins the running one), GET ?job=
    reports. No sign-in needed (the app may be on the login screen), loopback only, and it can only
    ever make a backup current - nothing is returned but the outcome."""
    authentication_classes = []
    permission_classes = [LoopbackOnly]

    def post(self, request):
        from gtrade_ctl import daily_backup
        reason = (request.data or {}).get('reason') or 'app-close'
        if reason not in ('app-close', 'windows-shutdown'):
            reason = 'app-close'
        engine = _engine()
        jid, started = _start_job('flush', lambda: daily_backup.flush(engine, reason=reason, actor='desktop app'))
        return Response({'job': jid, 'started': started}, status=status.HTTP_202_ACCEPTED)

    def get(self, request):
        job = _job(request.query_params.get('job', ''))
        if not job:
            return Response({'error': 'Unknown job.'}, status=status.HTTP_404_NOT_FOUND)
        result = job.get('result') or {}
        return Response({'status': job['status'], 'outcome': result.get('status'), 'file': result.get('file'),
                         'error': result.get('error'), 'message': result.get('message')})


def _audit(request, event, details):
    try:
        from apps.security.audit import log_event
        log_event(event, 'BACKUP', 'Automatic daily backup settings changed', request=request, details=details)
    except Exception:
        pass
