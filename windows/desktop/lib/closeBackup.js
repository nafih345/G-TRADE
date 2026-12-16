'use strict';
// Closing the app (or Windows shutting down) on the computer that holds the database: ask the server
// to bring today's daily backup up to date first (gtrade_ctl/daily_backup.py flush). The server does
// the work and decides whether anything changed; this side only starts it, waits, and reports the
// outcome so a pending backup is never left silently unfinished. Plain Node: unit-testable.

const FLUSH_PATH = '/api/local/daily-backup/flush/';
// Outcomes after which the app may close without asking.
const DONE = new Set(['created', 'updated', 'up_to_date', 'disabled', 'skipped']);

/** Only Standalone / Server installs hold the database; a Workstation never asks. */
function appliesTo(connection) {
  return Boolean(connection && ['standalone', 'server'].includes(connection.mode));
}

/**
 * request(method, path, body) -> Promise<{ status, json }>. Resolves to
 * { outcome, file, error } where outcome is created | updated | up_to_date | disabled | skipped |
 * failed | busy | timeout | unreachable.
 */
async function runFlush({ request, reason = 'app-close', maxWaitMs = 10 * 60 * 1000, pollMs = 1000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(), onProgress = () => {} }) {
  let start;
  try {
    start = await request('POST', FLUSH_PATH, { reason });
  } catch (e) {
    return { outcome: 'unreachable', error: e.message };
  }
  // 403: not loopback (server reached through its LAN name); 404: an older server without the
  // feature. Neither can be helped from here; the server's own schedule still runs.
  if (start.status === 403 || start.status === 404) return { outcome: 'skipped', error: `HTTP ${start.status}` };
  if (start.status !== 202 || !start.json || !start.json.job) {
    return { outcome: 'failed', error: (start.json && (start.json.error || start.json.detail)) || `HTTP ${start.status}` };
  }
  const job = start.json.job;
  const deadline = now() + maxWaitMs;
  let misses = 0;
  while (now() < deadline) {
    await sleep(pollMs);
    let r;
    try {
      r = await request('GET', `${FLUSH_PATH}?job=${encodeURIComponent(job)}`);
      misses = 0;
    } catch (e) {
      misses += 1;
      if (misses >= 5) return { outcome: 'unreachable', error: e.message };
      continue;
    }
    if (r.status !== 200 || !r.json) return { outcome: 'failed', error: `HTTP ${r.status}` };
    if (r.json.status === 'done') {
      return { outcome: r.json.outcome || 'failed', file: r.json.file || '', error: r.json.error || r.json.message || '' };
    }
    onProgress(r.json);
  }
  return { outcome: 'timeout', error: 'The backup is still running.' };
}

const isDone = (result) => Boolean(result && DONE.has(result.outcome));

/** Text for the "backup not finished" question (Retry / Close anyway / Keep working). */
function describeProblem(result) {
  switch (result && result.outcome) {
    case 'busy': return 'Another backup or restore is running on this computer.';
    case 'timeout': return 'Today\'s backup is taking longer than expected and is still running in the background.';
    case 'unreachable': return 'The G OPTICALS server on this computer did not answer, so today\'s backup could not be checked.';
    default: return `Today's backup could not be updated: ${(result && result.error) || 'unknown error'}. The previous backup file is kept unchanged.`;
  }
}

module.exports = { FLUSH_PATH, appliesTo, runFlush, isDone, describeProblem };
