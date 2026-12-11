'use strict';
// Software updates for the Windows edition (desktop shell side).
//
//   check     GET <service>/v1/latest -> vendor-signed release manifest (GTR1.…), verified HERE with the
//             public keys shipped in this build (lib/release-keys.json). Nothing unverified is shown
//             as an update, downloaded or installed.
//   download  the installer named by the manifest, over https only, into <userData>/updates; resumes
//             an interrupted download (.part + HTTP Range); refuses to start without enough free disk;
//             the file is kept only if its size and SHA-256 match the signed manifest.
//   install   re-checks the SHA-256 right before launch, records a pending-install marker, then runs
//             the installer silently and elevated (Windows UAC = the administrator's approval). The
//             installer's update engine (gtrade-ctl update: verified pre-update backup -> migrate ->
//             health gate -> automatic restore of the previous version on failure) does the rest.
//   outcome   on the next start the marker tells whether the new version is running (SUCCEEDED) or the
//             installer restored the old one (ROLLED_BACK); the result is reported to the service.
//
// Reports carry only versions and short status text: never customer, invoice or print data.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PREFIX = 'GTR1';
const PRODUCT = 'G OPTICALS';
const CHANNELS = ['stable', 'beta'];
const SEMVER = /^\d+\.\d+\.\d+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
// DER prefix of an Ed25519 SubjectPublicKeyInfo; + the raw 32-byte key = a key Node can import.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const DISK_HEADROOM = 512 * 1024 * 1024;

class UpdateError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const b64uDecode = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function parseVersion(v) {
  if (typeof v !== 'string' || !SEMVER.test(v.trim())) throw new UpdateError('BAD_MANIFEST', `not a version number: ${v}`);
  return v.trim().split('.').map(Number);
}

function compareVersions(a, b) {
  const x = parseVersion(a); const y = parseVersion(b);
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

function loadTrustedKeys(file = path.join(__dirname, 'release-keys.json')) {
  try {
    const keys = JSON.parse(fs.readFileSync(file, 'utf8')).keys || {};
    return Object.fromEntries(Object.entries(keys).filter(([, v]) => typeof v === 'string' && v));
  } catch { return {}; }
}

/** Same structural rules as backend/apps/releases/manifest.py validate_payload. */
function validatePayload(p) {
  const bad = (m) => { throw new UpdateError('BAD_MANIFEST', m); };
  if (!p || typeof p !== 'object') bad('manifest payload must be an object');
  if (p.product !== PRODUCT) bad('manifest is for another product');
  if (p.edition !== 'WINDOWS_LOCAL') bad('manifest is for another edition');
  if (!CHANNELS.includes(p.channel)) bad('unknown release channel');
  parseVersion(p.version); parseVersion(p.min_supported_version);
  if (compareVersions(p.min_supported_version, p.version) > 0) bad('min_supported_version is newer than the release');
  for (const k of ['build_id', 'release_id', 'released_at', 'key_id']) if (typeof p[k] !== 'string' || !p[k].trim()) bad(`manifest field ${k} is missing`);
  if (!p.build_id.startsWith(`${p.version}-`)) bad('build_id does not belong to this version');
  const pkg = p.package || bad('manifest has no package');
  if (!String(pkg.url || '').startsWith('https://')) bad('package url must use https');
  if (!SHA256_RE.test(String(pkg.sha256 || ''))) bad('package sha256 is malformed');
  if (!Number.isInteger(pkg.size) || pkg.size <= 0) bad('package size is malformed');
  if (!p.db || typeof p.db.requires_migrations !== 'boolean') bad('manifest db section is missing');
  return p;
}

/** Verified payload of a signed manifest, or an UpdateError (code VERIFY_FAILED / BAD_MANIFEST). */
function verifyManifest(blob, keys) {
  const parts = String(blob || '').trim().split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) throw new UpdateError('VERIFY_FAILED', 'not a G OPTICALS release manifest');
  let payload;
  try { payload = JSON.parse(b64uDecode(parts[1]).toString('utf8')); } catch { throw new UpdateError('VERIFY_FAILED', 'corrupt release manifest'); }
  const raw = keys[payload && payload.key_id];
  if (!raw) throw new UpdateError('VERIFY_FAILED', 'release signed by an unknown key — refused');
  let ok = false;
  try {
    const key = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(raw, 'base64')]), format: 'der', type: 'spki' });
    ok = crypto.verify(null, Buffer.from(`${parts[0]}.${parts[1]}`, 'ascii'), key, b64uDecode(parts[2]));
  } catch { ok = false; }
  if (!ok) throw new UpdateError('VERIFY_FAILED', 'release signature is not valid (altered, or not issued by the vendor) — refused');
  return validatePayload(payload);
}

function compatibility(p, installedVersion, channel = 'stable') {
  const reasons = [];
  const newer = compareVersions(p.version, installedVersion) > 0;
  if (!newer) reasons.push('not newer than the installed version');
  if (compareVersions(installedVersion, p.min_supported_version) < 0) {
    reasons.push(`installed version ${installedVersion} is older than ${p.min_supported_version}, the oldest version this release can update — install the intermediate release first`);
  }
  if (channel === 'stable' && p.channel !== 'stable') reasons.push('beta release (this installation follows Stable)');
  return { updateAvailable: newer && !reasons.length, compatible: !reasons.length, reasons };
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

const join = (base, rest) => `${String(base).replace(/\/+$/, '')}/${rest}`;

function createUpdater({
  dataDir, installedVersion, installedBuildId = '', serviceUrl, channel = 'stable', keys = loadTrustedKeys(),
  fetchImpl = (...a) => fetch(...a), freeBytes = (dir) => fs.promises.statfs(dir).then((s) => s.bavail * s.bsize),
  launch = null, now = () => new Date(), log = () => {},
}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const stateFile = path.join(dataDir, 'update-state.json');
  const pendingFile = path.join(dataDir, 'pending-install.json');
  const historyFile = path.join(dataDir, 'update-history.jsonl');
  const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
  const writeJson = (f, v) => { const t = `${f}.tmp`; fs.writeFileSync(t, JSON.stringify(v, null, 1)); fs.renameSync(t, f); };
  const state = readJson(stateFile, {});
  if (!state.token) { state.token = crypto.randomBytes(24).toString('hex'); }
  if (state.channel && CHANNELS.includes(state.channel)) channel = state.channel;
  writeJson(stateFile, state);
  let status = { phase: 'idle', message: '', progress: null, manifest: null, compatibility: null, file: null, checkedAt: state.checkedAt || null };

  const history = (kind, extra = {}) => {
    try { fs.appendFileSync(historyFile, `${JSON.stringify({ at: now().toISOString(), kind, ...extra })}\n`); } catch { /* best effort */ }
  };

  async function report(kind, { toVersion = '', message = '' } = {}) {
    if (!serviceUrl) return false;
    try {
      const res = await fetchImpl(join(serviceUrl, 'v1/report'), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: state.token, version: installedVersion, build_id: installedBuildId, channel, kind,
          to_version: toVersion, message: String(message).slice(0, 480) }),
      });
      return res.ok;
    } catch (e) { log('update report failed', String(e)); return false; }
  }

  async function check() {
    if (!serviceUrl) throw new UpdateError('NO_SERVICE', 'No update service is configured for this installation.');
    if (!Object.keys(keys).length) throw new UpdateError('NO_KEYS', 'This build has no release-signing public key, so it cannot verify updates. Install updates manually.');
    status = { ...status, phase: 'checking', message: 'Checking for updates…' };
    let body;
    try {
      const res = await fetchImpl(join(serviceUrl, `v1/latest?channel=${encodeURIComponent(channel)}`), { headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      body = await res.json();
    } catch (e) {
      status = { ...status, phase: 'error', message: `The update service could not be reached (${e.message}). Check the internet connection and try again.` };
      throw new UpdateError('OFFLINE', status.message);
    }
    state.checkedAt = now().toISOString(); writeJson(stateFile, state);
    if (!body || !body.manifest) {
      status = { ...status, phase: 'up-to-date', message: 'No release has been published yet.', manifest: null, compatibility: null, checkedAt: state.checkedAt };
      report('CHECK');
      return status;
    }
    let p;
    try { p = verifyManifest(body.manifest, keys); } catch (e) {
      status = { ...status, phase: 'error', message: e.message, manifest: null };
      report('VERIFY_FAILED', { message: e.message });
      throw e;
    }
    const compat = compatibility(p, installedVersion, channel);
    const file = path.join(dataDir, p.package.filename || `G-OPTICALS-Setup-${p.version}.exe`);
    const downloaded = fs.existsSync(file) && fs.statSync(file).size === p.package.size;
    status = { ...status, phase: compat.updateAvailable ? (downloaded ? 'downloaded' : 'available') : 'up-to-date',
      message: compat.updateAvailable ? `Version ${p.version} is available.` : (compat.reasons[0] && !/not newer/.test(compat.reasons[0]) ? compat.reasons[0] : 'This installation is up to date.'),
      manifest: p, compatibility: compat, file: downloaded ? file : null, checkedAt: state.checkedAt, blob: body.manifest };
    report('CHECK');
    return status;
  }

  async function download({ onProgress = () => {} } = {}) {
    const p = status.manifest;
    if (!p || !status.compatibility || !status.compatibility.updateAvailable) throw new UpdateError('NOTHING', 'Check for updates first.');
    const file = path.join(dataDir, path.basename(p.package.filename || `G-OPTICALS-Setup-${p.version}.exe`));
    const part = `${file}.part`;
    let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
    if (have > p.package.size) { fs.rmSync(part, { force: true }); have = 0; }
    const free = await freeBytes(dataDir);
    if (free < (p.package.size - have) + DISK_HEADROOM) {
      const need = Math.ceil(((p.package.size - have) + DISK_HEADROOM) / 1048576);
      status = { ...status, phase: 'error', message: `Not enough free disk space for the update: ${need} MB needed, ${Math.floor(free / 1048576)} MB free.` };
      throw new UpdateError('DISK_SPACE', status.message);
    }
    status = { ...status, phase: 'downloading', message: `Downloading ${p.version}…`, progress: have / p.package.size };
    const headers = have ? { range: `bytes=${have}-` } : {};
    let res;
    try { res = await fetchImpl(p.package.url, { headers }); } catch (e) {
      status = { ...status, phase: 'error', message: `Download interrupted (${e.message}). Choose Download again to resume.` };
      throw new UpdateError('DOWNLOAD', status.message);
    }
    if (have && res.status === 200) { have = 0; fs.rmSync(part, { force: true }); } // server ignored Range: start over
    else if (!res.ok) { status = { ...status, phase: 'error', message: `Download failed (HTTP ${res.status}).` }; throw new UpdateError('DOWNLOAD', status.message); }
    const out = fs.createWriteStream(part, { flags: have ? 'a' : 'w' });
    let got = have;
    try {
      for await (const chunk of res.body) {
        got += chunk.length;
        if (got > p.package.size) throw new Error('more data than the signed size');
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
        status.progress = got / p.package.size; onProgress(status.progress);
      }
    } catch (e) {
      await new Promise((r) => out.end(r));
      status = { ...status, phase: 'error', message: `Download interrupted after ${Math.round(got / 1048576)} MB (${e.message}). Choose Download again to resume.` };
      throw new UpdateError('DOWNLOAD', status.message);
    }
    await new Promise((r) => out.end(r));
    if (got !== p.package.size) {
      status = { ...status, phase: 'error', message: 'Download incomplete. Choose Download again to resume.' };
      throw new UpdateError('DOWNLOAD', status.message);
    }
    const digest = await sha256File(part);
    if (digest !== p.package.sha256) {
      fs.rmSync(part, { force: true });
      status = { ...status, phase: 'error', message: 'The downloaded file does not match the signed release (SHA-256 mismatch). It was deleted; nothing was installed.' };
      report('VERIFY_FAILED', { toVersion: p.version, message: 'package sha256 mismatch' });
      throw new UpdateError('VERIFY_FAILED', status.message);
    }
    fs.renameSync(part, file);
    history('DOWNLOADED', { version: p.version, sha256: digest });
    report('DOWNLOADED', { toVersion: p.version });
    status = { ...status, phase: 'downloaded', message: `Version ${p.version} is downloaded and verified.`, progress: 1, file };
    return status;
  }

  /** Verify again, write the pending marker, hand over to the installer (which stops this app). */
  async function install({ confirmBusy = false, activeUsers = 0 } = {}) {
    const p = status.manifest;
    if (!p || status.phase !== 'downloaded' || !status.file) throw new UpdateError('NOTHING', 'Download the update first.');
    if (activeUsers > 0 && !confirmBusy) {
      throw new UpdateError('BUSY', `${activeUsers} other user(s) are working right now. The update stops the server for a few minutes — finish open bills first, or confirm to install anyway.`);
    }
    const digest = await sha256File(status.file);
    if (digest !== p.package.sha256) {
      fs.rmSync(status.file, { force: true });
      status = { ...status, phase: 'error', message: 'The downloaded installer changed on disk since it was verified. It was deleted; nothing was installed.', file: null };
      report('VERIFY_FAILED', { toVersion: p.version, message: 'installer changed after verification' });
      throw new UpdateError('VERIFY_FAILED', status.message);
    }
    writeJson(pendingFile, { from: installedVersion, fromBuild: installedBuildId, to: p.version, toBuild: p.build_id, startedAt: now().toISOString(), file: status.file });
    history('INSTALL_STARTED', { from: installedVersion, to: p.version });
    await report('INSTALL_STARTED', { toVersion: p.version });
    status = { ...status, phase: 'installing', message: 'Installing — the application closes and restarts by itself.' };
    if (launch) {
      try { await launch(status.file); } catch (e) {
        try { fs.rmSync(pendingFile, { force: true }); } catch { /* ignore */ }
        history('INSTALL_CANCELLED', { to: p.version, message: e.message });
        status = { ...status, phase: 'downloaded', message: e.message };
        throw e;
      }
    }
    return status;
  }

  /** Call once at start-up: SUCCEEDED / ROLLED_BACK for a pending install, else null. */
  async function settlePending() {
    const pend = readJson(pendingFile, null);
    if (!pend) return null;
    const ok = installedVersion === pend.to;
    const kind = ok ? 'SUCCEEDED' : 'ROLLED_BACK';
    const message = ok ? '' : `Still running ${installedVersion}: the installer restored the previous version (see logs\\update on the server PC).`;
    history(kind, { from: pend.from, to: pend.to, message });
    await report(kind, { toVersion: pend.to, message });
    try { fs.rmSync(pendingFile, { force: true }); } catch { /* ignore */ }
    if (ok && pend.file) { try { fs.rmSync(pend.file, { force: true }); } catch { /* keep the installer */ } }
    return { kind, from: pend.from, to: pend.to, message };
  }

  function setChannel(next) {
    if (!CHANNELS.includes(next)) throw new UpdateError('BAD_CHANNEL', 'Channel must be stable or beta.');
    channel = next; state.channel = next; writeJson(stateFile, state);
    status = { ...status, phase: 'idle', manifest: null, compatibility: null, file: null };
    return channel;
  }

  function describe() {
    const p = status.manifest;
    return {
      installedVersion, installedBuildId, channel, serviceConfigured: Boolean(serviceUrl), keysConfigured: Object.keys(keys).length > 0,
      phase: status.phase, message: status.message, progress: status.progress, checkedAt: status.checkedAt,
      available: p ? { version: p.version, title: p.title || '', notes: p.notes || '', releasedAt: p.released_at, size: p.package.size,
        requiresMigrations: p.db.requires_migrations, minSupportedVersion: p.min_supported_version, buildId: p.build_id } : null,
      compatibility: status.compatibility,
      history: readHistory(),
    };
  }

  function readHistory() {
    try {
      return fs.readFileSync(historyFile, 'utf8').trim().split('\n').filter(Boolean).slice(-20).map((l) => JSON.parse(l)).reverse();
    } catch { return []; }
  }

  return { check, download, install, settlePending, setChannel, describe, report, get channel() { return channel; } };
}

/** The silent, elevated installer run. UAC asks a Windows administrator to approve it. */
function windowsLauncher({ spawn = require('node:child_process').spawn } = {}) {
  return (file) => new Promise((resolve, reject) => {
    // --force-run: electron-builder's NSIS starts the app again after a silent install.
    const ps = `Start-Process -FilePath '${String(file).replace(/'/g, "''")}' -ArgumentList '/S','--force-run' -Verb RunAs -ErrorAction Stop`;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve(true)
      : reject(new UpdateError('NOT_APPROVED', /cancel/i.test(err) ? 'The administrator approval (UAC) was cancelled; nothing was installed.' : `The installer could not be started: ${err.trim() || `exit ${code}`}`))));
  });
}

module.exports = { createUpdater, verifyManifest, validatePayload, compatibility, compareVersions, loadTrustedKeys, windowsLauncher, UpdateError, sha256File };
