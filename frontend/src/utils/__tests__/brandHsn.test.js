// Brand → HSN pattern rules (components/inventory/hsn/brandHsnLogic.js): code normalising,
// the auto-fill decision when a brand is picked, modal filtering and ↑/↓ highlight.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const {
  normalizeHsnCode, hsnCodeError, parseTaxPercent, pickAutoFill, mappingForCode, filterHsnRows,
  moveHighlight, taxPercentText
} = await import('../../components/inventory/hsn/brandHsnLogic.js');

const sun = { id: 'a', hsn_code: '90041000', pattern_label: 'Sunglasses Pattern', description: 'Sunglasses', tax_percentage: 5, is_default: false };
const frame = { id: 'b', hsn_code: '90031100', pattern_label: 'Optical Frames', description: 'Plastic frames', tax_percentage: 18, is_default: false };
const contact = { id: 'c', hsn_code: '90013000', pattern_label: 'Contact Lenses', description: 'Contact lenses', tax_percentage: 12, is_default: false };

test('codes are normalised and validated like the server', () => {
  assert.equal(normalizeHsnCode('9004.10.00'), '90041000');
  assert.equal(normalizeHsnCode(' 9004 10-00 '), '90041000');
  assert.equal(hsnCodeError('9004.10.00'), '');
  assert.equal(hsnCodeError('900410001234'), ''); // 12-digit GCC code
  assert.match(hsnCodeError(''), /Enter/);
  assert.match(hsnCodeError('90A4'), /Digits/);
  assert.match(hsnCodeError('900'), /4–12/);
  assert.match(hsnCodeError('9004100012345'), /4–12/);
});

test('tax % parses 5 / "5%" and refuses out-of-range', () => {
  assert.equal(parseTaxPercent('5%'), 5);
  assert.equal(parseTaxPercent(' 12.5 '), 12.5);
  assert.equal(parseTaxPercent(0), 0);
  assert.equal(parseTaxPercent(''), null);
  assert.equal(parseTaxPercent('abc'), null);
  assert.equal(parseTaxPercent(101), null);
  assert.equal(taxPercentText(5), '5%');
});

test('one mapping fills, a default fills, several without default asks', () => {
  assert.deepEqual(pickAutoFill([]), { action: 'none' });
  assert.deepEqual(pickAutoFill([sun]), { action: 'fill', mapping: sun });
  const withDefault = [sun, { ...frame, is_default: true }, contact];
  assert.equal(pickAutoFill(withDefault).mapping.id, 'b');
  assert.deepEqual(pickAutoFill([sun, frame, contact]), { action: 'choose' });
});

test('a code the brand already has is kept, not replaced by the default', () => {
  const list = [sun, { ...frame, is_default: true }];
  assert.deepEqual(pickAutoFill(list, '9004.10.00'), { action: 'keep', mapping: sun });
  // A code from another brand is replaced.
  assert.equal(pickAutoFill(list, '42029200').action, 'fill');
  assert.equal(mappingForCode(list, '90031100').pattern_label, 'Optical Frames');
  assert.equal(mappingForCode(list, ''), null);
});

test('modal search matches code (dots ignored), label or description', () => {
  const rows = [sun, frame, contact];
  assert.deepEqual(filterHsnRows(rows, '').map(r => r.id), ['a', 'b', 'c']);
  assert.deepEqual(filterHsnRows(rows, '9004.10').map(r => r.id), ['a']);
  assert.deepEqual(filterHsnRows(rows, 'frame').map(r => r.id), ['b']);
  assert.deepEqual(filterHsnRows(rows, 'CONTACT').map(r => r.id), ['c']);
});

test('↑/↓ highlight wraps and handles an empty list', () => {
  assert.equal(moveHighlight(-1, 1, 3), 0);
  assert.equal(moveHighlight(-1, -1, 3), 2);
  assert.equal(moveHighlight(2, 1, 3), 0);
  assert.equal(moveHighlight(0, -1, 3), 2);
  assert.equal(moveHighlight(0, 1, 0), -1);
});

const {
  parsePastedRows, detectDelimiter, detectHeader, importRowErrors, summarizeImportRows, rowHasBrand, IMPORT_TEMPLATE_CSV
} = await import('../../components/inventory/hsn/brandHsnLogic.js');

test('pasted Excel (tab) rows parse in template order without a header', () => {
  const rows = parsePastedRows('90041000\tRay-Ban\tSunglasses Pattern\t18\n\n90031100\tOakley\tOptical Frames\t12\tFrames\n');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { row: 1, hsn_code: '90041000', brand_name: 'Ray-Ban', pattern_label: 'Sunglasses Pattern', tax_percentage: '18', description: '' });
  assert.equal(rows[1].row, 3); // line numbers survive blank lines
  assert.equal(rows[1].description, 'Frames');
});

test('header row in any order, pipe / comma / semicolon separated', () => {
  assert.equal(detectDelimiter('a|b|c\nd|e|f'), '|');
  assert.equal(detectDelimiter('a;b\nc;d'), ';');
  assert.equal(detectDelimiter('a,b'), ',');
  assert.ok(detectHeader(['Tax %', 'HSN Code', 'Brand Name']));
  assert.equal(detectHeader(['90041000', 'Ray-Ban']), null);
  const piped = parsePastedRows('Tax % | HSN_Code | Brand_Name | Pattern_Label\n5 | 9004.10.00 | Ray-Ban | Sun');
  assert.deepEqual([piped[0].hsn_code, piped[0].brand_name, piped[0].pattern_label, piped[0].tax_percentage],
    ['9004.10.00', 'Ray-Ban', 'Sun', '5']);
  const quoted = parsePastedRows('HSN,Brand,Pattern,GST\n90041000,"Bausch, Lomb",Contacts,12');
  assert.equal(quoted[0].brand_name, 'Bausch, Lomb');
  assert.equal(quoted[0].tax_percentage, '12');
  assert.equal(parsePastedRows(IMPORT_TEMPLATE_CSV).length, 3);
});

test('row validation: bad code, bad rate, new code needs a rate, known code may omit it', () => {
  const known = new Set(['90041000']);
  assert.deepEqual(importRowErrors({ hsn_code: '9004.10.00', tax_percentage: '' }, known), {});
  assert.deepEqual(Object.keys(importRowErrors({ hsn_code: '90031100', tax_percentage: '' }, known)), ['tax_percentage']);
  assert.deepEqual(Object.keys(importRowErrors({ hsn_code: 'ABC', tax_percentage: '5' }, known)), ['hsn_code']);
  assert.deepEqual(Object.keys(importRowErrors({ hsn_code: '90031100', tax_percentage: '150' }, known)), ['tax_percentage']);
  const s = summarizeImportRows([
    { hsn_code: '90041000', tax_percentage: '' }, { hsn_code: '90031100', tax_percentage: '12' },
    { hsn_code: '90031100', tax_percentage: '12' }, { hsn_code: 'x' },
  ], known);
  assert.deepEqual(s, { valid: 3, invalid: 1, newCodes: 1, existingCodes: 1 });
});

test('brand filter matches mapped brand chips', () => {
  const row = { brands: [{ brand_name: 'Ray-Ban' }, { brand_name: 'Oakley' }] };
  assert.equal(rowHasBrand(row, 'oak'), true);
  assert.equal(rowHasBrand(row, 'gucci'), false);
  assert.equal(rowHasBrand(row, ''), true);
});
