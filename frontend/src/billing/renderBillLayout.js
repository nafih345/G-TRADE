// Visual (schema 2) Bill Rendering Engine.
//
//   layoutBill(template, model, opts)      -> { geometry, pages[], scales, warnings }
//   renderBillPages(template, model, lay)  -> { css, pages: [html] }
//   renderVisualBillHtml(template, model)  -> complete print document (HTML string)
//
// One producer feeds the designer canvas, the preview and the real print / PDF output, so
// what you design is what prints. Pages are laid out explicitly (fixed-size page boxes with
// exact mm geometry, @page margin 0): rows are measured, split across pages with the table
// header repeated, the page footer drawn on every page and the summary kept whole. Thermal
// rolls are one page exactly as long as the bill.
//
// Presentation only — every figure comes from the BillModel (documentAdapters.js) as stored on
// the transaction; a missing figure prints blank, never a computed substitute.
import QRCode from 'qrcode';
import { encodeBarcode } from '../labels/renderLabel.js';
import { billLabel, billLabelText, billHtmlAttrs, billLanguage, BILL_I18N_CSS } from './billI18n.js';
import {
  FIELD_BY_ID, COLUMN_BY_KEY, TOTALS_ROW_BY_KEY, fieldText, rawField, formatMoney, formatNumber,
  formatDate, fmtWithCurrency, tokensIn,
} from './billFields.js';
import { preparedImage } from './imageLook.js';
import { effectiveDpi, PRINT_DPI_GOOD, PICTURE_TYPES, rotatedBounds } from './elementGeometry.js';
import { pictureSize, isAssetRef } from './assetStore.js';
import { normalizeConfig, effectiveTheme, elementTitle, BANDS } from './billLayout.js';
import { unitWord } from '../utils/lensUnits.js';
import { printReadyScript } from '../utils/printReady.js';
import { modelPrescriptionBox, prescriptionBoxCss } from './prescriptionBox.js';
import { clinicalBlocks, clinicalCss, normalizeClinical } from './clinicalBlock.js';
import { CLINICAL_FAMILY } from './billFields.js';
import { getTaxLabel, getTaxRegLabel, isTaxEnabled, isGstSplit, taxText } from '../utils/localeFormat.js';

export const PX_PER_MM = 96 / 25.4;
const PT_TO_MM = 25.4 / 72;

const PAPER = {
  A4: { w: 210, h: 297 }, A5: { w: 148, h: 210 }, A6: { w: 105, h: 148 }, LETTER: { w: 215.9, h: 279.4 },
  '80mm': { w: 80, h: null }, '58mm': { w: 58, h: null },
};

export function pageGeometry(template) {
  const size = template?.paper_size || 'A4';
  let w;
  let h;
  if (size === 'CUSTOM') {
    w = parseFloat(template.custom_width_mm) || 210;
    h = parseFloat(template.custom_height_mm) || null;
  } else {
    const base = PAPER[size] || PAPER.A4;
    w = base.w;
    h = base.h;
    if ((template?.orientation || 'portrait') === 'landscape' && h) [w, h] = [h, w];
  }
  const m = template?.margins || {};
  const thermal = !h;
  const dflt = thermal ? 3 : 10;
  const margins = {
    top: num(m.top, dflt), right: num(m.right, dflt), bottom: num(m.bottom, dflt), left: num(m.left, dflt),
  };
  return {
    pageW: w, pageH: h, thermal, margins,
    contentW: r2(w - margins.left - margins.right),
    contentH: h ? r2(h - margins.top - margins.bottom) : null,
  };
}

function num(v, d = 0) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : d;
}
const r2 = (n) => Math.round(n * 100) / 100;
const mm = (n) => `${r2(n)}mm`;
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));
const nl2br = (s) => esc(s).replace(/\r?\n/g, '<br/>');
const blank = (v) => v === undefined || v === null || (typeof v === 'string' && !v.trim());

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

function styleCss(st = {}, ctx, { scale = 1 } = {}) {
  const out = [];
  if (st.fontFamily && st.fontFamily !== 'inherit') out.push(`font-family:${st.fontFamily}`);
  if (st.fontSize) out.push(`font-size:${r2(st.fontSize * scale)}pt`);
  else if (scale !== 1) out.push(`font-size:${r2(ctx.theme.fontSize * scale)}pt`);
  if (st.fontWeight) out.push(`font-weight:${st.fontWeight}`);
  if (st.italic) out.push('font-style:italic');
  if (st.underline) out.push('text-decoration:underline');
  if (st.uppercase) out.push('text-transform:uppercase');
  if (st.color) out.push(`color:${st.color}`);
  if (st.bg) out.push(`background:${st.bg}`);
  if (st.align) out.push(`text-align:${st.align}`);
  if (st.lineHeight) out.push(`line-height:${st.lineHeight}`);
  if (st.letterSpacing) out.push(`letter-spacing:${st.letterSpacing}pt`);
  if (st.padding) out.push(`padding:${mm(st.padding)}`);
  if (st.radius) out.push(`border-radius:${mm(st.radius)}`);
  if (st.opacity !== undefined && st.opacity < 1) out.push(`opacity:${num(st.opacity, 1)}`);
  if (st.borderWidth) {
    const b = `${st.borderWidth}pt ${st.borderStyle || 'solid'} ${st.borderColor || ctx.theme.border}`;
    const sides = st.borderSides || 'all';
    const map = {
      all: ['border'], top: ['border-top'], bottom: ['border-bottom'], left: ['border-left'], right: ['border-right'],
      tb: ['border-top', 'border-bottom'], lr: ['border-left', 'border-right'], none: [],
    };
    (map[sides] || ['border']).forEach((p) => out.push(`${p}:${b}`));
  }
  return out.join(';');
}

const hex2 = (o) => Math.round(Math.min(1, Math.max(0, num(o, 0.35))) * 255).toString(16).padStart(2, '0');
/** 'x y blur colour' of a style.shadow (mm + #rrggbbaa), or ''. */
function shadowCss(sh) {
  if (!sh || !(num(sh.opacity, 0.35) > 0)) return '';
  const c = /^#[0-9a-fA-F]{6}/.test(sh.color || '') ? sh.color.slice(0, 7) : '#000000';
  return `${mm(num(sh.x))} ${mm(num(sh.y))} ${mm(num(sh.blur))} ${c}${hex2(sh.opacity)}`;
}

const FITS = { cover: 'cover', fill: 'fill' };
/**
 * A logo / picture filling its box. The picture is the original or its coloured copy (imageLook.js);
 * there is no size limit other than the box. The shadow is a copy behind it that carries the CSS
 * filter, because Chrome prints filtered content at screen resolution and the picture itself must
 * stay sharp.
 */
function pictureHtml(el, src, ctx, position = 'center') {
  const url = preparedImage(src, el.look, { preview: ctx.editor });
  if (!url) {
    if (isAssetRef(src)) ctx.warn?.({ level: 'warning', elementId: el.id, message: `The picture of “${elementTitle(el)}” is not loaded. Check the connection or choose it again from Uploads.` });
    return placeholder(ctx, '[Picture not loaded]');
  }
  const css = `object-fit:${FITS[el.fit] || 'contain'};object-position:${position}`;
  const shadow = shadowCss(el.style?.shadow);
  const under = shadow ? `<img class="bd-pic" aria-hidden="true" src="${esc(url)}" alt="" style="${css};filter:drop-shadow(${shadow})"/>` : '';
  const opacity = num(el.opacity, 1) < 1 ? ` style="opacity:${num(el.opacity, 1)}"` : '';
  return `<div class="bd-pic-box"${opacity}>${under}<img class="bd-pic${el.type === 'logo' ? ' bd-logo-img' : ''}" src="${esc(url)}" alt="" style="${css}"/></div>`;
}

const VALIGN = { top: 'flex-start', middle: 'center', bottom: 'flex-end' };

// ---------------------------------------------------------------------------
// Element renderers -> inner HTML
// ---------------------------------------------------------------------------

// Fixed bill wording in the configured bill language (Settings → Business & Localization). The
// designer canvas keeps the labels as typed so they stay editable.
const lbl = (ctx, text, opts) => (ctx.editor ? esc(text) : billLabel(text, opts));

function placeholder(ctx, text) {
  return ctx.editor ? `<span class="bd-ph">${esc(text)}</span>` : '';
}

function fieldValue(ctx, id) {
  return fieldText(ctx.model, id, ctx.fmt);
}

function textWithTokens(ctx, text) {
  const raw = String(text || '');
  let out = '';
  let last = 0;
  const re = /\{\{\s*([a-zA-Z]+\.[a-zA-Z]+)\s*\}\}/g;
  let m;
  while ((m = re.exec(raw))) {
    out += nl2br(raw.slice(last, m.index));
    const v = FIELD_BY_ID[m[1]] ? fieldValue(ctx, m[1]) : '';
    out += v ? nl2br(v) : placeholder(ctx, `[${FIELD_BY_ID[m[1]]?.label || m[1]}]`);
    last = m.index + m[0].length;
  }
  return out + nl2br(raw.slice(last));
}

function kvRow(label, valueHtml, el, ctx, labelCss) {
  if (el.labelPosition === 'top') {
    return `<div class="bd-k bd-lbl-top" style="${labelCss}">${lbl(ctx, label)}</div><div class="bd-v">${valueHtml}</div>`;
  }
  if (el.labelPosition === 'left') {
    const w = num(el.labelWidth) > 0 ? `width:${mm(el.labelWidth)};flex:0 0 ${mm(el.labelWidth)};` : 'margin-right:1.5mm;';
    return `<div class="bd-kv"><span class="bd-k" style="${w}${labelCss}">${lbl(ctx, label)}</span><span class="bd-v">${valueHtml}</span></div>`;
  }
  return valueHtml;
}

const RENDER = {
  text(el, ctx) {
    const title = el.title ? `<div class="bd-title">${lbl(ctx, el.title)}</div>` : '';
    return `${title}<div>${textWithTokens(ctx, el.text)}</div>`;
  },

  field(el, ctx) {
    const def = FIELD_BY_ID[el.field];
    let value = fieldValue(ctx, el.field);
    if (def?.kind === 'image') {
      return value ? `<img src="${esc(value)}" alt="" style="width:100%;height:100%;object-fit:contain"/>` : placeholder(ctx, def.label);
    }
    let valueHtml;
    if (!value) {
      if (el.hideIfEmpty !== false && !el.emptyText) {
        if (!ctx.editor) return '';
        valueHtml = placeholder(ctx, `[${def?.label || el.field}]`);
      } else {
        valueHtml = esc(el.emptyText || '');
      }
    } else {
      value = `${el.prefix || ''}${value}${el.suffix || ''}`;
      valueHtml = def?.kind === 'multiline' ? nl2br(value)
        : el.field === 'document.title' ? lbl(ctx, value) : esc(value);
    }
    if (!el.label || el.labelPosition === 'none') return `<div class="bd-v">${valueHtml}</div>`;
    return kvRow(el.label, valueHtml, el, ctx, styleCss(el.labelStyle, ctx));
  },

  fieldList(el, ctx) {
    const labelCss = styleCss(el.labelStyle, ctx);
    const rows = (el.fields || []).map((r) => {
      const v = fieldValue(ctx, r.field);
      if (!v && el.hideEmpty !== false && !ctx.editor) return null;
      const def = FIELD_BY_ID[r.field];
      const vHtml = v ? (def?.kind === 'multiline' ? nl2br(v) : esc(v)) : placeholder(ctx, `[${def?.label || r.field}]`);
      return { label: r.label || def?.label || r.field, vHtml };
    }).filter(Boolean);
    if (!rows.length) return '';
    const sep = esc(el.separator ?? ':');
    if (el.layout === 'inline') {
      return rows.map((r) => `<span class="bd-k" style="${labelCss}">${lbl(ctx, r.label)}${sep}</span> <span class="bd-v">${r.vHtml}</span>`).join('<span class="bd-dot"> · </span>');
    }
    const lw = num(el.labelWidth, 24);
    const cell = (r) => `<td class="bd-k" style="${lw > 0 ? `width:${mm(lw)};` : 'white-space:nowrap;padding-right:1mm;'}${labelCss}">${lbl(ctx, r.label)}</td><td class="bd-sep" style="${labelCss}">${sep}</td><td class="bd-v">${r.vHtml}</td>`;
    if (el.layout === 'grid') {
      const trs = [];
      for (let i = 0; i < rows.length; i += 2) {
        trs.push(`<tr>${cell(rows[i])}${rows[i + 1] ? cell(rows[i + 1]) : '<td></td><td></td><td></td>'}</tr>`);
      }
      return `<table class="bd-fl">${trs.join('')}</table>`;
    }
    return `<table class="bd-fl">${rows.map((r) => `<tr>${cell(r)}</tr>`).join('')}</table>`;
  },

  companyBlock(el, ctx) {
    const c = ctx.model.company || {};
    const s = el.show || {};
    const lines = [];
    if (s.name !== false && c.name) {
      lines.push(`<div class="bd-co-name" style="font-size:${r2((el.nameSize || 16) * ctx.scale)}pt;color:${el.nameColor || ctx.theme.primary}">${esc(c.name)}</div>`);
    }
    if (s.tagline && c.tagline) lines.push(`<div class="bd-muted bd-co-tag">${esc(c.tagline)}</div>`);
    if (s.address && c.address) lines.push(`<div>${nl2br(c.address)}</div>`);
    const contact = [s.phone && c.phone && `${lbl(ctx, 'Ph')}: ${esc(c.phone)}`, s.email && c.email && esc(c.email)].filter(Boolean);
    if (contact.length) lines.push(`<div>${contact.join(' &nbsp;·&nbsp; ')}</div>`);
    if (s.website && c.website) lines.push(`<div>${esc(c.website)}</div>`);
    const reg = [s.gstin && c.gstin && isTaxEnabled() && `${lbl(ctx, getTaxRegLabel())}: <b>${esc(c.gstin)}</b>`, s.pan && c.pan && `PAN: ${esc(c.pan)}`].filter(Boolean);
    if (reg.length) lines.push(`<div>${reg.join(' &nbsp;|&nbsp; ')}</div>`);
    return lines.join('') || placeholder(ctx, '[Company details — fill in Store Profile]');
  },

  partyBlock(el, ctx) {
    const p = ctx.model.party || ctx.model.customer || {};
    const s = el.show || {};
    const shipping = el.variant === 'shipping';
    const lines = [];
    const title = el.title || p.label || 'Bill To';
    if (s.title !== false) lines.push(`<div class="bd-party-title">${lbl(ctx, title)}</div>`);
    if (s.name !== false && p.name) lines.push(`<div class="bd-party-name">${esc(p.name)}</div>`);
    if (s.code && p.code) lines.push(`<div class="bd-muted">ID: ${esc(p.code)}</div>`);
    if (s.phone && p.phone) lines.push(`<div>${lbl(ctx, 'Ph')}: ${esc(p.phone)}</div>`);
    if (s.email && p.email) lines.push(`<div>${esc(p.email)}</div>`);
    const addr = shipping ? p.shippingAddress : p.address;
    if (s.address !== false) {
      if (addr) lines.push(`<div>${nl2br(addr)}</div>`);
      else if (shipping) lines.push(placeholder(ctx, '[No shipping address on this document]'));
    }
    if (s.gstin && p.gstin && isTaxEnabled()) lines.push(`<div>${lbl(ctx, getTaxRegLabel())}: <b>${esc(p.gstin)}</b></div>`);
    return lines.join('');
  },

  logo(el, ctx) {
    const c = ctx.model.company || {};
    // A template may carry its own logo; otherwise the store's.
    const src = el.src || c.logoDataUrl;
    // Store-level alignment (Store & Clinic Profile) overrides the element's own.
    const align = c.logoAlign || el.style?.align || 'left';
    const justify = { left: 'flex-start', center: 'center', right: 'flex-end' }[align] || 'flex-start';
    if (!src) {
      if (ctx.editor) return '<div class="bd-ph-box">LOGO<br/><small>Logo &amp; Branding</small></div>';
      // No logo (none uploaded, or printing it is switched off): print the store name in its
      // place unless the template already prints it, so the header keeps its identity and shape.
      if (!c.name || ctx.nameElsewhere) return '';
      const size = Math.max(7, Math.min(16, num(el.h, 10) * 1.3));
      return `<div class="bd-logo-box" style="justify-content:${justify}"><div class="bd-logo-text" style="text-align:${align};font-size:${r2(size)}pt;color:${ctx.theme.primary}">${esc(c.name)}</div></div>`;
    }
    const pos = { left: 'left center', center: 'center', right: 'right center' }[align] || 'left center';
    return pictureHtml(el, src, ctx, pos);
  },

  image(el, ctx) {
    if (!el.src) return ctx.editor ? '<div class="bd-ph-box">IMAGE<br/><small>Upload in properties</small></div>' : '';
    return pictureHtml(el, el.src, ctx);
  },

  totals(el, ctx) {
    const fmt = fmtWithCurrency(ctx.fmt, ctx.model);
    const rows = [];
    const ps = ctx.model.totals?.purchaseSummary;
    if (ps) {
      // Purchase bill: Lens / Other sub-totals, then only Total Quantity and the Final Total.
      const qty = (q) => formatNumber(q, { decimals: q % 1 ? 2 : 0, thousands: 'none' });
      (ps.sections || []).forEach((g) => rows.push({ label: `${g.label} (Qty ${qty(g.qty)})`, value: formatMoney(g.amount, fmt), key: 'section' }));
      rows.push({ label: 'Total Quantity', value: qty(ps.totalQty), key: 'totalQty' });
      const g = rawField(ctx.model, 'totals.grandTotal');
      rows.push({ label: 'Final Total Amount', value: g === null ? '—' : formatMoney(g, fmt), grand: true });
    }
    if (!ps) (el.rows || []).forEach((r) => {
      const meta = TOTALS_ROW_BY_KEY[r.key];
      if (!meta) return;
      if (SPLIT_KEYS.has(r.key) && !isGstSplit()) return; // CGST / SGST / IGST are India-only
      const v = rawField(ctx.model, `totals.${r.key}`);
      const label = taxText(r.label || meta.label);
      if (v === null) {
        // Known-unknown: an "always" row shows a dash rather than a made-up 0.00.
        if (r.always || meta.grand) rows.push({ label, value: '—', grand: meta.grand });
        return;
      }
      if (v === 0 && !r.always && !meta.grand) return;
      const value = meta.negative && v > 0 ? `− ${formatMoney(v, fmt)}` : formatMoney(v, fmt);
      rows.push({ label, value, grand: meta.grand, key: r.key });
    });
    if (!rows.length) return placeholder(ctx, '[No totals on this document]');
    const gs = styleCss({ fontWeight: 800, ...(el.grandStyle || {}) }, ctx, { scale: ctx.scale });
    return `<table class="bd-totals">${rows.map((r) => (r.grand
      ? `<tr class="bd-grand"${el.divider !== false ? ` style="border-top:0.8pt solid ${ctx.theme.primary}"` : ''}><td style="${gs}">${lbl(ctx, r.label)}</td><td class="bd-r" style="${gs}">${esc(r.value)}</td></tr>`
      : `<tr data-k="${r.key}"><td>${lbl(ctx, r.label)}</td><td class="bd-r">${esc(r.value)}</td></tr>`)).join('')}</table>`;
  },

  taxSummary(el, ctx) {
    const items = ctx.model.items || [];
    const fmt = fmtWithCurrency(ctx.fmt, ctx.model);
    const usable = items.length && items.every((it) => it.taxAmount !== null && it.taxAmount !== undefined && it.taxPercent !== null && it.taxPercent !== undefined);
    if (!isTaxEnabled() && !(Number(rawField(ctx.model, 'totals.tax')) > 0)) return '';
    if (!usable) return placeholder(ctx, '[Tax summary needs per-line tax on the document]');
    const groups = new Map();
    items.forEach((it) => {
      const key = `${el.showHsn ? it.hsn || '-' : ''}|${it.taxPercent}`;
      const g = groups.get(key) || { hsn: it.hsn || '-', rate: it.taxPercent, tax: 0, lines: 0 };
      g.tax += Number(it.taxAmount) || 0;
      g.lines += 1;
      groups.set(key, g);
    });
    const list = [...groups.values()].sort((a, b) => a.rate - b.rate);
    const sum = Math.round(list.reduce((s, g) => s + g.tax, 0) * 100) / 100;
    const docTax = rawField(ctx.model, 'totals.tax');
    if (docTax !== null && Math.abs(docTax - sum) > 0.011) {
      ctx.warn?.({ level: 'info', elementId: el.id, message: `Tax summary lines add up to ${formatMoney(sum, fmt)} but the document's tax is ${formatMoney(docTax, fmt)} (bill-level adjustments) — the totals block shows the document figure.` });
    }
    const head = `<tr>${el.showHsn ? '<th>HSN</th>' : ''}<th>${esc(getTaxLabel())} %</th><th class="bd-r">Lines</th><th class="bd-r">${esc(getTaxLabel())} amount</th></tr>`;
    const body = list.map((g) => `<tr>${el.showHsn ? `<td>${esc(g.hsn)}</td>` : ''}<td>${esc(formatNumber(g.rate, { decimals: g.rate % 1 ? 2 : 0 }))}%</td><td class="bd-r">${g.lines}</td><td class="bd-r">${esc(formatMoney(g.tax, fmt))}</td></tr>`).join('');
    return `<table class="bd-taxsum"><thead>${head}</thead><tbody>${body}</tbody><tfoot><tr><td colspan="${el.showHsn ? 3 : 2}">Total of lines</td><td class="bd-r">${esc(formatMoney(sum, fmt))}</td></tr></tfoot></table>`;
  },

  payment(el, ctx) {
    const s = el.show || {};
    const m = ctx.model;
    const fmt = fmtWithCurrency(ctx.fmt, m);
    const rows = [];
    if (s.method && m.payment?.method) rows.push(['Method', esc(m.payment.method)]);
    if (s.reference && m.payment?.reference) rows.push(['Reference', esc(m.payment.reference)]);
    if (s.splits && (m.payment?.splits || []).length > 1) {
      rows.push(['Split', m.payment.splits.map((x) => `${esc(x.mode)} ${esc(formatMoney(x.amount, fmt))}`).join(', ')]);
    }
    const paid = rawField(m, 'totals.paid');
    const bal = rawField(m, 'totals.balance');
    if (s.paid && paid !== null) rows.push(['Paid', esc(formatMoney(paid, fmt))]);
    if (s.balance && bal !== null) rows.push(['Balance', esc(formatMoney(bal, fmt))]);
    if (s.status && m.payment?.status) rows.push(['Status', esc(m.payment.status)]);
    if (s.bank && m.company?.bankDetails) rows.push(['Bank', nl2br(m.company.bankDetails)]);
    if (s.upi && m.company?.upiId) rows.push(['UPI', esc(m.company.upiId)]);
    if (!rows.length) return placeholder(ctx, '[No payment details on this document]');
    const title = el.title ? `<div class="bd-title">${lbl(ctx, el.title)}</div>` : '';
    return `${title}<table class="bd-fl">${rows.map(([k, v]) => `<tr><td class="bd-k" style="width:17mm">${lbl(ctx, k)}</td><td class="bd-v">${v}</td></tr>`).join('')}</table>`;
  },

  barcode(el, ctx) {
    const value = String(rawField(ctx.model, el.field || 'document.number') ?? '').trim();
    if (!value) return placeholder(ctx, '[Barcode — no value]');
    const enc = encodeBarcode('CODE128', value);
    if (enc.error) {
      ctx.warn?.({ level: 'warning', elementId: el.id, message: `Barcode: ${enc.error}` });
      return ctx.editor ? `<span class="bd-ph">${esc(enc.error)}</span>` : esc(value);
    }
    const textH = el.showText !== false ? Math.min(3.2, el.h * 0.3) : 0;
    const q = 10;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-q} 0 ${enc.modules + 2 * q} 1" preserveAspectRatio="none" style="display:block;width:100%;height:${mm(Math.max(1, el.h - textH))}" shape-rendering="crispEdges"><path d="${enc.path}" fill="#000000"/></svg>`;
    const moduleMm = el.w / (enc.modules + 2 * q);
    if (moduleMm < 0.19) ctx.warn?.({ level: 'warning', elementId: el.id, message: `Barcode bars are ${r2(moduleMm)} mm wide — widen the barcode to at least ${r2(0.19 * (enc.modules + 2 * q))} mm so scanners can read it.` });
    return `${svg}${textH ? `<div class="bd-bc-text" style="font-size:${r2(Math.max(5, textH / PT_TO_MM * 0.8))}pt">${esc(value)}</div>` : ''}`;
  },

  qr(el, ctx) {
    const m = ctx.model;
    let value = '';
    if (el.source === 'upi') {
      const upi = m.company?.upiId;
      if (!upi) return placeholder(ctx, '[Set a UPI ID in Logo & Branding]');
      const bal = rawField(m, 'totals.balance');
      const payable = bal !== null && bal > 0 ? bal : rawField(m, 'totals.grandTotal');
      value = `upi://pay?pa=${encodeURIComponent(upi)}&pn=${encodeURIComponent(m.company?.name || '')}${payable !== null && payable > 0 ? `&am=${payable.toFixed(2)}` : ''}&cu=INR&tn=${encodeURIComponent(m.document?.number || '')}`;
    } else if (el.source === 'custom') {
      value = String(el.customText || '').replace(/\{\{\s*([a-zA-Z]+\.[a-zA-Z]+)\s*\}\}/g, (_, id) => fieldValue(ctx, id));
    } else {
      value = String(rawField(m, el.field || 'document.number') ?? '');
    }
    value = value.trim();
    if (!value) return placeholder(ctx, '[QR — no value]');
    try {
      const qr = QRCode.create(value, { errorCorrectionLevel: 'M' });
      const n = qr.modules.size;
      const d = qr.modules.data;
      let path = '';
      for (let y = 0; y < n; y += 1) for (let x = 0; x < n; x += 1) if (d[y * n + x]) path += `M${x} ${y}h1v1h-1z`;
      const size = Math.min(el.w, el.h);
      const pos = { left: 'margin-right:auto', right: 'margin-left:auto', center: 'margin:0 auto' }[el.style?.align || 'center'];
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -2 ${n + 4} ${n + 4}" style="display:block;width:${mm(size)};height:${mm(size)};${pos}" shape-rendering="crispEdges"><path d="${path}" fill="#000000"/></svg>`;
    } catch {
      ctx.warn?.({ level: 'warning', elementId: el.id, message: 'QR code: the value is too long to encode.' });
      return placeholder(ctx, '[QR value too long]');
    }
  },

  signature(el, ctx) {
    const co = el.showCompany !== false && ctx.model.company?.name ? `<div class="bd-sign-co">For ${esc(ctx.model.company.name)}</div>` : '<div></div>';
    const img = el.src ? `<img src="${esc(preparedImage(el.src, null))}" alt="" style="max-height:55%;max-width:100%;object-fit:contain;align-self:center"/>` : '';
    const line = `<div class="bd-sign-label"${el.showLine !== false ? ` style="border-top:0.6pt solid ${ctx.theme.text}"` : ''}>${lbl(ctx, el.label || '')}</div>`;
    return `<div class="bd-sign">${co}${img}${line}</div>`;
  },

  line(el) {
    const b = `${num(el.thickness, 0.5)}pt ${el.lineStyle || 'solid'} ${el.color || '#0f172a'}`;
    return el.orientation === 'v'
      ? `<div style="position:absolute;top:0;bottom:0;left:50%;border-left:${b}"></div>`
      : `<div style="position:absolute;left:0;right:0;top:50%;border-top:${b}"></div>`;
  },

  box() { return ''; },

  pageNumber(el, ctx) {
    return esc(String(el.format || 'Page {page} of {pages}').replace('{page}', ctx.pageNo || 1).replace('{pages}', ctx.pageCount || 1));
  },
};

/** Should the element print on this document? (hidden flag + optional visibility condition) */
export function elementVisible(el, model) {
  if (el.hidden) return false;
  if (el.visibleIf) {
    const v = rawField(model, el.visibleIf);
    if (blank(v) || v === 0) return false;
  }
  return true;
}

function elementBox(el, ctx, scale = 1) {
  const st = el.style || {};
  const elCtx = { ...ctx, scale };
  const inner = (RENDER[el.type] || (() => ''))(el, elCtx);
  const nowrap = st.wrap === false ? ' bd-nowrap' : '';
  const css = [
    `left:${mm(el.x)}`, `top:${mm(el.y)}`, `width:${mm(el.w)}`, `height:${mm(el.h)}`,
    `justify-content:${VALIGN[st.valign || 'top']}`,
    styleCss(st, ctx, { scale }),
    num(el.rotation) ? `transform:rotate(${r2(num(el.rotation))}deg)` : '',
    // Pictures shadow their own outline (pictureHtml); every other element shadows its box.
    st.shadow && !PICTURE_TYPES.includes(el.type) ? `box-shadow:${shadowCss(st.shadow) || 'none'}` : '',
    st.shadow && PICTURE_TYPES.includes(el.type) ? 'overflow:visible' : '',
  ].filter(Boolean).join(';');
  return `<div class="bd-el bd-${el.type}${nowrap}" data-el="${esc(el.id)}" style="${css}"><div class="bd-in">${inner}</div></div>`;
}

// ---------------------------------------------------------------------------
// Items table
// ---------------------------------------------------------------------------

const TAX_COLUMNS = new Set(['taxPercent', 'taxAmount']);
const SPLIT_KEYS = new Set(['cgst', 'sgst', 'igst']);

// Tax switched off (Settings → Tax Configuration) hides the tax columns — unless this document
// was itself billed with tax, which then still prints so its lines add up.
function visibleColumns(table, model) {
  const hideTax = !isTaxEnabled() && !(Number(rawField(model || {}, 'totals.tax')) > 0);
  return (table.columns || []).filter((c) => c.visible !== false && COLUMN_BY_KEY[c.key] && !(hideTax && TAX_COLUMNS.has(c.key)));
}

// Amounts / quantities never wrap mid-number ("₹1,000." + "00" on the next line).
const NUMERIC = new Set(['money', 'qty', 'percent', 'index']);

function cellValue(col, item, index, ctx, table, cols) {
  const fmt = { ...fmtWithCurrency(ctx.fmt, ctx.model), ...(table.currencyInTable === false ? { currencySymbol: '' } : {}) };
  const decimals = col.decimals ?? fmt.decimals;
  const has = (k) => cols.some((c) => c.key === k);
  switch (col.key) {
    case 'modelNo': return esc(item.modelNo || '');
    case 'slno': return String(index + 1);
    case 'name': {
      let html = `<div class="bd-item-name">${esc(item.name)}</div>`;
      const subs = [];
      if (table.showBrand && item.brand && !has('brand')) subs.push(esc(item.brand));
      if (table.showVariant && item.variant && !has('variant') && !has('size') && !has('color')) subs.push(esc(item.variant));
      if (table.showSku && item.sku && !has('sku')) subs.push(`SKU ${esc(item.sku)}`);
      if (subs.length) html += `<div class="bd-sub">${subs.join(' · ')}</div>`;
      if (table.showPower !== false && item.power && !has('power')) html += `<div class="bd-sub bd-power">${esc(item.power)}</div>`;
      if (item.lensQty) {
        const each = item.rate !== null && item.rate !== undefined ? ` @ ${esc(formatMoney(item.rate, fmt))} per ${unitWord(item.qtyUnit)}` : '';
        html += `<div class="bd-sub bd-lens">${esc(item.lensQty)}${each}</div>`;
      }
      return html;
    }
    case 'qty':
    case 'freeQty': {
      const v = item[col.key];
      if (v === null || v === undefined || v === '') return '';
      const n = Number(v);
      const shown = Number.isFinite(n) ? esc(formatNumber(n, { decimals: n % 1 ? 2 : 0, thousands: 'none' })) : esc(v);
      // A lens line's qty names its unit ("1 Pair") unless a Unit column already does. On a roll
      // receipt the narrow Qty column can't hold "1 Pair" (it ran into the Rate column); the line
      // under the item name already reads "1 Pair (2 Lenses) @ … per Pair", so the number is enough.
      const unitHere = col.key === 'qty' && item.qtyUnit && !has('unit') && !(ctx.thermal && item.lensQty);
      return unitHere ? `${shown} ${esc(unitWord(item.qtyUnit, n))}` : shown;
    }
    case 'rate': {
      if (item.rate === null || item.rate === undefined || item.rate === '') return '';
      const rate = esc(formatMoney(item.rate, { ...fmt, decimals }));
      return item.qtyUnit ? `${rate}<div class="bd-sub">per ${esc(unitWord(item.qtyUnit))}</div>` : rate;
    }
    case 'discount': {
      if (item.discount !== null && item.discount !== undefined) return esc(formatMoney(item.discount, { ...fmt, decimals }));
      return item.discountPercent ? `${esc(formatNumber(item.discountPercent, { decimals: item.discountPercent % 1 ? 2 : 0 }))}%` : '';
    }
    default: break;
  }
  const kind = COLUMN_BY_KEY[col.key]?.kind;
  const v = item[col.key];
  if (v === null || v === undefined || v === '') return '';
  if (kind === 'money') return esc(formatMoney(v, { ...fmt, decimals }));
  if (kind === 'percent') return `${esc(formatNumber(v, { decimals: Number(v) % 1 ? 2 : 0 }))}%`;
  if (kind === 'date') return esc(formatDate(v, fmt.dateFormat));
  return esc(v);
}

export function tableHtml(model, rows, startIndex, table, ctx, { header = true, fillerMm = 0, totalRow = false } = {}) {
  const cols = visibleColumns(table, ctx.model);
  if (!cols.length) return '';
  const totalW = cols.reduce((s, c) => s + num(c.width, 10), 0) || 1;
  const colgroup = `<colgroup>${cols.map((c) => `<col style="width:${r2((num(c.width, 10) / totalW) * 100)}%"/>`).join('')}</colgroup>`;
  const hs = table.headerStyle || {};
  const thCss = styleCss({ ...hs, bg: hs.bg || ctx.theme.headerBg, color: hs.color || ctx.theme.headerText }, ctx);
  const thead = header ? `<thead><tr>${cols.map((c) => `<th style="text-align:${c.align || 'left'};${thCss}">${lbl(ctx, taxText(c.label ?? COLUMN_BY_KEY[c.key].label), { stack: true })}</th>`).join('')}</tr></thead>` : '';
  let body;
  if (!rows.length && startIndex === 0) {
    body = `<tr class="bd-row"><td colspan="${cols.length}" class="bd-empty">${lbl(ctx, table.emptyText || 'No items')}</td></tr>`;
  } else {
    body = rows.map((item, i) => {
      const idx = startIndex + i;
      const zebra = table.zebra && idx % 2 === 1 ? ` style="background:${table.zebraColor || '#f8fafc'}"` : '';
      return `<tr class="bd-row" data-row="${idx}"${zebra}>${cols.map((c) => `<td${NUMERIC.has(COLUMN_BY_KEY[c.key]?.kind) ? ' class="bd-num"' : ''} style="text-align:${c.align || 'left'}">${cellValue(c, item, idx, ctx, table, cols)}</td>`).join('')}</tr>`;
    }).join('');
  }
  if (fillerMm > 0.5) {
    body += `<tr class="bd-filler">${cols.map(() => `<td style="height:${mm(fillerMm)};padding:0"></td>`).join('')}</tr>`;
  }
  if (totalRow) {
    const q = rawField(model, 'totals.totalQty');
    body += `<tr class="bd-total-row">${cols.map((c, i) => {
      if (c.key === 'qty') return `<td style="text-align:${c.align || 'center'}">${q === null ? '' : esc(formatNumber(q, { decimals: q % 1 ? 2 : 0, thousands: 'none' }))}</td>`;
      return i === 0 ? '<td>Total</td>' : '<td></td>';
    }).join('')}</tr>`;
  }
  return `<table class="bd-table bd-b-${table.borders || 'rows'}">${colgroup}${thead}<tbody>${body}</tbody></table>`;
}

function tableCss(table, theme) {
  const bc = table.borderColor || theme.border;
  const pad = `${mm(num(table.rowPadding, 1.6))} ${mm(num(table.cellPadX, 1.3))}`;
  const bs = table.bodyStyle || {};
  const base = [
    `.bd-table{width:100%;border-collapse:collapse;table-layout:fixed}`,
    `.bd-table th,.bd-table td{padding:${pad};vertical-align:top;overflow-wrap:anywhere;word-break:break-word}`,
    `.bd-table td{${[bs.fontSize && `font-size:${bs.fontSize}pt`, bs.color && `color:${bs.color}`, bs.fontFamily && bs.fontFamily !== 'inherit' && `font-family:${bs.fontFamily}`, bs.lineHeight && `line-height:${bs.lineHeight}`].filter(Boolean).join(';')}}`,
    `.bd-table th{font-weight:700}`,
    `.bd-table td.bd-num,.bd-table th.bd-num{white-space:nowrap}`,
    `.bd-table .bd-empty{text-align:center;color:${theme.muted};font-style:italic}`,
    `.bd-table .bd-total-row td{font-weight:700;border-top:0.8pt solid ${bc}}`,
  ];
  const b = `0.5pt solid ${bc}`;
  switch (table.borders) {
    case 'grid': base.push(`.bd-table th,.bd-table td{border:${b}}`); break;
    case 'outer': base.push(`.bd-table{border:${b}}`, `.bd-table th{border-bottom:${b}}`, `.bd-table td+td,.bd-table th+th{border-left:${b}}`); break;
    case 'header': base.push(`.bd-table th{border-bottom:0.8pt dashed ${bc};border-top:0.8pt dashed ${bc}}`); break;
    case 'none': break;
    default: base.push(`.bd-table td{border-bottom:${b}}`, `.bd-table th{border-bottom:${b}}`, `.bd-table .bd-filler td{border-bottom:none}`);
  }
  return base.join('\n');
}

// ---------------------------------------------------------------------------
// Stylesheet
// ---------------------------------------------------------------------------

export function billCss(cfg, theme) {
  const t = theme;
  return `
${BILL_I18N_CSS}
.bd-root{color:${t.text};font-family:${t.fontFamily};font-size:${t.fontSize}pt;line-height:${t.lineHeight};-webkit-print-color-adjust:exact;print-color-adjust:exact;text-align:left}
.bd-root *,.bd-root *::before,.bd-root *::after{box-sizing:border-box;margin:0;padding:0}
.bd-root .bd-page{position:relative;background:${cfg.page?.background || '#ffffff'};overflow:hidden}
.bd-root .bd-content{position:absolute}
.bd-root .bd-band{position:absolute;left:0;width:100%}
.bd-root .bd-items{position:absolute;left:0;width:100%}
.bd-root .bd-rx{position:absolute;left:0;width:100%}
.bd-root .bd-el{position:absolute;overflow:hidden;display:flex;flex-direction:column}
.bd-root .bd-el>.bd-in{width:100%;overflow-wrap:anywhere;word-break:break-word}
.bd-root .bd-nowrap>.bd-in{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bd-root .bd-line>.bd-in,.bd-root .bd-box>.bd-in{position:absolute;inset:0}
.bd-root .bd-logo>.bd-in,.bd-root .bd-image>.bd-in,.bd-root .bd-signature>.bd-in{height:100%}
.bd-root img{-webkit-print-color-adjust:exact;print-color-adjust:exact}
.bd-root .bd-logo-box{display:flex;align-items:center;width:100%;height:100%;overflow:hidden}
.bd-root .bd-pic-box{position:relative;width:100%;height:100%}
.bd-root .bd-pic{position:absolute;inset:0;display:block;width:100%;height:100%}
.bd-root .bd-page-pic{position:absolute;left:0;top:0;width:100%;height:100%;object-fit:fill}
.bd-root .bd-logo-text{width:100%;font-weight:800;line-height:1.15;overflow:hidden;overflow-wrap:anywhere}
.bd-root .bd-muted{color:${t.muted}}
.bd-root .bd-title{font-weight:700;color:${t.primary};margin-bottom:0.6mm;font-size:1.02em}
.bd-root .bd-kv{display:flex;align-items:baseline}
.bd-root .bd-k{color:${t.muted}}
.bd-root .bd-lbl-top{font-size:0.82em;text-transform:uppercase;letter-spacing:0.3pt;font-weight:700;margin-bottom:0.3mm}
.bd-root .bd-ph{color:#94a3b8;font-style:italic}
.bd-root .bd-ph-box{border:1px dashed #94a3b8;color:#94a3b8;font-size:7pt;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;width:100%;height:100%;line-height:1.2}
.bd-root .bd-fl{width:100%;border-collapse:collapse}
.bd-root .bd-fl td{padding:0.25mm 0;vertical-align:top}
.bd-root .bd-fl .bd-sep{width:2.2mm;text-align:center}
.bd-root .bd-co-name{font-weight:800;line-height:1.15;letter-spacing:0.2pt;margin-bottom:0.5mm}
.bd-root .bd-co-tag{font-size:0.86em;text-transform:uppercase;letter-spacing:0.4pt;font-weight:600}
.bd-root .bd-party-title{font-size:0.8em;text-transform:uppercase;letter-spacing:0.4pt;font-weight:700;color:${t.muted};margin-bottom:0.4mm}
.bd-root .bd-party-name{font-weight:700;font-size:1.08em}
.bd-root .bd-totals{width:100%;border-collapse:collapse}
.bd-root .bd-totals td{padding:0.55mm 0}
.bd-root .bd-totals .bd-grand td{padding-top:1.2mm}
.bd-root .bd-r{text-align:right;white-space:nowrap}
.bd-root .bd-taxsum{width:100%;border-collapse:collapse}
.bd-root .bd-taxsum th,.bd-root .bd-taxsum td{border:0.5pt solid ${t.border};padding:0.5mm 1mm;text-align:left}
.bd-root .bd-taxsum th{background:${t.border}33;font-weight:700}
.bd-root .bd-taxsum tfoot td{font-weight:700}
.bd-root .bd-taxsum .bd-r{text-align:right}
.bd-root .bd-sign{display:flex;flex-direction:column;justify-content:space-between;height:100%}
.bd-root .bd-sign-co{font-weight:600}
.bd-root .bd-sign-label{padding-top:0.8mm;font-weight:700}
.bd-root .bd-bc-text{text-align:center;letter-spacing:0.5pt;line-height:1.1;margin-top:0.3mm}
.bd-root .bd-sub{font-size:0.86em;color:${t.muted}}
.bd-root .bd-power{color:${t.primary};font-weight:700}
.bd-root .bd-lens{font-weight:700}
.bd-root .bd-more{margin-top:1mm;padding:1mm;border:1px dashed #94a3b8;color:#64748b;font-size:7.5pt;text-align:center;font-style:italic}
${tableCss(cfg.bands.items.table, t)}
`;
}

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------

// One hidden, same-origin <iframe> reused by every measurement (layoutBill is synchronous, so
// measurements never interleave).
let measureFrame = null;

/** The measuring document: a blank page holding ONLY the bill's CSS — the same environment as the
 *  print window and the preview <iframe>. Null when the browser refuses (very old / locked down). */
function measuringDocument(css, widthMm) {
  try {
    if (!measureFrame || !measureFrame.isConnected || !measureFrame.contentDocument) {
      measureFrame?.remove();
      measureFrame = document.createElement('iframe');
      measureFrame.setAttribute('aria-hidden', 'true');
      measureFrame.setAttribute('tabindex', '-1');
      measureFrame.title = 'bill-measure';
      measureFrame.style.cssText = 'position:fixed;left:-30000px;top:0;width:1600px;height:1200px;border:0;visibility:hidden;pointer-events:none;';
      document.body.appendChild(measureFrame);
    }
    const doc = measureFrame.contentDocument;
    doc.open();
    doc.write(`<!DOCTYPE html><html ${billHtmlAttrs({ flip: false })}><head><meta charset="utf-8"/><style>html,body{margin:0;padding:0;background:#ffffff}${css}</style></head>`
      + `<body><div class="bd-root"><div class="bd-mbox" style="position:relative;width:${widthMm}mm"></div></div></body></html>`);
    doc.close();
    const box = doc.querySelector('.bd-mbox');
    return box ? { doc, box } : null;
  } catch {
    return null;
  }
}

/** Measures rendered heights in a real browser layout.
 *
 *  Measurement happens in a private blank document that carries only the bill's own CSS, so the
 *  numbers match the print window and the preview exactly. (It used to measure inside the app's
 *  page, whose inherited styles — MUI's body letter-spacing, `text-rendering: optimizeLegibility`,
 *  `font-synthesis: none` — leaked into the measured text: rows and boxes were sized for text that
 *  was wider / differently kerned than the text that was actually printed, so the paper showed
 *  clipped or shifted text and different page breaks than the layout had planned.)
 *  Fallback: a host <div> in the page with every inherited property reset (`all: initial`). */
export function createDomMeasurer(css, widthMm) {
  if (typeof document === 'undefined' || !document.body) return null;
  const isolated = measuringDocument(css, widthMm);
  let host = null;
  let box;
  let view = window;
  if (isolated) {
    ({ box } = isolated);
    view = isolated.doc.defaultView || window;
  } else {
    host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'all:initial;display:block;position:absolute;left:-30000px;top:0;visibility:hidden;pointer-events:none;';
    host.innerHTML = `<style>${css}</style><div class="bd-root"><div class="bd-mbox" style="position:relative;width:${widthMm}mm"></div></div>`;
    document.body.appendChild(host);
    box = host.querySelector('.bd-mbox');
  }
  const getComputedStyle = (el) => view.getComputedStyle(el);
  const toMm = (px) => px / PX_PER_MM;
  return {
    isolated: !!isolated,
    table(html, _rows, _cols, tableW) {
      box.style.width = `${tableW || widthMm}mm`;
      box.innerHTML = html;
      const head = box.querySelector('thead');
      const rows = [...box.querySelectorAll('tbody > tr')];
      const out = { thead: head ? toMm(head.getBoundingClientRect().height) : 0, rows: rows.map((r) => toMm(r.getBoundingClientRect().height)) };
      box.innerHTML = '';
      box.style.width = `${widthMm}mm`;
      return out;
    },
    /** Height (mm) of a flow block — its own bottom margin included (that is the gap below it). */
    block(html) {
      box.innerHTML = html;
      const el = box.firstElementChild;
      const h = el ? toMm(el.getBoundingClientRect().height + (parseFloat(getComputedStyle(el).marginBottom) || 0)) : 0;
      box.innerHTML = '';
      return h;
    },
    /** -> {fits, scale}: largest scale (1 → 0.5) at which the element's content fits its box. */
    fit(renderAt, { shrink }) {
      const test = (scale) => {
        box.innerHTML = renderAt(scale);
        const el = box.firstElementChild;
        const inner = el?.firstElementChild;
        if (!el || !inner) return true;
        // Lift the element out of its band offset so measuring is position-independent.
        el.style.left = '0';
        el.style.top = '0';
        const cs = getComputedStyle(el);
        const availH = el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
        const availW = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        return inner.scrollHeight <= availH + 1.5 && inner.scrollWidth <= availW + 1.5;
      };
      let fits = test(1);
      let scale = 1;
      if (!fits && shrink) {
        for (let s = 0.95; s >= 0.5; s -= 0.05) {
          if (test(s)) { scale = r2(s); fits = true; break; }
        }
        if (!fits) scale = 0.5;
      }
      box.innerHTML = '';
      return { fits, scale };
    },
    // The shared frame stays (re-filled on the next measurement); only the fallback host goes.
    dispose() { if (host) host.remove(); else box.innerHTML = ''; },
  };
}

/** DOM-free estimate (tests / server). Approximates wrapped lines from character counts. */
export function createEstimateMeasurer(theme, table, contentW) {
  const lineMm = (pt, lh) => pt * PT_TO_MM * lh;
  return {
    table(_html, rows = [], cols = [], tableW = contentW) {
      const hs = table.headerStyle?.fontSize || theme.fontSize;
      const bs = table.bodyStyle?.fontSize || theme.fontSize;
      const pad = num(table.rowPadding, 1.6) * 2;
      const totalW = cols.reduce((s, c) => s + num(c.width, 10), 0) || 1;
      const nameCol = cols.find((c) => c.key === 'name');
      const nameW = nameCol ? (num(nameCol.width, 10) / totalW) * tableW - 2.6 : tableW;
      const charsPerLine = Math.max(4, nameW / (bs * PT_TO_MM * 0.52));
      return {
        thead: lineMm(hs, 1.3) * (billLanguage().mode === 'BILINGUAL' ? 2.1 : 1) + pad,
        rows: rows.map((it) => {
          let lines = Math.ceil(String(it.name || '').length / charsPerLine) || 1;
          if (table.showPower !== false && it.power) lines += Math.ceil(it.power.length / charsPerLine) * 0.9;
          if (it.lensQty) lines += 0.9;
          if ((table.showBrand && it.brand) || (table.showVariant && it.variant)) lines += 0.9;
          return lineMm(bs, theme.lineHeight || 1.3) * lines + pad;
        }),
      };
    },
    block: (html) => estimateBlockMm(html, theme),
    fit() { return { fits: true, scale: 1 }; },
    dispose() {},
  };
}

/** DOM-free height of the Prescription box: a title line, the header row and three body rows. */
function estimateBlockMm(html, theme) {
  if (!html) return 0;
  const line = num(theme.fontSize, 9) * PT_TO_MM;
  const rows = (String(html).match(/<tr/g) || []).length;
  return r2(line * 1.6 + rows * (line * 1.9 + 2.2) + 2.6);
}

// ---------------------------------------------------------------------------
// Layout / pagination
// ---------------------------------------------------------------------------

/**
 * Pure pagination over measured heights (mm). Returns page descriptors:
 *   { showHeader, table: {start, end, top, header, filler} | null, summaryTop | null, footerTop }
 */
export function paginate({ contentH, thermal, hH, hS, hF, items, mt, mb, thead, rows, headerOnEveryPage, summaryAt, fillPage, rxH = 0 }) {
  const SAFETY = 0.6;
  const pages = [];
  // rxH: the Prescription box (Sales Orders / Invoices) — first page only, between the header
  // and the items table; page 1's table starts that much lower. rxTop is where it is drawn.
  const rx = rxH > 0 ? rxH : 0;
  const rxTop = rx ? hH + (items ? mt : 0) : null;
  if (thermal) {
    const tableH = items ? thead + rows.reduce((s, h) => s + h, 0) : 0;
    const tableTop = hH + (items ? mt : 0) + rx;
    const summaryTop = tableTop + tableH + (items ? mb : 0);
    pages.push({
      showHeader: true,
      rxTop,
      table: items ? { start: 0, end: rows.length, top: tableTop, header: true, filler: 0 } : null,
      summaryTop,
      footerTop: summaryTop + hS,
    });
    return { pages, height: summaryTop + hS + hF };
  }
  const footerTop = contentH - hF;
  const headerOn = (i) => i === 0 || headerOnEveryPage;
  const placeSummary = (page, after) => {
    page.summaryTop = summaryAt === 'page-bottom' ? footerTop - hS : after;
  };
  if (!items) {
    const p = { showHeader: true, rxTop, table: null, summaryTop: null, footerTop };
    placeSummary(p, hH + rx);
    pages.push(p);
    return { pages };
  }
  let i = 0;
  const n = rows.length;
  // An empty document still draws the table header + an "no items" row.
  const rowsH = n ? rows : [rows[0] ?? 0];
  const total = n || 1;
  while (i < total || !pages.length) {
    const pIdx = pages.length;
    const top = (headerOn(pIdx) ? hH : 0) + mt + (pIdx === 0 ? rx : 0);
    const room = footerTop - top - thead - SAFETY;
    let used = 0;
    const start = i;
    while (i < total && (used + rowsH[i] <= room || i === start)) {
      used += rowsH[i];
      i += 1;
    }
    const page = { showHeader: headerOn(pIdx), rxTop: pIdx === 0 ? rxTop : null, table: { start, end: n ? i : 0, top, header: true, filler: 0 }, summaryTop: null, footerTop };
    pages.push(page);
    const tableBottom = top + thead + used;
    if (i < total) {
      // Continuation page: "fill page" carries the column rules down to the footer.
      if (fillPage) page.table.filler = Math.max(0, footerTop - tableBottom - SAFETY);
      continue;
    }
    if (footerTop - tableBottom - mb - SAFETY >= hS) {
      placeSummary(page, tableBottom + mb);
      if (fillPage) {
        // Classic ruled invoice: the table runs down to the summary, which sits at the bottom.
        page.summaryTop = footerTop - hS;
        page.table.filler = Math.max(0, page.summaryTop - mb - tableBottom - SAFETY);
      }
    } else {
      if (fillPage) page.table.filler = Math.max(0, footerTop - tableBottom - SAFETY);
      const p2 = { showHeader: headerOn(pages.length), table: null, summaryTop: null, footerTop };
      placeSummary(p2, (p2.showHeader ? hH : 0) + mt);
      pages.push(p2);
    }
    break;
  }
  return { pages };
}

/** Where the items table sits across the page: {left, width} mm inside the margins. */
export function itemsBox(items, contentW) {
  const left = Math.min(Math.max(0, num(items?.left)), Math.max(0, contentW - 10));
  const w = num(items?.width);
  return { left: r2(left), width: r2(w >= 10 ? Math.min(w, contentW - left) : contentW - left) };
}

/** Whether some element other than the logo already prints the store name. */
function printsCompanyName(cfg) {
  return Object.values(cfg.bands || {}).some((band) => (band?.elements || []).some((el) => {
    if (el.type === 'companyBlock') return el.show?.name !== false;
    if (el.type === 'logo') return false;
    return el.field === 'company.name' || (el.type === 'text' && JSON.stringify(el).includes('company.name'));
  }));
}

/**
 * Lay the document out. `opts.designRows` caps the item rows (designer canvas), `opts.measurer`
 * overrides measurement (tests).
 */
export function layoutBill(template, model, opts = {}) {
  const cfg = normalizeConfig(template.config);
  const g = pageGeometry(template);
  const theme = effectiveTheme(cfg.theme, opts.branding || {});
  const fmt = cfg.format;
  const warnings = [];
  const warn = (w) => { if (!warnings.some((x) => x.message === w.message && x.elementId === w.elementId)) warnings.push(w); };
  const ctx = { model, fmt, theme, editor: !!opts.editor, warn, scale: 1, nameElsewhere: printsCompanyName(cfg), thermal: g.thermal };
  const bands = cfg.bands;
  const table = bands.items.table;
  // Eye Test / Clinical / Prescription templates: the clinical block (examination sections),
  // flowed across pages in place of the items table. See billing/clinicalBlock.js.
  const clinicalCfg = normalizeClinical(bands.clinical);
  const clinicalOn = !!clinicalCfg?.visible;
  const clinical = clinicalOn ? clinicalBlocks(model, clinicalCfg, {
    label: (t) => lbl(ctx, t), thermal: g.thermal, wide: g.contentW >= 150, editor: !!opts.editor,
  }) : [];
  // Sales Orders / Invoices: the Prescription box, drawn above the items on the first page.
  const rxHtml = clinicalOn || cfg.page.showRxBox === false ? '' : modelPrescriptionBox(model, { thermal: g.thermal, label: (t) => lbl(ctx, t) });
  const css = billCss(cfg, theme) + (rxHtml ? prescriptionBoxCss('.bd-root', { thermal: g.thermal }) : '')
    + (clinicalOn ? clinicalCss('.bd-root', clinicalCfg, theme, { thermal: g.thermal }) : '');
  const itemsOn = !clinicalOn && bands.items.visible !== false && visibleColumns(table, model).length > 0;
  const allItems = model.items || [];
  const items = opts.designRows != null ? allItems.slice(0, opts.designRows) : allItems;

  const measurer = opts.measurer
    || (opts.measure === 'estimate' ? null : createDomMeasurer(css, g.contentW))
    || createEstimateMeasurer(theme, table, g.contentW);
  let measured = { thead: 0, rows: [] };
  let rxH = 0;
  let clinicalHeights = [];
  const scales = {};
  try {
    if (rxHtml) rxH = r2(measurer.block ? measurer.block(rxHtml) : estimateBlockMm(rxHtml, theme));
    clinicalHeights = clinical.map((b) => r2(measurer.block ? measurer.block(b.html) : estimateBlockMm(b.html, theme)));
    if (itemsOn) {
      const html = tableHtml(model, items, 0, table, ctx, { totalRow: table.totalRow });
      measured = measurer.table(html, items.length ? items : [{ name: table.emptyText || '' }], visibleColumns(table, model), itemsBox(bands.items, g.contentW).width);
      if (table.totalRow && measured.rows.length > items.length) {
        // The total row rides on the last page: fold its height into the last item row.
        const extra = measured.rows.pop();
        if (measured.rows.length) measured.rows[measured.rows.length - 1] += extra;
      }
    }
    BANDS.forEach((b) => {
      (bands[b].elements || []).forEach((el) => {
        if (!elementVisible(el, model) || ['line', 'box', 'logo', 'image', 'qr', 'barcode'].includes(el.type)) return;
        // A printed document never silently loses text: real data (a long address, extra totals
        // rows, translated wording) that is bigger than the box the template drew shrinks to fit
        // instead of being cut off by the box's overflow:hidden. The designer canvas keeps the
        // element's own "Shrink to fit" setting, so it still shows (and warns about) the overflow.
        const shrink = !!el.style?.shrinkToFit || !opts.editor;
        const res = measurer.fit((s) => elementBox(el, { ...ctx, editor: false, warn: null }, s), { shrink });
        if (res.scale !== 1) scales[el.id] = res.scale;
        if (!res.fits) {
          warn({ level: 'warning', elementId: el.id, message: `“${elementTitle(el)}” doesn't fit its box${shrink ? ' even at half size' : ''} — enlarge it${shrink ? '' : ' or turn on Shrink to fit'}.` });
        }
      });
    });
  } finally {
    if (!opts.measurer) measurer.dispose();
  }

  // Geometry warnings.
  BANDS.forEach((b) => {
    const band = bands[b];
    (band.elements || []).forEach((el) => {
      if (el.hidden) return;
      const src = el.type === 'logo' ? el.src || model.company?.logoDataUrl : el.type === 'image' ? el.src : '';
      const px = src ? pictureSize(src) : null;
      const dpi = px ? effectiveDpi(px.width, px.height, el.w, el.h, el.fit) : null;
      if (dpi && dpi < PRINT_DPI_GOOD) warn({ level: 'info', elementId: el.id, message: `“${elementTitle(el)}” is enlarged to ${dpi} dots per inch and may print soft. ${PRINT_DPI_GOOD} or more prints sharply: use a larger original, or make it smaller.` });
      // A cover patch hides part of an imported page on purpose, wherever that part is.
      if (el.cover) return;
      const o = rotatedBounds(el);
      if (o.x < -g.margins.left - 0.6 || o.x + o.w > g.contentW + g.margins.right + 0.6) warn({ level: 'warning', elementId: el.id, message: `“${elementTitle(el)}” runs off the page and will be cut.` });
      if (el.y + el.h > band.height + 0.6 || el.y < -0.6) warn({ level: 'warning', elementId: el.id, message: `“${elementTitle(el)}” sticks out of the ${b === 'footer' ? 'page footer' : b} section — it may overlap the items table.` });
      if (el.x < -0.6 || el.x + el.w > g.contentW + 0.6) warn({ level: 'warning', elementId: el.id, message: `“${elementTitle(el)}” is outside the printable width (inside the margins).` });
    });
  });
  const hH = num(bands.header.height);
  const hS = num(bands.summary.height);
  const hF = num(bands.footer.height);
  if (!g.thermal && hH + hS + hF + rxH + (itemsOn ? measured.thead + (measured.rows[0] || 5) : 0) + (clinicalOn ? (clinicalHeights[0] || 0) : 0) > g.contentH) {
    warn({ level: 'error', message: `Header + summary + footer (${r2(hH + hS + hF)} mm) leave no room for items on a ${r2(g.contentH)} mm page — make the sections shorter or use a larger paper size.` });
  }

  // What an imported design can still print of the business it came from.
  if (cfg.page.bgImage?.src) warn({ level: 'info', message: 'The page background is a picture of the imported file. Anything still visible in it, such as an old company name, prints on every bill. Use “Cover area” to hide it.' });
  const fixed = BANDS.flatMap((b) => bands[b].elements || []).filter((el) => el.imported && el.type === 'text' && !el.hidden && !tokensIn(el.text).length);
  if (fixed.length) warn({ level: 'info', elementId: fixed[0].id, message: `${fixed.length} imported text(s) print the same on every bill, starting with ${elementTitle(fixed[0])}. Replace them with an ERP field, edit them, or delete them.` });

  const { pages, height } = paginate({
    contentH: g.contentH, thermal: g.thermal, hH, hS, hF, items: itemsOn || clinicalOn,
    mt: num(clinicalOn ? clinicalCfg.marginTop : bands.items.marginTop),
    mb: num(clinicalOn ? clinicalCfg.marginBottom : bands.items.marginBottom),
    thead: clinicalOn ? 0 : measured.thead, rows: clinicalOn ? clinicalHeights : measured.rows,
    headerOnEveryPage: !!cfg.page.headerOnEveryPage, summaryAt: cfg.page.summaryAt, fillPage: !clinicalOn && !!table.fillPage,
    rxH,
  });
  const geometry = g.thermal
    ? { ...g, pageH: r2(height + g.margins.top + g.margins.bottom), contentH: r2(height) }
    : g;
  if (!model.isSample && rawField(model, 'totals.grandTotal') === null && !['PAYMENT_RECEIPT', ...CLINICAL_FAMILY].includes(model.document?.type)) {
    warn({ level: 'info', message: 'This document has no grand total recorded — totals print as “—”.' });
  }
  return { cfg, theme, css, geometry, pages, scales, warnings, items, measured, itemsOn, rxHtml, rxH, clinicalOn, clinical, clinicalHeights, truncatedRows: allItems.length - items.length };
}

/** HTML for every page (each a fixed-size .bd-page box). */
export function renderBillPages(template, model, layout, opts = {}) {
  // Positions come from the live template (the designer re-renders on every drag without
  // re-measuring); sizes, page breaks and font scales from the measured layout.
  const { theme, geometry: g, pages, scales, items, itemsOn } = layout;
  const cfg = normalizeConfig(template.config);
  const ctxBase = { model, fmt: cfg.format, theme, editor: !!opts.editor, warn: opts.warn || null, scale: 1, nameElsewhere: printsCompanyName(cfg), thermal: pageGeometry(template).thermal };
  const bands = cfg.bands;
  const tableBox = itemsBox(bands.items, g.contentW);
  const bandHtml = (name, top, pageNo) => {
    const band = bands[name];
    const ctx = { ...ctxBase, pageNo, pageCount: pages.length };
    const els = (band.elements || []).filter((el) => elementVisible(el, model))
      .map((el) => elementBox(el, ctx, scales[el.id] || 1)).join('');
    const bg = band.bg ? `background:${band.bg};` : '';
    return `<div class="bd-band" data-band="${name}" style="top:${mm(top)};height:${mm(band.height)};${bg}">${els}</div>`;
  };
  const out = pages.map((p, idx) => {
    const pageNo = idx + 1;
    const parts = [];
    const pic = cfg.page.bgImage;
    const picUrl = pic?.src && (pic.pages !== 'first' || idx === 0) ? preparedImage(pic.src, null) : '';
    const under = picUrl ? `<img class="bd-page-pic" src="${esc(picUrl)}" alt=""${num(pic.opacity, 1) < 1 ? ` style="opacity:${num(pic.opacity, 1)}"` : ''}/>` : '';
    if (pic?.src && !picUrl && isAssetRef(pic.src) && pic.pages !== 'first') ctxBase.warn?.({ level: 'warning', message: 'The page background picture is not loaded.' });
    if (p.showHeader && bands.header.height > 0) parts.push(bandHtml('header', 0, pageNo));
    if (layout.rxHtml && p.rxTop !== null && p.rxTop !== undefined) {
      parts.push(`<div class="bd-rx" data-band="prescription" style="top:${mm(p.rxTop)}">${layout.rxHtml}</div>`);
    }
    if (p.table && layout.clinicalOn) {
      const blocks = (layout.clinical || []).slice(p.table.start, p.table.end).map((b) => b.html).join('');
      if (blocks) parts.push(`<div class="bd-rx bd-clin" data-band="clinical" style="top:${mm(p.table.top)}">${blocks}</div>`);
    }
    if (p.table && itemsOn) {
      const slice = items.slice(p.table.start, p.table.end);
      const last = p.table.end >= items.length;
      const html = tableHtml(model, slice, p.table.start, bands.items.table, ctxBase, {
        header: idx === 0 || bands.items.table.repeatHeader !== false || p.table.start === 0,
        fillerMm: p.table.filler, totalRow: last && bands.items.table.totalRow,
      });
      const more = opts.editor && layout.truncatedRows > 0 && last
        ? `<div class="bd-more">+ ${layout.truncatedRows} more item row(s) — see Preview for the full document</div>` : '';
      parts.push(`<div class="bd-items" data-band="items" style="top:${mm(p.table.top)};left:${mm(tableBox.left)};width:${mm(tableBox.width)}">${html}${more}</div>`);
    }
    if (p.summaryTop !== null && p.summaryTop !== undefined && bands.summary.height > 0) parts.push(bandHtml('summary', p.summaryTop, pageNo));
    if (bands.footer.height > 0) parts.push(bandHtml('footer', p.footerTop, pageNo));
    return `<div class="bd-page" data-page="${pageNo}" style="width:${mm(g.pageW)};height:${mm(g.pageH)}">${under}<div class="bd-content" style="left:${mm(g.margins.left)};top:${mm(g.margins.top)};width:${mm(g.contentW)};height:${mm(g.contentH)}">${parts.join('')}</div></div>`;
  });
  return { css: layout.css, pages: out };
}

/** Complete, self-contained print document for a visual template. */
export function renderVisualBillHtml(template, model, opts = {}) {
  const layout = layoutBill(template, model, opts);
  const { pages, css } = renderBillPages(template, model, layout, opts);
  const g = layout.geometry;
  // The same ready routine for the preview and the print window (see utils/printReady.js): the
  // fit guard and the diagnostics report run in both, so the preview shows what will print.
  const autoPrint = printReadyScript({ autoPrint: !!opts.autoPrint });
  const title = [model.document?.title && billLabelText(model.document.title), model.document?.number].filter(Boolean).join(' ') || 'Bill';
  // gtrade-print-kind: lets the desktop app's print preview start on the receipt printer.
  const kindMeta = g.thermal ? '<meta name="gtrade-print-kind" content="receipt"/>' : '';
  const html = `<!DOCTYPE html><html ${billHtmlAttrs({ flip: false })}><head><meta charset="utf-8"/>${kindMeta}<title>${esc(title)}</title>
<style>
@page{size:${r2(g.pageW)}mm ${r2(g.pageH)}mm;margin:0}
html,body{margin:0;padding:0;background:#ffffff}
${css}
.bd-root .bd-page{break-after:page;page-break-after:always}
.bd-root .bd-page:last-child{break-after:auto;page-break-after:auto}
@media screen{body{background:#e2e8f0;padding:16px 0}.bd-root .bd-page{margin:0 auto 16px;box-shadow:0 2px 12px rgba(15,23,42,.18)}}
</style></head><body><div class="bd-root">${pages.join('')}</div>${autoPrint}</body></html>`;
  return { html, layout };
}

export { tokensIn };
