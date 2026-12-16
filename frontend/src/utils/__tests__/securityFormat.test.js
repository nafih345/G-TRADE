import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  changedKeys, checkBackupFile, formatBytes, formatInZone, healthTone, pick, relativeTime, restoreStep,
  scheduleSummary, storageTone, validateSchedule, SECURITY_FIELDS,
  DEFAULT_TIMEOUT_MINUTES, TIMEOUT_OPTIONS, formatTimeout, idleDecision,
} from '../securityFormat.js';

test('formatBytes', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(62861), '61 KB');
  assert.equal(formatBytes(5 * 1024 ** 3), '5.0 GB');
  assert.equal(formatBytes(null), '0 B');
});

test('health and storage tones', () => {
  assert.deepEqual(healthTone('healthy'), { tone: 'success', label: 'Database protected' });
  assert.equal(healthTone('warning').tone, 'warning');
  assert.equal(healthTone('failed').tone, 'error');
  assert.equal(healthTone('none').label, 'Not protected');
  assert.equal(storageTone(10), 'success');
  assert.equal(storageTone(80), 'warning');
  assert.equal(storageTone(95), 'error');
});

test('dirty tracking compares only edited fields, tolerant of number/string', () => {
  const server = { inactivity_timeout_minutes: 30, sensitive_action_reauth: false, login_protection_enabled: true,
    max_failed_attempts: 5, lockout_minutes: 15, two_factor_required: false, version: 3, options: {} };
  const form = pick(server, SECURITY_FIELDS);
  assert.deepEqual(changedKeys(form, pick(server, SECURITY_FIELDS), SECURITY_FIELDS), []);
  form.inactivity_timeout_minutes = 15;
  form.sensitive_action_reauth = true;
  assert.deepEqual(changedKeys(form, pick(server, SECURITY_FIELDS), SECURITY_FIELDS),
    ['inactivity_timeout_minutes', 'sensitive_action_reauth']);
  assert.deepEqual(changedKeys({ a: '7' }, { a: 7 }, ['a']), []);
  assert.deepEqual(changedKeys(null, {}, ['a']), []);
});

test('schedule validation mirrors the server', () => {
  const ok = { enabled: true, frequency: 'DAILY', backup_time: '02:00', weekday: 6, day_of_month: 1, retention_count: 15 };
  assert.deepEqual(validateSchedule(ok), {});
  assert.deepEqual(Object.keys(validateSchedule({ ...ok, frequency: 'HOURLY', backup_time: '24:00', retention_count: 0 })).sort(),
    ['backup_time', 'frequency', 'retention_count']);
  assert.ok(validateSchedule({ ...ok, frequency: 'MONTHLY', day_of_month: 31 }).day_of_month);
  assert.ok(validateSchedule({ ...ok, frequency: 'WEEKLY', weekday: 9 }).weekday);
  assert.deepEqual(validateSchedule({ ...ok, frequency: 'DAILY', weekday: 9 }), {}); // weekday only matters for weekly
  assert.ok(validateSchedule({ ...ok, retention_count: 2.5 }).retention_count);
});

test('schedule summary', () => {
  assert.equal(scheduleSummary({ frequency: 'DAILY', backup_time: '02:00' }), 'Every day at 02:00');
  assert.equal(scheduleSummary({ frequency: 'WEEKLY', weekday: 6, backup_time: '01:30' }), 'Every Sunday at 01:30');
  assert.equal(scheduleSummary({ frequency: 'MONTHLY', day_of_month: 1, backup_time: '03:00' }), 'On the 1st of every month at 03:00');
  assert.equal(scheduleSummary({ frequency: 'MONTHLY', day_of_month: 22, backup_time: '03:00' }), 'On the 22nd of every month at 03:00');
  assert.equal(scheduleSummary({ frequency: 'MONTHLY', day_of_month: 11, backup_time: '03:00' }), 'On the 11th of every month at 03:00');
});

test('dates in the business time zone', () => {
  const s = formatInZone('2026-10-24T20:30:00Z', 'Asia/Kolkata');
  assert.match(s, /25 Oct 2026/);
  assert.match(s, /02:00/);
  assert.equal(formatInZone(null), '');
  assert.ok(formatInZone('2026-10-24T20:30:00Z', 'Not/AZone')); // falls back instead of throwing
});

test('relative time', () => {
  const now = Date.parse('2026-10-22T12:00:00Z');
  assert.equal(relativeTime('2026-10-22T11:59:50Z', now), 'just now');
  assert.equal(relativeTime('2026-10-22T11:57:00Z', now), '3 minutes ago');
  assert.equal(relativeTime('2026-10-22T14:00:00Z', now), 'in 2 hours');
  assert.equal(relativeTime('2026-10-20T12:00:00Z', now), '2 days ago');
});

test('restore stages and file checks', () => {
  assert.equal(restoreStep('VALIDATING'), 0);
  assert.equal(restoreStep('RESTORING'), 2);
  assert.equal(restoreStep('unknown'), 0);
  assert.equal(checkBackupFile(null), 'Choose a backup file.');
  assert.match(checkBackupFile({ name: 'dump.sql', size: 10 }), /\.zip/);
  assert.match(checkBackupFile({ name: 'b.zip', size: 0 }), /empty/);
  assert.match(checkBackupFile({ name: 'b.zip', size: 2048 }, 1024), /upload limit/);
  assert.equal(checkBackupFile({ name: 'GreensolERP_Backup.ZIP', size: 2048 }), '');
});

test('session timeout: 5 hours is the default and an offered choice', () => {
  assert.equal(DEFAULT_TIMEOUT_MINUTES, 300);
  assert.ok(TIMEOUT_OPTIONS.includes(300));
  assert.equal(formatTimeout(300), '5 hours');
  assert.equal(formatTimeout(60), '1 hour');
  assert.equal(formatTimeout(90), '1 hour 30 minutes');
  assert.equal(formatTimeout(15), '15 minutes');
  assert.equal(formatTimeout(1), '1 minute');
});

test('idleDecision: active, warning, sign-out', () => {
  const now = Date.UTC(2026, 11, 11, 18, 0, 0);
  const min = 60 * 1000;
  const base = { now, timeoutMinutes: 300 };
  assert.equal(idleDecision({ ...base, lastLocal: now - 10 * min, lastShared: 0 }).action, 'ok');
  // 4 h 59 min idle: the warning (2 minutes before) is showing.
  const w = idleDecision({ ...base, lastLocal: now - 299 * min, lastShared: 0 });
  assert.equal(w.action, 'warn');
  assert.equal(w.remaining, 60);
  assert.equal(idleDecision({ ...base, lastLocal: now - 300 * min, lastShared: 0 }).action, 'logout');
});

test('idleDecision: another tab\'s activity keeps this tab signed in', () => {
  const now = Date.UTC(2026, 11, 11, 18, 0, 0);
  const min = 60 * 1000;
  const r = idleDecision({ now, timeoutMinutes: 300, lastLocal: now - 400 * min, lastShared: now - 5 * min });
  assert.equal(r.action, 'ok');
});

test('idleDecision: sleep / hibernate past the limit signs out on resume', () => {
  const before = Date.UTC(2026, 11, 11, 9, 0, 0);
  const resumed = before + 6 * 3600 * 1000;
  assert.equal(idleDecision({ now: resumed, timeoutMinutes: 300, lastLocal: before, lastShared: before }).action, 'logout');
  // A short lid-close (1 hour) does not.
  assert.equal(idleDecision({ now: before + 3600 * 1000, timeoutMinutes: 300, lastLocal: before, lastShared: before }).action, 'ok');
});

test('idleDecision: clock set back does not freeze the timer', () => {
  const now = Date.UTC(2026, 11, 11, 9, 0, 0);
  const future = now + 3 * 3600 * 1000; // stamp written before the clock went back 3 hours
  const r = idleDecision({ now, timeoutMinutes: 300, lastLocal: 0, lastShared: future });
  assert.equal(r.action, 'ok');
  assert.equal(r.last, now);
});
