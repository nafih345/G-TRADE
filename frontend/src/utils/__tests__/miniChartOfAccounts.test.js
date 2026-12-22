import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canManageAccounts, drcr, normalSide, openingPrefill, periodRange, postableAccounts, subtreeIds, withSide,
} from '../miniChartOfAccounts.js';

const accounts = [
  { id: 'cash', code: '1001', name: 'Cash in Hand', account_type: 'Asset', account_subtype: 'CASH', status: 'Active', is_system: true },
  { id: 'cashsub', code: 'AST-009', name: 'Counter Cash', account_type: 'Asset', account_subtype: 'CASH', status: 'Active', parent_account: 'cash' },
  { id: 'furn', code: 'AST-001', name: 'Furniture', account_type: 'Asset', status: 'Active', is_group: true },
  { id: 'office', code: 'AST-002', name: 'Office Furniture', account_type: 'Asset', status: 'Active', parent_account: 'furn' },
  { id: 'store', code: 'AST-003', name: 'Storage Furniture', account_type: 'Asset', status: 'Inactive', parent_account: 'furn' },
  { id: 'comp', code: 'AST-004', name: 'Computers', account_type: 'Asset', status: 'Active' },
  { id: 'laptop', code: 'AST-005', name: 'Laptops', account_type: 'Asset', status: 'Active', parent_account: 'comp' },
  { id: 'cap', code: 'EQT-001', name: 'Capital', account_type: 'Equity', status: 'Active' },
];

test('normal balance side by type', () => {
  assert.equal(normalSide('Asset'), 'Debit');
  assert.equal(normalSide('Expense'), 'Debit');
  assert.equal(normalSide('Liability'), 'Credit');
  assert.equal(normalSide('Equity'), 'Credit');
  assert.equal(normalSide('Income'), 'Credit');
});

test('posting picker hides groups, inactive accounts and user parents with active children', () => {
  const ids = postableAccounts(accounts).map((a) => a.id);
  assert.deepEqual(ids, ['cash', 'cashsub', 'office', 'laptop', 'cap']);
  assert.ok(!ids.includes('furn'));     // group heading
  assert.ok(!ids.includes('store'));    // inactive
  assert.ok(!ids.includes('comp'));     // user ledger used as a heading
  assert.ok(ids.includes('cash'));      // system control account keeps postings
  assert.deepEqual(postableAccounts(accounts, { types: ['Equity'] }).map((a) => a.id), ['cap']);
  assert.deepEqual(postableAccounts(accounts, { subtype: 'CASH' }).map((a) => a.id), ['cash', 'cashsub']);
});

test('a newly created account is offered at once', () => {
  const added = [...accounts, { id: 'van', code: 'AST-010', name: 'Vehicles', account_type: 'Asset', status: 'Active' }];
  assert.ok(postableAccounts(added, { types: ['Asset'] }).some((a) => a.id === 'van'));
});

test('opening prefill from a typed opening balance', () => {
  assert.deepEqual(openingPrefill({ typed_opening: { amount: '50000.00', side: 'Debit' } }), { debit: '50000', credit: '' });
  assert.deepEqual(openingPrefill({ typed_opening: { amount: '100000.00', side: 'Credit' } }), { debit: '', credit: '100000' });
  // Plain COA rows: signed against the normal side.
  assert.deepEqual(openingPrefill({ account_type: 'Asset', opening_balance: '-100' }), { debit: '', credit: '100' });
  assert.deepEqual(openingPrefill({ account_type: 'Equity', opening_balance: '500' }), { debit: '', credit: '500' });
  // Never overwrite what the user typed, never re-use a posted opening.
  assert.equal(openingPrefill({ typed_opening: { amount: '10', side: 'Debit' } }, { debit: '5' }), null);
  assert.equal(openingPrefill({ typed_opening: { amount: '10', side: 'Debit' }, opening_posted: true }), null);
  assert.equal(openingPrefill({ typed_opening: { amount: '0.00', side: '' } }), null);
});

test('period ranges', () => {
  const today = new Date(2026, 11, 18); // Fri 18 Dec 2026
  assert.deepEqual(periodRange('week', { today }), ['2026-12-14', '2026-12-18']);
  assert.deepEqual(periodRange('month', { today }), ['2026-12-01', '2026-12-18']);
  assert.deepEqual(periodRange('year', { today }), ['2026-04-01', '2026-12-18']);
  assert.deepEqual(periodRange('year', { today: new Date(2027, 1, 3) }), ['2026-04-01', '2027-02-03']);
  assert.deepEqual(periodRange('year', { today, fyStartMonth: 1 }), ['2026-01-01', '2026-12-18']);
  assert.deepEqual(periodRange('custom', { today, custom: { from: '2026-01-01', to: '2026-01-31' } }), ['2026-01-01', '2026-01-31']);
  assert.deepEqual(periodRange('all', { today }), ['', '']);
});

test('balance labels', () => {
  const fmt = (v) => Number(v).toFixed(2);
  assert.equal(withSide('500', 'Credit', fmt), '500.00 Cr');
  assert.equal(withSide('500', 'Debit', fmt), '500.00 Dr');
  assert.equal(withSide('0', '', fmt), '0.00');
  assert.deepEqual(drcr('-250.5'), { amount: 250.5, side: 'Credit' });
  assert.deepEqual(drcr('10'), { amount: 10, side: 'Debit' });
});

test('subtree ids (a parent cannot move under its own child)', () => {
  const rows = [{ id: 'a' }, { id: 'b', parent_id: 'a' }, { id: 'c', parent_id: 'b' }, { id: 'd' }];
  assert.deepEqual([...subtreeIds(rows, 'a')].sort(), ['a', 'b', 'c']);
});

test('who may manage accounts', () => {
  assert.equal(canManageAccounts({ role: 'ACCOUNTANT' }), true);
  assert.equal(canManageAccounts({ role: 'MANAGER' }), false);
  assert.equal(canManageAccounts({ role: 'staff', is_superuser: true }), true);
  assert.equal(canManageAccounts(null), false);
});
