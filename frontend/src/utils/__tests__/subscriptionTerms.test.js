import test from 'node:test';
import assert from 'node:assert/strict';
import { addMonths, renewedExpiry } from '../subscriptionTerms.js';

test('addMonths keeps the same date and clamps to the month end', () => {
  assert.equal(addMonths('2026-11-19', 1), '2026-12-19');
  assert.equal(addMonths('2026-11-30', 3), '2027-02-28');
  assert.equal(addMonths('2028-01-31', 1), '2028-02-29');
  assert.equal(addMonths('2026-12-15', 12), '2027-12-15');
});

test('renewal continues from a running expiry', () => {
  assert.equal(renewedExpiry('MONTHLY', '2026-12-10', 1, '2026-11-30'), '2027-01-10');
  assert.equal(renewedExpiry('QUARTERLY', '2026-11-30', 2, '2026-11-30'), '2027-05-30');
});

test('renewal of an ended subscription starts from today', () => {
  assert.equal(renewedExpiry('ANNUAL', '2026-10-01', 1, '2026-11-30'), '2027-11-30');
  assert.equal(renewedExpiry('HALF_YEARLY', null, 1, '2026-11-30'), '2027-05-30');
});

test('plans without a fixed term cannot be renewed by term', () => {
  assert.equal(renewedExpiry('TRIAL', '2026-12-01', 1, '2026-11-30'), null);
  assert.equal(renewedExpiry('PERPETUAL', null, 1, '2026-11-30'), null);
});
