import test from 'node:test';
import assert from 'node:assert/strict';
import {
  billProfitRows, categoryRevenue, groupByDay, groupByMonth, itemProfitRows, lineCategory, paidBreakdown,
  paymentModeLabel, summarize, monthEndYmd, anyTax,
} from '../salesReportMath.js';

const bill = (over = {}) => ({
  id: over.id || 'b1', invoice_number: 'INV-1', document_type: 'INVOICE', status: 'PAID',
  invoice_date: '2026-12-11', created_at: '2026-12-11T10:00:00+00:00',
  customer: { name: 'Asha' },
  totals: { gross: '3000.00', discount: '200.00', tax: '0.00', net: '2800.00', paid: '1800.00', balance: '1000.00' },
  payment: { mode: 'Split', modes: [{ mode: 'Cash', amount: '1000.00' }, { mode: 'UPI', amount: '800.00' }] },
  lines: [],
  ...over,
});

test('paid breakdown splits by mode and always adds up to paid', () => {
  assert.deepEqual(paidBreakdown(bill()), { cash: 1000, card: 0, upi: 800, bank: 0, other: 0, total: 1800 });
  // An older bill with no receipts: the whole paid figure goes to its own mode.
  const old = bill({ totals: { ...bill().totals, paid: '500.00' }, payment: { mode: 'Card', modes: [] } });
  assert.equal(paidBreakdown(old).card, 500);
  assert.equal(paymentModeLabel(bill()), 'Split');
  assert.equal(paymentModeLabel(old), 'Card');
  assert.equal(paymentModeLabel(bill({ totals: { ...bill().totals, paid: '0' }, payment: { mode: 'Unpaid', modes: [] } })), 'Unpaid');
});

test('summaries count invoices and orders, never quotations or cancelled bills', () => {
  const rows = [
    bill(),
    bill({ id: 'b2', document_type: 'ORDER' }),
    bill({ id: 'b3', document_type: 'QUOTATION' }),
    bill({ id: 'b4', status: 'CANCELLED' }),
  ];
  const s = summarize(rows);
  assert.equal(s.docs, 2);
  assert.equal(s.invoices, 1);
  assert.equal(s.orders, 1);
  assert.equal(s.net, 5600);
  assert.equal(s.discount, 400);
  assert.equal(s.paid, 3600);
  assert.equal(s.cash, 2000);
  assert.equal(s.upi, 1600);
  assert.equal(s.balance, 2000);
});

test('day and month grouping, newest first', () => {
  const rows = [
    bill({ id: 'a', invoice_date: '2026-12-10' }),
    bill({ id: 'b', invoice_date: '2026-12-11', created_at: '2026-12-11T09:00:00Z' }),
    bill({ id: 'c', invoice_date: '2026-12-11', created_at: '2026-12-11T11:00:00Z' }),
    bill({ id: 'd', invoice_date: '2026-11-30' }),
  ];
  const days = groupByDay(rows);
  assert.deepEqual(days.map((d) => d.date), ['2026-12-11', '2026-12-10', '2026-11-30']);
  assert.deepEqual(days[0].rows.map((r) => r.id), ['c', 'b']);
  const months = groupByMonth(rows);
  assert.deepEqual(months.map((m) => [m.month, m.summary.docs, m.from, m.to]),
    [['2026-12', 3, '2026-12-10', '2026-12-11'], ['2026-11', 1, '2026-11-30', '2026-11-30']]);
  assert.equal(monthEndYmd('2026-02'), '2026-02-28');
});

test('lines are categorised into eye / frame / lens / service / other', () => {
  assert.equal(lineCategory({ kind: 'SERVICE', service: { kind: 'EYE_TEST_FEE' } }), 'EYE');
  assert.equal(lineCategory({ kind: 'SERVICE', name: 'Eye Test Fee' }), 'EYE');
  assert.equal(lineCategory({ kind: 'SERVICE', name: 'Frame repair' }), 'SERVICE');
  assert.equal(lineCategory({ kind: 'FRAME' }), 'FRAME');
  assert.equal(lineCategory({ kind: 'LENS' }), 'LENS');
  assert.equal(lineCategory({ kind: 'OTHER' }), 'OTHER');
  const rev = categoryRevenue([bill({ lines: [{ kind: 'FRAME', qty: '1', total: '2000.00' }, { kind: 'LENS', qty: '1', total: '1000.00' }] })]);
  assert.equal(rev.find((c) => c.category === 'FRAME').amount, 2000);
});

test('profit rows use the server cost and skip bills without costing', () => {
  const withCost = bill({
    costing: { revenue: '2800.00', cost: '1200.00', profit: '1600.00' },
    lines: [
      { kind: 'FRAME', name: 'Aviator', code: 'FR-1', qty: '1', revenue: '1866.67', cost: '1200.00', profit: '666.67' },
      { kind: 'LENS', name: 'SV Lens', code: '', qty: '1', revenue: '933.33', cost: '0.00', profit: '933.33', cost_missing: false },
    ],
  });
  const items = itemProfitRows([withCost, bill({ id: 'nocost' })]);
  assert.equal(items.length, 2);
  assert.equal(items.find((i) => i.name === 'Aviator').profit, 666.67);
  const bills = billProfitRows([withCost, bill({ id: 'order', document_type: 'ORDER', costing: withCost.costing })]);
  assert.equal(bills.length, 1);
  assert.equal(bills[0].margin, 57.14);
  assert.equal(anyTax([withCost]), false);
});
