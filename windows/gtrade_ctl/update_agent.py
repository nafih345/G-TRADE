"""Update Agent: unattended, signed software updates for a Windows server installation.

Runs as a Windows scheduled task under LocalSystem (registered by the elevated installer with
``gtrade-ctl update-agent register``), so a published Stable release is downloaded, verified and
installed WITHOUT anyone approving a UAC prompt — and never at a moment when the shop is working.

One run (``gtrade-ctl update-agent run``) does, in order:

1. settle   a previous install it started: installed version == target -> SUCCEEDED, otherwise the
            installer's own update engine rolled back (or never ran) -> ROLLED_BACK, and that
            release is not tried again automatically.
2. check    GET <service>/v1/latest?channel=..  ->  GTR1 manifest. The Ed25519 signature is verified
            against the public keys shipped INSIDE this installation (backend/apps/releases/
            release_public_keys.json — the same file the cloud service and the desktop app trust).
            No trusted key -> nothing is downloaded. Compatibility: newer, min_supported_version,
            edition, channel.
3. download HTTPS only, resumable, size-capped at the manifest size, SHA-256 must equal the signed
            value (a mismatch deletes the file). Stored under <data root>\\updates\\agent (SYSTEM and
            Administrators only — users cannot swap the installer).
4. install  only if: auto-install is on, no update is already in progress, nobody signed in to the
            ERP was active in the last ``quiet_minutes``, the database answered that question (any
            doubt = wait), enough free disk, and the file hashes correctly once more. Then the
            installer runs silently (``/S``) as SYSTEM from its own one-shot task, so it outlives
            this process (setup stops everything under resources\\server). Setup itself runs the
            existing update engine: verified backup -> migrations -> health check -> automatic
            rollback on failure (gtrade_ctl/update.py).

Every step is logged (<data root>\\logs\\update-agent) and reported to the release service with an
anonymous installation token (no customer or business data).
"""

from __future__ import annotations

import datetime as _dt
import hashlib
import json
import os
import secrets
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

AGENT_TASK = r'G-TRADE\UpdateAgent'
INSTALL_TASK = r'G-TRADE\UpdateInstall'
DEFAULTS_FILE = Path(__file__).with_name('update_agent_defaults.json')
USER_AGENT = 'G-OPTICALS-UpdateAgent/1'
MIN_FREE_BYTES = 2 * 1024 ** 3
PENDING_TIMEOUT_S = 3 * 3600
CHUNK = 1024 * 1024


class AgentError(RuntimeError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


# ---- configuration / state -----------------------------------------------------------------------

def defaults() -> dict:
    try:
        return json.loads(DEFAULTS_FILE.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}


def load_config(lay) -> dict:
    """Shipped defaults, overridden by <data root>\\config\\update-agent.json (administrators only)."""
    cfg = {'serviceUrl': '', 'channel': 'stable', 'autoInstall': True, 'quietMinutes': 10, 'checkIntervalHours': 6}
    cfg.update({k: v for k, v in defaults().items() if not k.startswith('_')})
    p = lay.config_dir / 'update-agent.json'
    if p.exists():
        try:
            cfg.update({k: v for k, v in json.loads(p.read_text(encoding='utf-8')).items() if not k.startswith('_')})
        except ValueError:
            pass
    env_url = os.environ.get('GTRADE_UPDATE_SERVICE_URL')
    if env_url:
        cfg['serviceUrl'] = env_url
    cfg['serviceUrl'] = str(cfg.get('serviceUrl') or '').rstrip('/')
    if cfg.get('channel') not in ('stable', 'beta'):
        cfg['channel'] = 'stable'
    return cfg


def agent_dir(lay) -> Path:
    return lay.updates_dir / 'agent'


def _state_path(lay) -> Path:
    return agent_dir(lay) / 'state.json'


def load_state(lay) -> dict:
    try:
        return json.loads(_state_path(lay).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}


def save_state(lay, state: dict) -> None:
    p = _state_path(lay)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix('.tmp')
    tmp.write_text(json.dumps(state, indent=2, sort_keys=True), encoding='utf-8')
    os.replace(tmp, p)


def log_event(lay, event: str, **data) -> dict:
    rec = {'at': _dt.datetime.now().isoformat(timespec='seconds'), 'event': event, **data}
    d = lay.logs_dir / 'update-agent'
    try:
        d.mkdir(parents=True, exist_ok=True)
        with open(d / f'agent-{time.strftime("%Y%m")}.jsonl', 'a', encoding='utf-8') as fh:
            fh.write(json.dumps(rec, sort_keys=True) + '\n')
    except OSError:
        pass
    return rec


# ---- installed build -----------------------------------------------------------------------------

def installed(lay) -> dict:
    cur = json.loads(lay.current_json.read_text(encoding='utf-8'))
    version = cur['version']
    app = Path(cur.get('app_dir') or lay.app_dir(version))
    bid = app / 'BUILD_ID'
    return {'version': version, 'build_id': bid.read_text(encoding='ascii').strip() if bid.exists() else '', 'app_dir': app}


def _manifest_module(app_dir: Path | None = None):
    """apps.releases.manifest from the installed backend (one verifier for cloud, agent and tests)."""
    try:
        from apps.releases import manifest  # type: ignore
        return manifest
    except ImportError:
        pass
    for base in ([Path(app_dir) / 'backend'] if app_dir else []) + [Path(__file__).resolve().parents[2] / 'backend']:
        if (base / 'apps' / 'releases' / 'manifest.py').exists():
            sys.path.insert(0, str(base))
            from apps.releases import manifest  # type: ignore
            return manifest
    raise AgentError('NO_VERIFIER', 'release verifier (apps/releases/manifest.py) is missing from this installation')


def trusted_keys(app_dir: Path | None = None) -> dict:
    return _manifest_module(app_dir).trusted_keys()


# ---- HTTP ----------------------------------------------------------------------------------------

def _require_https(url: str) -> None:
    if not url.lower().startswith('https://'):
        raise AgentError('INSECURE', f'refusing a non-HTTPS address: {url}')


def http_json(method: str, url: str, body: dict | None = None, timeout: int = 30) -> dict:
    _require_https(url)
    data = json.dumps(body).encode('utf-8') if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        'User-Agent': USER_AGENT, 'Accept': 'application/json', **({'Content-Type': 'application/json'} if data else {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 (https enforced above)
            return json.loads(r.read(256 * 1024).decode('utf-8') or '{}')
    except urllib.error.HTTPError as exc:
        raise AgentError('SERVICE', f'release service answered HTTP {exc.code} for {url}') from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise AgentError('OFFLINE', f'release service not reachable ({exc})') from exc


def http_download(url: str, dest: Path, *, expected_size: int, timeout: int = 60) -> None:
    """Resumable download into dest (+'.part'); never more than expected_size bytes."""
    _require_https(url)
    part = dest.with_name(dest.name + '.part')
    have = part.stat().st_size if part.exists() else 0
    if have > expected_size:
        part.unlink()
        have = 0
    headers = {'User-Agent': USER_AGENT}
    if have:
        headers['Range'] = f'bytes={have}-'
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310
            if have and getattr(r, 'status', 200) != 206:
                have = 0  # server ignored Range: start over
            with open(part, 'ab' if have else 'wb') as fh:
                got = have
                while True:
                    chunk = r.read(CHUNK)
                    if not chunk:
                        break
                    got += len(chunk)
                    if got > expected_size:
                        raise AgentError('SIZE', 'download is larger than the signed package size')
                    fh.write(chunk)
    except urllib.error.HTTPError as exc:
        raise AgentError('DOWNLOAD', f'package download failed: HTTP {exc.code}') from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise AgentError('DOWNLOAD', f'package download interrupted ({exc}); it resumes next time') from exc
    if part.stat().st_size != expected_size:
        raise AgentError('DOWNLOAD', 'package download incomplete; it resumes next time')
    os.replace(part, dest)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, 'rb') as fh:
        for chunk in iter(lambda: fh.read(CHUNK), b''):
            h.update(chunk)
    return h.hexdigest()


# ---- safety checks -------------------------------------------------------------------------------

def active_users(lay, quiet_minutes: int) -> int:
    """Signed-in ERP users active in the last quiet_minutes. Raises if the database cannot say."""
    from .backup import _creds, _pg
    from .install_config import read
    cfg = read(lay.install_json)
    user, pw = _creds(lay)
    minutes = max(1, int(quiet_minutes))
    sql = ('SELECT count(DISTINCT user_id) FROM security_authsession WHERE ended_at IS NULL '
           f"AND last_activity_at >= now() - interval '{minutes} minutes'")
    got = _pg(lay, cfg).psql(sql, user=user or cfg.db_user, password=pw, db=cfg.db_name).strip()
    return int(got.splitlines()[-1].strip())


def update_in_progress(lay) -> bool:
    return (lay.run_dir / 'update-state.json').exists()


def free_bytes(path: Path) -> int:
    p = Path(path)
    while not p.exists() and p.parent != p:
        p = p.parent
    return shutil.disk_usage(p).free


# ---- Windows scheduled tasks ---------------------------------------------------------------------

def _schtasks(*args: str, runner=subprocess.run) -> subprocess.CompletedProcess:
    exe = Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32' / 'schtasks.exe'
    return runner([str(exe), *args], capture_output=True, text=True, timeout=60)


def agent_task_args(install_root: Path, interval_hours: int, data_root: Path | None = None) -> list[str]:
    # --data-root explicitly: an installation with a custom data folder (/DATA=) is not the default.
    dr = f' --data-root "{data_root}"' if data_root else ''
    cmd = f'"{Path(install_root) / "gtrade-ctl.cmd"}"{dr} update-agent run'
    hours = min(23, max(1, int(interval_hours or 6)))
    return ['/Create', '/F', '/TN', AGENT_TASK, '/RU', 'SYSTEM', '/RL', 'HIGHEST', '/SC', 'HOURLY', '/MO', str(hours), '/TR', cmd]


def install_task_args(installer: Path) -> list[str]:
    # No --force-run: the app must not start as SYSTEM in session 0; users reopen it.
    cmd = f'"{installer}" /S'
    return ['/Create', '/F', '/TN', INSTALL_TASK, '/RU', 'SYSTEM', '/RL', 'HIGHEST', '/SC', 'ONCE', '/ST', '23:59', '/TR', cmd]


def task_state(name: str, runner=subprocess.run) -> str:
    """'' when the task does not exist, else its status ('Ready', 'Running', ...)."""
    r = _schtasks('/Query', '/TN', name, '/FO', 'CSV', '/NH', runner=runner)
    if r.returncode != 0:
        return ''
    line = (r.stdout or '').strip().splitlines()[-1:] or ['']
    cols = [c.strip('"') for c in line[0].split('","')]
    return cols[-1].strip('"') if cols else ''


def register(lay, runner=subprocess.run) -> dict:
    cfg = load_config(lay)
    r = _schtasks(*agent_task_args(lay.install_root, cfg.get('checkIntervalHours', 6), lay.data_root), runner=runner)
    ok = r.returncode == 0
    log_event(lay, 'registered' if ok else 'register-failed', output=(r.stdout or r.stderr or '').strip()[:300])
    return {'task': AGENT_TASK, 'registered': ok, 'output': (r.stdout or r.stderr or '').strip()[:300]}


def unregister(runner=subprocess.run) -> dict:
    out = {}
    for name in (AGENT_TASK, INSTALL_TASK):
        r = _schtasks('/Delete', '/F', '/TN', name, runner=runner)
        out[name] = r.returncode == 0
    return out


# ---- the run -------------------------------------------------------------------------------------

class Agent:
    """One unattended pass. Every outside effect is injectable for tests."""

    def __init__(self, lay, *, http=http_json, download=http_download, users=active_users, schtasks_runner=subprocess.run,
                 keys=None, now=time.time, free=free_bytes):
        self.lay = lay
        self.http = http
        self.download = download
        self.users = users
        self.runner = schtasks_runner
        self.keys = keys
        self.now = now
        self.free = free
        self.cfg = load_config(lay)
        self.state = load_state(lay)
        if not self.state.get('token'):
            self.state['token'] = secrets.token_hex(24)

    # -- helpers
    def _save(self):
        save_state(self.lay, self.state)

    def report(self, kind: str, version: str, build_id: str, to_version: str = '', message: str = '') -> None:
        if not self.cfg['serviceUrl']:
            return
        try:
            self.http('POST', f"{self.cfg['serviceUrl']}/v1/report", {
                'token': self.state['token'], 'version': version, 'build_id': build_id, 'channel': self.cfg['channel'],
                'kind': kind, 'to_version': to_version, 'message': message[:500], 'label': 'update-agent'})
        except AgentError:
            pass  # reporting never blocks updating

    def _result(self, phase: str, message: str, **extra) -> dict:
        self.state['last_run'] = {'at': _dt.datetime.now().isoformat(timespec='seconds'), 'phase': phase, 'message': message, **extra}
        self._save()
        log_event(self.lay, phase, message=message, **extra)
        return {'phase': phase, 'message': message, **extra}

    # -- 1. settle
    def settle(self, inst: dict) -> dict | None:
        p = self.state.get('pending')
        if not p:
            return None
        if inst['version'] == p['to_version'] and (not p.get('to_build_id') or inst['build_id'] == p['to_build_id']):
            outcome = 'SUCCEEDED'
        else:
            running = task_state(INSTALL_TASK, self.runner) == 'Running' or update_in_progress(self.lay)
            if running and self.now() - p.get('started', 0) < PENDING_TIMEOUT_S:
                return {'phase': 'installing', 'message': f"installing {p['to_version']}"}
            outcome = 'ROLLED_BACK'
            self.state.setdefault('failed_releases', []).append(p['release_id'])
        _schtasks('/Delete', '/F', '/TN', INSTALL_TASK, runner=self.runner)
        self.state['pending'] = None
        self.state['last_outcome'] = {'outcome': outcome, 'to_version': p['to_version'], 'from_version': p['from_version'],
                                      'at': _dt.datetime.now().isoformat(timespec='seconds')}
        self.report(outcome, inst['version'], inst['build_id'], p['to_version'],
                    '' if outcome == 'SUCCEEDED' else 'installed version unchanged after setup; update engine rolled back')
        log_event(self.lay, 'settled', outcome=outcome, to_version=p['to_version'])
        if outcome == 'SUCCEEDED':
            self._cleanup_downloads(keep=None)
        self._save()
        return None

    def _cleanup_downloads(self, keep: str | None) -> None:
        d = agent_dir(self.lay) / 'downloads'
        if d.exists():
            for f in d.iterdir():
                if keep is None or not f.name.startswith(keep):
                    try:
                        f.unlink()
                    except OSError:
                        pass

    # -- 2..4
    def run(self) -> dict:
        lay = self.lay
        inst = installed(lay)
        busy = self.settle(inst)
        if busy:
            return self._result(**busy)
        if not self.cfg['serviceUrl']:
            return self._result('disabled', 'no release service address configured')
        keys = self.keys if self.keys is not None else trusted_keys(inst['app_dir'])
        if not keys:
            return self._result('no-keys', 'this build carries no trusted release-signing key: online updates are off')
        mf = _manifest_module(inst['app_dir'])
        url = f"{self.cfg['serviceUrl']}/v1/latest?" + urllib.parse.urlencode({'channel': self.cfg['channel']})
        try:
            body = self.http('GET', url)
        except AgentError as exc:
            return self._result('offline' if exc.code == 'OFFLINE' else 'service-error', str(exc))
        self.state['checked_at'] = _dt.datetime.now().isoformat(timespec='seconds')
        self.report('CHECK', inst['version'], inst['build_id'])
        blob = body.get('manifest')
        if not blob:
            return self._result('up-to-date', 'no release has been published yet')
        try:
            p = mf.verify(blob, keys)
        except mf.ManifestError as exc:
            self.report('VERIFY_FAILED', inst['version'], inst['build_id'], message=str(exc))
            return self._result('verify-failed', f'release manifest refused: {exc}')
        compat = mf.compatibility(p, inst['version'], self.cfg['channel'])
        if not compat['update_available']:
            return self._result('up-to-date', '; '.join(compat['reasons']) or 'up to date', version=inst['version'])
        if p['release_id'] in self.state.get('failed_releases', []):
            return self._result('held', f"release {p['version']} failed here before; install it manually after checking the update log")
        pkg = p['package']
        ddir = agent_dir(lay) / 'downloads'
        ddir.mkdir(parents=True, exist_ok=True)
        fname = Path(urllib.parse.urlparse(pkg['url']).path).name or f"G-OPTICALS-Setup-{p['version']}.exe"
        if not fname.lower().endswith('.exe'):
            fname += '.exe'
        dest = ddir / f"{pkg['sha256'][:16]}-{fname}"
        self._cleanup_downloads(keep=pkg['sha256'][:16])
        if not dest.exists():
            if self.free(ddir) < pkg['size'] + MIN_FREE_BYTES:
                return self._result('waiting', 'not enough free disk space to download the update')
            try:
                self.download(pkg['url'], dest, expected_size=pkg['size'])
            except AgentError as exc:
                return self._result('download-failed', str(exc), version=p['version'])
            if sha256_file(dest) != pkg['sha256']:
                dest.unlink()
                self.report('VERIFY_FAILED', inst['version'], inst['build_id'], p['version'], 'package SHA-256 mismatch')
                return self._result('verify-failed', 'downloaded package does not match the signed SHA-256; deleted')
            self.report('DOWNLOADED', inst['version'], inst['build_id'], p['version'])
            log_event(lay, 'downloaded', version=p['version'], sha256=pkg['sha256'])
        if not self.cfg.get('autoInstall', True):
            return self._result('ready', f"{p['version']} downloaded and verified; automatic install is off", version=p['version'])
        if update_in_progress(lay):
            return self._result('waiting', 'another update is in progress')
        try:
            n = self.users(lay, self.cfg.get('quietMinutes', 10))
        except Exception as exc:  # cannot prove nobody is working -> do not install
            return self._result('waiting', f'could not check for active users ({type(exc).__name__}); will retry')
        if n:
            return self._result('waiting', f'{n} user(s) active in the last {self.cfg.get("quietMinutes", 10)} minutes; '
                                           'will install when the ERP is idle', version=p['version'])
        if self.free(lay.install_root) < MIN_FREE_BYTES or self.free(lay.data_root) < MIN_FREE_BYTES:
            return self._result('waiting', 'not enough free disk space to install safely')
        if sha256_file(dest) != pkg['sha256']:  # re-check right before running it
            dest.unlink()
            return self._result('verify-failed', 'package changed on disk; deleted')
        self.state['pending'] = {'release_id': p['release_id'], 'to_version': p['version'], 'to_build_id': p['build_id'],
                                 'from_version': inst['version'], 'from_build_id': inst['build_id'], 'file': str(dest),
                                 'started': self.now()}
        self._save()
        made = _schtasks(*install_task_args(dest), runner=self.runner)
        ran = _schtasks('/Run', '/TN', INSTALL_TASK, runner=self.runner) if made.returncode == 0 else made
        if ran.returncode != 0:
            self.state['pending'] = None
            self._save()
            return self._result('install-failed', f'could not start the installer: {(ran.stderr or ran.stdout or "").strip()[:200]}')
        self.report('INSTALL_STARTED', inst['version'], inst['build_id'], p['version'])
        return self._result('installing', f"installing {p['version']} (backup, migrations, health check, automatic rollback)",
                            version=p['version'])


def status(lay) -> dict:
    st = load_state(lay)
    st.pop('token', None)
    return {'config': load_config(lay), 'task': task_state(AGENT_TASK) or 'not registered',
            'install_task': task_state(INSTALL_TASK) or 'none', **st}
