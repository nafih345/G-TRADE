// Brand → HSN pattern rules shared by <BrandHSNSelector /> and <BrandHSNModal />.
// Pure (no React, no axios) so `npm run test:brand-hsn` can run it under node.
//
// A mapping row (GET /api/masters/brands/<id>/hsn-mappings/) is
// { id, brand, brand_name, hsn, hsn_code, description, tax_percentage, pattern_label, is_default }.

export const HSN_MIN_DIGITS = 4;
export const HSN_MAX_DIGITS = 12;

/** '9004.10.00' / '9004 10 00' → '90041000' (same rule as the server). */
export const normalizeHsnCode = (raw) => String(raw ?? '').replace(/[\s.-]/g, '');

/** Error text for a code the server would refuse, or '' when it is fine. */
export function hsnCodeError(raw) {
  const code = normalizeHsnCode(raw);
  if (!code) return 'Enter the HSN / HS code';
  if (!/^\d+$/.test(code)) return 'Digits only';
  if (code.length < HSN_MIN_DIGITS || code.length > HSN_MAX_DIGITS) return `${HSN_MIN_DIGITS}–${HSN_MAX_DIGITS} digits`;
  return '';
}

/** '5', '5%', 5 → 5; blank / not a 0–100 number → null. */
export function parseTaxPercent(raw) {
  const s = String(raw ?? '').replace('%', '').trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

const sameCode = (a, b) => normalizeHsnCode(a) !== '' && normalizeHsnCode(a) === normalizeHsnCode(b);

/**
 * What picking a brand should do with the HSN field, given the brand's mappings and the code
 * already in the field:
 *  - none   — the brand has no mappings: leave the field alone.
 *  - keep   — the field already holds one of the brand's codes: leave it (and its rate) alone.
 *  - fill   — exactly one mapping, or a default one: fill `mapping` in.
 *  - choose — several and no default: let the user pick.
 */
export function pickAutoFill(mappings, currentCode = '') {
  const list = Array.isArray(mappings) ? mappings : [];
  if (!list.length) return { action: 'none' };
  const current = list.find((m) => sameCode(m.hsn_code, currentCode));
  if (current) return { action: 'keep', mapping: current };
  const def = list.find((m) => m.is_default);
  if (def) return { action: 'fill', mapping: def };
  if (list.length === 1) return { action: 'fill', mapping: list[0] };
  return { action: 'choose' };
}

/** The mapping whose code is in the field (for the pattern hint next to it), or null. */
export const mappingForCode = (mappings, code) =>
  (Array.isArray(mappings) ? mappings : []).find((m) => sameCode(m.hsn_code, code)) || null;

/** Rows whose code, label or description contain `term` (dots / spaces in codes ignored). */
export function filterHsnRows(rows, term) {
  const t = String(term ?? '').trim().toLowerCase();
  if (!t) return rows;
  const codeTerm = normalizeHsnCode(t);
  return rows.filter((r) =>
    (codeTerm && String(r.hsn_code || '').includes(codeTerm))
    || String(r.pattern_label || '').toLowerCase().includes(t)
    || String(r.description || '').toLowerCase().includes(t));
}

/** Highlight index after ↑/↓, wrapping round; -1 when the list is empty. */
export function moveHighlight(index, delta, length) {
  if (!length) return -1;
  if (index < 0) return delta > 0 ? 0 : length - 1;
  return (index + delta + length) % length;
}

/** Rate as the Product Master GST select stores it: 5 → '5%'. */
export const taxPercentText = (rate) => `${Number(rate)}%`;

// ── Bulk import (paste grid / file) ──────────────────────────────────────────────────────────
// Same header spellings as the server (apps/masters/hsn_mapping.IMPORT_HEADERS).

export const IMPORT_COLUMNS = ['hsn_code', 'brand_name', 'pattern_label', 'tax_percentage', 'description'];
export const IMPORT_COLUMN_LABELS = {
  hsn_code: 'HSN / HS Code', brand_name: 'Brand', pattern_label: 'Pattern / Category Label',
  tax_percentage: 'Tax %', description: 'Description',
};
const HEADER_ALIASES = {
  hsn_code: ['hsncode', 'hsn', 'hscode', 'hsnhscode', 'code', 'sac', 'saccode'],
  brand_name: ['brandname', 'brand'],
  pattern_label: ['patternlabel', 'pattern', 'label', 'category', 'categorylabel', 'patterncategorylabel'],
  description: ['description', 'desc', 'details'],
  tax_percentage: ['taxpercentage', 'tax', 'taxrate', 'rate', 'gst', 'vat', 'gstrate', 'vatrate', 'taxpercent'],
};
const headerKey = (s) => String(s ?? '').toLowerCase().replace(/[\s_/%().-]/g, '');

/** {column index: field} when `cells` is a header row (it names an HSN column), else null. */
export function detectHeader(cells) {
  const found = {};
  const used = new Set();
  cells.forEach((cell, i) => {
    const k = headerKey(cell);
    const field = Object.keys(HEADER_ALIASES).find((f) => HEADER_ALIASES[f].includes(k));
    if (field && !used.has(field)) { found[i] = field; used.add(field); }
  });
  return used.has('hsn_code') ? found : null;
}

/** The delimiter a pasted block uses: tab (Excel), pipe, semicolon or comma. */
export function detectDelimiter(text) {
  const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim()).slice(0, 10);
  const score = (d) => lines.reduce((n, l) => n + (l.split(d).length - 1), 0);
  for (const d of ['\t', '|', ';']) if (score(d) >= lines.length && lines.length) return d;
  return ',';
}

function splitLine(line, delim) {
  if (delim !== ',') return line.split(delim).map((c) => c.trim());
  // Comma: honour "quoted, cells" from CSV.
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { cur += '"'; i += 1; } else quoted = !quoted;
    } else if (ch === ',' && !quoted) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/** Pasted text (from Excel, Notepad, CSV) → rows {row, hsn_code, brand_name, pattern_label,
 *  tax_percentage, description}. A header row is optional; without one the column order is
 *  HSN | Brand | Pattern | Tax % | Description. A line holding only a code is a bare code. */
export function parsePastedRows(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.replace(/\s+$/, ''));
  const delim = detectDelimiter(text);
  const table = lines.map((l, i) => ({ line: i + 1, cells: splitLine(l, delim) }))
    .filter((r) => r.cells.some((c) => c !== ''));
  if (!table.length) return [];
  let map = detectHeader(table[0].cells);
  let body = table;
  if (map) body = table.slice(1);
  else map = Object.fromEntries(IMPORT_COLUMNS.map((f, i) => [i, f]));
  return body.map((r) => {
    const row = { row: r.line, hsn_code: '', brand_name: '', pattern_label: '', tax_percentage: '', description: '' };
    Object.entries(map).forEach(([i, f]) => { row[f] = (r.cells[Number(i)] ?? '').replace(/^"|"$/g, '').trim(); });
    return row;
  });
}

/** Problems with one import row ({field: message}); `knownCodes` = codes the tenant already has
 *  (a known code may leave Tax % blank — it keeps its rate). */
export function importRowErrors(row, knownCodes = new Set()) {
  const errs = {};
  const codeErr = hsnCodeError(row.hsn_code);
  if (codeErr) errs.hsn_code = codeErr;
  const rawTax = String(row.tax_percentage ?? '').trim();
  if (rawTax && parseTaxPercent(rawTax) === null) errs.tax_percentage = '0–100';
  else if (!rawTax && !codeErr && !knownCodes.has(normalizeHsnCode(row.hsn_code))) errs.tax_percentage = 'Required for a new code';
  return errs;
}

/** Counts for the preview footer. */
export function summarizeImportRows(rows, knownCodes = new Set()) {
  let valid = 0;
  let invalid = 0;
  const codes = new Set();
  rows.forEach((r) => {
    if (Object.keys(importRowErrors(r, knownCodes)).length) invalid += 1;
    else { valid += 1; codes.add(normalizeHsnCode(r.hsn_code)); }
  });
  const newCodes = [...codes].filter((c) => !knownCodes.has(c)).length;
  return { valid, invalid, newCodes, existingCodes: codes.size - newCodes };
}

/** Sample template (CSV text) for the file tab's download. */
export const IMPORT_TEMPLATE_CSV = [
  'HSN Code,Brand Name,Pattern Label,Tax %,Description',
  '90041000,Ray-Ban,Sunglasses Pattern,18,Sunglasses',
  '90031100,Ray-Ban,Optical Frames,12,Plastic spectacle frames',
  '90013000,Bausch & Lomb,Contact Lenses,12,Contact lenses',
].join('\r\n');

/** Mapped brands filter: does an HSN master row carry `brandTerm`? */
export const rowHasBrand = (row, brandTerm) => {
  const t = String(brandTerm ?? '').trim().toLowerCase();
  if (!t) return true;
  return (row.brands || []).some((b) => String(b.brand_name || '').toLowerCase().includes(t));
};
