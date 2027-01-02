import test from 'node:test';
import assert from 'node:assert/strict';
import { blankOpening, canEnterOpening, openingEffect, openingForm, openingPayload } from '../openingBalance.js';

const form = (kind, patch) => ({ ...blankOpening(kind), date: '2027-01-01', ...patch });

test('blank or zero means no opening balance', () => {
  for (const amount of ['', '0', null]) assert.deepEqual(openingPayload('dealer', form('dealer', { amount })), { payload: null });
});

test('receivable and payable carry no payment', () => {
  for (const kind of ['dealer', 'supplier']) {
    const { payload } = openingPayload(kind, form(kind, { amount: '1,500', narration: ' Go live ' }));
    assert.deepEqual(payload, { balance_type: kind === 'dealer' ? 'RECEIVABLE' : 'PAYABLE', amount: '1500', date: '2027-01-01', narration: 'Go live' });
  }
});

test('a supplier payable never offers a receipt', () => {
  const { payload } = openingPayload('supplier', form('supplier', { amount: '100', received_amount: '50' }));
  assert.equal(payload.received_amount, undefined);
  assert.doesNotMatch(openingEffect('supplier', form('supplier', { amount: '100' })), /Receipt Voucher/);
});

test('received part needs a valid amount, date and bank', () => {
  const base = { amount: '100', received_amount: '40', received_date: '2027-01-02' };
  assert.equal(openingPayload('dealer', form('dealer', base)).payload.received_amount, '40');
  assert.ok(openingPayload('dealer', form('dealer', { ...base, received_amount: '140' })).error);
  assert.ok(openingPayload('dealer', form('dealer', { ...base, received_date: '2026-12-01' })).error);
  assert.ok(openingPayload('dealer', form('dealer', { ...base, payment_method: 'UPI' })).error);
  assert.equal(openingPayload('dealer', form('dealer', { ...base, payment_method: 'UPI', bank_account: 'b1' })).payload.bank_account, 'b1');
});

test('advance: voucher, or already counted in opening cash', () => {
  const adv = { balance_type: 'ADVANCE', amount: '70' };
  assert.equal(openingPayload('dealer', form('dealer', adv)).payload.payment_method, 'Cash');
  assert.match(openingEffect('dealer', form('dealer', adv)), /Receipt Voucher is made automatically/);
  assert.match(openingEffect('supplier', form('supplier', adv)), /Payment Voucher is made automatically/);
  assert.equal(openingPayload('dealer', form('dealer', { ...adv, payment_method: 'OPENING' })).payload.payment_method, 'OPENING');
});

test('bad numbers are refused', () => {
  assert.ok(openingPayload('dealer', form('dealer', { amount: 'abc' })).error);
  assert.ok(openingPayload('dealer', form('dealer', { amount: '-1' })).error);
});

test('a saved opening fills the form back in, with its receipt', () => {
  const current = { balance_type: 'RECEIVABLE', amount: '100.00', date: '2027-01-01', narration: 'x', payment_method: '', bank_account: null,
    received: { amount: '40.00', date: '2027-01-02', payment_method: 'UPI', bank_account: 'b1', ref_no: 'U1' } };
  const f = openingForm('dealer', { current });
  assert.deepEqual([f.received_amount, f.payment_method, f.bank_account, f.ref_no], ['40.00', 'UPI', 'b1', 'U1']);
  assert.equal(openingForm('dealer', { current: null, legacy: { amount: '5', balance_type: 'RECEIVABLE', payment_method: '' } }).amount, '5');
});

test('only finance admins enter it', () => {
  assert.ok(canEnterOpening({ role: 'accountant' }) && canEnterOpening({ is_superuser: true }));
  assert.ok(!canEnterOpening({ role: 'MANAGER' }) && !canEnterOpening(null));
});
