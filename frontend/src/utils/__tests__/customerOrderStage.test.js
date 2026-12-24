import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LENS_NOT_ON_SHELF, RESERVED_FOR_OTHER, customerOrderStage, isLensHoldError, isReversedInvoice, lensNeedsOrder,
} from '../customerOrderStage.js';

const order = { documentType: 'ORDER', status: 'Order Received', docStatus: 'UNPAID' };
const label = (d, q) => customerOrderStage(d, q)?.label;

test('an order follows its lenses from purchase to the reserved shelf', () => {
  assert.equal(label(order), 'Order Created');
  const seen = ['PENDING_PURCHASE', 'PURCHASE_PLACED', 'PARTIALLY_RECEIVED', 'RECEIVED_NOT_STOCKED', 'READY']
    .map((queue_status) => label(order, { queue_status }));
  assert.deepEqual(seen, ['Awaiting Purchase', 'Purchase Ordered', 'Partially Received', 'Received', 'Reserved for Customer']);
  assert.equal(label({ ...order, status: 'Ready for Collection' }, { queue_status: 'READY' }), 'Awaiting Collection');
  assert.equal(label({ ...order, status: 'Delivered' }), 'Completed');
});

test('invoices: converted from an order, completed, converted back, plain', () => {
  const inv = { documentType: 'INVOICE', status: 'Order Received', docStatus: 'PAID' };
  assert.equal(customerOrderStage(inv), null);
  assert.equal(label({ ...inv, sourceOrderNumber: 'ORD-1' }), 'Invoice Converted');
  assert.equal(label({ ...inv, sourceOrderNumber: 'ORD-1', deliveredAt: '2026-12-24' }), 'Completed');
  const back = { ...inv, docStatus: 'CANCELLED', reversal: { restored_order_number: 'ORD-1' } };
  assert.equal(label(back), 'Converted Back to Order');
  assert.ok(isReversedInvoice(back) && !isReversedInvoice(inv));
  assert.equal(label({ ...inv, docStatus: 'CANCELLED' }), 'Cancelled');
  assert.equal(customerOrderStage({ documentType: 'QUOTATION' }), null);
});

test('a lens goes on an invoice only from stock nobody else is waiting for', () => {
  assert.equal(lensNeedsOrder({ onHand: 1, held: 0 }), '');
  assert.equal(lensNeedsOrder({ onHand: 2, held: 1 }), '');
  assert.equal(lensNeedsOrder({ onHand: 1, held: 1 }), RESERVED_FOR_OTHER);
  assert.equal(lensNeedsOrder({ onHand: 2, held: 1, qty: 2 }), RESERVED_FOR_OTHER);
  assert.match(lensNeedsOrder({ onHand: 1, held: 1, ownOrder: 'ORD-7' }), /own order ORD-7/);
  assert.equal(lensNeedsOrder({ onHand: 0 }), LENS_NOT_ON_SHELF);
  assert.equal(lensNeedsOrder({ onHand: null, held: 1 }), '');
  assert.ok(isLensHoldError('lens_reserved') && isLensHoldError('lens_committed') && !isLensHoldError('insufficient_stock'));
});
