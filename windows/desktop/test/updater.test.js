'use strict';
// lib/updater.js: signed-manifest verification, compatibility, resumable verified downloads,
// install hand-off and post-restart outcome. Real Ed25519 keys and a real local HTTP server.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const U = require('../lib/updater');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const other = crypto.generateKeyPairSync('ed25519');
const rawPub = (k) => k.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
const KEYS = { 'gtr-test-1': rawPub(publicKey) };
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const canonical = (o) => {
  const sort = (v) => (Array.isArray(v) ? v.map(sort) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v);
  return JSON.stringify(sort(o));
};
function sign(p, key = privateKey) {
  const body = b64u(canonical(p));
  return `GTR1.${body}.${b64u(crypto.sign(null, Buffer.from(`GTR1.${body}`), key))}`;
}

const PKG = crypto.randomBytes(300 * 1024);
const PKG_SHA = crypto.createHash('sha256').update(PKG).digest('hex');
function payload(over = {}) {
  return {
    product: 'G OPTICALS', edition: 'WINDOWS_LOCAL', channel: 'stable', version: '1.0.1',
    build_id: '1.0.1-20261211T000000Z-abcd1234', release_id: crypto.randomUUID(), released_at: '2026-12-11T00:00:00Z',
    title: 'Print engine improvements', notes: 'n', min_supported_version: '1.0.0',
    db: { requires_migrations: false, migration_count: 1, migrations_hash: 'f'.repeat(64), irreversible: [] },
    package: { url: 'https://dl.test/G-OPTICALS-Setup-1.0.1.exe', sha256: PKG_SHA, size: PKG.length, filename: 'G-OPTICALS-Setup-1.0.1.exe' },
    rollback: { app_rollback: true, db_restore_from_backup: true }, key_id: 'gtr-test-1', ...over,
  };
}

// --- a tiny release server: /api/updates/v1/latest, /v1/report, and the package with Range ------
function startServer({ manifest, cutAfter = 0, ignoreRange = false, body = PKG } = {}) {
  const reports = [];
  let served = 0;
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/api/updates/v1/latest')) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ manifest })); return; }
    if (req.url === '/api/updates/v1/report') {
      let d = ''; req.on('data', (c) => { d += c; }); req.on('end', () => { reports.push(JSON.parse(d)); res.end('{"ok":true}'); }); return;
    }
    const m = /bytes=(\d+)-/.exec(req.headers.range || '');
    const start = m && !ignoreRange ? Number(m[1]) : 0;
    res.writeHead(start ? 206 : 200, { 'content-length': body.length - start });
    const chunk = body.subarray(start);
    served += 1;
    if (cutAfter && served === 1) { res.write(chunk.subarray(0, cutAfter)); setTimeout(() => res.destroy(), 20); return; }
    res.end(chunk);
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, reports, port: srv.address().port })));
}

function makeUpdater(t, server, over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtrade-upd-'));
  t.after(() => { server.srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.port}`;
  const fetchImpl = (url, opts) => fetch(String(url).replace('https://dl.test', base), opts);
  const launched = [];
  const u = U.createUpdater({ dataDir: dir, installedVersion: '1.0.0', serviceUrl: `${base}/api/updates`, keys: KEYS, fetchImpl,
    freeBytes: async () => 50 * 1024 ** 3, launch: async (f) => { launched.push(f); }, ...over });
  return { u, dir, launched };
}

test('a valid signed release is offered; a forged one never is', async (t) => {
  const s = await startServer({ manifest: sign(payload()) });
  const { u } = makeUpdater(t, s);
  const st = await u.check();
  assert.equal(st.phase, 'available');
  assert.equal(u.describe().available.version, '1.0.1');

  const p = payload();
  const forged = sign(p).split('.');
  const evil = { ...p, package: { ...p.package, url: 'https://evil.test/x.exe' } };
  forged[1] = b64u(canonical(evil));
  assert.throws(() => U.verifyManifest(forged.join('.'), KEYS), /signature is not valid/);
  assert.throws(() => U.verifyManifest(sign(payload(), other.privateKey), KEYS), /signature is not valid/);
  assert.throws(() => U.verifyManifest(sign(payload({ key_id: 'nobody' })), KEYS), /unknown key/);
  assert.throws(() => U.verifyManifest('GTL1.e30.AAAA', KEYS), /not a G OPTICALS release/);
  assert.throws(() => U.verifyManifest(sign(payload({ package: { ...payload().package, url: 'http://dl.test/a.exe' } })), KEYS), /https/);
});

test('an invalid signature from the service is refused and reported', async (t) => {
  const s = await startServer({ manifest: sign(payload(), other.privateKey) });
  const { u } = makeUpdater(t, s);
  await assert.rejects(u.check(), (e) => e.code === 'VERIFY_FAILED');
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(s.reports.some((r) => r.kind === 'VERIFY_FAILED'));
  // Reports carry versions and status only.
  for (const r of s.reports) assert.deepEqual(Object.keys(r).sort(), ['build_id', 'channel', 'kind', 'message', 'to_version', 'token', 'version']);
});

test('version compatibility: too old, beta on stable, not newer', () => {
  const p = payload({ version: '1.2.0', min_supported_version: '1.1.0' });
  assert.equal(U.compatibility(p, '1.1.3').updateAvailable, true);
  assert.match(U.compatibility(p, '1.0.9').reasons[0], /intermediate release/);
  assert.equal(U.compatibility(payload({ channel: 'beta' }), '1.0.0', 'stable').updateAvailable, false);
  assert.equal(U.compatibility(payload({ channel: 'beta' }), '1.0.0', 'beta').updateAvailable, true);
  assert.equal(U.compatibility(payload(), '1.0.1').updateAvailable, false);
  assert.equal(U.compareVersions('1.10.0', '1.9.9'), 1);
});

test('no keys in the build or no service: refuses instead of guessing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtrade-upd-'));
  const u = U.createUpdater({ dataDir: dir, installedVersion: '1.0.0', serviceUrl: 'https://x.invalid', keys: {} });
  await assert.rejects(u.check(), (e) => e.code === 'NO_KEYS');
  const v = U.createUpdater({ dataDir: dir, installedVersion: '1.0.0', serviceUrl: '', keys: KEYS });
  await assert.rejects(v.check(), (e) => e.code === 'NO_SERVICE');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('download is verified, then install re-verifies and hands over to the installer', async (t) => {
  const s = await startServer({ manifest: sign(payload()) });
  const { u, launched, dir } = makeUpdater(t, s);
  await u.check();
  const st = await u.download();
  assert.equal(st.phase, 'downloaded');
  assert.equal(fs.readFileSync(st.file).equals(PKG), true);
  await u.install();
  assert.deepEqual(launched, [st.file]);
  assert.ok(fs.existsSync(path.join(dir, 'pending-install.json')));
});

test('an interrupted download resumes with Range and completes', async (t) => {
  const s = await startServer({ manifest: sign(payload()), cutAfter: 100 * 1024 });
  const { u } = makeUpdater(t, s);
  await u.check();
  await assert.rejects(u.download(), (e) => e.code === 'DOWNLOAD');
  const st = await u.download();
  assert.equal(st.phase, 'downloaded');
  assert.equal(fs.readFileSync(st.file).equals(PKG), true);
});

test('a server that ignores Range restarts the download cleanly', async (t) => {
  const s = await startServer({ manifest: sign(payload()), cutAfter: 64 * 1024, ignoreRange: true });
  const { u } = makeUpdater(t, s);
  await u.check();
  await assert.rejects(u.download());
  const st = await u.download();
  assert.equal(fs.readFileSync(st.file).equals(PKG), true);
});

test('a package that does not match the signed SHA-256 is deleted and never installed', async (t) => {
  const tampered = Buffer.from(PKG); tampered[10] ^= 0xff;
  const s = await startServer({ manifest: sign(payload()), body: tampered });
  const { u, launched, dir } = makeUpdater(t, s);
  await u.check();
  await assert.rejects(u.download(), (e) => e.code === 'VERIFY_FAILED');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.exe') || f.endsWith('.part')), []);
  await assert.rejects(u.install(), (e) => e.code === 'NOTHING');
  assert.equal(launched.length, 0);
});

test('an installer altered on disk after verification is refused', async (t) => {
  const s = await startServer({ manifest: sign(payload()) });
  const { u, launched } = makeUpdater(t, s);
  await u.check();
  const st = await u.download();
  fs.appendFileSync(st.file, 'x');
  await assert.rejects(u.install(), (e) => e.code === 'VERIFY_FAILED');
  assert.equal(launched.length, 0);
  assert.equal(fs.existsSync(st.file), false);
});

test('insufficient disk space stops the download before it starts', async (t) => {
  const s = await startServer({ manifest: sign(payload()) });
  const { u, dir } = makeUpdater(t, s, { freeBytes: async () => 10 * 1024 * 1024 });
  await u.check();
  await assert.rejects(u.download(), (e) => e.code === 'DISK_SPACE' && /MB needed/.test(e.message));
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.part')), []);
});

test('other active users: install needs explicit confirmation', async (t) => {
  const s = await startServer({ manifest: sign(payload()) });
  const { u, launched } = makeUpdater(t, s);
  await u.check(); await u.download();
  await assert.rejects(u.install({ activeUsers: 2 }), (e) => e.code === 'BUSY');
  assert.equal(launched.length, 0);
  await u.install({ activeUsers: 2, confirmBusy: true });
  assert.equal(launched.length, 1);
});

test('a cancelled UAC prompt leaves nothing pending', async (t) => {
  const s = await startServer({ manifest: sign(payload()) });
  const { u, dir } = makeUpdater(t, s, { launch: async () => { throw new U.UpdateError('NOT_APPROVED', 'cancelled'); } });
  await u.check(); await u.download();
  await assert.rejects(u.install(), (e) => e.code === 'NOT_APPROVED');
  assert.equal(fs.existsSync(path.join(dir, 'pending-install.json')), false);
  assert.equal(u.describe().phase, 'downloaded');
});

test('after restart: new version = SUCCEEDED, old version still running = ROLLED_BACK', async (t) => {
  const s = await startServer({ manifest: sign(payload()) });
  const { u, dir } = makeUpdater(t, s);
  await u.check(); await u.download(); await u.install();
  const base = `http://127.0.0.1:${s.port}/api/updates`;
  const rolled = U.createUpdater({ dataDir: dir, installedVersion: '1.0.0', serviceUrl: base, keys: KEYS });
  assert.equal((await rolled.settlePending()).kind, 'ROLLED_BACK');
  assert.equal(await rolled.settlePending(), null);
  await assert.rejects(u.install(), (e) => e.code === 'NOTHING'); // already handed over
  await u.check(); // the verified installer is still on disk -> 'downloaded' again
  await u.install();
  const ok = U.createUpdater({ dataDir: dir, installedVersion: '1.0.1', serviceUrl: base, keys: KEYS });
  assert.equal((await ok.settlePending()).kind, 'SUCCEEDED');
  assert.ok(s.reports.some((r) => r.kind === 'SUCCEEDED') && s.reports.some((r) => r.kind === 'ROLLED_BACK'));
  assert.ok(ok.describe().history.some((h) => h.kind === 'SUCCEEDED'));
});

test('the build ships the same trusted keys as the server', () => {
  const desk = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'release-keys.json'), 'utf8')).keys;
  const srv = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'backend', 'apps', 'releases', 'release_public_keys.json'), 'utf8')).keys;
  assert.deepEqual(desk, srv);
});
