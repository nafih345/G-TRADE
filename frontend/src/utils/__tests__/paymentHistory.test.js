// Payment History panel rules. Server twin: backend apps/sales/tests/test_payment_corrections.py.
import test from 'node:test';
import assert from 'node:assert/strict';
import { describeCorrection, modeKeyOf, planAddPayments, planCorrection, summaryTiles } from '../paymentHistory.js';

const TODAY = '2026-12-25';
const cashRow = {
  id: 'p1', method: 'Cash', amount: '4500.00', payment_date: '2026-12-25', bank_account: null,
  reference_no: '', updated_at: '2026-12-25T10:00:00+00:00',
};
const form = (over = {}) => ({ mode: 'cash', bankAccount: '', reference: '', paymentDate: '2026-12-25', amount: '4500.00', reason: '', ...over });

test('saved labels map to pay modes', () => {
  assert.deepEqual(['Cash', 'UPI', 'GPay', 'Card', 'Bank Transfer', 'NEFT', 'Cheque', ''].map(modeKeyOf),
    ['cash', 'upi', 'upi', 'card', 'bank', 'bank', 'cheque', 'cash']);
});

test('Cash corrected to UPI: method + bank change, amount untouched, no reason needed', () => {
  const plan = planCorrection(cashRow, form({ mode: 'upi', bankAccount: 'b1', reference: 'UTR9' }), { today: TODAY });
  assert.deepEqual(plan.errors, {});
  assert.deepEqual(plan.changed, ['method', 'bank_account', 'reference_no']);
  assert.equal(plan.body.method, 'UPI');
  assert.equal(plan.body.amount, undefined); // the amount is never sent unless it changed
  assert.equal(plan.body.expected_updated_at, cashRow.updated_at);
});

test('UPI needs a bank; Cash drops bank and reference', () => {
  assert.ok(planCorrection(cashRow, form({ mode: 'upi' }), { today: TODAY }).errors.bank_account);
  const upiRow = { ...cashRow, method: 'UPI', bank_account: 'b1', reference_no: 'UTR' };
  const plan = planCorrection(upiRow, form({ mode: 'cash', bankAccount: 'b1', reference: 'UTR' }), { today: TODAY });
  assert.deepEqual(plan.errors, {});
  assert.deepEqual(plan.changed, ['method', 'bank_account', 'reference_no']);
  assert.equal(plan.body.bank_account, null);
  assert.equal(plan.body.reference_no, '');
});

test('amount: only finance roles, and with a reason', () => {
  const f = form({ amount: '4000' });
  assert.ok(planCorrection(cashRow, f, { today: TODAY }).errors.amount);
  assert.ok(planCorrection(cashRow, f, { today: TODAY, canEditAmount: true }).errors.reason);
  const ok = planCorrection(cashRow, { ...f, reason: 'Miskeyed' }, { today: TODAY, canEditAmount: true });
  assert.deepEqual(ok.errors, {});
  assert.equal(ok.body.amount, '4000.00');
});

test('date: reason required, never in the future', () => {
  assert.ok(planCorrection(cashRow, form({ paymentDate: '2026-12-20' }), { today: TODAY }).errors.reason);
  assert.ok(planCorrection(cashRow, form({ paymentDate: '2026-12-26', reason: 'x' }), { today: TODAY }).errors.payment_date);
  assert.deepEqual(planCorrection(cashRow, form({ paymentDate: '2026-12-20', reason: 'x' }), { today: TODAY }).changed, ['payment_date']);
});

test('nothing changed', () => {
  assert.deepEqual(planCorrection(cashRow, form(), { today: TODAY }).changed, []);
});

test('split payment: Cash 500 + UPI 1000 + Bank 500 = 2000', () => {
  const plan = planAddPayments([
    { mode: 'cash', amount: '500' },
    { mode: 'upi', amount: '1000', bankAccount: 'b1', reference: ' UTR1 ' },
    { mode: 'bank', amount: '500', bankAccount: 'b2' },
    { mode: 'card', amount: '' },
  ], 4500, { paymentDate: TODAY, stated: '2000' });
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.total, 2000);
  assert.equal(plan.payload.payments.length, 3);
  assert.deepEqual(plan.payload.payments[1], { method: 'UPI', amount: '1000.00', payment_date: TODAY, bank_account: 'b1', reference_no: 'UTR1' });
  assert.equal(plan.payload.payments[0].bank_account, null);
});

test('split payment refusals: total mismatch, over balance, missing bank, nothing entered', () => {
  assert.equal(planAddPayments([{ mode: 'cash', amount: '100' }], 500, { stated: '90' }).errors.length, 1);
  assert.equal(planAddPayments([{ mode: 'cash', amount: '501' }], 500).errors.length, 1);
  assert.equal(planAddPayments([{ mode: 'upi', amount: '100' }], 500).errors.length, 1);
  assert.equal(planAddPayments([{ mode: 'cash', amount: '' }], 500).errors.length, 1);
  assert.deepEqual(planAddPayments([{ mode: 'cash', amount: '0.1' }, { mode: 'cash', amount: '0.2' }], 0.3).errors, []);
});

test('audit row wording', () => {
  const text = describeCorrection({
    changed_fields: ['method', 'bank_account', 'amount'], old_method: 'Cash', new_method: 'UPI',
    old_bank_name: '', new_bank_name: 'HDFC', old_amount: '4500.00', new_amount: '4000.00',
  }, (v) => `Rs ${v}`);
  assert.equal(text, 'Payment Method Corrected: Cash → UPI · Bank account: — → HDFC · Amount: Rs 4500.00 → Rs 4000.00');
});

test('summary tiles keep Cash / UPI / Bank, add Card / Other only when used', () => {
  const keys = summaryTiles({ invoice_total: '5000', total_paid: '5000', advance_paid: '500', cash: '500', upi: '4500',
    card: '0.00', bank: '0.00', other: '0.00', balance_due: '0.00' }).map((t) => t.key);
  assert.deepEqual(keys, ['invoice_total', 'total_paid', 'advance_paid', 'cash', 'upi', 'bank', 'balance_due']);
});
