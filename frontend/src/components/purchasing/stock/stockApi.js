// Inventory → Stock Overview API (backend: apps/inventory/stock_overview.py).
// Every value shown on the screen comes from these calls — nothing is cached locally, so the
// table always reflects the database (and the stock ledger behind it).
import axios from 'axios';
import { formatCurrency } from '../../../utils/localeFormat.js';

const BASE = '/api/inventory/stock-overview/';

// Filter state → query params the backend understands (blank values are dropped).
export const filterParams = (filters = {}) => {
  const out = {};
  Object.entries(filters).forEach(([k, v]) => {
    if (v !== undefined && v !== null && String(v).trim() !== '') out[k] = String(v).trim();
  });
  return out;
};

export const fetchStockPage = (params, signal) =>
  axios.get(BASE, { params, signal }).then((r) => r.data);

export const fetchStockSummary = (params, signal) =>
  axios.get(`${BASE}summary/`, { params, signal }).then((r) => r.data);

export const fetchStockFacets = () => axios.get(`${BASE}facets/`).then((r) => r.data);

export const lookupCode = (code) =>
  axios.get(`${BASE}lookup/`, { params: { code } }).then((r) => r.data);

// changes: { field: newValue }, original: { field: value as loaded } (optimistic lock).
export const updateStockFields = (id, changes, original) =>
  axios.patch(`${BASE}${id}/`, { changes, original }).then((r) => r.data);

export const adjustStock = (id, body) =>
  axios.post(`${BASE}${id}/adjust/`, body).then((r) => r.data);

export const fetchStockHistory = (id, params, signal) =>
  axios.get(`${BASE}${id}/history/`, { params, signal }).then((r) => r.data);

// Downloads the filtered list through axios so the auth header goes along.
export async function downloadStockExport(params, format) {
  const res = await axios.get(`${BASE}export/`, {
    params: { ...params, export_format: format }, responseType: 'blob',
  });
  const disposition = res.headers?.['content-disposition'] || '';
  const name = /filename="([^"]+)"/.exec(disposition)?.[1] || `stock-overview.${format}`;
  const url = URL.createObjectURL(res.data);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// A blob error body (export) is JSON text; turn it back into an object so apiErrorMessage reads it.
export async function normalizeBlobError(err) {
  const data = err?.response?.data;
  if (data instanceof Blob) {
    try { err.response.data = JSON.parse(await data.text()); } catch { /* leave as is */ }
  }
  return err;
}

export const newClientToken = () =>
  (globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`);

export const STATUS_META = {
  in: { label: 'In Stock', color: '#15803d', bg: '#dcfce7', border: '#86efac' },
  low: { label: 'Low Stock', color: '#b45309', bg: '#fef3c7', border: '#fcd34d' },
  out: { label: 'Out of Stock', color: '#b91c1c', bg: '#fee2e2', border: '#fca5a5' },
};

export const formatMoney = (v) => (v === null || v === undefined || v === '' ? '—' : formatCurrency(v));
export const formatQty = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('en-IN'));
export const formatDate = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso.length <= 10 ? `${iso}T00:00:00` : iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};
export const formatDateTime = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—'
    : d.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

// Excel imports kept apart from the grid: each finished batch's new products, and the file
// quantities of existing products that still need an Apply / Keep decision.
export const fetchImportBatches = () =>
  axios.get(`${BASE}import-batches/`).then((r) => r.data);

export const fetchImportReview = (params, signal) =>
  axios.get(`${BASE}import-review/`, { params, signal }).then((r) => r.data);

// body: { batch, row_ids | all: true, decision: 'apply' | 'keep' }
export const decideImportRows = (body) =>
  axios.post(`${BASE}import-review/`, body).then((r) => r.data);

// Inventory → Opening Stock (backend: apps/inventory/opening_stock.py). A row is
// { name, barcode, category, brand, quantity, cost_price, mrp, row_number? }.
const OPENING = '/api/inventory/opening-stock/';

export const fetchOpeningBatches = () => axios.get(OPENING).then((r) => r.data);

// The sheet as it is: { file_name, sheets: [{ name, header_row, headers, rows: [{ row_number, cells }],
// suggested_mapping: { field: column index }, truncated }] }. Nothing is saved.
export const parseOpeningFile = (file) => {
  const form = new FormData();
  form.append('file', file);
  return axios.post(`${OPENING}parse/`, form).then((r) => r.data);
};

// → { results: [{ index, row_number, status: ok|warning|duplicate|error, duplicate, errors, warnings,
//      match: { kind: new|existing, product_id, sku, name, stock }, generated_barcode }], summary }
// opts: { auto_barcode, required: [field…], batch_id (an edit: rows may keep that entry's products) }
export const validateOpeningRows = (rows, opts = {}) =>
  axios.post(`${OPENING}validate/`, { rows, ...opts }).then((r) => r.data);

// method: 'manual' | 'import'. body: { rows, auto_barcode, client_token, file_name?, header?, column_layout?,
// source_columns?, required?, draft_id? } → { batch, replayed }
export const saveOpeningStock = (method, body) =>
  axios.post(`${OPENING}${method}/`, body).then((r) => r.data);

// Entries: GET list (?status=DRAFT|POSTED), one entry (header + rows), edit (PUT, stock moves by the
// difference), drafts (nothing posted), discard a draft, xlsx export of the grid as shown.
export const fetchOpeningMeta = () => axios.get(`${OPENING}meta/`).then((r) => r.data);
export const fetchOpeningEntry = (id) => axios.get(`${OPENING}${id}/`).then((r) => r.data);
export const updateOpeningEntry = (id, body) => axios.put(`${OPENING}${id}/`, body).then((r) => r.data);
export const saveOpeningDraft = (body) => axios.post(`${OPENING}draft/`, body).then((r) => r.data);
export const discardOpeningDraft = (id) => axios.delete(`${OPENING}${id}/`);
const saveBlob = (blob, name) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
};
export const exportOpeningGrid = async ({ columns, rows, file_name }) => {
  const res = await axios.post(`${OPENING}export/`, { columns, rows, file_name }, { responseType: 'blob' });
  saveBlob(res.data, `${file_name || 'opening-stock'}.xlsx`);
};
export const downloadOpeningTemplate = async () => {
  const res = await axios.get(`${OPENING}template/`, { responseType: 'blob' });
  saveBlob(res.data, 'opening-stock-template.xlsx');
};

export const STOCK_SOURCES = [
  { value: '', label: 'All Stock', countKey: 'ALL' },
  { value: 'OPENING_STOCK', label: 'Opening Stock', countKey: 'OPENING_STOCK' },
  { value: 'EXCEL_IMPORT', label: 'Excel Imported', countKey: 'EXCEL_IMPORT' },
  { value: 'PURCHASE', label: 'Purchase / Regular', countKey: 'PURCHASE' },
  // Products with live Sales Return (stock back in) or Purchase Return (stock sent out) lines —
  // shown in red so returned goods stand out (apps/inventory/returns.py).
  { value: 'RETURN', label: 'Return Stock', countKey: 'RETURN', danger: true },
];
