// Field / column layout (which fields show, and in what order) for Add New Product
// (ProductMasterDialog) and Add Multiple Items (ProductVariantMaster grid).
//
// A layout is { order: [key…], hidden: [key…], shown: [key…] } — hidden / shown hold only the
// user's explicit choices; any other field follows its catalog default (defaultHidden), which can
// depend on context (an attribute column is shown by default only while it is a variant axis). It is saved in localStorage per tenant + user
// (read from the JWT), so each user's arrangement survives reloads and never leaks to another
// company or user on the same PC. A catalog is the list of fields a screen can show right now:
// [{ key, label, locked?, defaultHidden? }] in default order. Keys a saved layout doesn't know yet
// (a new field, a new attribute column) slot in at their default position; keys the catalog no
// longer has are kept in `order`, so an attribute column that comes back returns to its place.
import { useCallback, useEffect, useMemo, useState } from 'react';

const PREFIX = 'fieldLayout:v1';

function scope() {
  try {
    const token = localStorage.getItem('access_token');
    if (!token || token.startsWith('mock_jwt_token')) return 'local';
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return `t${payload.tenant_id ?? '-'}:u${payload.user_id ?? payload.sub ?? '-'}`;
  } catch {
    return 'local';
  }
}

export const layoutStorageKey = (screen) => `${PREFIX}:${scope()}:${screen}`;

export const defaultLayout = (catalog) => ({ order: catalog.map(f => f.key), hidden: [], shown: [] });

const clean = (raw) => {
  if (!raw || !Array.isArray(raw.order)) return null;
  const strs = (a) => Array.from(new Set((a || []).filter(k => typeof k === 'string')));
  const hidden = strs(raw.hidden);
  // Older saves had `known` (every key seen) instead of `shown`: seen and not hidden = shown.
  const shown = Array.isArray(raw.shown) ? strs(raw.shown) : strs(raw.known || raw.order).filter(k => !hidden.includes(k));
  return { order: strs(raw.order), hidden, shown };
};

export function readLayout(screen) {
  try { return clean(JSON.parse(localStorage.getItem(layoutStorageKey(screen)))); } catch { return null; }
}

export function writeLayout(screen, layout) {
  try {
    if (layout) localStorage.setItem(layoutStorageKey(screen), JSON.stringify(layout));
    else localStorage.removeItem(layoutStorageKey(screen));
  } catch { /* storage full / blocked: the layout just isn't remembered */ }
}

// The catalog in this layout's order: [{ ...field, visible }]. Unknown keys go right after the
// nearest field that precedes them in the default order.
export function resolveLayout(layout, catalog) {
  const base = layout || defaultLayout(catalog);
  const byKey = new Map(catalog.map(f => [f.key, f]));
  const order = base.order.filter(k => byKey.has(k));
  const placed = new Set(order);
  catalog.forEach((f, i) => {
    if (placed.has(f.key)) return;
    let at = 0;
    for (let j = i - 1; j >= 0; j -= 1) {
      const idx = order.indexOf(catalog[j].key);
      if (idx >= 0) { at = idx + 1; break; }
    }
    order.splice(at, 0, f.key);
    placed.add(f.key);
  });
  const hidden = new Set(base.hidden || []);
  const shown = new Set(base.shown || []);
  return order.map(k => {
    const f = byKey.get(k);
    const isHidden = hidden.has(k) ? true : shown.has(k) ? false : Boolean(f.defaultHidden);
    return { ...f, visible: f.locked ? true : !isHidden };
  });
}

// Layout from a resolved list, keeping saved positions of keys outside the current catalog.
export function layoutFromResolved(resolved, prev) {
  const keys = resolved.map(f => f.key);
  const inList = new Set(keys);
  // A key missing from the current catalog stays right after the key it followed before.
  const order = [...keys];
  let after = null;
  (prev?.order || []).forEach(k => {
    if (!inList.has(k)) order.splice(after ? order.indexOf(after) + 1 : 0, 0, k);
    after = k;
  });
  // A field becomes an explicit choice once it differs from its default (or already was one).
  const prevHidden = new Set(prev?.hidden || []);
  const prevShown = new Set(prev?.shown || []);
  const hidden = [], shown = [];
  resolved.forEach(f => {
    if (f.locked) return;
    const explicit = prevHidden.has(f.key) || prevShown.has(f.key) || f.visible === Boolean(f.defaultHidden);
    if (explicit) (f.visible ? shown : hidden).push(f.key);
  });
  return {
    order,
    hidden: [...hidden, ...[...prevHidden].filter(k => !inList.has(k))],
    shown: [...shown, ...[...prevShown].filter(k => !inList.has(k))],
  };
}

export const moveField = (resolved, from, to) => {
  if (to < 0 || to >= resolved.length || from === to) return resolved;
  const next = [...resolved];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
};

// Apply another screen's arrangement: fields both screens have (`map`: thisKey → otherKey) take
// the other screen's relative order and visibility, in the slots they already occupy here;
// fields only this screen has stay where they are.
export function syncFromOther(resolved, otherResolved, map) {
  const otherIndex = new Map(otherResolved.map((f, i) => [f.key, i]));
  const otherVisible = new Map(otherResolved.map(f => [f.key, f.visible]));
  const shared = resolved.filter(f => otherIndex.has(map[f.key]));
  const sorted = [...shared].sort((a, b) => otherIndex.get(map[a.key]) - otherIndex.get(map[b.key]));
  let n = 0;
  return resolved.map(f => {
    if (!otherIndex.has(map[f.key])) return f;
    const g = sorted[n++];
    return { ...g, visible: g.locked ? true : otherVisible.get(map[g.key]) };
  });
}

export const isShown = (resolved, key) => resolved.some(f => f.key === key && f.visible);

export const invertMap = (map) => Object.fromEntries(Object.entries(map).map(([a, b]) => [b, a]));

// Add New Product field → Add Multiple Items column, for "use the same order" between screens.
export const DIALOG_TO_GRID = {
  name: 'name', code: 'sku', modelNo: 'model_number', hsnCode: 'hsn_code',
  category: 'category', subCategory: 'sub_category', group: 'group', brand: 'brand',
  color: 'attr:color', size: 'attr:size', material: 'attr:material',
  refractive: 'attr:refractive_index', lensDesign: 'attr:lens_design', coating: 'attr:coating',
};
export const GRID_TO_DIALOG = invertMap(DIALOG_TO_GRID);

// Add Multiple Items grid columns, default order. Attribute columns (attr:color, attr:size, …)
// are added per product right after `GRID_ATTRS_AFTER`. `qty` is Purchase Qty / Opening Qty.
export const GRID_BASE_CATALOG = [
  { key: 'name', label: 'Product Name' },
  { key: 'long_name', label: 'Long Name', defaultHidden: true },
  { key: 'category', label: 'Category' },
  { key: 'sub_category', label: 'Subcategory' },
  { key: 'group', label: 'Group' },
  { key: 'brand', label: 'Brand' },
  { key: 'model_number', label: 'Model No.' },
  { key: 'qty', label: 'Qty', locked: true },
  { key: 'cost_price', label: 'Cost Price' },
  { key: 'mrp', label: 'MRP' },
  { key: 'sales_price', label: 'Sales Price' },
  { key: 'tax_percent', label: 'Tax %' },
  { key: 'hsn_code', label: 'HSN', defaultHidden: true },
  { key: 'sku', label: 'SKU / Product Code' },
  { key: 'barcode', label: 'Barcode' },
  { key: 'stock', label: 'Stock' },
];
export const GRID_ATTRS_AFTER = 'model_number';

// Add New Product fields per mode, default order. `section` is the card a field sits in while
// the order keeps sections together (details / class / attrs); Pricing, Barcode and Stock are
// not part of the layout.
export const DIALOG_CATALOG = {
  FRAME: [
    { key: 'name', label: 'Product Name', section: 'details' },
    { key: 'code', label: 'Product Code / SKU', section: 'details' },
    { key: 'modelNo', label: 'Model Number', section: 'details' },
    { key: 'hsnCode', label: 'HSN / SAC Code', section: 'details' },
    { key: 'category', label: 'Category', section: 'class' },
    { key: 'subCategory', label: 'Sub-Category', section: 'class' },
    { key: 'group', label: 'Group', section: 'class' },
    { key: 'brand', label: 'Brand / Manufacturer', section: 'class' },
    { key: 'frameShape', label: 'Frame Shape', section: 'attrs' },
    { key: 'material', label: 'Material', section: 'attrs' },
    { key: 'color', label: 'Color', section: 'attrs' },
    { key: 'size', label: 'Size', section: 'attrs' },
  ],
  LENS: [
    { key: 'name', label: 'Lens Product Name & Specification', section: 'details' },
    { key: 'code', label: 'Product Code / SKU', section: 'details' },
    { key: 'modelNo', label: 'Model Number', section: 'details', defaultHidden: true },
    { key: 'hsnCode', label: 'HSN / SAC Code', section: 'details' },
    { key: 'category', label: 'Lens Category', section: 'class' },
    { key: 'subCategory', label: 'Lens Type', section: 'class' },
    { key: 'group', label: 'Lens Group', section: 'class' },
    { key: 'brand', label: 'Lens Brand', section: 'class' },
    { key: 'lensDesign', label: 'Lens Design Type', section: 'attrs' },
    { key: 'refractive', label: 'Refractive Index', section: 'attrs' },
    { key: 'coating', label: 'Coating Technology', section: 'attrs' },
    { key: 'material', label: 'Lens Material', section: 'attrs' },
    { key: 'powerRange', label: 'Power Range', section: 'attrs' },
  ],
};

// A screen's saved arrangement without its live catalog (for copying it to the other screen).
export function savedResolved(screen, fallbackCatalog) {
  const l = readLayout(screen);
  if (!l) return resolveLayout(null, fallbackCatalog);
  const labels = new Map(fallbackCatalog.map(f => [f.key, f]));
  const inOrder = new Set(l.order);
  return resolveLayout(l, [
    ...l.order.map(k => labels.get(k) || { key: k, label: k }),
    ...fallbackCatalog.filter(f => !inOrder.has(f.key)),
  ]);
}

export const ATTR_PREFIX = 'attr:';
// Attribute columns always offered in the grid's Customize Fields list, even when the product
// doesn't vary on them (hidden by default then; tick to show and fill per row).
export const GRID_OPTIONAL_ATTRS = [
  { key: 'attr:color', label: 'Colour' }, { key: 'attr:size', label: 'Size' },
  { key: 'attr:material', label: 'Material' }, { key: 'attr:shape', label: 'Shape' },
  { key: 'attr:gender', label: 'Gender' },
];
// Grid catalog: the product's attribute columns ([{ key: 'attr:color', label: 'Colour' }, …],
// shown by default) followed by the optional ones it doesn't use (hidden by default).
export function gridCatalog(attrCols = []) {
  const i = GRID_BASE_CATALOG.findIndex(f => f.key === GRID_ATTRS_AFTER) + 1;
  const have = new Set(attrCols.map(f => f.key));
  const optional = GRID_OPTIONAL_ATTRS.filter(f => !have.has(f.key)).map(f => ({ ...f, defaultHidden: true }));
  return [...GRID_BASE_CATALOG.slice(0, i), ...attrCols, ...optional, ...GRID_BASE_CATALOG.slice(i)];
}
// Default grid shape used when copying to / from Add New Product.
export const GRID_SYNC_CATALOG = gridCatalog([
  { key: 'attr:color', label: 'Colour' }, { key: 'attr:size', label: 'Size' },
]);

// Add Multiple Items → Product information fields, default order (Purchase Details are fixed).
export const VARIANT_HEADER_CATALOG = [
  { key: 'name', label: 'Product Name (optional)' },
  { key: 'find', label: 'Find existing product' },
  { key: 'base_sku', label: 'Base SKU' },
  { key: 'category', label: 'Category' },
  { key: 'sub_category', label: 'Subcategory' },
  { key: 'group', label: 'Group' },
  { key: 'brand', label: 'Brand' },
  { key: 'model_number', label: 'Model Number' },
  { key: 'unit', label: 'Unit' },
  { key: 'hsn_code', label: 'HSN / Tax Code' },
  { key: 'tax_percent', label: 'Tax %' },
  { key: 'color', label: 'Color' },
  { key: 'description', label: 'Product Description' },
  { key: 'long_description', label: 'Long Description' },
  { key: 'is_active', label: 'Active switch' },
];

export const SCREEN_KEYS = {
  variantHeader: 'variantHeader',
  dialog: (mode) => `productMaster.${mode === 'LENS' ? 'LENS' : 'FRAME'}`,
  grid: 'variantGrid',
};

// React state for one screen's layout. `catalog` may change (dynamic attribute columns);
// `fields` is always the resolved list for the current catalog.
export function useFieldLayout(screen, catalog, { initial } = {}) {
  const [layout, setLayoutState] = useState(() => readLayout(screen) || (initial ? initial() : null));
  useEffect(() => { setLayoutState(readLayout(screen) || (initial ? initial() : null)); }, [screen]); // eslint-disable-line react-hooks/exhaustive-deps

  const fields = useMemo(() => resolveLayout(layout, catalog), [layout, catalog]);

  const setFields = useCallback((resolved) => {
    setLayoutState(prev => {
      const next = layoutFromResolved(resolved, prev);
      writeLayout(screen, next);
      return next;
    });
  }, [screen]);

  const reset = useCallback(() => { writeLayout(screen, null); setLayoutState(null); }, [screen]);

  return { fields, setFields, reset, layout, setLayout: (l) => { writeLayout(screen, l); setLayoutState(l); } };
}
