// Add Multiple Items → Product information → Color: the pick list, showing / hiding, generation.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
beforeEach(() => store.clear());

const {
  addColour, archiveColour, colourValues, generationAxes, readColours, staleColourRows, withColours, withOtherAxes, withoutPickedColours,
} = await import('../../components/inventory/variants/colourOptions.js');
const { cartesian, defaultAttributesForCategory, mergeGenerated, buildVariantSku, validateRows } =
  await import('../../components/inventory/variants/variantUtils.js');
const { resolveLayout, layoutFromResolved, readLayout, writeLayout, VARIANT_HEADER_CATALOG } =
  await import('../../components/inventory/fieldLayout.js');

const generate = (rows, axes, on = true) => mergeGenerated(rows, cartesian(generationAxes(axes, on)), {});
const colours = (rows) => rows.map(r => r.attributes.color);

test('a new colour is saved once; other spellings reuse the existing one', () => {
  assert.equal(addColour('  Olive   Green '), 'Olive Green');
  assert.equal(addColour('olive green'), 'Olive Green');
  assert.equal(addColour('BLACK'), 'Black');
  assert.equal(readColours().options.filter(o => /olive/i.test(o)).length, 1);
  assert.equal(addColour('   '), '');
});

test('colours products already use are offered without duplicates', () => {
  const used = [{ name: 'BLACK', count: 4 }, { name: 'Teal', count: 2 }];
  const { options } = readColours(used);
  assert.ok(options.includes('Teal'));
  assert.equal(options.filter(o => o.toLowerCase() === 'black').length, 1);
  assert.equal(addColour('teal', used), 'Teal');
});

test('taking a colour off the list archives it, even when products use it, and it can come back', () => {
  const used = [{ name: 'Teal', count: 2 }];
  archiveColour('Teal');
  archiveColour('Black');
  let r = readColours(used);
  assert.ok(!r.options.includes('Teal') && !r.options.includes('Black'));
  assert.deepEqual(r.archived, ['Teal', 'Black']);
  assert.equal(addColour('teal', used), 'Teal');
  r = readColours(used);
  assert.ok(r.options.includes('Teal'));
  assert.deepEqual(r.archived, ['Black']);
});

test('colours × sizes generate, and generating twice adds nothing', () => {
  const axes = withColours([{ key: 'size', values: ['S', 'M'] }], ['Black', 'Blue', 'blue']);
  const first = generate([], axes);
  assert.equal(first.added, 4);
  assert.equal(buildVariantSku('FRM', first.rows[0].attributes, axes.map(a => a.key)), 'FRM-BLK-S');
  const second = generate(first.rows, axes);
  assert.deepEqual([second.added, second.dropped, second.rows.length], [0, 0, 4]);
  // Also after the rows were saved.
  const saved = first.rows.map((r, i) => ({ ...r, id: `p${i}`, _generated: false }));
  assert.equal(generate(saved, axes).added, 0);
});

test('hidden: generates without colour, forgets the picks and never drops saved rows', () => {
  const axes = withColours([{ key: 'size', values: ['S', 'M'] }], ['Black', 'Blue']);
  assert.deepEqual(colours(generate([], axes, false).rows), [undefined, undefined]);
  const saved = { id: 'p1', attributes: { color: 'Black', size: 'S' } };
  assert.deepEqual(colourValues(withoutPickedColours(axes, generate([], axes).rows)), []);
  assert.deepEqual(colourValues(withoutPickedColours(axes, [saved])), ['Black']);
  assert.deepEqual(withoutPickedColours([{ key: 'size', values: ['S'] }], [saved]).map(a => a.key), ['size']);
  assert.ok(generate([saved], axes, false).rows.includes(saved));
  assert.deepEqual(validateRows(generate([], axes, false).rows), {});
});

test('removing a colour flags its generated rows, and Regenerate drops only those', () => {
  const rows = generate([], withColours([], ['Black', 'Blue', 'Brown'])).rows;
  const axes = withColours([], ['Black', 'Brown']);
  assert.equal(staleColourRows(rows, axes, true), 1);
  assert.equal(staleColourRows(rows, axes, false), 3);
  assert.equal(staleColourRows(rows.map(r => ({ ...r, id: 'x' })), axes, false), 0);
  assert.deepEqual(colours(generate(rows, axes).rows), ['Black', 'Brown']);
});

test('colour keeps its place among the attributes (SKU order)', () => {
  assert.deepEqual(withColours([{ key: 'size', values: [] }], ['Red']).map(a => a.key), ['color', 'size']);
  assert.deepEqual(withColours([{ key: 'size', values: [] }], ['Red'], { append: true }).map(a => a.key), ['size', 'color']);
  const axes = [{ key: 'size', values: [] }, { key: 'color', values: ['Red'] }];
  assert.deepEqual(withOtherAxes(axes, [{ key: 'size', values: ['S'] }, { key: 'pack', values: [] }]).map(a => a.key), ['size', 'color', 'pack']);
  assert.deepEqual(withOtherAxes(axes, []).map(a => a.key), ['color']);
});

test('only categories that come in colours suggest it', () => {
  assert.ok(defaultAttributesForCategory('Frames').includes('color'));
  assert.ok(defaultAttributesForCategory('Sunglasses').includes('color'));
  ['Accessories', 'Cases', 'Contact Lenses', 'Lens Solutions', 'Prescription Lenses'].forEach(c =>
    assert.ok(!defaultAttributesForCategory(c).includes('color'), c));
});

test('Color is in Customize Fields: hide, move and reload; older saved layouts get it shown', () => {
  let r = resolveLayout(null, VARIANT_HEADER_CATALOG);
  assert.equal(r.find(f => f.key === 'color').visible, true);
  r = [...r.filter(f => f.key === 'color').map(f => ({ ...f, visible: false })), ...r.filter(f => f.key !== 'color')];
  writeLayout('variantHeader', layoutFromResolved(r, null));
  const back = resolveLayout(readLayout('variantHeader'), VARIANT_HEADER_CATALOG);
  assert.deepEqual([back[0].key, back[0].visible], ['color', false]);
  const old = { order: VARIANT_HEADER_CATALOG.map(f => f.key).filter(k => k !== 'color'), hidden: [], shown: [] };
  const upgraded = resolveLayout(old, VARIANT_HEADER_CATALOG);
  assert.equal(upgraded[upgraded.findIndex(f => f.key === 'tax_percent') + 1].key, 'color');
});
