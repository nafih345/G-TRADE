// Customize Fields / Columns: layout resolution, reorder, cross-screen copy, storage scope, and
// the optional Product Name fallback.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const {
  resolveLayout, layoutFromResolved, moveField, syncFromOther, readLayout, writeLayout, layoutStorageKey,
  gridCatalog, GRID_TO_DIALOG, DIALOG_TO_GRID, DIALOG_CATALOG, GRID_SYNC_CATALOG
} = await import('../../components/inventory/fieldLayout.js');
const { fallbackProductName } = await import('../productFallbackName.js');

const keys = (list) => list.map(f => f.key);
const shown = (list) => list.filter(f => f.visible).map(f => f.key);

test('no saved layout = catalog order with default-hidden fields off', () => {
  const r = resolveLayout(null, DIALOG_CATALOG.LENS);
  assert.deepEqual(keys(r), keys(DIALOG_CATALOG.LENS));
  assert.equal(r.find(f => f.key === 'modelNo').visible, false);
  assert.equal(r.find(f => f.key === 'name').visible, true);
});

test('custom order + hidden survive a save / reload', () => {
  let r = resolveLayout(null, DIALOG_CATALOG.FRAME);
  // Name → Color → Size → Code → Model
  const want = ['name', 'color', 'size', 'code', 'modelNo'];
  want.forEach((k, to) => { r = moveField(r, r.findIndex(f => f.key === k), to); });
  r = r.map(f => (f.key === 'hsnCode' ? { ...f, visible: false } : f));
  const saved = layoutFromResolved(r, null);
  writeLayout('t', saved);
  const back = resolveLayout(readLayout('t'), DIALOG_CATALOG.FRAME);
  assert.deepEqual(keys(back).slice(0, 5), want);
  assert.equal(back.find(f => f.key === 'hsnCode').visible, false);
});

test('a new attribute column slots in after its default neighbour; a gone one keeps its place', () => {
  const pw = { key: 'attr:power', label: 'Power' };
  const cyl = { key: 'attr:cyl', label: 'Cylinder' };
  let r = resolveLayout(null, gridCatalog([pw]));
  r = moveField(r, r.findIndex(f => f.key === 'attr:power'), 1); // power right after name
  const saved = layoutFromResolved(r, null);
  assert.deepEqual(keys(resolveLayout(saved, gridCatalog([pw, cyl]))).slice(0, 3), ['name', 'attr:power', 'attr:cyl']);
  // Without a power column the saved slot is kept for when it comes back.
  const saved3 = layoutFromResolved(resolveLayout(saved, gridCatalog([])), saved);
  assert.ok(saved3.order.includes('attr:power'));
  assert.deepEqual(keys(resolveLayout(saved3, gridCatalog([pw]))).slice(0, 2), ['name', 'attr:power']);
});

test('locked columns cannot be hidden', () => {
  const r = resolveLayout({ order: [], hidden: ['qty'], shown: [] }, gridCatalog([]));
  assert.equal(r.find(f => f.key === 'qty').visible, true);
});

test('Material / Shape / Gender are offered hidden; an axis column shows unless the user hid it', () => {
  const lens = resolveLayout(null, gridCatalog([{ key: 'attr:power', label: 'Power' }]));
  for (const k of ['attr:color', 'attr:size', 'attr:material', 'attr:shape', 'attr:gender']) {
    assert.equal(lens.find(f => f.key === k).visible, false, k);
  }
  assert.equal(lens.find(f => f.key === 'attr:power').visible, true);
  // User changes something unrelated on a lens product (hides MRP) …
  const saved = layoutFromResolved(lens.map(f => (f.key === 'mrp' ? { ...f, visible: false } : f)), null);
  // … then a frame product with a Colour axis: Colour must still show (it was never hidden on purpose).
  const frame = resolveLayout(saved, gridCatalog([{ key: 'attr:color', label: 'Colour' }]));
  assert.equal(frame.find(f => f.key === 'attr:color').visible, true);
  assert.equal(frame.find(f => f.key === 'mrp').visible, false);
  // Ticking Gender on is remembered even where it is not an axis.
  const withGender = layoutFromResolved(frame.map(f => (f.key === 'attr:gender' ? { ...f, visible: true } : f)), saved);
  assert.equal(resolveLayout(withGender, gridCatalog([])).find(f => f.key === 'attr:gender').visible, true);
  // Hiding an axis column on purpose sticks.
  const noColour = layoutFromResolved(frame.map(f => (f.key === 'attr:color' ? { ...f, visible: false } : f)), saved);
  assert.equal(resolveLayout(noColour, gridCatalog([{ key: 'attr:color', label: 'Colour' }])).find(f => f.key === 'attr:color').visible, false);
});

test('older saves with `known` still load', () => {
  writeLayout('old', { order: ['name', 'code'], hidden: ['code'], known: ['name', 'code'] });
  const r = resolveLayout(readLayout('old'), DIALOG_CATALOG.FRAME);
  assert.equal(r.find(f => f.key === 'code').visible, false);
  assert.equal(r.find(f => f.key === 'name').visible, true);
});

test('copy Add New Product order to the grid keeps grid-only columns in their slots', () => {
  let dlg = resolveLayout(null, DIALOG_CATALOG.FRAME);
  ['name', 'color', 'size', 'code', 'modelNo'].forEach((k, to) => { dlg = moveField(dlg, dlg.findIndex(f => f.key === k), to); });
  dlg = dlg.map(f => (f.key === 'group' ? { ...f, visible: false } : f));
  const grid = resolveLayout(null, GRID_SYNC_CATALOG);
  const out = syncFromOther(grid, dlg, GRID_TO_DIALOG);
  const shared = keys(out).filter(k => GRID_TO_DIALOG[k]);
  assert.deepEqual(shared.slice(0, 5), ['name', 'attr:color', 'attr:size', 'sku', 'model_number']);
  assert.equal(out.find(f => f.key === 'group').visible, false);
  // Grid-only columns (qty, prices…) did not move.
  grid.forEach((f, i) => { if (!GRID_TO_DIALOG[f.key]) assert.equal(out[i].key, f.key); });
  // And back the other way.
  const back = syncFromOther(resolveLayout(null, DIALOG_CATALOG.FRAME), out, DIALOG_TO_GRID);
  assert.deepEqual(shown(back).slice(0, 5), ['name', 'color', 'size', 'code', 'modelNo']);
});

test('layouts are scoped per tenant + user', () => {
  const tok = (payload) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;
  store.set('access_token', tok({ tenant_id: 4, user_id: 'u-1' }));
  const a = layoutStorageKey('variantGrid');
  store.set('access_token', tok({ tenant_id: 5, user_id: 'u-1' }));
  const b = layoutStorageKey('variantGrid');
  assert.notEqual(a, b);
  assert.match(a, /t4:uu-1/);
  store.delete('access_token');
});

test('blank Product Name fallback', () => {
  assert.equal(fallbackProductName({ brand: 'Ray-Ban', modelNo: 'RB3025', attributes: ['Black', 'M'] }), 'Ray-Ban RB3025 Black / M');
  assert.equal(fallbackProductName({ category: 'Frames', attributes: ['Black', '', 'M'] }), 'Frames Black / M');
  assert.equal(fallbackProductName({ attributes: ['Black'] }), 'Item Black');
  assert.equal(fallbackProductName({ sku: 'PRD-1' }), 'PRD-1');
  assert.equal(fallbackProductName({}), 'Item');
});
