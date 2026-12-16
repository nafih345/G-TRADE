import test from 'node:test';
import assert from 'node:assert/strict';
import { entryTotals, rowAmounts } from '../openingEntries.js';

test('the ₹3,00,000 opening allocation balances', () => {
  const rows = [
    { category: 'INVENTORY', quantity: '100', unit_cost: '1000' },
    { category: 'INVENTORY', quantity: '250', unit_cost: '200' },
    { category: 'FIXED_ASSET', debit: '50000' },
    { category: 'ADVANCE', debit: '30000' },
    { category: 'EXPENSE', debit: '20000' },
    { category: 'CASH', debit: '20000' },
    { category: 'BANK', debit: '30000' },
    { category: 'CAPITAL', credit: '300000' },
  ];
  assert.deepEqual(entryTotals(rows), { dr: 300000, cr: 300000, diff: 0 });
});

test('inventory value comes from qty × cost, not the typed amount', () => {
  assert.deepEqual(rowAmounts({ category: 'INVENTORY', quantity: '3', unit_cost: '99.995', debit: '1' }), { debit: 300, credit: 0, dep: 0 });
  assert.deepEqual(rowAmounts({ category: 'INVENTORY', quantity: '-2', unit_cost: '50' }), { debit: 0, credit: 100, dep: 0 });
});

test('party rows book the balance due', () => {
  assert.deepEqual(rowAmounts({ category: 'RECEIVABLE', bill_amount: '12000', paid_amount: '2000' }), { debit: 10000, credit: 0, dep: 0 });
  assert.deepEqual(rowAmounts({ category: 'PAYABLE', bill_amount: '500', paid_amount: '' }), { debit: 0, credit: 500, dep: 0 });
  assert.deepEqual(rowAmounts({ category: 'RECEIVABLE', bill_amount: '', debit: '15000' }), { debit: 15000, credit: 0, dep: 0 });
});

test('accumulated depreciation is an extra credit and unbalanced entries show the difference', () => {
  const t = entryTotals([
    { category: 'FIXED_ASSET', debit: '60000', accumulated_depreciation: '10000' },
    { category: 'CAPITAL', credit: '45000' },
  ]);
  assert.deepEqual(t, { dr: 60000, cr: 55000, diff: 5000 });
});
