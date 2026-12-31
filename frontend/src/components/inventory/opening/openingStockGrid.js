// Opening Stock grid: the columns it can show, the user's column layout (order / visible / required /
// default value), row helpers for bulk entry, and the Excel import session that keeps the file's
// own columns. Pure functions only — the server (apps/inventory/opening_stock.py) re-checks
// everything; this gives the grid instant feedback. Tests: src/utils/__tests__/openingStockGrid.test.js.
import { resolveLayout, layoutFromResolved, moveField } from '../fieldLayout.js';

export const EXTRA_PREFIX = 'extra:';
export const MAX_ROWS = 5000;

// Same keys as the server's FIELD_SPECS. Default order and visibility follow the shop's usual sheet:
// Product Name | Stock Quantity | Sale Price | Model Number | Color | Barcode 1 | Barcode 2.
// Every column can be hidden; whether a row can be posted is checked separately (clientErrors, server).
export const OS_FIELDS = [
  { key: 'name', label: 'Product Name', width: 220 },
  { key: 'quantity', label: 'Stock Quantity', width: 120, numeric: true, align: 'right' },
  { key: 'sale_price', label: 'Sale Price', width: 110, numeric: true, money: true, align: 'right' },
  { key: 'model_no', label: 'Model Number', width: 130 },
  { key: 'color', label: 'Color', width: 110 },
  { key: 'barcode', label: 'Barcode 1', width: 140, code: true },
  { key: 'secondary_barcode', label: 'Barcode 2', width: 140, code: true },
  { key: 'cost_price', label: 'Purchase Price', width: 115, numeric: true, money: true, align: 'right', defaultHidden: true, cost: true },
  { key: 'mrp', label: 'MRP', width: 100, numeric: true, money: true, align: 'right', defaultHidden: true },
  { key: 'category', label: 'Product Category', width: 140, defaultHidden: true, list: 'categories' },
  { key: 'brand', label: 'Brand', width: 130, defaultHidden: true, list: 'brands' },
  { key: 'product_type', label: 'Product Type', width: 130, defaultHidden: true },
  { key: 'sku', label: 'SKU', width: 130, defaultHidden: true, code: true },
  { key: 'size', label: 'Size', width: 80, defaultHidden: true },
  { key: 'material', label: 'Material', width: 110, defaultHidden: true },
  { key: 'batch_no', label: 'Batch Number', width: 110, defaultHidden: true },
  { key: 'rack', label: 'Rack / Shelf', width: 110, defaultHidden: true },
  { key: 'supplier', label: 'Supplier', width: 140, defaultHidden: true },
  { key: 'remarks', label: 'Remarks', width: 180, defaultHidden: true },
];
export const FIELD_KEYS = OS_FIELDS.map((f) => f.key);
export const FIELD_BY_KEY = Object.fromEntries(OS_FIELDS.map((f) => [f.key, f]));
// No default value for these: a hidden default would name products or add stock nobody typed.
export const NO_DEFAULT_KEYS = ['name', 'quantity'];
// What can identify a product on its own, without a Product Name.
const IDENTIFIER_KEYS = ['barcode', 'secondary_barcode', 'sku'];
// This column's heading in sheets exported before it was renamed: shown under the new name.
const OLD_QUANTITY_HEADING = /^\s*purchase\s*(quantity|qty)\.?\s*$/i;
export const isExtraKey = (key) => typeof key === 'string' && key.startsWith(EXTRA_PREFIX);
export const extraKey = (header) => `${EXTRA_PREFIX}${header}`;
export const fieldLabel = (key) => FIELD_BY_KEY[key]?.label || (isExtraKey(key) ? key.slice(EXTRA_PREFIX.length) : key);

// ------------------------------------------------------------------------------------- catalog
// The columns the grid can show right now: the system fields plus any extra (sheet) columns.
// `labels` overrides a field's heading (an Excel session shows the file's own heading).
export function buildCatalog({ extraHeaders = [], labels = {}, order = null, canViewCost = true } = {}) {
  const fields = OS_FIELDS.filter((f) => canViewCost || !f.cost).map((f) => ({
    ...f, label: labels[f.key] || f.label, fieldLabel: f.label,
  }));
  const extras = extraHeaders.map((h) => ({
    key: extraKey(h), label: labels[extraKey(h)] || h, fieldLabel: 'Extra information', width: 140, extra: true,
  }));
  const all = [...fields, ...extras];
  if (!order) return all;
  const byKey = new Map(all.map((f) => [f.key, f]));
  const placed = order.filter((k) => byKey.has(k)).map((k) => byKey.get(k));
  const seen = new Set(placed.map((f) => f.key));
  return [...placed, ...all.filter((f) => !seen.has(f.key))];
}

// --------------------------------------------------------------------------------- layout prefs
// prefs = { layout: {order, hidden, shown}, required: [key…], defaults: {key: value} }.
export const emptyPrefs = () => ({ layout: null, required: [], defaults: {} });

export function cleanPrefs(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const layout = p.layout && Array.isArray(p.layout.order) ? {
    order: p.layout.order.filter((k) => typeof k === 'string'),
    hidden: (p.layout.hidden || []).filter((k) => typeof k === 'string'),
    shown: (p.layout.shown || []).filter((k) => typeof k === 'string'),
  } : null;
  const required = Array.from(new Set((p.required || []).filter((k) => typeof k === 'string')));
  const defaults = {};
  Object.entries(p.defaults || {}).forEach(([k, v]) => {
    if (typeof k === 'string' && v !== undefined && v !== null && String(v).trim() !== '' && !NO_DEFAULT_KEYS.includes(k)) {
      defaults[k] = String(v);
    }
  });
  return { layout, required, defaults };
}

// The catalog in the user's order with { visible, required, defaultValue } on each column.
export function resolveColumns(catalog, prefs) {
  const p = cleanPrefs(prefs);
  const required = new Set(p.required);
  return resolveLayout(p.layout, catalog).map((f) => ({
    ...f, required: required.has(f.key), defaultValue: p.defaults[f.key] || '',
  }));
}

// Back from the panel's resolved list to prefs (order + visibility via fieldLayout's rules).
export function prefsFromColumns(columns, prev) {
  const p = cleanPrefs(prev);
  return cleanPrefs({
    layout: layoutFromResolved(columns, p.layout),
    required: columns.filter((c) => c.required).map((c) => c.key),
    defaults: Object.fromEntries(columns.filter((c) => c.defaultValue).map((c) => [c.key, c.defaultValue])),
  });
}

export const setColumnVisible = (columns, key, visible) =>
  columns.map((c) => (c.key === key ? { ...c, visible } : c));
export const setColumnRequired = (columns, key, required) =>
  columns.map((c) => (c.key === key ? { ...c, required } : c));
export const setColumnDefault = (columns, key, value) =>
  columns.map((c) => (c.key === key ? { ...c, defaultValue: value } : c));
export const reorderColumns = (columns, from, to) => moveField(columns, from, to);

// ------------------------------------------------------------------------------------- rows
let seq = 0;
export const newRid = () => `os${Date.now().toString(36)}${(seq++).toString(36)}`;

// Keys that are row bookkeeping, not entered data.
const META_KEYS = new Set(['_rid', '_cells', 'line_id', 'product_id', 'created_product', 'on_hand', 'product_sku',
  'history', 'row_number']);
export const dataKeys = (row) => Object.keys(row || {}).filter((k) => !META_KEYS.has(k) && (FIELD_BY_KEY[k] || isExtraKey(k)));

export const blankRow = (defaults = {}) => ({ _rid: newRid(), ...defaults });

// Blank = nothing typed (a default value alone does not count as data).
export const isBlankRow = (row, defaults = {}) => !row.line_id && dataKeys(row).every((k) => {
  const v = String(row[k] ?? '').trim();
  return !v || (defaults[k] !== undefined && v === String(defaults[k]).trim());
});

export const hasData = (row, defaults = {}) => !isBlankRow(row, defaults);

export function addRows(rows, count, defaults = {}) {
  const n = Math.max(0, Math.min(Number.parseInt(count, 10) || 0, MAX_ROWS - rows.length));
  return n ? [...rows, ...Array.from({ length: n }, () => blankRow(defaults))] : rows;
}

// A copy below the original: same values, but never the saved line, product or codes (a second
// row with the same barcode would be refused anyway).
export function duplicateRow(rows, rid) {
  const i = rows.findIndex((r) => r._rid === rid);
  if (i < 0 || rows.length >= MAX_ROWS) return rows;
  const src = rows[i];
  const copy = { _rid: newRid() };
  dataKeys(src).forEach((k) => { copy[k] = src[k]; });
  delete copy.barcode;
  delete copy.secondary_barcode;
  delete copy.sku;
  return [...rows.slice(0, i + 1), copy, ...rows.slice(i + 1)];
}

export const removeRows = (rows, rids) => {
  const gone = new Set(rids);
  return rows.filter((r) => !gone.has(r._rid));
};

export const setCell = (rows, rid, key, value) => rows.map((r) => {
  if (r._rid !== rid) return r;
  const next = { ...r, [key]: value };
  if (r._cells && r._colIndex && r._colIndex[key] !== undefined) {
    next._cells = [...r._cells];
    next._cells[r._colIndex[key]] = value;
  }
  return next;
});

// A pasted block (rows of tab-separated cells) written from (rowIndex, column) to the right and
// downwards over the given input columns, adding rows when it runs past the end.
export function parseClipboard(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines.map((l) => l.split('\t'));
}
export function pasteBlock(rows, rowIndex, colKeys, matrix, defaults = {}) {
  let out = [...rows];
  const need = rowIndex + matrix.length - out.length;
  if (need > 0) out = addRows(out, need, defaults);
  matrix.forEach((cells, i) => {
    const r = out[rowIndex + i];
    if (!r) return;
    const next = { ...r };
    cells.forEach((v, j) => { if (colKeys[j]) next[colKeys[j]] = v.trim(); });
    out[rowIndex + i] = next;
  });
  return out;
}

// Fill a column's default into rows where it is blank (new rows get defaults when created).
export function applyDefaults(rows, defaults) {
  const keys = Object.keys(defaults || {});
  if (!keys.length) return rows;
  return rows.map((r) => {
    let changed = false;
    const next = { ...r };
    keys.forEach((k) => { if (!String(next[k] ?? '').trim()) { next[k] = defaults[k]; changed = true; } });
    return changed ? next : r;
  });
}

// ---------------------------------------------------------------------------------- validation
// The columns the user marked Required, while they are shown: hiding a column lifts its rule.
export const requiredColumns = (columns) => columns.filter((c) => c.required && c.visible);

// Instant checks before the server's, on rows with data: the user's required columns, something to
// identify the product by, and a whole quantity. A blank quantity on a new row is 0 (no stock is
// added); on a saved row it must be typed, because 0 there takes the item's stock back out.
export function clientErrors(rows, columns, defaults = {}) {
  const required = requiredColumns(columns);
  const out = {};
  rows.forEach((r) => {
    if (isBlankRow(r, defaults)) return;
    const errs = {};
    required.forEach((c) => {
      if (c.key === 'name' && r.line_id) return; // a saved row keeps its product
      if (!String(r[c.key] ?? '').trim()) errs[c.key] = `${c.fieldLabel || c.label} is required.`;
    });
    if (!r.line_id && !errs.name && !['name', ...IDENTIFIER_KEYS].some((k) => String(r[k] ?? '').trim())) {
      errs.name = 'A Product Name, Barcode or SKU is required to identify the product.';
    }
    const q = String(r.quantity ?? '').replace(/,/g, '').trim();
    if (q && !/^\d+$/.test(q)) errs.quantity = 'Enter a whole number.';
    else if (!q && r.line_id) errs.quantity = 'Stock Quantity is blank. Enter 0 to take this item’s opening stock back out.';
    if (Object.keys(errs).length) out[r._rid] = errs;
  });
  return out;
}

// Rows to send: every data column (hidden ones too — hiding never drops data), plus line_id and
// the row's position for messages.
export function payloadRows(rows, defaults = {}, { canViewCost = true } = {}) {
  const out = [];
  rows.forEach((r, i) => {
    if (isBlankRow(r, defaults)) return;
    const p = { row_number: i + 1 };
    dataKeys(r).forEach((k) => {
      if (!canViewCost && k === 'cost_price') return;
      p[k] = r[k] == null ? '' : String(r[k]);
    });
    if (r.line_id) p.line_id = r.line_id;
    out.push(p);
  });
  return out;
}

const num = (v) => {
  const n = Number(String(v ?? '').replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : 0;
};
export function gridTotals(rows, defaults = {}) {
  let products = 0, qty = 0, value = 0, noQuantity = 0;
  rows.forEach((r) => {
    if (isBlankRow(r, defaults)) return;
    products += 1;
    qty += num(r.quantity);
    if (!num(r.quantity)) noQuantity += 1;
    value += num(r.quantity) * num(r.cost_price);
  });
  return { rows: rows.length, products, qty, noQuantity, value: Math.round(value * 100) / 100 };
}

// ------------------------------------------------------------------------------- Excel session
// One entry per file column, in file order: { index, header, mode: 'field'|'extra'|'ignore',
// field, filled }. Every column starts kept — mapped to a field when its heading matched one,
// otherwise as extra information — so nothing in the file is dropped unless the user says so.
export function initialMapping(sheet) {
  const byIndex = {};
  Object.entries(sheet.suggested_mapping || {}).forEach(([field, i]) => { byIndex[i] = field; });
  return sheet.headers.map((header, index) => ({
    index, header, field: byIndex[index] || '', mode: byIndex[index] ? 'field' : 'extra',
    filled: (sheet.filled_counts || [])[index] ?? sheet.rows.filter((r) => String(r.cells[index] ?? '').trim()).length,
  }));
}

// Picking a field for one column frees it on any other column (one column per field).
export function setMapping(mapping, index, patch) {
  return mapping.map((m) => {
    if (m.index === index) {
      const next = { ...m, ...patch };
      if (patch.field) next.mode = 'field';
      if (patch.mode && patch.mode !== 'field') next.field = '';
      return next;
    }
    if (patch.field && m.field === patch.field) return { ...m, field: '', mode: 'extra' };
    return m;
  });
}

export const columnKey = (m) => (m.mode === 'field' && m.field ? m.field : m.mode === 'extra' ? extraKey(m.header) : null);

export function mappingProblems(mapping) {
  const fields = new Set(mapping.filter((m) => m.mode === 'field' && m.field).map((m) => m.field));
  return {
    noIdentifier: !['name', ...IDENTIFIER_KEYS].some((f) => fields.has(f)),
    noQuantity: !fields.has('quantity'),
    ignoredWithData: mapping.filter((m) => m.mode === 'ignore' && m.filled > 0),
    unassigned: mapping.filter((m) => m.mode === 'field' && !m.field),
  };
}

// Grid rows from the sheet: each kept column's cell under its key. `_cells` keeps the original
// cells (edits are written back into them) so the mapping can be changed later without losing data.
export function rowsFromSheet(sheet, mapping) {
  return sheet.rows.map((r) => remapRow({ _rid: newRid(), row_number: r.row_number, _cells: [...r.cells] }, mapping));
}

export function remapRow(row, mapping) {
  const next = { _rid: row._rid, row_number: row.row_number, _cells: row._cells, _colIndex: {} };
  if (row.line_id) next.line_id = row.line_id;
  mapping.forEach((m) => {
    const key = columnKey(m);
    if (!key) return;
    next[key] = String(row._cells?.[m.index] ?? '');
    next._colIndex[key] = m.index;
  });
  return next;
}
export const remapRows = (rows, mapping) => rows.map((r) => (r._cells ? remapRow(r, mapping) : r));

// What the entry stores about the file's columns (shown again when it is reopened).
export const sourceColumns = (mapping) => mapping.map((m) => ({
  index: m.index, header: m.header, mode: m.mode, field: m.mode === 'field' ? m.field : '',
}));

// The grid's catalog for an Excel session: the file's kept columns in file order, headed by the
// file's own heading; system fields the file doesn't have follow, hidden (tick one to add it).
// Product Name / Stock Quantity start visible so the rows can be completed, unless the user's own
// layout hides them (`userHidden`).
export function importCatalog(mapping, { canViewCost = true, userHidden = [] } = {}) {
  const labels = {};
  const order = [];
  const extraHeaders = [];
  mapping.forEach((m) => {
    const key = columnKey(m);
    if (!key) return;
    labels[key] = key === 'quantity' && OLD_QUANTITY_HEADING.test(m.header) ? FIELD_BY_KEY.quantity.label : m.header;
    order.push(key);
    if (m.mode === 'extra') extraHeaders.push(m.header);
  });
  const catalog = buildCatalog({ extraHeaders, labels, order, canViewCost });
  const start = new Set([...order, ...['name', 'quantity'].filter((k) => !userHidden.includes(k))]);
  return {
    catalog,
    layout: {
      order: catalog.map((c) => c.key),
      hidden: catalog.filter((c) => !start.has(c.key)).map((c) => c.key),
      shown: catalog.filter((c) => start.has(c.key)).map((c) => c.key),
    },
  };
}

// Extra headings present in saved rows (an entry reopened for editing).
export const extraHeadersOf = (rows) => {
  const seen = new Set();
  rows.forEach((r) => Object.keys(r).forEach((k) => { if (isExtraKey(k)) seen.add(k.slice(EXTRA_PREFIX.length)); }));
  return [...seen];
};

// The server's per-row results keyed by grid row id, for the rows that were sent.
export function resultsByRid(rows, results, defaults = {}) {
  const sent = rows.filter((r) => !isBlankRow(r, defaults));
  const out = {};
  (results || []).forEach((res) => { const r = sent[res.index]; if (r) out[r._rid] = res; });
  return out;
}
