'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cb = require('../lib/closeBackup');

const fakeServer = (script) => {
  const calls = [];
  const request = async (method, path, body) => {
    calls.push({ method, path, body });
    const next = script.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { request, calls };
};
const fast = { sleep: async () => {}, pollMs: 0 };

test('only Standalone / Server installs back up on close', () => {
  assert.equal(cb.appliesTo({ mode: 'standalone' }), true);
  assert.equal(cb.appliesTo({ mode: 'server' }), true);
  assert.equal(cb.appliesTo({ mode: 'workstation' }), false);
  assert.equal(cb.appliesTo(null), false);
});

test('updated backup: starts the flush, polls the job, reports the file', async () => {
  const { request, calls } = fakeServer([
    { status: 202, json: { job: 'j1', started: true } },
    { status: 200, json: { status: 'running' } },
    { status: 200, json: { status: 'done', outcome: 'updated', file: 'G-OPTICALS-DAILY-BACKUP-2026-12-11.gbackup' } },
  ]);
  const r = await cb.runFlush({ request, reason: 'app-close', ...fast });
  assert.equal(r.outcome, 'updated');
  assert.equal(r.file, 'G-OPTICALS-DAILY-BACKUP-2026-12-11.gbackup');
  assert.equal(cb.isDone(r), true);
  assert.deepEqual(calls[0], { method: 'POST', path: cb.FLUSH_PATH, body: { reason: 'app-close' } });
  assert.equal(calls[1].path, `${cb.FLUSH_PATH}?job=j1`);
});

test('nothing changed: up to date closes at once', async () => {
  const { request } = fakeServer([{ status: 202, json: { job: 'j' } }, { status: 200, json: { status: 'done', outcome: 'up_to_date' } }]);
  assert.equal(cb.isDone(await cb.runFlush({ request, ...fast })), true);
});

test('failed backup is NOT done and explains that the previous file is kept', async () => {
  const { request } = fakeServer([{ status: 202, json: { job: 'j' } },
    { status: 200, json: { status: 'done', outcome: 'failed', error: 'not enough free disk space' } }]);
  const r = await cb.runFlush({ request, ...fast });
  assert.equal(r.outcome, 'failed');
  assert.equal(cb.isDone(r), false);
  assert.match(cb.describeProblem(r), /not enough free disk space.*previous backup file is kept/);
});

test('server down -> unreachable (asks the user, not silent)', async () => {
  const { request } = fakeServer([new Error('connect ECONNREFUSED')]);
  const r = await cb.runFlush({ request, ...fast });
  assert.equal(r.outcome, 'unreachable');
  assert.equal(cb.isDone(r), false);
});

test('older server (404) or LAN address (403) is skipped', async () => {
  for (const status of [403, 404]) {
    const { request } = fakeServer([{ status, json: {} }]);
    const r = await cb.runFlush({ request, ...fast });
    assert.equal(r.outcome, 'skipped');
    assert.equal(cb.isDone(r), true);
  }
});

test('a backup that runs past the limit is reported as still running', async () => {
  let t = 0;
  const script = [{ status: 202, json: { job: 'j' } }];
  for (let i = 0; i < 50; i += 1) script.push({ status: 200, json: { status: 'running' } });
  const { request } = fakeServer(script);
  const r = await cb.runFlush({ request, maxWaitMs: 10, now: () => { t += 3; return t; }, ...fast });
  assert.equal(r.outcome, 'timeout');
  assert.equal(cb.isDone(r), false);
});
