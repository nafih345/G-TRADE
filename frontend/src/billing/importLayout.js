// Import existing invoice: turns what was read from the file (page size, text runs) into an
// editable bill template. Pure (no DOM, no pdf.js); importInvoice.js does the reading.
//
// Coordinates: millimetres from the top-left corner of the page.
import { blankConfig, createElement, newElementId, r2 } from './billLayout.js';

const PT = 25.4 / 72;

// ---- page size ----------------------------------------------------------------------------------
const PAPERS = [['A4', 210, 297], ['A5', 148, 210], ['A6', 105, 148], ['LETTER', 215.9, 279.4]];

/** {paper_size, orientation, custom_width_mm, custom_height_mm} for a page of w × h mm. */
export function paperFor(w, h, tolerance = 3) {
  for (const [name, pw, ph] of PAPERS) {
    if (Math.abs(w - pw) <= tolerance && Math.abs(h - ph) <= tolerance) return { paper_size: name, orientation: 'portrait', custom_width_mm: null, custom_height_mm: null };
    if (Math.abs(w - ph) <= tolerance && Math.abs(h - pw) <= tolerance) return { paper_size: name, orientation: 'landscape', custom_width_mm: null, custom_height_mm: null };
  }
  return { paper_size: 'CUSTOM', orientation: 'portrait', custom_width_mm: r2(w), custom_height_mm: r2(h) };
}

/** Size in mm of a chosen paper, turned the way the picture is. */
export function paperSize(name, landscape) {
  const p = PAPERS.find((x) => x[0] === name) || PAPERS[0];
  return landscape ? { w: p[2], h: p[1] } : { w: p[1], h: p[2] };
}

/** Pixels per mm recorded inside a PNG (pHYs) or JPEG (JFIF density), or null. */
export function recordedDensity(bytes) {
  const u = (i, n) => { let v = 0; for (let k = 0; k < n; k += 1) v = v * 256 + (bytes[i + k] || 0); return v; };
  if (bytes[0] === 0x89 && bytes[1] === 0x50) {
    let i = 8;
    while (i + 12 < bytes.length) {
      const len = u(i, 4);
      const type = String.fromCharCode(bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7]);
      if (type === 'pHYs') return bytes[i + 16] === 1 ? { x: u(i + 8, 4) / 1000, y: u(i + 12, 4) / 1000 } : null;
      if (type === 'IDAT') return null;
      i += 12 + len;
    }
    return null;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes[3] === 0xe0 && bytes[6] === 0x4a) {
    const unit = bytes[13];
    const per = unit === 1 ? 25.4 : unit === 2 ? 10 : 0;
    const x = u(14, 2);
    const y = u(16, 2);
    return per && x > 1 && y > 1 ? { x: x / per, y: y / per } : null;
  }
  return null;
}

/**
 * Page size of a picture. The recorded density counts only when it leads to a standard paper
 * (phones and screenshots write 72 or 96 dpi, which means nothing); otherwise a guess the user can
 * change: A4, or the picture's own shape when it is far from A4's.
 */
export function pictureSize(pxW, pxH, density) {
  if (density) {
    const w = pxW / density.x;
    const h = pxH / density.y;
    if (paperFor(w, h, 4).paper_size !== 'CUSTOM') return { w: r2(w), h: r2(h), certain: true };
  }
  const landscape = pxW > pxH;
  const ratio = Math.max(pxW, pxH) / Math.min(pxW, pxH);
  const a4 = paperSize('A4', landscape);
  if (Math.abs(ratio - Math.SQRT2) < 0.12) return { ...a4, certain: false };
  return landscape ? { w: 297, h: r2(297 / ratio), certain: false } : { w: 210, h: r2(210 * ratio), certain: false };
}

// ---- text -----------------------------------------------------------------------------------------

/**
 * Join the small pieces a PDF stores into runs: same line, same look, no wide gap between them.
 * piece = {str, x, base, w, size (pt), bold, italic, family}; `base` is the text's baseline.
 */
export function joinRuns(pieces) {
  const list = pieces.filter((p) => p.str.trim() && p.size > 0).sort((a, b) => a.base - b.base || a.x - b.x);
  const lines = [];
  list.forEach((p) => {
    const em = p.size * PT;
    const line = lines.find((l) => Math.abs(l.base - p.base) < em * 0.25);
    if (line) line.items.push(p); else lines.push({ base: p.base, items: [p] });
  });
  const runs = [];
  lines.sort((a, b) => a.base - b.base).forEach((line) => {
    let cur = null;
    line.items.sort((a, b) => a.x - b.x).forEach((p) => {
      const em = p.size * PT;
      const gap = cur ? p.x - (cur.x + cur.w) : 0;
      if (cur && gap < em * 0.9 && gap > -em && cur.bold === p.bold && Math.abs(cur.size - p.size) < 0.6) {
        cur.str += (gap > em * 0.12 && !/\s$/.test(cur.str) && !/^\s/.test(p.str) ? ' ' : '') + p.str;
        cur.w = p.x + p.w - cur.x;
      } else {
        cur = { ...p, base: line.base };
        runs.push(cur);
      }
    });
  });
  return runs.map((r, i) => {
    const em = r.size * PT;
    // A 1.2 line of the usual fonts has its baseline 0.946 em below its top.
    return { ...r, id: `t${i}`, str: r.str.replace(/\s+/g, ' ').trim(), x: r2(r.x), w: r2(r.w), y: r2(r.base - em * 0.946), h: r2(em * 1.2) };
  });
}

const FONT = {
  serif: "'Times New Roman', Times, serif", mono: "'Courier New', Courier, monospace", sans: 'Arial, Helvetica, sans-serif',
  calibri: "Calibri, 'Segoe UI', sans-serif", verdana: 'Verdana, Geneva, sans-serif', tahoma: 'Tahoma, Geneva, sans-serif',
  georgia: "Georgia, 'Times New Roman', serif", segoe: "'Segoe UI', Arial, sans-serif", trebuchet: "'Trebuchet MS', sans-serif",
};
/** The nearest designer font for a PDF font name / generic family. */
export function fontFor(name = '', generic = '') {
  const s = name.toLowerCase();
  const hit = ['calibri', 'verdana', 'tahoma', 'georgia', 'segoe', 'trebuchet'].find((k) => s.includes(k));
  if (hit) return FONT[hit];
  if (/courier|consol|mono/.test(s) || generic === 'monospace') return FONT.mono;
  if (/times|serif(?!.*sans)|garamond|cambria|roman/.test(s) && !/sans/.test(s)) return FONT.serif;
  if (/arial|helvet|sans/.test(s)) return FONT.sans;
  return generic === 'serif' ? FONT.serif : FONT.sans;
}

// ---- items table area -------------------------------------------------------------------------------
const HEAD_WORDS = /\b(description|particulars?|items?|products?|qty|quantity|rate|price|amount|total|hsn|sac|disc(ount)?|tax|gst|s\.?\s?no|sl\.?\s?(no)?|unit|mrp)\b/gi;
const AFTER_TABLE = /^(sub\s*-?\s*total|total|grand|net\b|gross|taxable|amount in words|rupees|cgst|sgst|igst|round|terms|bank|discount|balance|paid|received|thank|for\s)/i;

/** Where the old items table is: {left, right, top, bottom, found}. A guess when no heading row is seen. */
export function guessTable(runs, page) {
  const margin = Math.min(12, page.w * 0.05);
  const byLine = new Map();
  runs.forEach((r) => { const k = Math.round(r.base * 2) / 2; byLine.set(k, [...(byLine.get(k) || []), r]); });
  let best = null;
  [...byLine.values()].forEach((line) => {
    const words = new Set((line.map((r) => r.str).join('  ').match(HEAD_WORDS) || []).map((w) => w.toLowerCase()));
    if (words.size >= 3 && line.length >= 3 && (!best || words.size > best.words)) best = { line, words: words.size };
  });
  if (!best) return { left: r2(margin), right: r2(page.w - margin), top: r2(page.h * 0.38), bottom: r2(page.h * 0.7), found: false };
  const top = Math.min(...best.line.map((r) => r.y)) - 1.5;
  const headBase = Math.max(...best.line.map((r) => r.base));
  const below = runs.filter((r) => r.base > headBase + 2).sort((a, b) => a.base - b.base);
  const end = below.find((r) => AFTER_TABLE.test(r.str));
  const last = below[below.length - 1];
  const bottom = end ? end.y - 1 : Math.min(page.h * 0.75, last ? last.y + last.h + 2 : page.h * 0.75);
  return {
    left: r2(Math.max(2, Math.min(margin, ...best.line.map((r) => r.x - 2)))),
    right: r2(Math.min(page.w - 2, Math.max(page.w - margin, ...best.line.map((r) => r.x + r.w + 2)))),
    top: r2(Math.max(0, top)), bottom: r2(Math.max(top + 20, Math.min(page.h, bottom))), found: true,
  };
}

// ---- which printed text is an ERP value ----------------------------------------------------------------
// [label at the start of the text, field, fields allowed only below the table]
const LABELS = [
  [/^(tax\s+)?(invoice|bill|inv)\s*\.?\s*(no|number|num|#)\.?/i, 'document.number'],
  [/^(invoice|bill|inv)?\s*\.?\s*(date|dated)\b/i, 'document.date'],
  [/^due\s*date/i, 'document.dueDate'],
  [/^(order|po|p\.o\.)\s*(no|number|#)\.?/i, 'document.orderNumber'],
  [/^(ref(erence)?)\s*(no|number|#)?\.?/i, 'document.reference'],
  [/^(customer|client|party|buyer|patient)\s*(name)?\b/i, 'party.name'],
  [/^(m\/s|name)\b\.?/i, 'party.name'],
  [/^(customer|patient)\s*(id|code|no)\.?/i, 'party.code'],
  [/^(phone|ph|mobile|mob|tel|contact)\s*(no|number)?\.?/i, 'party.phone'],
  [/^(gstin|gst\s*(no|number|in)?|vat\s*(no|reg\.?\s*no)?|trn)\b\.?/i, 'party.gstin'],
  [/^(sub\s*-?\s*total|gross\s*(total|amount))/i, 'totals.subtotal', true],
  [/^(total\s*)?discount/i, 'totals.discount', true],
  [/^taxable(\s*(amount|value))?/i, 'totals.taxableAmount', true],
  [/^cgst\b.*?(%|(?=[:\s]|$))/i, 'totals.cgst', true],
  [/^sgst\b.*?(%|(?=[:\s]|$))/i, 'totals.sgst', true],
  [/^igst\b.*?(%|(?=[:\s]|$))/i, 'totals.igst', true],
  [/^(total\s*tax|tax\s*(total|amount)|gst\s*amount|vat\s*amount)/i, 'totals.tax', true],
  [/^round(ed)?\s*-?\s*off/i, 'totals.roundOff', true],
  [/^(grand\s*total|net\s*(payable|amount|total)|total\s*(payable|amount)?|amount\s*(payable|due))\b/i, 'totals.grandTotal', true],
  [/^(paid|received|advance)(\s*(amount))?/i, 'totals.paid', true],
  [/^balance(\s*(due|amount))?/i, 'totals.balance', true],
  [/^(amount\s*in\s*words|rupees|in\s*words)/i, 'totals.amountInWords', true],
  [/^(payment\s*(mode|method)|mode\s*of\s*payment)/i, 'payment.method', true],
];
const isValue = (s) => /[0-9A-Za-z]/.test(s);

/**
 * Suggestions, run id -> {field, prefix}: `prefix` is the printed label kept in front of the value
 * ("Invoice No: INV-7" → "Invoice No: " + the invoice number). Only suggestions: the import dialog
 * lists every text and the user decides.
 */
export function suggestFields(runs, table) {
  const out = {};
  const used = new Set();
  const take = (id, s) => { if (!out[id]) out[id] = s; };
  runs.forEach((r) => {
    if (r.y + r.h / 2 > table.top && r.y + r.h / 2 < table.bottom) return;
    const below = r.y >= table.bottom - 1;
    const hit = LABELS.find(([re, , onlyBelow]) => !!onlyBelow === below && re.test(r.str));
    if (!hit) return;
    let field = hit[1];
    // The seller's own tax number is printed first, near the top; the customer's comes later.
    if (field === 'party.gstin' && !used.has('company.gstin') && r.y < table.top * 0.45) field = 'company.gstin';
    if (field === 'party.phone' && !used.has('company.phone') && r.y < table.top * 0.45) field = 'company.phone';
    if (used.has(field)) return;
    const label = r.str.match(hit[0])[0];
    const rest = r.str.slice(label.length);
    const sep = rest.match(/^[\s:.\-–#]*/)[0];
    const value = rest.slice(sep.length);
    if (value && isValue(value)) {
      // "Total quality optics" is a sentence, not a label with a value.
      if (!/[:#\-–]/.test(sep) && !/\d/.test(value)) return;
      used.add(field);
      take(r.id, { field, prefix: label + (sep || ' ') });
      return;
    }
    // The value stands in its own column to the right, or (names) directly below.
    const right = runs.filter((o) => o !== r && !out[o.id] && Math.abs(o.base - r.base) < 1 && o.x >= r.x + r.w - 0.5 && isValue(o.str)).sort((a, b) => a.x - b.x)[0];
    const under = field === 'party.name' && runs.filter((o) => o !== r && o.base > r.base && o.base - r.base < r.h * 2 && Math.abs(o.x - r.x) < 4)[0];
    const target = right && !LABELS.some(([re]) => re.test(right.str)) ? right : under;
    if (!target) return;
    used.add(field);
    const colon = target.str.match(/^[\s:]+/);
    take(target.id, { field, prefix: colon ? colon[0] : '' });
  });
  // "Bill to" heading: the line under it is the customer's name.
  if (!used.has('party.name')) {
    const h = runs.find((r) => /^(bill(ed)?\s*to|sold\s*to|invoice\s*to|to)\s*[:,]?$/i.test(r.str) && r.y < table.top);
    const n = h && runs.filter((o) => o.base > h.base && o.base - h.base < h.h * 2.2 && Math.abs(o.x - h.x) < 5).sort((a, b) => a.base - b.base)[0];
    if (n && !out[n.id]) take(n.id, { field: 'party.name', prefix: '' });
  }
  return out;
}

// ---- the template -----------------------------------------------------------------------------------------
const NUMERIC = /^[^A-Za-z]*\d[\d,. ]*[^A-Za-z]*$/;

function textElement(run, page) {
  const st = { fontSize: Math.round(run.size * 10) / 10, lineHeight: 1.2, wrap: false };
  if (run.family) st.fontFamily = run.family;
  if (run.bold) st.fontWeight = 700;
  if (run.italic) st.italic = true;
  if (run.color && run.color !== '#000000') st.color = run.color;
  let { x, w } = run;
  let text = run.str;
  if (run.action === 'field' && run.field) {
    text = `${run.prefix || ''}{{${run.field}}}`;
    if (!run.prefix && NUMERIC.test(run.str) && x > page.w * 0.5) {
      // Figures line up on the right: leave room for longer ones on the left.
      const right = x + w;
      w = Math.min(Math.max(w, 32), right);
      x = right - w;
      st.align = 'right';
    } else w = Math.max(w, Math.min(70, page.w - x - 3));
  } else w = Math.min(w * 1.06 + 1.5, Math.max(w, page.w - x));
  return {
    ...createElement('text', { w: r2(w), h: r2(run.h) }), x: r2(x), y: run.y, text, imported: true,
    name: text.replace(/[{}]/g, '').slice(0, 40), style: st,
  };
}

/**
 * The template config for an imported page.
 *   page    {w, h} mm            table  {left, right, top, bottom} mm: where ERP items print
 *   texts   runs + {action: 'keep' | 'field' | 'remove', field, prefix, color}   (text mode only)
 *   covers  [{x, y, w, h, logo, color}]  areas of the old page to hide; `logo` puts the store's logo there
 *   bg      'asset:…' picture behind the page      source  {asset, name, page, mode}
 */
export function buildImportedConfig({ page, table, texts = [], covers = [], bg = '', source = null, coverTable = true, addFields = false }) {
  const cfg = blankConfig({ width: page.w });
  const cover = (a, name) => ({
    ...createElement('box', { w: r2(a.w), h: r2(a.h) }), id: newElementId('cov'), x: r2(a.x), y: r2(a.y), name, cover: true,
    style: { bg: a.color || '#ffffff', borderWidth: 0, radius: 0 },
  });
  // Drawn first to last: patches over the old page, then the new logo, then the texts.
  const list = [];
  if (coverTable) list.push(cover({ x: table.left, y: table.top, w: table.right - table.left, h: table.bottom - table.top }, 'Cover: old items table'));
  covers.forEach((c, i) => list.push(cover(c, `Cover: area ${i + 1}`)));
  covers.filter((c) => c.logo).forEach((c) => list.push({ ...createElement('logo', { w: r2(c.w), h: r2(c.h) }), x: r2(c.x), y: r2(c.y) }));
  texts.filter((t) => t.action !== 'remove').forEach((t) => {
    const mid = t.y + t.h / 2;
    if (t.action !== 'field' && mid > table.top && mid < table.bottom) return; // rows of the old bill
    list.push(textElement(t, page));
  });
  if (addFields) {
    const at = (type, preset, x, y, w, h) => list.push({ ...createElement(type, { preset, w, h }), x: r2(x), y: r2(y) });
    at('field', { field: 'document.number', label: 'Invoice No', labelPosition: 'left', labelWidth: 22 }, table.right - 62, Math.max(0, table.top - 20), 62, 6);
    at('field', { field: 'document.date', label: 'Date', labelPosition: 'left', labelWidth: 22 }, table.right - 62, Math.max(6, table.top - 13), 62, 6);
    at('partyBlock', { style: { shrinkToFit: true } }, table.left, Math.max(0, table.top - 26), Math.min(90, (table.right - table.left) * 0.5), 25);
    at('totals', {}, table.right - 72, Math.min(page.h - 40, table.bottom + 1), 72, 38);
  }
  const footTop = table.bottom;
  const header = [];
  const footer = [];
  list.forEach((el) => {
    // Everything repeats with the page picture, so it stays in the two bands around the table.
    if (el.y + el.h / 2 < footTop || el.y < table.top) header.push(el);
    else footer.push({ ...el, y: r2(el.y - footTop) });
  });
  cfg.page = {
    ...cfg.page, headerOnEveryPage: true, showRxBox: false,
    ...(bg ? { bgImage: { src: bg, pages: 'all', opacity: 1 } } : {}), ...(source ? { source } : {}),
  };
  cfg.bands.header = { ...cfg.bands.header, height: r2(table.top), elements: header };
  cfg.bands.items = { ...cfg.bands.items, marginTop: 0, marginBottom: 0, left: r2(table.left), width: r2(table.right - table.left) };
  cfg.bands.summary = { ...cfg.bands.summary, height: 0, elements: [] };
  cfg.bands.footer = { ...cfg.bands.footer, height: r2(page.h - footTop), elements: footer };
  return cfg;
}
