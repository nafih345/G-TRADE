// Run: npm run test:supplier-quick-add   (Node's built-in test runner)
// Lens Purchase Order "+ Add Supplier": the Supplier Master dialog's form → payload rules, the
// duplicate check, merging the saved supplier into the pickers, and how the main (both lenses)
// and per-eye supplier choices behave once the new supplier is picked by its id.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  blankSupplierInput, toSupplierRow, findDuplicateSupplier, supplierPayloadFromInput, describeSupplierApiError,
  mergeSupplierRow, rowSupplierOptions, isServerSupplier,
} from '../supplierQuickAdd.js';
import {
  SINGLE_PAIR, pieceFromRequirement, groupItemsBySupplier, setEyeSupplier, lineSupplier,
} from '../lensPurchaseOrders.js';

const LAB = { id: '11111111-1111-4111-8111-111111111111', name: 'Essilor Lab' };
const NEW = { id: '22222222-2222-4222-8222-222222222222', name: 'Zeiss Lab' };
const THIRD = { id: '33333333-3333-4333-8333-333333333333', name: 'Hoya Lab' };

const req = (eye) => ({ sales_order: 'so-1', sales_order_number: 'SO-1', customer_name: 'Asha', product: 'hmc', eye,
  rx: { sph: '-1.00' } });
const pairLine = () => ({ key: 'line-1', product: 'hmc', lens_model: 'HMC 1.56', order_type: SINGLE_PAIR, unit_price: 800,
  supplier: '', pieces: [pieceFromRequirement(req('RE'), 'RE'), pieceFromRequirement(req('LE'), 'LE')] });

test('blank form and name is mandatory', () => {
  assert.equal(blankSupplierInput().paymentTerms, 'Net 30');
  assert.match(supplierPayloadFromInput(blankSupplierInput()).error, /Supplier Company Name/);
  assert.match(supplierPayloadFromInput({ name: '   ' }).error, /Supplier Company Name/);
});

test('payload: trimmed name, blanks as null, server-generated code when left empty', () => {
  const { payload, error } = supplierPayloadFromInput({ ...blankSupplierInput(), name: '  Zeiss   Lab ', phone: ' 98765 ', email: '' });
  assert.equal(error, undefined);
  assert.equal(payload.name, 'Zeiss Lab');
  assert.equal(payload.phone, '98765');
  assert.equal(payload.email, null);
  assert.equal(payload.contact_person, null);
  assert.equal(payload.supplier_code, undefined);
  assert.equal(payload.payment_terms, 'Net 30');
});

test('duplicate names match any case / spacing, excluding the supplier being edited', () => {
  const list = [LAB, NEW];
  assert.equal(findDuplicateSupplier(list, '  essilor   LAB ')?.id, LAB.id);
  assert.equal(findDuplicateSupplier(list, 'Essilor Lab', LAB.id), null);
  assert.equal(findDuplicateSupplier(list, 'Brand New Lab'), null);
  assert.equal(findDuplicateSupplier(list, ''), null);
});

test('server validation errors read as one line for the form', () => {
  const err = { response: { data: { name: ["A supplier named 'Zeiss Lab' already exists."], phone: ['Ensure this field has no more than 20 characters.'] } } };
  assert.equal(describeSupplierApiError(err),
    "Company Name: A supplier named 'Zeiss Lab' already exists. | Phone: Ensure this field has no more than 20 characters.");
  assert.equal(describeSupplierApiError({ response: { data: { detail: 'Forbidden' } } }), 'Forbidden');
  assert.equal(describeSupplierApiError(new Error('Network Error')), '');
});

test('the saved supplier joins the picker list once, with its database id', () => {
  const row = toSupplierRow({ id: NEW.id, name: 'Zeiss Lab', supplier_code: 'SUP-1009', payment_terms: null, outstanding_balance: '0.00' });
  assert.equal(row.supplierCode, 'SUP-1009');
  assert.equal(row.paymentTerms, 'Net 30');
  const once = mergeSupplierRow([LAB], row);
  assert.deepEqual(once.map((s) => s.id), [NEW.id, LAB.id]);
  // The list refresh delivering the same supplier again must not duplicate it.
  assert.deepEqual(mergeSupplierRow(once, { ...row, city: 'Kochi' }).map((s) => s.id), [NEW.id, LAB.id]);
  assert.equal(mergeSupplierRow(once, { ...row, city: 'Kochi' })[0].city, 'Kochi');
  assert.ok(isServerSupplier(row));
  assert.ok(!isServerSupplier({ id: 'SUP-LOC-0', name: 'Browser only' }));
  assert.ok(!isServerSupplier(null));
});

test('main supplier applies to both lenses by default', () => {
  const items = [pairLine()];
  const groups = groupItemsBySupplier(items, NEW.id);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].supplier, NEW.id);
  assert.equal(lineSupplier(items[0], NEW.id), NEW.id);
});

test('a row override splits the pair: one PO per supplier, same customer order', () => {
  const items = setEyeSupplier([pairLine()], 0, 'LE', NEW.id, LAB.id);
  const groups = groupItemsBySupplier(items, LAB.id);
  assert.deepEqual(groups.map((g) => g.supplier), [LAB.id, NEW.id]);
  assert.deepEqual(groups.map((g) => g.items.flatMap((it) => it.pieces.map((p) => p.eye))), [['RE'], ['LE']]);
  assert.ok(groups.every((g) => g.items.every((it) => it.pieces.every((p) => p.sales_order === 'so-1'))));
});

test('changing the main supplier never overwrites an explicit row supplier', () => {
  const items = setEyeSupplier([pairLine()], 0, 'LE', NEW.id, LAB.id);
  const groups = groupItemsBySupplier(items, THIRD.id);
  assert.deepEqual(groups.map((g) => g.supplier), [THIRD.id, NEW.id]);
  // Picking the main supplier itself on a row means "follow the PO supplier".
  const back = setEyeSupplier(items, items.findIndex((it) => it.pieces[0].eye === 'LE'), 'LE', LAB.id, LAB.id);
  assert.equal(groupItemsBySupplier(back, LAB.id).length, 1);
});

test('row supplier list: the new supplier is offered; an explicit pick never goes blank', () => {
  const list = [NEW, LAB, THIRD];
  assert.deepEqual(rowSupplierOptions(list, LAB.id, '').map((s) => s.id), [NEW.id, THIRD.id]);
  // Main supplier later changed to the row's own pick: still listed, so the row shows its name.
  assert.deepEqual(rowSupplierOptions(list, NEW.id, NEW.id).map((s) => s.id), [NEW.id, LAB.id, THIRD.id]);
  assert.deepEqual(rowSupplierOptions(list, '', '').map((s) => s.id), [NEW.id, LAB.id, THIRD.id]);
});
