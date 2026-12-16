// Same figures as backend apps/sales/tests/test_service_tax_discount.py (BillMathTests) — the
// browser and the server must price a bill identically.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allocate, computeBill, lineAmounts, mapServiceRecord, serviceTaxConfig, serviceTaxLabel,
} from '../billMath.js';

test('Rs 200 service, no discount, no tax = 200', () => {
  const r = lineAmounts({ qty: 1, price: 200 });
  assert.equal(r.tax, 0);
  assert.equal(r.total, 200);
});

test('Rs 200 less Rs 10, tax OFF = 190 (not 195.80)', () => {
  const r = lineAmounts({ qty: 1, price: 200, discount: 10 });
  assert.deepEqual([r.discount, r.tax, r.total], [10, 0, 190]);
});

test('Rs 200 at 5% = 210', () => {
  const r = lineAmounts({ qty: 1, price: 200, rate: 5 });
  assert.deepEqual([r.taxable, r.tax, r.total], [200, 10, 210]);
});

test('discount first, then tax on the discounted base', () => {
  const r = lineAmounts({ qty: 1, price: 200, discount: 10, rate: 5 });
  assert.deepEqual([r.taxable, r.tax, r.total], [190, 9.5, 199.5]);
});

test('inclusive tax is carved out of the price', () => {
  const r = lineAmounts({ qty: 1, price: 210, rate: 5, inclusive: true });
  assert.deepEqual([r.taxable, r.tax, r.total], [200, 10, 210]);
});

test('bill-level discount is spread over the lines and tax follows it', () => {
  const { lines, totals } = computeBill([
    { qty: 1, price: 200, discount: 0, rate: 0 },
    { qty: 1, price: 100, discount: 0, rate: 18 },
  ], 30);
  assert.deepEqual(lines.map(l => l.billShare), [20, 10]);
  assert.equal(lines[1].tax, 16.2);
  assert.equal(totals.discount, 30);
  assert.equal(totals.net, 286.2);
});

test('shares always add up exactly', () => {
  assert.deepEqual(allocate(10, [100, 100, 100]), [3.34, 3.33, 3.33]);
  const { totals } = computeBill([1, 2, 3].map(() => ({ qty: 1, price: 100, discount: 0, rate: 0 })), 10);
  assert.equal(totals.net, 290);
});

test('a discount is never applied twice or below zero', () => {
  const { totals } = computeBill([{ qty: 1, price: 50, discount: 60, rate: 0 }], 25);
  assert.deepEqual([totals.discount, totals.net], [50, 0]);
});

test('binary noise rounds half-up like the server', () => {
  // 1.005 × 100 = 100.49999999999999 in floats; Decimal half-up gives 1.01.
  assert.equal(lineAmounts({ qty: 1, price: 1.005 }).total, 1.01);
  assert.equal(lineAmounts({ qty: 3, price: 33.33, rate: 18 }).tax, 18);
});

test('Service Master: OFF is 0% whatever rate is stored', () => {
  assert.deepEqual(serviceTaxConfig({ tax_applicable: false, tax_percentage: '18.00' }),
    { applicable: false, rate: 0, taxType: 'EXCLUSIVE' });
  assert.deepEqual(serviceTaxConfig({ taxApplicable: true, taxRate: 5, taxType: 'INCLUSIVE' }),
    { applicable: true, rate: 5, taxType: 'INCLUSIVE' });
  assert.equal(serviceTaxLabel({ tax_applicable: false }), 'Tax OFF');
  assert.equal(serviceTaxLabel({ tax_applicable: true, tax_percentage: '5.00' }), '5% (Excl.)');
});

test('mapServiceRecord reads the API row', () => {
  const s = mapServiceRecord({ id: 7, service_code: 'SRV007', name: 'Repair', default_price: '200.00',
    tax_applicable: false, tax_percentage: '0.00', configured_tax_percentage: '18.00', tax_type: 'EXCLUSIVE' });
  assert.deepEqual([s.id, s.price, s.taxApplicable, s.taxRate, s.configuredTaxRate], ['7', 200, false, 0, 18]);
});
