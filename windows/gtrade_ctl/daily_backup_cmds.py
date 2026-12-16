"""gtrade-ctl daily-backup run|flush|status|history|verify|restore|register|unregister|sync-task|set-location
(see daily_backup.py)."""

from __future__ import annotations

import datetime as dt
from pathlib import Path

from .cli import EXIT, _cfg, _layout, command, out


@command('daily-backup', 'Automatic daily backup (one file per day, 2 PM): run | flush | status | history | '
                         'verify | restore | register | unregister | sync-task | set-location')
def cmd_daily_backup(args, sub=None):
    if sub:
        sub.add_argument('action', choices=['run', 'flush', 'status', 'history', 'verify', 'restore', 'register',
                                            'unregister', 'sync-task', 'set-location'])
        sub.add_argument('--source', default='manual', help='run: who started it (task | manual)')
        sub.add_argument('--now', action='store_true', help='run: back up now even if nothing is due')
        sub.add_argument('--date', help='verify / restore: the day (YYYY-MM-DD) of the daily file')
        sub.add_argument('--file', help='verify / restore: a .gbackup file (for example on a USB disk)')
        sub.add_argument('--deep', action='store_true', help='verify: also restore into a throwaway database')
        sub.add_argument('--confirm', action='store_true', help='restore: required (replaces the live database)')
        sub.add_argument('--folder', help='set-location: the backup folder ("" = default)')
        sub.add_argument('--no-services', action='store_true')
        return None
    from . import daily_backup as d
    lay = _layout(args)
    if args.action == 'register':
        from . import install_config
        cfg = install_config.read(lay.install_json) if lay.install_json.exists() else None
        if cfg is None or not cfg.is_server_side:
            return out({'task': d.TASK_NAME, 'registered': False, 'skipped': 'no database on this computer'})
        d.ensure_settings(lay)
        rep = d.register_task(lay)
        return out(rep, 0 if rep['registered'] else EXIT['services'])
    if args.action == 'unregister':
        return out(d.unregister_task())
    if args.action == 'sync-task':
        return out({'synced': d.sync_task(lay)})
    if args.action == 'history':
        return out({'history': d.read_history(lay)})
    if args.action == 'set-location':
        # Administrator: create the folder and let the backup service write there, then save it.
        folder = (args.folder or '').strip()
        if folder:
            from . import services, winacl
            services.require_elevation('Setting the backup folder')
            p = Path(folder)
            p.mkdir(parents=True, exist_ok=True)
            # Same policy as <data>\backups: only SYSTEM, Administrators and the app service. A folder
            # on another drive would otherwise inherit e.g. "Authenticated Users: Modify" from D:\.
            winacl.protect(p, [winacl.SYSTEM, winacl.ADMINISTRATORS], modify=winacl.service_principals()['app'])
        try:
            s = d.save_settings(lay, {'location': folder}, actor='gtrade-ctl')
        except d.SettingsError as exc:
            return out({'error': exc.errors}, EXIT['config'])
        return out({'location': str(d.location(lay, s))})
    cfg = _cfg(lay)
    engine = d.DailyBackup(lay, cfg)
    if args.action == 'status':
        return out(d.status(lay, engine))
    if args.action == 'run':
        if args.source == 'task':
            try:
                d.sync_task(lay)  # the dashboard may have changed the time; SYSTEM can re-register
            except Exception:  # noqa: BLE001 - never block the backup on this
                pass
        if args.now:
            res = engine.ensure_current(reason='manual', actor='gtrade-ctl', force=True, wait_lock=600)
        else:
            res = d.tick(engine, startup=args.source == 'task', actor=f'task' if args.source == 'task' else 'gtrade-ctl')
        return out(res, EXIT['backup'] if res.get('status') == 'failed' else 0)
    if args.action == 'flush':
        res = d.flush(engine, reason='manual-flush', actor='gtrade-ctl')
        return out(res, EXIT['backup'] if res.get('status') == 'failed' else 0)
    if args.file:
        path = Path(args.file)
    else:
        day = dt.date.fromisoformat(args.date) if args.date else dt.date.today()
        path = d.location(lay) / d.file_name(day)
    if args.action == 'verify':
        rep = d.verify_file(lay, cfg, path, deep=args.deep)
        d.append_history(lay, {'event': 'verify', 'status': 'ok' if rep['ok'] else 'failed', 'file': path.name,
                               'deep': args.deep, 'errors': rep.get('errors')})
        return out(rep, 0 if rep['ok'] else EXIT['backup'])
    # restore = unpack the day's file and use the ordinary, proven restore (backup restore --path)
    from .backup_cmds import restore_from
    return restore_from(args, lay, cfg, path)
