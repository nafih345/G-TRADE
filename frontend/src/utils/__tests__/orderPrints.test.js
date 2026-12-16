// Order lifecycle helpers used by the Orders list, Lens Orders queue and New Sale.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ORDER_STATUSES, ORDER_PRINTS, orderStatusMeta, orderStatusOf, hasOrderLifecycle } from '../orderStatus.js';

test('order statuses: the eight lifecycle stages, in order', () => {
  assert.deepEqual(ORDER_STATUSES.map((s) => s.label), ['Draft', 'Order Confirmed', 'Stock Ordered', 'Partially Received',
    'Fully Received', 'Ready for Delivery', 'Completed', 'Cancelled']);
  assert.equal(orderStatusMeta('ready_for_delivery').label, 'Ready for Delivery');
  assert.equal(orderStatusMeta(''), null);
});

test('status and lifecycle from API rows and Orders-list rows', () => {
  assert.equal(orderStatusOf({ order_status: 'DRAFT' }), 'DRAFT');
  assert.equal(orderStatusOf({ orderStatus: 'completed' }), 'COMPLETED');
  assert.ok(hasOrderLifecycle({ document_type: 'ORDER' }));
  assert.ok(hasOrderLifecycle({ documentType: 'INVOICE', orderStatus: 'COMPLETED' }), 'a billed order keeps its lifecycle');
  assert.ok(!hasOrderLifecycle({ documentType: 'INVOICE' }), 'a direct sale has none');
});

test('the four order / prescription prints map to Bill Designer document types', () => {
  assert.deepEqual(ORDER_PRINTS.map((p) => p.key), ['LENS_ORDER', 'ORDER_BILL', 'PRESCRIPTION', 'ORDER_RX']);
});
