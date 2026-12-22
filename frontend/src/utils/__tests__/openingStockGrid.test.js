// node --test src/utils/__tests__/openingStockGrid.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OS_FIELDS, addRows, applyDefaults, blankRow, buildCatalog, clientErrors, cleanPrefs, duplicateRow, gridTotals,
  importCatalog, initialMapping, isBlankRow, mappingProblems, parseClipboard, pasteBlock, payloadRows,
  prefsFromColumns, remapRows, removeRows, reorderColumns, resolveColumns, resultsByRid, rowsFromSheet,
  setCell, setColumnDefault, setColumnRequired, setColumnVisible, setMapping, sourceColumns,
} from '../../components/inventory/opening/openingStockGrid.js';

const USER_HEADERS = ['Product Name', 'Purchase Quantity', 'Sale Price', 'Model Number', 'Color', 'Barcode 1', 'Barcode 2'];
const userSheet = (rows) => ({
  headers: USER_HEADERS,
  rows: rows.map((cells, i) => ({ row_number: i + 2, cells })),
  suggested_mapping: { name: 0, quantity: 1, sale_price: 2, model_no: 3, color: 4, barcode: 5, secondary_barcode: 6 },
  filled_counts: USER_HEADERS.map((_, c) => rows.filter((r) => r[c]).length),
});
const visibleKeys = (cols) => cols.filter((c) => c.visible).map((c) => c.key);

// ------------------------------------------------------------------ multiple items / rows
test('add one, 5, 10 and a custom number of rows, keeping what was typed', () => {
  let rows = [blankRow()];
  rows = setCell(rows, rows[0]._rid, 'name', 'Frame A');
  rows = addRows(rows, 1);
  assert.equal(rows.length, 2);
  rows = addRows(rows, 5);
  rows = addRows(rows, 10);
  rows = addRows(rows, '50');
  assert.equal(rows.length, 67);
  assert.equal(rows[0].name, 'Frame A');
  assert.equal(new Set(rows.map((r) => r._rid)).size, 67); // stable unique ids
  assert.equal(addRows(rows, 'abc').length, 67);
  assert.equal(addRows([], 99999).length, 5000); // capped at one save's limit
});

test('new rows take column defaults, and a default alone is not data', () => {
  const rows = addRows([], 3, { color: 'Black' });
  assert.equal(rows[2].color, 'Black');
  assert.ok(isBlankRow(rows[0], { color: 'Black' }));
  assert.deepEqual(payloadRows(rows, { color: 'Black' }), []); // blank rows create nothing
  const filled = applyDefaults([{ _rid: 'a', name: 'X' }, { _rid: 'b', name: 'Y', color: 'Red' }], { color: 'Black' });
  assert.deepEqual(filled.map((r) => r.color), ['Black', 'Red']);
});

test('edit, duplicate and delete rows', () => {
  let rows = addRows([], 3);
  const [a, b] = rows;
  rows = setCell(rows, a._rid, 'name', 'Frame A');
  rows = setCell(rows, a._rid, 'barcode', 'BC1');
  rows = setCell(rows, a._rid, 'quantity', '4');
  rows = duplicateRow(rows, a._rid);
  assert.equal(rows.length, 4);
  assert.equal(rows[1].name, 'Frame A');
  assert.equal(rows[1].quantity, '4');
  assert.equal(rows[1].barcode, undefined); // a copy never repeats the codes
  rows = removeRows(rows, [b._rid]);
  assert.equal(rows.length, 3);
  assert.ok(!rows.some((r) => r._rid === b._rid));
});

test('paste a block of cells across columns, adding rows', () => {
  let rows = addRows([], 1);
  const matrix = parseClipboard('Frame A\t10\t1500\r\nFrame B\t5\t2000\r\n');
  assert.deepEqual(matrix, [['Frame A', '10', '1500'], ['Frame B', '5', '2000']]);
  rows = pasteBlock(rows, 0, ['name', 'quantity', 'sale_price'], matrix);
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[1].name, rows[1].quantity, rows[1].sale_price], ['Frame B', '5', '2000']);
});

test('client checks: required columns and whole quantities, blank rows ignored', () => {
  const cols = resolveColumns(buildCatalog(), { required: ['sale_price'] });
  const rows = [{ _rid: 'a', name: 'X', quantity: '2' }, { _rid: 'b', quantity: '1.5', sale_price: '9' }, { _rid: 'c' }];
  const errs = clientErrors(rows, cols);
  assert.deepEqual(Object.keys(errs.a), ['sale_price']);
  assert.deepEqual(Object.keys(errs.b).sort(), ['name', 'quantity']);
  assert.equal(errs.c, undefined);
});

test('totals count only rows with data', () => {
  const t = gridTotals([{ _rid: 'a', name: 'X', quantity: '2', cost_price: '100' }, { _rid: 'b', name: 'Y', quantity: '3' }, { _rid: 'c' }]);
  assert.deepEqual(t, { rows: 3, products: 2, qty: 5, value: 200 });
});

// ------------------------------------------------------------------ column customization
test('default layout is the shop sheet; purchase price starts off', () => {
  const cols = resolveColumns(buildCatalog(), null);
  assert.deepEqual(visibleKeys(cols), ['name', 'quantity', 'sale_price', 'model_no', 'color', 'barcode', 'secondary_barcode']);
  assert.equal(cols.find((c) => c.key === 'cost_price').visible, false);
  assert.ok(cols.find((c) => c.key === 'name').required);
});

test('enable / disable, reorder, required and defaults round-trip through saved prefs', () => {
  let cols = resolveColumns(buildCatalog(), null);
  cols = setColumnVisible(cols, 'secondary_barcode', false);
  cols = setColumnVisible(cols, 'cost_price', true);
  cols = reorderColumns(cols, cols.findIndex((c) => c.key === 'barcode'), 2);
  cols = setColumnRequired(cols, 'sale_price', true);
  cols = setColumnDefault(cols, 'color', 'Black');
  const saved = JSON.parse(JSON.stringify(prefsFromColumns(cols, null))); // as stored
  const again = resolveColumns(buildCatalog(), saved);
  assert.deepEqual(visibleKeys(again), visibleKeys(cols));
  assert.equal(again[2].key, 'barcode');
  assert.ok(again.find((c) => c.key === 'sale_price').required);
  assert.equal(again.find((c) => c.key === 'color').defaultValue, 'Black');
  assert.equal(again.find((c) => c.key === 'secondary_barcode').visible, false);
});

test('required system columns cannot be disabled or un-required', () => {
  let cols = resolveColumns(buildCatalog(), null);
  cols = setColumnVisible(cols, 'name', false);
  cols = setColumnVisible(cols, 'quantity', false);
  cols = setColumnRequired(cols, 'quantity', false);
  assert.ok(cols.find((c) => c.key === 'name').visible);
  assert.ok(cols.find((c) => c.key === 'quantity').visible && cols.find((c) => c.key === 'quantity').required);
  // Even a hand-edited saved layout can't hide them.
  const forced = resolveColumns(buildCatalog(), cleanPrefs({ layout: { order: [], hidden: ['name', 'quantity'], shown: [] } }));
  assert.ok(forced.find((c) => c.key === 'name').visible && forced.find((c) => c.key === 'quantity').visible);
});

test('a disabled column keeps its data and still saves it', () => {
  let cols = resolveColumns(buildCatalog(), null);
  const rows = [{ _rid: 'a', name: 'X', quantity: '1', secondary_barcode: 'B2-1' }];
  cols = setColumnVisible(cols, 'secondary_barcode', false);
  assert.equal(payloadRows(rows)[0].secondary_barcode, 'B2-1');
  cols = setColumnVisible(cols, 'secondary_barcode', true);
  assert.equal(rows[0].secondary_barcode, 'B2-1');
});

test('cost columns are left out for users who cannot see cost', () => {
  assert.ok(!buildCatalog({ canViewCost: false }).some((c) => c.key === 'cost_price'));
  assert.equal(payloadRows([{ _rid: 'a', name: 'X', quantity: '1', cost_price: '5' }], {}, { canViewCost: false })[0].cost_price, undefined);
});

// ------------------------------------------------------------------ Excel session
test('the user sheet maps itself and keeps order, headings and blank barcode columns', () => {
  const sheet = userSheet([['Frame A', '10', '1500', 'MOD-001', 'Black', '', '']]);
  const mapping = initialMapping(sheet);
  assert.deepEqual(mapping.map((m) => m.field), ['name', 'quantity', 'sale_price', 'model_no', 'color', 'barcode', 'secondary_barcode']);
  assert.deepEqual(mapping.map((m) => m.filled), [1, 1, 1, 1, 1, 0, 0]);
  const { catalog, layout } = importCatalog(mapping);
  const cols = resolveColumns(catalog, { layout });
  assert.deepEqual(visibleKeys(cols), ['name', 'quantity', 'sale_price', 'model_no', 'color', 'barcode', 'secondary_barcode']);
  assert.deepEqual(cols.filter((c) => c.visible).map((c) => c.label), USER_HEADERS); // the file's own headings
  const rows = rowsFromSheet(sheet, mapping);
  assert.deepEqual([rows[0].name, rows[0].quantity, rows[0].sale_price, rows[0].model_no, rows[0].color],
    ['Frame A', '10', '1500', 'MOD-001', 'Black']);
  assert.equal(rows[0].barcode, '');
  assert.equal(rows[0].secondary_barcode, '');
  assert.equal(mappingProblems(mapping).missingRequired.length, 0);
});

test('existing barcodes and leading zeros come through untouched', () => {
  const sheet = userSheet([['Frame B', '5', '2000', 'MOD-002', 'Brown', 'BC1001', ''], ['Frame C', '8', '1200', 'MOD-003', 'Blue', '', '0002002']]);
  const rows = rowsFromSheet(sheet, initialMapping(sheet));
  assert.equal(rows[0].barcode, 'BC1001');
  assert.equal(rows[1].secondary_barcode, '0002002');
  assert.equal(payloadRows(rows)[1].secondary_barcode, '0002002');
});

test('other headings: unmatched columns are kept as extra info, remapped without losing edits', () => {
  const sheet = {
    headers: ['Product Description', 'Qty', 'Shape', 'Notes'],
    rows: [{ row_number: 2, cells: ['Frame A', '3', 'Round', ''] }],
    suggested_mapping: { quantity: 1 }, filled_counts: [1, 1, 1, 0],
  };
  let mapping = initialMapping(sheet);
  assert.deepEqual(mapping.map((m) => m.mode), ['extra', 'field', 'extra', 'extra']);
  assert.deepEqual(mappingProblems(mapping).missingRequired, ['name']);
  let rows = rowsFromSheet(sheet, mapping);
  assert.equal(rows[0]['extra:Product Description'], 'Frame A');
  rows = setCell(rows, rows[0]._rid, 'extra:Shape', 'Oval'); // edited in the preview
  mapping = setMapping(mapping, 0, { field: 'name' });
  mapping = setMapping(mapping, 3, { mode: 'ignore' });
  rows = remapRows(rows, mapping);
  assert.equal(rows[0].name, 'Frame A');
  assert.equal(rows[0]['extra:Shape'], 'Oval');
  assert.equal(rows[0]['extra:Product Description'], undefined);
  assert.equal(mappingProblems(mapping).ignoredWithData.length, 0); // Notes was empty
  mapping = setMapping(mapping, 2, { mode: 'ignore' });
  assert.deepEqual(mappingProblems(mapping).ignoredWithData.map((m) => m.header), ['Shape']);
  assert.deepEqual(sourceColumns(mapping).map((c) => c.mode), ['field', 'field', 'ignore', 'ignore']);
});

test('one column per field', () => {
  const sheet = userSheet([['A', '1', '', '', '', '', '']]);
  let mapping = initialMapping(sheet);
  mapping = setMapping(mapping, 6, { field: 'barcode' });
  assert.equal(mapping[6].field, 'barcode');
  assert.equal(mapping[5].field, '');
  assert.equal(mapping[5].mode, 'extra');
});

test('server results attach to the rows that were sent', () => {
  const rows = [{ _rid: 'a', name: 'X', quantity: '1' }, { _rid: 'b' }, { _rid: 'c', name: 'Y', quantity: '1' }];
  const by = resultsByRid(rows, [{ index: 0, status: 'ok' }, { index: 1, status: 'error' }]);
  assert.equal(by.a.status, 'ok');
  assert.equal(by.c.status, 'error');
  assert.equal(by.b, undefined);
});

test('every field has a label and a width', () => {
  OS_FIELDS.forEach((f) => { assert.ok(f.label && f.width > 0, f.key); });
});
