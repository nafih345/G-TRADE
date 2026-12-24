import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MIXED_ORDER_MESSAGE, heldForOthers, isLensLine, lineFulfilment, spectacleOrderSummary, savedOrderIndicator,
  printDocTypeFor, readAutoPrintOrder, writeAutoPrintOrder,
} from '../spectacleOrder.js';

const frame = { productId: 'f1', item: 'Aviator', category: 'Frames', qty: 1 };
const lens = { productId: 'l1', item: 'HMC 1.56', category: 'LENS', qty: 1, lens: { sellingUnit: 'PAIR' } };

test('frame with stock is In Stock (Ready); without is Out of Stock', () => {
  assert.equal(lineFulfilment(frame, 3).code, 'IN_STOCK');
  assert.equal(lineFulfilment(frame, 3).label, 'In Stock (Ready)');
  assert.equal(lineFulfilment(frame, 0).code, 'OUT_OF_STOCK');
  assert.equal(lineFulfilment({ ...frame, qty: 2 }, 1).code, 'OUT_OF_STOCK');
});

test('lens is Lens - To Order unless the shelf covers it', () => {
  assert.equal(lineFulfilment(lens, 0).label, 'Lens - To Order');
  assert.equal(lineFulfilment(lens, null).code, 'LENS_TO_ORDER');
  assert.equal(lineFulfilment(lens, 1).code, 'LENS_IN_STOCK');
});

test('services and custom typed lines get no badge', () => {
  assert.equal(lineFulfilment({ itemType: 'SERVICE', qty: 1 }, 5), null);
  assert.equal(lineFulfilment({ itemType: 'EYE_TEST_FEE', qty: 1 }, 5), null);
  assert.equal(lineFulfilment({ item: 'Custom', qty: 1 }, 5), null);
  assert.equal(lineFulfilment({ ...frame }, null), null);
});

test('saved lines: lens by selling unit / type / category', () => {
  assert.equal(isLensLine({ selling_unit: 'PAIR' }), true);
  assert.equal(isLensLine({ item_type: 'LENS' }), true);
  assert.equal(isLensLine({ category: 'Prescription Lenses' }), true);
  assert.equal(isLensLine({ category: 'Frames', productId: 'x' }), false);
});

test('held stock ignores this order and the same patient', () => {
  const reserved = [
    { product: 'f1', units: 1, sales_order: 'o1', customer: 'c1' },
    { product: 'f1', units: 2, sales_order: 'o2', customer: 'c2' },
    { product: 'x', units: 9, sales_order: 'o3', customer: 'c3' },
  ];
  assert.equal(heldForOthers(reserved, 'f1'), 3);
  assert.equal(heldForOthers(reserved, 'f1', { orderId: 'o2' }), 1);
  assert.equal(heldForOthers(reserved, 'f1', { customerId: 'c1' }), 2);
  assert.equal(heldForOthers(reserved, null), 0);
  // A lens bought for this patient's own order is still that order's.
  const own = [{ kind: 'LENS', product: 'l1', units: 1, sales_order: 'o1', customer: 'c1' }];
  assert.equal(heldForOthers(own, 'l1', { customerId: 'c1' }), 1);
  assert.equal(heldForOthers(own, 'l1', { orderId: 'o1' }), 0);
});

test('mixed = in-stock frame + lens to order', () => {
  const mixed = spectacleOrderSummary([lineFulfilment(frame, 2), lineFulfilment(lens, 0)]);
  assert.deepEqual(mixed, { frameReady: true, frameShort: false, lensToOrder: true, mixed: true });
  assert.equal(spectacleOrderSummary([lineFulfilment(lens, 0)]).mixed, false);
  assert.equal(spectacleOrderSummary([lineFulfilment(frame, 2), lineFulfilment(lens, 2)]).mixed, false);
  assert.equal(spectacleOrderSummary([null]).lensToOrder, false);
});

test('saved order indicator from a queue row', () => {
  const row = { billed: false, frames: [{ ready: true }], lenses: [{}], queue_status: 'PENDING_PURCHASE', frame_status: 'READY' };
  assert.equal(savedOrderIndicator(null, row).message, MIXED_ORDER_MESSAGE);
  assert.equal(savedOrderIndicator(null, { ...row, queue_status: 'READY' }).tone, 'success');
  assert.equal(savedOrderIndicator(null, { ...row, frame_status: 'SHORT' }).tone, 'warning');
  assert.equal(savedOrderIndicator(null, { ...row, frames: [] }), null);
  assert.equal(savedOrderIndicator(null, { ...row, billed: true }), null);
});

test('saved order indicator from an Orders row', () => {
  const ord = { documentType: 'ORDER', status: 'Pending Supplier Purchase',
    items: [{ productId: 'f1', category: 'Frames' }, { productId: 'l1', sellingUnit: 'PAIR' }, { itemType: 'SERVICE' }] };
  assert.equal(savedOrderIndicator(ord).message, MIXED_ORDER_MESSAGE);
  assert.equal(savedOrderIndicator({ ...ord, status: 'Ready for Delivery' }).tone, 'success');
  assert.equal(savedOrderIndicator({ ...ord, documentType: 'INVOICE' }), null);
  assert.equal(savedOrderIndicator({ ...ord, items: [ord.items[1]] }), null);
  assert.equal(savedOrderIndicator({ documentType: 'ORDER', items: [], frame: 'Aviator', lens: 'HMC' }).mixed, true);
});

test('print document type follows the saved type', () => {
  assert.equal(printDocTypeFor({ document_type: 'ORDER' }), 'ORDER_BILL');
  assert.equal(printDocTypeFor({ documentType: 'INVOICE' }), 'SALES_INVOICE');
  assert.equal(printDocTypeFor({ document_type: 'QUOTATION' }), 'QUOTATION');
});

test('auto-print preference is per device and tolerates no storage', () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  assert.equal(readAutoPrintOrder(storage), false);
  writeAutoPrintOrder(true, storage);
  assert.equal(readAutoPrintOrder(storage), true);
  writeAutoPrintOrder(false, storage);
  assert.equal(readAutoPrintOrder(storage), false);
  const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  assert.equal(readAutoPrintOrder(broken), false);
  assert.doesNotThrow(() => writeAutoPrintOrder(true, broken));
});
