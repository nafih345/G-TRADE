// Barcode label designer — template model: element factories, geometry, snapping,
// auto-layout (beginner mode), legacy conversion and print-job arithmetic.
//
// A template is { id, name, printer_type, width_mm, height_mm, version, layout } where
// layout = { schema, paddingMm, gapMm, defaultBarcodeFormat, sheet?, elements[] }.
// Every position / size is millimetres from the label's top-left; font sizes are pt.
// The backend (apps/products/label_fields.py) validates the same shape. Pure module.
import { FIELD_BY_ID, RESTRICTED_FIELD_IDS } from './labelFields.js';

export const PT_TO_MM = 25.4 / 72;
export const MM_PER_INCH = 25.4;
export const A4_MM = { w: 210, h: 297 };

export const BARCODE_FORMATS = [
  { id: 'CODE128', label: 'Code 128', hint: 'Any letters, digits or symbols — works with every barcode value.' },
  { id: 'CODE39', label: 'Code 39', hint: 'Uppercase A–Z, digits and - . $ / + % space.' },
  { id: 'EAN13', label: 'EAN-13', hint: '12 or 13 digits (13th is the check digit).' },
  { id: 'EAN8', label: 'EAN-8', hint: '7 or 8 digits.' },
  { id: 'UPC', label: 'UPC-A', hint: '11 or 12 digits.' },
  { id: 'UPCE', label: 'UPC-E', hint: '6 to 8 digits.' },
];

export const FONT_FAMILIES = ['Arial', 'Helvetica', 'Verdana', 'Tahoma', 'Courier New', 'Times New Roman'];

export const THERMAL_PRESET_SIZES = [
  { w: 38, h: 25 }, { w: 50, h: 25 }, { w: 50, h: 30 }, { w: 40, h: 30 }, { w: 60, h: 40 }, { w: 90, h: 13 },
];

export const A4_SHEET_PRESETS = [
  { id: 'a4_24', label: '24 / sheet (3 × 8, 63.5 × 33.9 mm)', w: 63.5, h: 33.9, sheet: { cols: 3, rows: 8, marginTopMm: 10.7, marginLeftMm: 7.2, colGapMm: 2.5, rowGapMm: 0 } },
  { id: 'a4_40', label: '40 / sheet (4 × 10, 48.5 × 25.4 mm)', w: 48.5, h: 25.4, sheet: { cols: 4, rows: 10, marginTopMm: 21.5, marginLeftMm: 8, colGapMm: 0, rowGapMm: 0 } },
  { id: 'a4_65', label: '65 / sheet (5 × 13, 38.1 × 21.2 mm)', w: 38.1, h: 21.2, sheet: { cols: 5, rows: 13, marginTopMm: 10.7, marginLeftMm: 4.8, colGapMm: 2.5, rowGapMm: 0 } },
  { id: 'a4_dumbbell', label: 'Dumbbell tags 38 / sheet (2 × 19, 92 × 14.5 mm)', w: 92, h: 14.5, sheet: { cols: 2, rows: 19, marginTopMm: 10, marginLeftMm: 12, colGapMm: 6, rowGapMm: 0 } },
];

export const DEFAULT_SHEET = { cols: 3, rows: 8, marginTopMm: 10, marginLeftMm: 7, colGapMm: 2.5, rowGapMm: 0 };

export const round = (n, step = 0.1) => Math.round((Number(n) || 0) / step) * step;
export const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const num = (v, d = 0) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : d;
};

let idSeq = 0;
export function newElementId(prefix = 'el') {
  idSeq += 1;
  return `${prefix}${Date.now().toString(36).slice(-4)}${idSeq.toString(36)}${Math.floor(Math.random() * 36 ** 2).toString(36)}`.slice(0, 40);
}

export const defaultTextStyle = (over = {}) => ({
  fontFamily: 'Arial', fontSizePt: 7, fontWeight: 400, italic: false, uppercase: false,
  align: 'left', vAlign: 'middle', overflow: 'ellipsis', maxLines: 2, letterSpacingMm: 0,
  color: '#000000', invert: false, ...over,
});

// Factory for each element type, sized sensibly for the label it is dropped on.
export function createElement(type, { field, x = 1, y = 1, labelW = 38, labelH = 25 } = {}) {
  const base = { id: newElementId(type.slice(0, 2)), type, name: '', x, y, rotation: 0, hidden: false, locked: false };
  const fitW = (w) => Math.max(2, Math.min(w, labelW - x - 0.5));
  switch (type) {
    case 'field': {
      const def = FIELD_BY_ID[field] || FIELD_BY_ID.product_name;
      const isPrice = def.kind === 'price';
      return {
        ...base, field: def.id, w: fitW(labelW * 0.6), h: isPrice ? 3.4 : 2.8,
        prefix: '', suffix: '', priceFormat: 'currency', required: false, fallback: { mode: 'hide' },
        style: defaultTextStyle({ fontSizePt: isPrice ? 8 : 6.5, fontWeight: isPrice || def.id === 'product_name' ? 700 : 400 }),
      };
    }
    case 'text':
      return { ...base, text: 'Text', w: fitW(15), h: 2.8, style: defaultTextStyle() };
    case 'barcode':
      return {
        ...base, field: 'barcode', w: fitW(labelW - 2), h: Math.min(10, Math.max(5, labelH * 0.4)),
        barcode: { format: 'inherit', showText: true, textSizePt: 6, quietZoneMm: 1.5, moduleMm: 0, align: 'center' },
      };
    case 'qr':
      return { ...base, field: 'barcode', w: Math.min(12, labelH - 2), h: Math.min(12, labelH - 2) };
    case 'line':
      return { ...base, w: fitW(labelW - 2), h: 0.3, strokeMm: 0.25, color: '#000000' };
    case 'rect':
      return { ...base, w: fitW(labelW - 2), h: Math.max(2, labelH - y - 1), strokeMm: 0.25, color: '#000000', fill: false, radiusMm: 0 };
    case 'logo':
      return { ...base, w: 8, h: 6, fit: 'contain' };
    default:
      throw new Error(`Unknown element type ${type}`);
  }
}

export function elementTitle(el) {
  if (el.name) return el.name;
  switch (el.type) {
    case 'field': return FIELD_BY_ID[el.field]?.label || el.field;
    case 'text': return `“${String(el.text || '').slice(0, 18)}”`;
    case 'barcode': return el.field === 'sku' ? 'Barcode (SKU)' : 'Barcode';
    case 'qr': return 'QR code';
    case 'line': return 'Line';
    case 'rect': return 'Box';
    case 'logo': return 'Store logo';
    default: return el.type;
  }
}

export function blankTemplate(printerType = 'thermal') {
  const isA4 = printerType === 'a4';
  return {
    id: null, name: '', description: '', printer_type: printerType,
    width_mm: isA4 ? 63.5 : 38, height_mm: isA4 ? 33.9 : 25, version: 0, is_default: false,
    label_type: 'standard', is_hidden: false,
    layout: {
      schema: 1, paddingMm: 1, gapMm: 0, defaultBarcodeFormat: 'CODE128', elements: [],
      ...(isA4 ? { sheet: { ...A4_SHEET_PRESETS[0].sheet } } : {}),
    },
  };
}

// ---- the locked system template "Optical Barcode" -----------------------------------
// Mirror of backend apps/products/label_system.py SYSTEM_SPEC (keep the two in step). The
// server creates / heals it per tenant and refuses every change; this copy is only the
// fallback when no template could be loaded (offline with an empty cache).
export const OPTICAL_BARCODE_NAME = 'Optical Barcode';
export const OPTICAL_BARCODE_PRESET_KEY = 'optical_barcode_92x12';
export const OPTICAL_BARCODE_SHEET = { cols: 2, rows: 19, marginTopMm: 7, marginLeftMm: 6.5, colGapMm: 4, rowGapMm: 3 };
const sysStyle = (size, weight = 400, upper = false) => ({
  fontFamily: 'Arial', fontSizePt: size, fontWeight: weight, italic: false, uppercase: upper, align: 'left',
  vAlign: 'middle', overflow: 'ellipsis', maxLines: 1, letterSpacingMm: 0, color: '#000000', invert: false,
});
const sysField = (id, field, x, y, w, h, size, weight = 400, prefix = '', upper = false) => ({
  id, type: 'field', name: '', field, x, y, w, h, rotation: 0, hidden: false, locked: false, prefix, suffix: '',
  priceFormat: 'currency', required: false, fallback: { mode: 'hide' }, style: sysStyle(size, weight, upper),
});
export const OPTICAL_BARCODE_TEMPLATE = Object.freeze({
  id: null, name: OPTICAL_BARCODE_NAME, description: 'Barcode panel + price/details panel + colour & size',
  printer_type: 'a4', width_mm: 92, height_mm: 12, version: 1, label_type: 'optical',
  is_default: true, is_hidden: false, is_system_default: true, is_locked: true, preset_key: OPTICAL_BARCODE_PRESET_KEY,
  layout: {
    schema: 1, paddingMm: 0.5, gapMm: 0, defaultBarcodeFormat: 'CODE128', printMode: 'sheet', sheet: { ...OPTICAL_BARCODE_SHEET },
    elements: [
      { id: 'code', type: 'barcode', name: '', field: 'barcode', x: 3, y: 0.6, w: 37, h: 10.8, rotation: 0, hidden: false, locked: false,
        barcode: { format: 'inherit', showText: true, textSizePt: 5.5, quietZoneMm: 1, moduleMm: 0, align: 'left' } },
      sysField('shop', 'store_name', 43, 0.5, 48, 2.4, 5.5, 800, '', true),
      sysField('name', 'product_name', 43, 2.9, 48, 2.8, 6.5, 800),
      sysField('price', 'selling_price', 43, 5.7, 48, 2.9, 7, 800, 'PRICE '),
      sysField('colour', 'colour', 43, 8.6, 22, 2.8, 6.5, 400, 'COL '),
      sysField('size', 'size', 66, 8.6, 25, 2.8, 6.5, 400, 'SIZE '),
    ],
  },
});

/** A locked template (the "Optical Barcode" system template unless a Super Admin /
 *  Administrator unlocked it): no edit, rename or hide — "Save as New" instead. */
export const isLockedTemplate = (t) => !!(t && t.is_locked);

// Templates come back from the API with decimal strings; normalise once at load.
export function normalizeTemplate(t) {
  if (!t) return t;
  const layout = t.layout && typeof t.layout === 'object' ? t.layout : {};
  return {
    ...t,
    label_type: labelTypeOf(t),
    is_hidden: !!t.is_hidden && !t.is_default,
    width_mm: num(t.width_mm, 38),
    height_mm: num(t.height_mm, 25),
    layout: {
      schema: 1,
      paddingMm: num(layout.paddingMm, 1),
      gapMm: num(layout.gapMm, 0),
      defaultBarcodeFormat: layout.defaultBarcodeFormat || 'CODE128',
      ...(t.printer_type === 'a4' ? { sheet: { ...DEFAULT_SHEET, ...(layout.sheet || {}) } } : {}),
      ...(t.printer_type !== 'a4' && layout.pageGrid && typeof layout.pageGrid === 'object' ? { pageGrid: { ...layout.pageGrid } } : {}),
      ...(t.printer_type !== 'a4' && layout.sheet && typeof layout.sheet === 'object' ? { sheet: { ...DEFAULT_SHEET, ...layout.sheet } } : {}),
      ...(isMode(layout.printMode) ? { printMode: layout.printMode } : {}),
      elements: Array.isArray(layout.elements) ? layout.elements : [],
    },
  };
}

export const templateUsesRestricted = (t) =>
  (t?.layout?.elements || []).some((el) => RESTRICTED_FIELD_IDS.has(el.field) || RESTRICTED_FIELD_IDS.has(el.fallback?.field));

export const templateFieldIds = (t) => new Set((t?.layout?.elements || []).filter((el) => !el.hidden && el.field).map((el) => el.field));

export function sheetUsage(template) {
  const s = sheetFor(template);
  const w = num(template?.width_mm);
  const h = num(template?.height_mm);
  return {
    usedW: num(s.marginLeftMm) + s.cols * w + (s.cols - 1) * num(s.colGapMm),
    usedH: num(s.marginTopMm) + s.rows * h + (s.rows - 1) * num(s.rowGapMm),
    perSheet: s.cols * s.rows,
  };
}

// ---------------------------------------------------------------------------
// Geometry warnings (no DOM): elements beyond the label / outside the safe margin.
// ---------------------------------------------------------------------------
export function geometryWarnings(template) {
  const W = num(template.width_mm);
  const H = num(template.height_mm);
  const pad = num(template.layout?.paddingMm, 0);
  const out = [];
  for (const el of template.layout?.elements || []) {
    if (el.hidden) continue;
    const eps = 0.05;
    if (el.x < -eps || el.y < -eps || el.x + el.w > W + eps || el.y + el.h > H + eps) {
      out.push({ level: 'error', elementId: el.id, message: `${elementTitle(el)} extends beyond the ${W} × ${H} mm label and will be cut off.` });
    } else if (pad > 0 && el.type !== 'rect' && (el.x < pad - eps || el.y < pad - eps || el.x + el.w > W - pad + eps || el.y + el.h > H - pad + eps)) {
      out.push({ level: 'info', elementId: el.id, message: `${elementTitle(el)} is inside the ${pad} mm safe margin — thermal printers may clip the edge.` });
    }
  }
  if (template.printer_type === 'a4') {
    const { usedW, usedH } = sheetUsage(template);
    if (usedW > A4_MM.w + 0.5 || usedH > A4_MM.h + 0.5) {
      out.push({ level: 'error', message: `Sheet layout needs ${r2(usedW)} × ${r2(usedH)} mm but A4 is 210 × 297 mm.` });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Snapping (editor): grid + alignment guides to label edges/centre and other elements.
// ---------------------------------------------------------------------------
export function snapPosition(box, { others = [], W, H, grid = 0.5, snapGrid = true, threshold = 0.8 }) {
  const guides = [];
  let { x, y } = box;
  const xs = [0, W / 2, W];
  const ys = [0, H / 2, H];
  for (const o of others) {
    xs.push(o.x, o.x + o.w / 2, o.x + o.w);
    ys.push(o.y, o.y + o.h / 2, o.y + o.h);
  }
  const bestSnap = (pos, size, targets) => {
    let best = null;
    for (const [offset] of [[0], [size / 2], [size]]) {
      for (const t of targets) {
        const d = Math.abs(pos + offset - t);
        if (d <= threshold && (!best || d < best.d)) best = { d, value: t - offset, line: t };
      }
    }
    return best;
  };
  const sx = bestSnap(x, box.w, xs);
  const sy = bestSnap(y, box.h, ys);
  if (sx) { x = sx.value; guides.push({ axis: 'x', at: sx.line }); } else if (snapGrid) x = round(x, grid);
  if (sy) { y = sy.value; guides.push({ axis: 'y', at: sy.line }); } else if (snapGrid) y = round(y, grid);
  return { x: r2(x), y: r2(y), guides };
}

export function alignElements(elements, ids, mode, W, H) {
  const sel = elements.filter((e) => ids.includes(e.id));
  if (!sel.length) return elements;
  // One element aligns to the label; several align to their shared bounding box.
  const box = sel.length === 1
    ? { x0: 0, y0: 0, x1: W, y1: H }
    : {
      x0: Math.min(...sel.map((e) => e.x)), y0: Math.min(...sel.map((e) => e.y)),
      x1: Math.max(...sel.map((e) => e.x + e.w)), y1: Math.max(...sel.map((e) => e.y + e.h)),
    };
  return elements.map((e) => {
    if (!ids.includes(e.id) || e.locked) return e;
    switch (mode) {
      case 'left': return { ...e, x: r2(box.x0) };
      case 'right': return { ...e, x: r2(box.x1 - e.w) };
      case 'hcenter': return { ...e, x: r2((box.x0 + box.x1) / 2 - e.w / 2) };
      case 'top': return { ...e, y: r2(box.y0) };
      case 'bottom': return { ...e, y: r2(box.y1 - e.h) };
      case 'vcenter': return { ...e, y: r2((box.y0 + box.y1) / 2 - e.h / 2) };
      default: return e;
    }
  });
}

// Scales every element proportionally when the label size changes (or "Fit to canvas").
export function scaleElements(elements, fromW, fromH, toW, toH) {
  const sx = toW / (fromW || toW);
  const sy = toH / (fromH || toH);
  const sf = Math.min(sx, sy);
  return elements.map((e) => {
    const out = { ...e, x: r2(e.x * sx), y: r2(e.y * sy), w: r2(e.w * sx), h: r2(e.h * sy) };
    if (e.style) out.style = { ...e.style, fontSizePt: Math.max(3, r2(e.style.fontSizePt * sf)) };
    if (e.barcode) out.barcode = { ...e.barcode, textSizePt: Math.max(3, r2(e.barcode.textSizePt * sf)) };
    return out;
  });
}

// Pulls every element back inside the printable area (shrinking those too large to fit).
export function fitElementsToLabel(elements, W, H, pad = 0) {
  return elements.map((e) => {
    const w = Math.min(e.w, W - 2 * pad);
    const h = Math.min(e.h, H - 2 * pad);
    return {
      ...e, w: r2(w), h: r2(h),
      x: r2(Math.min(Math.max(e.x, pad), W - pad - w)),
      y: r2(Math.min(Math.max(e.y, pad), H - pad - h)),
    };
  });
}

// ---------------------------------------------------------------------------
// Beginner mode: tick the fields you want, get a balanced layout for the label size.
// ---------------------------------------------------------------------------
export const AUTO_LAYOUT_FIELDS = ['store_name', 'product_name', 'brand', 'model_number', 'selling_price', 'mrp', 'colour', 'size', 'sku', 'barcode_text'];

export function autoLayout({ W, H, fields = [], barcode = true, style = 'card', pad = 1 }) {
  const want = new Set(fields);
  const innerW = W - 2 * pad;
  const els = [];
  // Rows of [fieldId, relative height, opts]. Colour/size share one row.
  const rows = [];
  if (want.has('store_name')) rows.push({ items: [['store_name', { weight: 800, upper: true, align: style === 'card' ? 'left' : 'center' }]], rel: 0.8 });
  if (want.has('brand')) rows.push({ items: [['brand', { weight: 800, upper: true }]], rel: 1 });
  if (want.has('product_name')) rows.push({ items: [['product_name', { weight: 700, overflow: 'wrap', maxLines: 2 }]], rel: H >= 22 ? 1.7 : 1 });
  if (want.has('model_number')) rows.push({ items: [['model_number', { prefix: 'Model ' }]], rel: 0.85 });
  const prices = [['selling_price', { weight: 800, prefix: style === 'card' ? 'PRICE ' : 'Price ' }], ['mrp', { weight: 700, prefix: 'MRP ' }]].filter(([f]) => want.has(f));
  if (prices.length) rows.push({ items: prices, rel: 1.15 });
  const attrs = [['colour', { prefix: 'Colour ' }], ['size', { prefix: 'Size ' }]].filter(([f]) => want.has(f));
  if (attrs.length) rows.push({ items: attrs, rel: 0.85 });
  if (want.has('sku')) rows.push({ items: [['sku', { prefix: 'SKU ' }]], rel: 0.85 });

  const barcodeH = barcode ? Math.max(5, Math.min(H * 0.42, 16)) : 0;
  const textH = H - 2 * pad - barcodeH - (barcode ? 0.6 : 0);
  const totalRel = rows.reduce((s, r) => s + r.rel, 0) || 1;
  const unit = Math.min(textH / totalRel, 4.2);
  let y = pad;
  for (const row of rows) {
    const h = r2(unit * row.rel);
    const colW = innerW / row.items.length;
    row.items.forEach(([field, o], i) => {
      const align = o.align || (style === 'card' ? (row.items.length > 1 && i === row.items.length - 1 ? 'right' : 'left') : 'center');
      const lines = o.overflow === 'wrap' ? o.maxLines || 2 : 1;
      els.push({
        ...createElement('field', { field, x: pad, y, labelW: W, labelH: H }),
        x: r2(pad + colW * i), y: r2(y), w: r2(colW), h,
        prefix: o.prefix || '',
        style: defaultTextStyle({
          fontSizePt: Math.max(4, Math.min(12, r2((h / lines) / PT_TO_MM / 1.2))),
          fontWeight: o.weight || 400, uppercase: !!o.upper, align,
          overflow: o.overflow || 'ellipsis', maxLines: lines,
        }),
      });
    });
    y += h;
  }
  if (barcode) {
    const textOn = want.has('barcode_text');
    els.push({
      ...createElement('barcode', { labelW: W, labelH: H }),
      x: pad, y: r2(H - pad - barcodeH), w: r2(innerW), h: r2(barcodeH),
      barcode: { format: 'inherit', showText: textOn, textSizePt: Math.max(4, Math.min(8, r2(barcodeH * 0.55))), quietZoneMm: Math.min(1.5, innerW * 0.04), moduleMm: 0, align: 'center' },
    });
  }
  return els;
}

// ---------------------------------------------------------------------------
// Legacy: the pre-designer settings lived in localStorage (`optical_barcode_print_settings`
// + `optical_barcode_custom_layouts`). Convert them to templates once, so nothing a shop
// had configured is lost when templates move to the database.
// ---------------------------------------------------------------------------
const LEGACY_THERMAL = {
  roll_38x25: [38, 25], roll_40x30: [40, 30], roll_50x25: [50, 25], roll_50x30: [50, 30], roll_60x40: [60, 40],
  roll_rattail_54x13: [90, 13], roll_rattail_75x10: [75, 12],
};
const LEGACY_A4 = {
  a4_24up: [63.5, 33.9, { cols: 3, rows: 8, marginTopMm: 10.7, marginLeftMm: 7.2, colGapMm: 2.5, rowGapMm: 0 }],
  a4_65up: [38.1, 21.2, { cols: 5, rows: 13, marginTopMm: 10.7, marginLeftMm: 4.8, colGapMm: 2.5, rowGapMm: 0 }],
  a4_80up: [48.5, 13.5, { cols: 4, rows: 20, marginTopMm: 12.5, marginLeftMm: 6.5, colGapMm: 2, rowGapMm: 0 }],
  a4_jewellery_38up: [92, 14.5, { cols: 2, rows: 19, marginTopMm: 10, marginLeftMm: 12, colGapMm: 6, rowGapMm: 0 }],
  a4_rattail_38up: [97, 13, { cols: 2, rows: 21, marginTopMm: 9, marginLeftMm: 6, colGapMm: 4, rowGapMm: 0 }],
};

function legacyFieldList(s) {
  const f = [];
  if (s.showBusinessName) f.push('store_name');
  if (s.showProductName) f.push('product_name');
  if (s.showPrice) f.push('selling_price');
  if (s.showColour) f.push('colour');
  if (s.showSize) f.push('size');
  if (s.showProductCode) f.push('sku');
  if (s.showBarcodeText) f.push('barcode_text');
  return f;
}

function legacyFormat(type) {
  return BARCODE_FORMATS.some((b) => b.id === type) ? type : 'CODE128';
}

function legacyTemplate(name, printerType, W, H, s, sheet, gapMm = 0) {
  const fields = legacyFieldList(s);
  const elements = autoLayout({ W, H, fields, barcode: true, style: s.labelStyle === 'standard' ? 'stacked' : 'card', pad: H < 15 ? 0.5 : 1 });
  const extras = [];
  if (s.showDiscountPrice) extras.push('offer_price');
  if (s.showExpiryBatch) extras.push('batch_no', 'expiry_date');
  // Per-batch fields go in a slim row above the barcode, hidden when not typed.
  extras.forEach((field, i) => {
    const bc = elements.find((e) => e.type === 'barcode');
    const y = bc ? Math.max(0, bc.y - 2.2) : H - 2.4;
    elements.push({
      ...createElement('field', { field, labelW: W, labelH: H }),
      x: r2(1 + i * ((W - 2) / extras.length)), y: r2(y), w: r2((W - 2) / extras.length), h: 2,
      prefix: field === 'offer_price' ? 'Offer ' : field === 'batch_no' ? 'B# ' : 'Exp ',
      style: defaultTextStyle({ fontSizePt: 5 }),
    });
  });
  if (s.barcodeType === 'QRCODE') {
    const i = elements.findIndex((e) => e.type === 'barcode');
    if (i >= 0) {
      const bc = elements[i];
      const side = Math.min(bc.h, bc.w);
      elements[i] = { ...createElement('qr', { labelW: W, labelH: H }), x: r2(bc.x + (bc.w - side) / 2), y: bc.y, w: side, h: side };
    }
  }
  return {
    name, printer_type: printerType, width_mm: W, height_mm: H,
    layout: {
      schema: 1, paddingMm: 1, gapMm, defaultBarcodeFormat: legacyFormat(s.barcodeType), elements,
      ...(printerType === 'a4' ? { sheet: { ...DEFAULT_SHEET, ...sheet } } : {}),
    },
  };
}

// Returns [] when there is nothing to import (fresh browser).
export function convertLegacySettings(settings, customLayouts = []) {
  if (!settings && !customLayouts.length) return [];
  const s = { showBusinessName: true, showProductName: true, showBarcodeText: true, showPrice: true, showColour: true, showSize: true, ...(settings || {}) };
  const out = [];
  if (settings) {
    const isA4 = s.printerType === 'a4';
    let dims = null;
    if (String(s.sizeId).startsWith('tpl:') || s.sizeId === 'custom') {
      const c = isA4 ? s.customA4 || {} : s.customThermal || {};
      dims = isA4
        ? [num(c.widthMm, 63.5), num(c.heightMm, 33.9), { cols: num(c.cols, 3), rows: num(c.rows, 8), marginTopMm: num(c.marginTopMm, 10), marginLeftMm: num(c.marginLeftMm, 7), colGapMm: num(c.colGapMm, 2.5), rowGapMm: num(c.rowGapMm, 0) }]
        : [num(c.widthMm, 38), num(c.heightMm, 25), null, num(c.gapMm, 0)];
    } else {
      dims = isA4 ? LEGACY_A4[s.sizeId] || LEGACY_A4.a4_24up : [...(LEGACY_THERMAL[s.sizeId] || [38, 25])];
    }
    const [W, H, sheet, gap] = dims;
    out.push({ ...legacyTemplate('My Saved Label Design', isA4 ? 'a4' : 'thermal', W, H, s, sheet || {}, gap || 0), make_default: true });
  }
  for (const t of customLayouts) {
    const isA4 = t.printerType === 'a4';
    const d = t.dims || {};
    const W = num(d.widthMm, isA4 ? 63.5 : 38);
    const H = num(d.heightMm, isA4 ? 33.9 : 25);
    const sheet = isA4 ? { cols: num(d.cols, 3), rows: num(d.rows, 8), marginTopMm: num(d.marginTopMm, 10), marginLeftMm: num(d.marginLeftMm, 7), colGapMm: num(d.colGapMm, 2.5), rowGapMm: num(d.rowGapMm, 0) } : {};
    out.push(legacyTemplate(String(t.name || 'Saved layout').slice(0, 100), isA4 ? 'a4' : 'thermal', W, H, s, sheet, isA4 ? 0 : num(d.gapMm, 0)));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Print-job arithmetic
// ---------------------------------------------------------------------------
export function jobTotals(rows) {
  const active = rows.filter((r) => !r.skipReason && (parseInt(r.qty, 10) || 0) > 0);
  const products = new Set(active.map((r) => r.variantGroup || r.key));
  return {
    labels: active.reduce((s, r) => s + (parseInt(r.qty, 10) || 0), 0),
    lines: active.length,
    products: products.size,
    variants: active.filter((r) => r.variantGroup).length,
    skipped: rows.filter((r) => r.skipReason).length,
  };
}

export function a4SheetCount(labelCount, template, startSkip = 0) {
  const per = sheetUsage(template).perSheet || 1;
  return Math.ceil((labelCount + startSkip) / per);
}

// ---------------------------------------------------------------------------
// Label type (standard / optical / jewellery) — LabelTemplate.label_type
// ---------------------------------------------------------------------------
export const LABEL_TYPES = [
  { id: 'standard', label: 'Standard' },
  { id: 'optical', label: 'Optical' },
  { id: 'jewellery', label: 'Jewellery' },
];
const JEWELLERY_NAME = /jewel|rat.?tail|dumbbell/i;

// Stored type when the server sent one; older cached templates fall back to the name.
export function labelTypeOf(t) {
  if (!t) return 'standard';
  if (LABEL_TYPES.some((x) => x.id === t.label_type)) return t.label_type;
  return JEWELLERY_NAME.test(`${t.name || ''} ${t.preset_key || ''}`) ? 'jewellery' : 'standard';
}
export const isJewelleryTemplate = (t) => labelTypeOf(t) === 'jewellery';

// ---------------------------------------------------------------------------
// Fresh Sheet / Part Used Sheet — where the job starts. Available for EVERY template
// (standard, optical, jewellery; A4 sheets and thermal rolls alike).
// start = { enabled, page, row, col } (1-based).
//   A4 sheet  — page = which sheet of the stack, row/col = the cell on that sheet.
//   Thermal   — every label is its own page (one row, one column), so "page N" leaves
//               N-1 labels of the roll / strip blank before the first printed one.
// ---------------------------------------------------------------------------
export const FRESH_START = Object.freeze({ enabled: false, page: 1, row: 1, col: 1 });
export const MAX_START_PAGE = 999;
const clampInt = (v, lo, hi) => Math.min(hi, Math.max(lo, parseInt(v, 10) || lo));

// A4 grid geometry, or null when the template prints one label per page (roll).
export function sheetGrid(template) {
  if (!template || !printsAsSheet(template)) return null;
  const sheet = sheetFor(template);
  const rows = Math.max(1, parseInt(sheet.rows, 10) || 1);
  const cols = Math.max(1, parseInt(sheet.cols, 10) || 1);
  return { rows, cols, perSheet: rows * cols };
}

// Start-position grid for any template.
//   A4 sheet — the sheet's own rows x columns.
//   Thermal  — labels come off one at a time, but the stock is counted in pages of
//              rows x columns (a jewellery tag sheet / strip). The layout comes from the
//              print dialog (start.pageRows / pageCols), else the template's saved
//              layout.pageGrid, else 10 rows x (2 for jewellery, 1 otherwise).
export const MAX_PAGE_ROWS = 60;
export const MAX_PAGE_COLS = 20;
export function thermalPageGrid(template, start = {}) {
  const saved = template?.layout?.pageGrid || {};
  const rows = clampInt(start.pageRows ?? saved.rows ?? 10, 1, MAX_PAGE_ROWS);
  const cols = clampInt(start.pageCols ?? saved.cols ?? (isJewelleryTemplate(template) ? 2 : 1), 1, MAX_PAGE_COLS);
  return { rows, cols };
}

// ---------------------------------------------------------------------------
// Print Layout Mode — how ANY template is printed (layout.printMode):
//   'sheet' — Multi-Label Sheet (A4 Grid): A4 portrait pages, labels in a CSS grid of the
//             sheet's rows x columns, page break only after each full sheet.
//   'roll'  — Single Sticker / Thermal Roll: @page = the label size, one label per page.
// Saved mode wins (layout.printMode, or the older layout.pageGrid.mode); otherwise A4
// templates and jewellery templates default to the A4 grid, everything else to the roll.
// The print screen can override it per job (withPrintMode).
// ---------------------------------------------------------------------------
export const PRINT_LAYOUT_MODES = [
  { id: 'sheet', label: 'Multi-Label Sheet (A4 Grid)' },
  { id: 'roll', label: 'Single Sticker / Thermal Roll (1 label per page)' },
];
const isMode = (m) => m === 'sheet' || m === 'roll';
export function defaultPrintMode(template) {
  if (!template) return null;
  return template.printer_type === 'a4' || isJewelleryTemplate(template) ? 'sheet' : 'roll';
}
export function printMode(template) {
  if (!template) return null;
  const saved = template.layout?.printMode ?? template.layout?.pageGrid?.mode;
  return isMode(saved) ? saved : defaultPrintMode(template);
}
export const printsAsSheet = (template) => printMode(template) === 'sheet';

// The template as this print job uses it: the print screen's mode override applied.
export function withPrintMode(template, mode) {
  if (!template || !isMode(mode) || mode === printMode(template)) return template;
  return { ...template, layout: { ...(template.layout || {}), printMode: mode } };
}

// A4 sheet geometry when the template has none saved (a thermal-size label printed on A4).
// Jewellery: 2 across x 19 down = 38 per sheet; others: as many as fit. Clamped to what
// physically fits inside A4 with 5 mm edges, and centred on the sheet.
export const A4_W = 210;
export const A4_H = 297;
const A4_EDGE = 5;
export function autoA4Sheet(template) {
  const w = Math.max(1, num(template?.width_mm, 38));
  const h = Math.max(1, num(template?.height_mm, 25));
  const jewel = isJewelleryTemplate(template);
  const colGapMm = jewel ? 6 : 2;
  const rowGapMm = 0;
  const fitCols = Math.max(1, Math.floor((A4_W - 2 * A4_EDGE + colGapMm) / (w + colGapMm)));
  const fitRows = Math.max(1, Math.floor((A4_H - 2 * A4_EDGE + rowGapMm) / (h + rowGapMm)));
  const cols = Math.min(jewel ? 2 : fitCols, fitCols);
  const rows = Math.min(jewel ? 19 : fitRows, fitRows);
  const usedW = cols * w + (cols - 1) * colGapMm;
  const usedH = rows * h + (rows - 1) * rowGapMm;
  return {
    cols, rows, colGapMm, rowGapMm,
    marginLeftMm: r2(Math.max(0, (A4_W - usedW) / 2)),
    marginTopMm: r2(Math.max(0, (A4_H - usedH) / 2)),
  };
}

// The A4 grid this template prints with: its saved sheet, else the automatic one.
export function sheetFor(template) {
  const saved = template?.layout?.sheet;
  if (saved && typeof saved === 'object') return { ...DEFAULT_SHEET, ...saved };
  return template?.printer_type === 'a4' ? { ...DEFAULT_SHEET } : autoA4Sheet(template);
}

// Printed pages for `labels` labels after `skip` used positions.
export function printedPageCount(template, labels, skip = 0) {
  const n = Math.max(0, labels) + Math.max(0, skip);
  if (!n) return 0;
  return printsAsSheet(template) ? Math.ceil(n / (sheetGrid(template)?.perSheet || 1)) : n;
}

export function startGrid(template, start) {
  if (!template) return null;
  const a4 = sheetGrid(template);
  if (a4) return a4;
  const { rows, cols } = thermalPageGrid(template, start || {});
  return { rows, cols, perSheet: rows * cols, thermal: true };
}

// Start Row / Start Column (and page) typed or clicked on the print screen. Any custom
// value is accepted: past page 1 / row 1 / column 1 switches to a Part Used Sheet, back to
// 1 / 1 / 1 is a Fresh Sheet. A4 grid: clamped to the sheet's rows / columns. Thermal roll /
// strip: a row or column beyond the page layout grows the layout instead of being refused.
export function applyStartPosition(template, value = FRESH_START, patch = {}) {
  const g = startGrid(template, value);
  if (!g) return { ...FRESH_START };
  const next = { ...FRESH_START, ...value, ...(g.thermal ? { pageRows: g.rows, pageCols: g.cols } : {}), ...patch };
  next.page = clampInt(next.page, 1, MAX_START_PAGE);
  if (g.thermal) {
    next.row = clampInt(next.row, 1, MAX_PAGE_ROWS);
    next.col = clampInt(next.col, 1, MAX_PAGE_COLS);
    next.pageRows = Math.max(g.rows, next.row);
    next.pageCols = Math.max(g.cols, next.col);
  } else {
    next.row = clampInt(next.row, 1, g.rows);
    next.col = clampInt(next.col, 1, g.cols);
  }
  next.enabled = next.page > 1 || next.row > 1 || next.col > 1;
  return next;
}

// Labels (cells / roll labels) to leave blank before the first printed one.
export function startSkipFor(template, start) {
  const g = startGrid(template, start);
  if (!g || !start?.enabled) return 0;
  const page = clampInt(start.page, 1, MAX_START_PAGE);
  return (page - 1) * g.perSheet
    + (clampInt(start.row, 1, g.rows) - 1) * g.cols
    + (clampInt(start.col, 1, g.cols) - 1);
}

// Inverse of startSkipFor: "N labels already used" -> the start page / cell.
// `start` (optional) carries a thermal page layout, which is kept in the result.
export function startFromSkip(template, skip, start) {
  const g = startGrid(template, start);
  if (!g) return { ...FRESH_START };
  const keep = g.thermal && start && (start.pageRows != null || start.pageCols != null)
    ? { pageRows: g.rows, pageCols: g.cols } : {};
  const n = clampInt(skip, 0, MAX_START_PAGE * g.perSheet - 1);
  const inPage = n % g.perSheet;
  return {
    enabled: n > 0,
    page: Math.floor(n / g.perSheet) + 1,
    row: Math.floor(inPage / g.cols) + 1,
    col: (inPage % g.cols) + 1,
    ...keep,
  };
}

// Names for the sheet's columns: jewellery sheets are two tags across (left / right side).
export function sheetSideLabels(cols) {
  if (cols === 2) return ['Left side', 'Right side'];
  if (cols === 3) return ['Left side', 'Middle', 'Right side'];
  return Array.from({ length: cols }, (_, i) => `Column ${i + 1}`);
}

// ---------------------------------------------------------------------------
// Template visibility — LabelTemplate.is_hidden. The default template is always listed,
// as is anything in keepIds (the current selection / a workflow's assigned template).
// ---------------------------------------------------------------------------
export function visibleTemplates(templates, { showAll = false, keepIds = [] } = {}) {
  const keep = new Set(keepIds.filter(Boolean));
  return (templates || []).filter((t) => showAll || !t.is_hidden || t.is_default || keep.has(t.id));
}
export const hiddenCount = (templates) => (templates || []).filter((t) => t.is_hidden && !t.is_default).length;
