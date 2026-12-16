// Eye Test Master rules (utils/eyeTestTypes.js) + how the picks flow into the fee, the printed
// bill / receipt and the New Sale fee line (utils/eyeTestBill.js). Run: npm run test:eye-test-types
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultTestType, eyeTestTypePayload, pickTestTypes, selectableTestTypes, snapshotOf, testTypesLabel,
  testTypesTotal, validateEyeTestTypeForm, apiErrorText,
} from '../eyeTestTypes.js';
import {
  billRecordFromExam, buildEyeTestBillHtml, buildEyeTestReceiptHtml, eyeTestFeeLine, eyeTestFeeTotal,
  feePayload, isFreeEyeTest, procedureLines, NO_PAYMENT,
} from '../eyeTestBill.js';

const MASTER = [
  { id: 'a', code: 'ET001', name: 'Eye Test', price: '0.00', is_active: true },
  { id: 'b', code: 'ET002', name: 'Free Eye Test', price: '0.00', is_active: true },
  { id: 'c', code: 'ET003', name: 'Comprehensive Eye Test', price: '100.00', is_active: true },
  { id: 'd', code: 'ET004', name: 'Contact Lens Evaluation', price: '200.00', is_active: true },
  { id: 'e', code: 'ET005', name: 'Retired Test', price: '50.00', is_active: false },
];

test('selecting a test takes its saved price', () => {
  const picks = pickTestTypes([], ['c'], MASTER);
  assert.deepEqual(picks, [{ id: 'c', code: 'ET003', name: 'Comprehensive Eye Test', price: 100 }]);
  assert.equal(testTypesTotal(picks), 100);
});

test('changing the one selected test re-prices the visit (single select)', () => {
  let picks = pickTestTypes([], ['c'], MASTER).slice(0, 1);
  assert.equal(testTypesTotal(picks), 100);
  picks = pickTestTypes(picks, ['d'], MASTER).slice(0, 1);
  assert.deepEqual(picks.map((t) => t.name), ['Contact Lens Evaluation']);
  assert.equal(testTypesTotal(picks), 200);
  picks = pickTestTypes(picks, ['b'], MASTER).slice(0, 1);
  assert.equal(testTypesTotal(picks), 0);
  assert.equal(isFreeEyeTest({ testTypes: picks, procedureCharge: '0' }), true);
  const r = billRecordFromExam({ diagnosisData: { testTypes: pickTestTypes([], ['c'], MASTER), procedureCharge: '100', paymentChoice: 'PAY_NOW' } });
  assert.deepEqual(procedureLines(r), [['Comprehensive Eye Test', 100]]);
});

test('older visits with several tests still add up and print (the same test twice is charged once)', () => {
  const picks = pickTestTypes([], ['c', 'd', 'c'], MASTER);
  assert.equal(picks.length, 2);
  assert.equal(testTypesTotal(picks), 300);
  assert.equal(testTypesLabel(picks), 'Comprehensive Eye Test + Contact Lens Evaluation');
});

test('a free test stays 0 and counts as free before a payment choice', () => {
  const picks = pickTestTypes([], ['b'], MASTER);
  const d = { testTypes: picks, procedureCharge: String(testTypesTotal(picks)) };
  assert.equal(testTypesTotal(picks), 0);
  assert.equal(isFreeEyeTest(d), true);
  assert.equal(feePayload(d).is_free_test, true);
  // A priced pick is billable; an explicit No Payment still wins.
  const paid = { testTypes: pickTestTypes([], ['c'], MASTER), procedureCharge: '100' };
  assert.equal(isFreeEyeTest(paid), false);
  assert.equal(feePayload(paid).procedure_charge, 100);
  assert.equal(isFreeEyeTest({ ...paid, paymentChoice: NO_PAYMENT }), true);
});

test('a test already on the visit keeps its old price after the master changes', () => {
  const saved = pickTestTypes([], ['c'], MASTER); // picked at 100
  const repriced = MASTER.map((t) => (t.id === 'c' ? { ...t, price: '175.00' } : t));
  const again = pickTestTypes(saved, ['c', 'd'], repriced);
  assert.equal(again[0].price, 100);
  assert.equal(again[1].price, 200);
  assert.equal(pickTestTypes([], ['c'], repriced)[0].price, 175); // a new visit: new price
});

test('inactive tests are not offered, except to the visit already carrying one', () => {
  assert.deepEqual(selectableTestTypes(MASTER, []).map((t) => t.id), ['a', 'b', 'c', 'd']);
  const old = [snapshotOf(MASTER[4])];
  const opts = selectableTestTypes(MASTER, old);
  assert.equal(opts.at(-1).id, 'e');
  assert.equal(opts.at(-1).inactive, true);
  assert.equal(defaultTestType(MASTER).id, 'b');
  assert.equal(defaultTestType(MASTER.map((t) => ({ ...t, is_active: t.id !== 'b' }))), null);
});

test('form validation: name required, no duplicates, price >= 0, unique code', () => {
  assert.equal(validateEyeTestTypeForm({ name: ' ', price: '10' }, MASTER).name, 'Test name is required.');
  assert.match(validateEyeTestTypeForm({ name: 'comprehensive  eye test', price: '10' }, MASTER).name, /already exists/);
  assert.equal(validateEyeTestTypeForm({ name: 'Comprehensive Eye Test', price: '120' }, MASTER, 'c').name, undefined);
  assert.equal(validateEyeTestTypeForm({ name: 'New', price: '-1' }, MASTER).price, 'Price cannot be negative.');
  assert.ok(validateEyeTestTypeForm({ name: 'New', price: '' }, MASTER).price);
  assert.deepEqual(validateEyeTestTypeForm({ name: 'New', price: '0' }, MASTER), {});
  assert.match(validateEyeTestTypeForm({ name: 'New', price: '5', code: 'et003' }, MASTER).code, /already used/);
  assert.deepEqual(eyeTestTypePayload({ name: '  Low  Vision ', price: '100', code: 'lv1', description: ' x ' }),
    { name: 'Low Vision', price: '100.00', description: 'x', is_active: true, code: 'LV1' });
  assert.equal(apiErrorText({ name: ['An eye test named "X" already exists.'] }), 'An eye test named "X" already exists.');
});

test('printed bill and receipt list each test at its price, plus any adjustment', () => {
  const picks = pickTestTypes([], ['c', 'd'], MASTER);
  const row = { testNo: '1005', patientData: { name: 'Asha' },
    diagnosisData: { testTypes: picks, procedureCharge: '280', payLater: false, paymentChoice: 'PAY_NOW', customerPaidAmount: '280' } };
  const r = billRecordFromExam(row);
  assert.equal(r.testType, 'Comprehensive Eye Test + Contact Lens Evaluation');
  assert.deepEqual(procedureLines(r), [['Comprehensive Eye Test', 100], ['Contact Lens Evaluation', 200], ['Discount / Adjustment', -20]]);
  assert.equal(eyeTestFeeTotal(r), 280);
  const bill = buildEyeTestBillHtml(r);
  assert.match(bill, /Comprehensive Eye Test/);
  assert.match(bill, /Contact Lens Evaluation/);
  const receipt = buildEyeTestReceiptHtml(r);
  assert.match(receipt, /Contact Lens Evaluation/);
  // A visit saved before the master prints one plain line, as before.
  assert.deepEqual(procedureLines({ procedureCharge: 150 }, 'Eye examination'), [['Eye examination', 150]]);
});

test('New Sale pending-fee line names the tests', () => {
  const line = eyeTestFeeLine({ id: 'x', test_no: '1007', fee_amount: '300.00', examination_date: '2026-12-15T10:00:00Z',
    test_types: [{ name: 'Comprehensive Eye Test', price: '100.00' }, { name: 'Contact Lens Evaluation', price: '200.00' }] });
  assert.equal(line.total, 300);
  assert.equal(line.serviceDetails.test_type, 'Comprehensive Eye Test + Contact Lens Evaluation');
  assert.match(line.serviceDescription, /^Comprehensive Eye Test \+ Contact Lens Evaluation · Examined 2026-12-15/);
});
