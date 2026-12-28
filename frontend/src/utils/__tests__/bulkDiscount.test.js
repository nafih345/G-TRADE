// New Sale "Apply Discount to All Products". Server twin: backend apps/sales/tests/test_bulk_discount.py.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BULK_DISTRIBUTE, BULK_PER_LINE, planBulkDiscount, splitLineDiscount } from '../bulkDiscount.js';
import { computeBill } from '../billMath.js';

const lines = (prices, own = []) => prices.map((gross, i) => ({ gross, own: own[i] || 0, eligible: true }));
const sum = (a) => Math.round(a.reduce((s, x) => s + x, 0) * 100) / 100;

// Apply the plan the way New Sale does: line discount = own + bulk share, then price the bill.
const billWith = (prices, own, shares, rate = 0) => computeBill(prices.map((price, i) => ({
  qty: 1, price, rate, discount: splitLineDiscount({ gross: price, own: own[i] || 0, bulk: shares[i] }).total,
})));

test('same discount on 10 products: Rs 50 each = Rs 500, Rs 9,500 before tax', () => {
  const prices = Array(10).fill(1000);
  const plan = planBulkDiscount(lines(prices), { method: BULK_PER_LINE, amount: 50 });
  assert.equal(plan.error, undefined);
  assert.deepEqual(plan.shares, Array(10).fill(50));
  assert.equal(plan.total, 500);
  assert.equal(plan.eligibleCount, 10);
  const { totals } = billWith(prices, [], plan.shares);
  assert.deepEqual([totals.gross, totals.lineDiscount, totals.net], [10000, 500, 9500]);
});

test('Rs 100 per product on 10 products = Rs 1,000 in all (not Rs 100 total)', () => {
  const plan = planBulkDiscount(lines(Array(10).fill(500)), { method: BULK_PER_LINE, amount: 100 });
  assert.equal(plan.total, 1000);
});

test('one total distributed over 10 products reconciles to the paisa', () => {
  const prices = [120, 349.5, 799, 1000, 1250, 99.99, 450, 2300, 15, 1616.51];
  const plan = planBulkDiscount(lines(prices), { method: BULK_DISTRIBUTE, amount: 500 });
  assert.equal(sum(plan.shares), 500);
  plan.shares.forEach((s, i) => assert.ok(s <= prices[i] && s >= 0));
  // proportional: the dearest line gets the most
  assert.equal(Math.max(...plan.shares), plan.shares[prices.indexOf(2300)]);
});

test('distributed figures match the server test (300/700/1000/1333, Rs 500)', () => {
  const plan = planBulkDiscount(lines([300, 700, 1000, 1333]), { method: BULK_DISTRIBUTE, amount: 500 });
  assert.deepEqual(plan.shares, [45, 105.01, 150.02, 199.97]);
});

test('distributed total of Rs 1,000 over 10 equal products = Rs 100 each', () => {
  const plan = planBulkDiscount(lines(Array(10).fill(1000)), { method: BULK_DISTRIBUTE, amount: 1000 });
  assert.deepEqual(plan.shares, Array(10).fill(100));
});

test('distribution works on what each line has left after its own discount', () => {
  const plan = planBulkDiscount(lines([1000, 1000], [500, 0]), { method: BULK_DISTRIBUTE, amount: 300 });
  assert.deepEqual(plan.shares, [100, 200]);
});

test('distributed total larger than what the products have left is refused', () => {
  const plan = planBulkDiscount(lines([100, 200], [50, 0]), { method: BULK_DISTRIBUTE, amount: 251 });
  assert.equal(plan.error, 'exceeds');
  assert.equal(plan.room, 250);
  assert.deepEqual(plan.shares, [0, 0]);
  const exact = planBulkDiscount(lines([100, 200], [50, 0]), { method: BULK_DISTRIBUTE, amount: 250 });
  assert.deepEqual(exact.shares, [50, 200]);   // never more than a line's amount
});

test('per-product amount bigger than a cheap line gives that line only what it has', () => {
  const plan = planBulkDiscount(lines([80, 1000]), { method: BULK_PER_LINE, amount: 100 });
  assert.deepEqual(plan.shares, [80, 100]);
  assert.equal(plan.cappedCount, 1);
  assert.equal(plan.total, 180);
});

test('services and zero-price lines take no bulk discount', () => {
  const plan = planBulkDiscount([
    { gross: 1000, own: 0, eligible: true },
    { gross: 200, own: 0, eligible: false },   // eye test fee / service
    { gross: 0, own: 0, eligible: true },      // zero-price line
  ], { method: BULK_PER_LINE, amount: 50 });
  assert.deepEqual(plan.shares, [50, 0, 0]);
  assert.equal(plan.eligibleCount, 1);
  const dist = planBulkDiscount([{ gross: 1000, eligible: true }, { gross: 200, eligible: false }],
    { method: BULK_DISTRIBUTE, amount: 100 });
  assert.deepEqual(dist.shares, [100, 0]);
});

test('nothing to apply: zero / negative amount, or no eligible line', () => {
  assert.equal(planBulkDiscount(lines([100]), { amount: 0 }).error, 'amount');
  assert.equal(planBulkDiscount(lines([100]), { amount: -5 }).error, 'amount');
  assert.equal(planBulkDiscount(lines([100]), { amount: 'x' }).error, 'amount');
  assert.equal(planBulkDiscount([{ gross: 100, eligible: false }], { amount: 5 }).error, 'no_lines');
  assert.equal(planBulkDiscount(lines([100], [100]), { amount: 5 }).error, 'no_lines');
});

test('re-applying replaces: the plan depends only on own discounts, never on an earlier bulk', () => {
  const first = planBulkDiscount(lines([1000, 1000]), { method: BULK_PER_LINE, amount: 100 });
  const again = planBulkDiscount(lines([1000, 1000]), { method: BULK_PER_LINE, amount: 100 });
  assert.deepEqual(first.shares, again.shares);
  const { totals } = billWith([1000, 1000], [], again.shares);
  assert.equal(totals.lineDiscount, 200);   // not 400
});

test('editing one line after a bulk discount leaves the others alone', () => {
  const prices = [1000, 1000, 1000];
  const plan = planBulkDiscount(lines(prices), { method: BULK_DISTRIBUTE, amount: 300 });
  const own = [0, 250, 0];                   // line 2 gets its own Rs 250 afterwards
  const parts = prices.map((g, i) => splitLineDiscount({ gross: g, own: own[i], bulk: plan.shares[i] }));
  assert.deepEqual(parts.map(p => p.total), [100, 350, 100]);
  assert.deepEqual(parts.map(p => p.bulk), [100, 100, 100]);
});

test('own + bulk never go past the line amount; own wins', () => {
  assert.deepEqual(splitLineDiscount({ gross: 100, own: 80, bulk: 50 }), { own: 80, bulk: 20, total: 100 });
  assert.deepEqual(splitLineDiscount({ gross: 100, own: 150, bulk: 50 }), { own: 100, bulk: 0, total: 100 });
  assert.deepEqual(splitLineDiscount({ gross: 100, own: -5, bulk: -5 }), { own: 0, bulk: 0, total: 0 });
});

test('clearing the bulk discount restores the own-discount bill', () => {
  const prices = [1000, 500];
  const { totals } = billWith(prices, [100, 0], [0, 0]);
  assert.deepEqual([totals.lineDiscount, totals.net], [100, 1400]);
});

test('tax is charged on the line after own + bulk discount (same as the server)', () => {
  // Rs 1,000 at 18%: own 100 + bulk 50 -> 850 + 153 = 1,003
  const { totals } = billWith([1000], [100], [50], 18);
  assert.deepEqual([totals.lineDiscount, totals.tax, totals.net], [150, 153, 1003]);
});
