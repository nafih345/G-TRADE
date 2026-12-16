// The Bill Rendering Engine.
//
//   renderBillHtml(template, billModel, opts) -> a complete, self-contained HTML string
//
// One producer feeds BOTH the on-screen preview (BillPreview.jsx, in an iframe) and the
// real print / PDF output (printBill.js). It controls presentation only — every amount
// comes pre-computed from documentAdapters.js.
import JsBarcode from 'jsbarcode';
import QRCode from 'qrcode';
import { formatMoney, formatDate, getCurrencySymbol, getTaxLabel, getTaxRegLabel, isTaxEnabled, isGstSplit, taxText } from '../utils/localeFormat.js';
import { unitWord } from '../utils/lensUnits.js';
import { printReadyScript } from '../utils/printReady.js';
import { billLabel as L, billLabelText, billHtmlAttrs, BILL_I18N_CSS } from './billI18n.js';
import { modelPrescriptionBox, prescriptionBoxCss } from './prescriptionBox.js';

const PAPER = {
  A4: { w: 210, h: 297 },
  A5: { w: 148, h: 210 },
  A6: { w: 105, h: 148 },
  LETTER: { w: 215.9, h: 279.4 },
  '80mm': { w: 80, h: null },
  '58mm': { w: 58, h: null },
};

export function paperDimensions(template) {
  const size = template?.paper_size || 'A4';
  if (size === 'CUSTOM') {
    return {
      w: parseFloat(template.custom_width_mm) || 210,
      h: parseFloat(template.custom_height_mm) || null,
    };
  }
  const base = PAPER[size] || PAPER.A4;
  if ((template?.orientation || 'portrait') === 'landscape' && base.h) {
    return { w: base.h, h: base.w };
  }
  return { ...base };
}

// Continuous-roll paper: the page is as long as the document.
export function isThermalTemplate(template) {
  return ['58mm', '80mm'].includes(template?.paper_size) ||
    (template?.paper_size === 'CUSTOM' && !(parseFloat(template?.custom_height_mm) > 0));
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

// A missing amount prints blank — never as a made-up 0.00. Grouping, decimals and whether the
// symbol shows follow Settings → Business & Localization.
function money(v, currency = getCurrencySymbol()) {
  const n = v === null || v === undefined || v === '' ? NaN : parseFloat(v);
  if (!Number.isFinite(n)) return '';
  return formatMoney(n, { symbol: currency });
}

const wt = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) && n !== 0 ? `${n.toLocaleString('en-IN', { maximumFractionDigits: 3 })} g` : '-';
};

// ---------------------------------------------------------------------------
// Barcode / QR — generated to data URIs so the HTML stays self-contained
// ---------------------------------------------------------------------------

function barcodeSourceValue(model, source) {
  switch (source) {
    case 'invoiceNumber': return model.document.number || '';
    case 'orderNumber': return model.document.orderNumber || model.document.number || '';
    default: return source || model.document.number || '';
  }
}

function qrSourceValue(model, cfg) {
  switch (cfg.source) {
    case 'invoiceUrl':
      return `${window.location.origin}/#/sales/orders?inv=${encodeURIComponent(model.document.number || '')}`;
    case 'invoiceNumber': return model.document.number || '';
    case 'payment':
      return `Invoice ${model.document.number} | Total ${model.totals.grandTotal} | Balance ${model.totals.balance}`;
    case 'upi': {
      const upi = model.payment.upiId || '';
      const amt = model.totals.balance || model.totals.grandTotal || 0;
      return upi ? `upi://pay?pa=${encodeURIComponent(upi)}&pn=${encodeURIComponent(model.company.name)}&am=${amt}&cu=INR` : '';
    }
    case 'custom': return cfg.customText || '';
    default: return model.document.number || '';
  }
}

export async function prepareBillAssets(template, model) {
  const out = { barcodeDataUrl: '', qrDataUrl: '' };
  const sections = template?.config?.sections || [];
  const barcodeSec = sections.find((s) => s.id === 'barcode');
  const qrSec = sections.find((s) => s.id === 'qr');

  if (barcodeSec?.visible) {
    const value = barcodeSourceValue(model, barcodeSec.config?.source);
    if (value) {
      try {
        const canvas = document.createElement('canvas');
        JsBarcode(canvas, String(value), {
          format: 'CODE128', displayValue: true, fontSize: 12, height: barcodeSec.config?.heightPx || 44, margin: 4,
        });
        out.barcodeDataUrl = canvas.toDataURL('image/png');
      } catch (e) { /* leave blank */ }
    }
  }
  if (qrSec?.visible) {
    const value = qrSourceValue(model, qrSec.config || {});
    if (value) {
      try {
        out.qrDataUrl = await QRCode.toDataURL(String(value), { margin: 1, width: (qrSec.config?.sizePx || 96) * 2 });
      } catch (e) { /* leave blank */ }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Column + totals helpers
// ---------------------------------------------------------------------------

function columnValue(key, item, idx, currency) {
  switch (key) {
    case 'slno': return String(idx + 1);
    case 'name': return esc(item.name);
    case 'sku': return esc(item.sku || '-');
    case 'barcode': return esc(item.barcode || '-');
    case 'hsn': return esc(item.hsn || '-');
    case 'size': return esc(item.size || '-');
    case 'color': return esc(item.color || '-');
    case 'qty': return `${item.qty ?? ''}${item.qtyUnit ? ` ${esc(unitWord(item.qtyUnit, item.qty))}` : ''}`;
    case 'unit': return esc(item.unit || '-');
    case 'rate': return `${money(item.rate, currency)}${item.qtyUnit && item.rate != null ? `<div class="lensunit">per ${esc(unitWord(item.qtyUnit))}</div>` : ''}`;
    case 'discount':
      return item.discountPercent != null && item.discountPercent !== ''
        ? `${item.discountPercent}%`
        : money(item.discount, currency);
    case 'tax':
      return item.taxPercent != null ? `${item.taxPercent}%` : money(item.taxAmount, currency);
    case 'total': return money(item.total, currency);
    case 'grossWeight': return wt(item.grossWeight);
    case 'netWeight': return wt(item.netWeight);
    case 'stoneWeight': return wt(item.stoneWeight);
    case 'makingCharge': return money(item.makingCharge, currency);
    case 'stoneCharge': return money(item.stoneCharge, currency);
    case 'otherCharges': return money(item.otherCharges, currency);
    default: return '';
  }
}

const ALWAYS_TOTALS = new Set(['subtotal', 'grandTotal', 'paid', 'balance']);
const TOTALS_META = {
  subtotal: { label: 'Subtotal' },
  discount: { label: 'Discount', negative: true },
  additionalDiscount: { label: 'Additional Discount', negative: true },
  taxableAmount: { label: 'Taxable Amount' },
  tax: { label: 'Tax' },
  cgst: { label: 'CGST' },
  sgst: { label: 'SGST' },
  igst: { label: 'IGST' },
  shipping: { label: 'Shipping / Delivery' },
  otherCharges: { label: 'Other Charges' },
  roundOff: { label: 'Round Off' },
  grandTotal: { label: 'Grand Total', strong: true },
  paid: { label: 'Paid Amount' },
  balance: { label: 'Balance Amount' },
};
const TAX_KEYS = ['tax', 'cgst', 'sgst', 'igst'];
const SPLIT_KEYS = ['cgst', 'sgst', 'igst'];

// Every value printed here is the document's own stored figure (documentAdapters.js). This only
// chooses which rows show and in what order — it never computes an amount.
function buildTotalsRows(model, cfg, currency) {
  const wanted = [...(cfg.rows || Object.keys(TOTALS_META))];
  // Taxable Amount prints when the document recorded one, just before its tax rows. Templates
  // saved before this row existed do not list it, so it is placed for them.
  if (!wanted.includes('taxableAmount')) {
    const at = wanted.findIndex((k) => TAX_KEYS.includes(k));
    if (at >= 0) wanted.splice(at, 0, 'taxableAmount');
  }
  const num = (key) => {
    const n = parseFloat(model.totals[key]);
    return Number.isFinite(n) ? n : null;
  };
  // CGST + SGST (or IGST) printed alongside a "GST" total equal to their sum reads as tax charged
  // twice: when the split rows add up to the stored tax, the split rows stand for it.
  const splitShown = isGstSplit() ? SPLIT_KEYS.filter((k) => wanted.includes(k) && num(k)) : [];
  const splitSum = splitShown.reduce((s, k) => s + num(k), 0);
  const dropTaxTotal = splitShown.length > 0 && num('tax') !== null && Math.abs(splitSum - num('tax')) < 0.011;

  const rows = [];
  wanted.forEach((key) => {
    const meta = TOTALS_META[key];
    if (!meta) return;
    if (SPLIT_KEYS.includes(key) && !isGstSplit()) return; // India-only split
    if (key === 'tax' && dropTaxTotal) return;
    const n = num(key);
    if (n === null) return;
    if (n === 0 && !ALWAYS_TOTALS.has(key)) return;
    const value = meta.negative && n > 0 ? `-${money(n, currency)}` : money(n, currency);
    rows.push({ ...meta, label: key === 'tax' ? getTaxLabel() : meta.label, key, value, n });
  });
  return rows;
}

// ---------------------------------------------------------------------------
// Section renderers
// ---------------------------------------------------------------------------

const multiline = (s) => esc(s).replace(/\r?\n/g, '<br/>');

// PAID / PARTIALLY PAID / UNPAID (and the other stored wordings) as a coloured badge.
function statusClass(text) {
  const t = String(text || '').toUpperCase();
  if (/PARTIAL/.test(t)) return 'partial';
  if (/UNPAID|NOT PAID|CREDIT|DUE|PENDING|OVERDUE/.test(t)) return 'unpaid';
  if (/PAID|RECEIVED|SETTLED|COMPLETE/.test(t)) return 'paid';
  return 'neutral';
}
const statusBadge = (text, thermal) => {
  if (!text) return '';
  return thermal ? esc(text) : `<span class="status-badge ${statusClass(text)}">${esc(text)}</span>`;
};

function renderCompany(model, cfg, thermal, currency, assets, styles = {}) {
  const c = model.company;
  const lines = [];
  if (cfg.showAddress && c.address) lines.push(multiline(c.address));
  const contact = [];
  if (cfg.showPhone && c.phone) contact.push(`${L('Phone')}: ${esc(c.phone)}`);
  if (cfg.showEmail && c.email) contact.push(`${L('Email')}: ${esc(c.email)}`);
  if (cfg.showWebsite && c.website) contact.push(esc(c.website));
  if (contact.length) lines.push(contact.join(' &nbsp;|&nbsp; '));
  const reg = [];
  if (cfg.showGstin && c.gstin && isTaxEnabled()) reg.push(`${L(getTaxRegLabel())}: ${esc(c.gstin)}`);
  if (cfg.showPan && c.pan) reg.push(`PAN: ${esc(c.pan)}`);
  if (reg.length) lines.push(reg.join(' &nbsp;|&nbsp; '));

  // Store-level alignment (Store & Clinic Profile) overrides the template's own.
  const override = c.logoAlign || '';
  const logoAlign = override || cfg.logoAlign;
  const logo = cfg.showLogo && c.logoDataUrl
    ? `<img class="co-logo" src="${esc(c.logoDataUrl)}" alt="logo" style="height:${Math.min(cfg.logoHeightPx || 48, 70)}px;margin:${logoAlign === 'center' ? '0 auto 6px' : logoAlign === 'right' ? '0 0 6px auto' : '0 0 6px 0'};" />`
    : '';
  // Fallback: with no logo printed (none uploaded, or printing it is switched off) the store
  // name always prints, so the header never collapses to an anonymous block.
  const nameHtml = (cfg.showName || (!logo && c.name))
    ? `<div class="co-name" style="font-size:${Math.round((cfg.nameSizePx || 24) * (styles.__scale || 1))}px;">${esc(c.name)}</div>` : '';
  const taglineHtml = cfg.showTagline && c.tagline
    ? `<div class="co-tag">${esc(c.tagline)}</div>` : '';

  if (thermal || cfg.layout === 'stacked' || override === 'center') {
    const alignAttr = override ? `" style="text-align:${override};` : ' center';
    return `<div class="sec company${alignAttr}">
      ${logo}${nameHtml}${taglineHtml}
      ${lines.map((l) => `<div class="co-line">${l}</div>`).join('')}
    </div>`;
  }
  // split layout: identity (logo, name, registration) on the logo's side, address + contact opposite
  const regLine = reg.length ? `<div class="co-line co-reg">${reg.join(' &nbsp;|&nbsp; ')}</div>` : '';
  const identity = `<td class="co-id" style="text-align:${override === 'right' ? 'right' : 'left'};">${logo}${nameHtml}${taglineHtml}${regLine}</td>`;
  const contactTd = `<td class="co-contact" style="text-align:${override === 'right' ? 'left' : 'right'};">
      ${cfg.showAddress && c.address ? `<div class="co-line">${multiline(c.address)}</div>` : ''}
      ${cfg.showPhone && c.phone ? `<div class="co-line">${L('Phone')}: <strong>${esc(c.phone)}</strong></div>` : ''}
      ${cfg.showEmail && c.email ? `<div class="co-line">${L('Email')}: ${esc(c.email)}</div>` : ''}
      ${cfg.showWebsite && c.website ? `<div class="co-line">${esc(c.website)}</div>` : ''}
    </td>`;
  return `<table class="sec company split"><tr>
    ${override === 'right' ? contactTd + identity : identity + contactTd}
  </tr></table>`;
}

function renderDocTitle(model, cfg, thermal) {
  const text = cfg.text || model.document.title || 'INVOICE';
  const align = cfg.align || 'center';
  if (thermal || cfg.style === 'plain') {
    return `<div class="sec doc-title plain" style="text-align:${align};">${L(text)}</div>`;
  }
  return `<div class="sec doc-title banner" style="text-align:${align};">${L(text)}</div>`;
}

const META_LABELS = {
  invoiceNumber: 'Invoice No', orderNumber: 'Order No', date: 'Date', dueDate: 'Due Date',
  paymentStatus: 'Payment Status', salesperson: 'Salesperson', branch: 'Branch',
};
function metaValue(model, key) {
  const d = model.document;
  return ({
    invoiceNumber: d.number, orderNumber: d.orderNumber, date: formatDate(d.date) || d.date,
    dueDate: formatDate(d.dueDate) || d.dueDate, paymentStatus: d.paymentStatus, salesperson: d.salesperson, branch: d.branch,
  })[key] || '';
}
function metaCell(model, key, thermal) {
  const v = metaValue(model, key);
  if (key === 'paymentStatus') return statusBadge(v, thermal);
  if (key === 'invoiceNumber' && !thermal) return `<strong>${esc(v)}</strong>`;
  return esc(v);
}

function renderMeta(model, cfg, thermal, currency, assets, styles, layout = {}) {
  const fields = (cfg.fields || []).filter((k) => metaValue(model, k));
  if (!fields.length) return '';
  if (thermal || cfg.layout === 'rows') {
    return `<div class="sec meta rows">${fields.map((k) =>
      `<div class="row"><span>${L(META_LABELS[k] || k)}:</span><span>${metaCell(model, k, thermal)}</span></div>`
    ).join('')}</div>`;
  }
  // Beside the customer: one label / value per line.
  if (layout.paired) {
    const title = /INVOICE/i.test(model.document.title || '') ? 'Invoice Details' : 'Details';
    return `<div class="panel meta-panel"><div class="panel-title">${L(title)}</div>
      <table class="kv">${fields.map((k) =>
        `<tr><td class="k">${L(META_LABELS[k] || k)}</td><td class="v">${metaCell(model, k, false)}</td></tr>`).join('')}</table>
    </div>`;
  }
  const cells = [];
  for (let i = 0; i < fields.length; i += 2) {
    const a = fields[i]; const b = fields[i + 1];
    cells.push(`<tr>
      <td class="k">${L(META_LABELS[a] || a)}</td><td class="v">${metaCell(model, a, false)}</td>
      ${b ? `<td class="k">${L(META_LABELS[b] || b)}</td><td class="v">${metaCell(model, b, false)}</td>` : '<td></td><td></td>'}
    </tr>`);
  }
  return `<table class="sec meta grid">${cells.join('')}</table>`;
}

function renderCustomer(model, cfg, thermal, currency, assets, styles, layout = {}) {
  const c = model.customer;
  const lines = [];
  if (cfg.showName !== false && c.name) lines.push(`<strong class="cust-name">${esc(c.name)}</strong>`);
  if (cfg.showPhone && c.phone) lines.push(thermal ? esc(c.phone) : `${L('Phone')}: ${esc(c.phone)}`);
  if (cfg.showAddress && c.address) lines.push(multiline(c.address));
  if (cfg.showGstin && c.gstin && isTaxEnabled()) lines.push(`${L(getTaxRegLabel())}: ${esc(c.gstin)}`);
  if (cfg.showEmail && c.email) lines.push(thermal ? esc(c.email) : `${L('Email')}: ${esc(c.email)}`);
  if (!lines.length) return '';
  const body = `<div class="cust-title panel-title">${L(cfg.title || 'Bill To')}</div>
    ${lines.map((l) => `<div class="cust-line">${l}</div>`).join('')}`;
  if (layout.paired) return `<div class="panel customer">${body}</div>`;
  return `<div class="sec customer">${body}</div>`;
}

const NUMERIC_COLS = new Set(['qty', 'rate', 'discount', 'tax', 'total', 'grossWeight', 'netWeight',
  'stoneWeight', 'makingCharge', 'stoneCharge', 'otherCharges']);
const NARROW_COLS = new Set(['slno', 'hsn', 'size', 'unit', 'sku', 'barcode', 'color']);

function renderItems(model, cfg, thermal, currency) {
  // Tax switched off hides the tax column — unless this document was billed with tax.
  const hideTax = !isTaxEnabled() && !(parseFloat(model.totals?.tax) > 0);
  const cols = (cfg.columns || []).filter((c) => c.enabled && !(hideTax && c.key === 'tax'));
  if (!cols.length || !model.items.length) return '';
  // Numbers never wrap and size to their content; the description column takes the rest.
  const cls = (c) => `c-${c.key}${NUMERIC_COLS.has(c.key) ? ' num' : ''}${NARROW_COLS.has(c.key) ? ' narrow' : ''}`;
  const head = `<tr>${cols.map((c) =>
    `<th class="${cls(c)}" style="text-align:${c.align || 'left'};">${L(taxText(c.label), { stack: true })}</th>`).join('')}</tr>`;
  const body = model.items.map((item, idx) => {
    const tds = cols.map((c) => {
      let val = columnValue(c.key, item, idx, currency);
      if (c.key === 'name' && cfg.showBrandUnderName && item.brand) {
        val += `<div class="brand">${esc(item.brand)}</div>`;
      }
      // Prescribed power, printed only when the sale recorded one. The adapter already dropped
      // the eye(s) with no prescription, so this is RE only, LE only, or both — never a
      // placeholder for a line that carries no power.
      if (c.key === 'name' && item.power) {
        val += `<div class="power">${esc(item.power)}</div>`;
      }
      // Lens sold by the pair / single lens: "1 Pair (2 Lenses) @ ₹2,000.00 per Pair".
      if (c.key === 'name' && item.lensQty) {
        val += `<div class="lensunit">${esc(item.lensQty)}${item.rate != null ? ` @ ${money(item.rate, currency)} per ${esc(unitWord(item.qtyUnit))}` : ''}</div>`;
      }
      return `<td class="${cls(c)}" style="text-align:${c.align || 'left'};">${val}</td>`;
    });
    return `<tr>${tds.join('')}</tr>`;
  }).join('');
  return `<table class="sec items${cfg.zebra ? ' zebra' : ''}">
    <thead>${head}</thead><tbody>${body}</tbody></table>`;
}

function purchaseSummaryRows(model, currency) {
  const ps = model.totals?.purchaseSummary;
  if (!ps) return null;
  const qty = (q) => String(Math.round((Number(q) || 0) * 100) / 100);
  return [
    ...(ps.sections || []).map((g) => ({ key: 'section', label: `${g.label} (Qty ${qty(g.qty)})`, value: money(g.amount, currency) || money(0, currency) })),
    { key: 'totalQty', label: 'Total Quantity', value: qty(ps.totalQty) },
    { key: 'grandTotal', label: 'Final Total Amount', strong: true, value: money(model.totals.grandTotal, currency) || '—' },
  ];
}

function renderTotals(model, cfg, thermal, currency, assets, styles, layout = {}) {
  // Purchase bill: Lens / Other sub-totals, then only Total Quantity and the Final Total.
  const rows = purchaseSummaryRows(model, currency) || buildTotalsRows(model, cfg, currency);
  if (!rows.length) return '';
  const body = rows.map((r) => {
    const cls = ['row', `r-${r.key}`];
    if (r.strong) cls.push('grand');
    if (r.key === 'balance' && r.n > 0.009) cls.push('due');
    return `<div class="${cls.join(' ')}"><span>${L(r.label)}</span><span class="amt">${r.value}</span></div>`;
  }).join('');
  if (layout.paired) return `<div class="totals paired">${body}</div>`;
  return `<div class="sec totals ${cfg.align === 'left' ? 'left' : 'right'}">${body}</div>`;
}

function renderPayment(model, cfg, thermal, currency, assets, styles, layout = {}) {
  const p = model.payment;
  // Beside the totals, Paid / Balance already print there: this box keeps to how it was paid.
  const skip = new Set(layout.paired ? (layout.totalsRows || []).filter((k) => k === 'paid' || k === 'balance') : []);
  const rows = [];
  if (cfg.showMethod && p.method) rows.push([L('Payment Method'), thermal ? esc(p.method) : `<strong>${esc(p.method)}</strong>`]);
  const splits = (p.splits || []).filter((s) => s && s.mode && money(s.amount, currency));
  if (!thermal && cfg.showMethod && splits.length > 1) {
    splits.forEach((s) => rows.push([`&nbsp;&nbsp;– ${esc(s.mode)}`, money(s.amount, currency)]));
  }
  if (!thermal && cfg.showMethod && p.reference) rows.push([L('Reference'), esc(p.reference)]);
  if (cfg.showPaid && !skip.has('paid') && money(p.paid, currency)) rows.push([L(thermal ? 'Paid' : 'Amount Paid'), money(p.paid, currency)]);
  if (cfg.showBalance && !skip.has('balance') && money(p.balance, currency)) rows.push([L('Balance'), money(p.balance, currency)]);
  if (cfg.showStatus && p.status) rows.push([L(thermal ? 'Status' : 'Payment Status'), statusBadge(p.status, thermal)]);
  if (cfg.showBankDetails && cfg.bankDetails) rows.push([L('Bank'), multiline(cfg.bankDetails)]);
  if (!rows.length && !(cfg.showUpiQr && assets.qrDataUrl)) return '';
  const qr = cfg.showUpiQr && assets.qrDataUrl ? `<img class="pay-qr" src="${assets.qrDataUrl}" />` : '';
  if (thermal) {
    return `<div class="sec payment">
    <div class="pay-title">${L('Payment')}</div>
    ${rows.map(([k, v]) => `<div class="row"><span>${k}</span><span>${v}</span></div>`).join('')}
    ${qr}
  </div>`;
  }
  return `<div class="${layout.paired ? '' : 'sec '}panel payment">
    <div class="pay-title panel-title">${L('Payment Information')}</div>
    <table class="kv">${rows.map(([k, v]) => `<tr><td class="k">${k}</td><td class="v">${v}</td></tr>`).join('')}</table>
    ${qr}
  </div>`;
}

function renderBarcode(model, cfg, thermal, currency, assets) {
  if (!assets.barcodeDataUrl) return '';
  return `<div class="sec barcode" style="text-align:${cfg.align || 'center'};">
    <img src="${assets.barcodeDataUrl}" style="height:${cfg.heightPx || 44}px;" /></div>`;
}

function renderQr(model, cfg, thermal, currency, assets) {
  if (!assets.qrDataUrl) return '';
  return `<div class="sec qr" style="text-align:${cfg.align || 'center'};">
    <img src="${assets.qrDataUrl}" style="width:${cfg.sizePx || 96}px;height:${cfg.sizePx || 96}px;" /></div>`;
}

function renderFooter(model, cfg, thermal) {
  const blocks = [];
  const add = (label, text) => {
    if (!text) return;
    blocks.push(`<div class="foot-block">${label ? `<strong>${L(label)}</strong><br/>` : ''}${multiline(text)}</div>`);
  };
  add('', model.footer?.notes || cfg.notes);
  add('Terms & Conditions', model.footer?.terms || cfg.terms);
  add('Return Policy', cfg.returnPolicy);
  add('Warranty', cfg.warranty);
  add('Customer Care', cfg.customerCare);
  const thanks = cfg.thankYou
    ? `<div class="thank-you">${L(cfg.thankYou)}</div>` : '';
  if (thermal) {
    if (!blocks.length && !thanks) return '';
    return `<div class="sec footer">
    <div class="foot-main">${blocks.join('')}</div>
    ${thanks}
  </div>`;
  }
  const co = model.company || {};
  const sign = cfg.showSignature
    ? `<div class="sign-box">${co.name ? `<div class="sign-for">${L('For')} ${esc(co.name)}</div>` : ''}<div class="sign-space"></div><div class="sign-line">${L(cfg.signatureLabel || 'Authorized Signatory')}</div></div>`
    : '';
  // Store contact line at the very bottom (only when there is contact detail beyond the name).
  const contact = [co.phone && `${L('Phone')}: ${esc(co.phone)}`, co.email && esc(co.email), co.website && esc(co.website)].filter(Boolean);
  const contactLine = cfg.showContact !== false && contact.length
    ? `<div class="foot-contact">${[co.name ? `<strong>${esc(co.name)}</strong>` : '', ...contact].filter(Boolean).join(' &nbsp;•&nbsp; ')}</div>`
    : '';
  if (!blocks.length && !thanks && !sign) return '';
  return `<div class="sec footer">
    ${blocks.length || sign ? `<div class="foot-row"><div class="foot-main">${blocks.join('')}</div>${sign}</div>` : ''}
    ${thanks}
    ${contactLine}
  </div>`;
}

const RENDERERS = {
  company: renderCompany, docTitle: renderDocTitle, meta: renderMeta, customer: renderCustomer,
  items: renderItems, totals: renderTotals, payment: renderPayment, barcode: renderBarcode,
  qr: renderQr, footer: renderFooter,
};

// Sections that sit side by side on full-size paper when they follow each other in the template:
// Bill To beside the invoice details, and the payment box beside the totals. [left, right] ids.
const PAIRS = [['customer', 'meta'], ['payment', 'totals']];
function pairFor(a, b) {
  return PAIRS.find(([l, r]) => (a === l && b === r) || (a === r && b === l)) || null;
}

// ---------------------------------------------------------------------------
// Stylesheet
// ---------------------------------------------------------------------------

function buildStyles(template, thermal, styles) {
  const dims = paperDimensions(template);
  const m = template?.margins || {};
  const pageMargin = thermal
    ? `${m.top ?? 3}mm ${m.right ?? 3}mm ${m.bottom ?? 3}mm ${m.left ?? 3}mm`
    : `${m.top ?? 12}mm ${m.right ?? 12}mm ${m.bottom ?? 12}mm ${m.left ?? 12}mm`;
  const pageSize = dims.h
    ? `${dims.w}mm ${dims.h}mm`
    : `${dims.w}mm auto`;
  const accent = styles.accentColor || '#2563eb';
  const heading = styles.headingColor || styles.textColor || '#0f172a';
  // A5 / A6 re-use the template's A4 type size: scaled down there so a short bill fits one sheet.
  const fs = Math.round((styles.fontSizePx || (thermal ? 11 : 13)) * (styles.__scale || 1) * 2) / 2;
  // The template's border colour, but never so light that printers drop it.
  const rule = '#cbd5e1';

  const common = `
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    img { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    /* Logo bounds: a high-resolution logo must never push the items table onto another page. */
    .co-logo { display: block; width: auto; max-height: 70px; max-width: min(160px, 100%); object-fit: contain; }
    body {
      font-family: ${styles.fontFamily || "'Segoe UI', Arial, Helvetica, sans-serif"};
      color: ${styles.textColor || '#0f172a'};
      font-size: ${fs}px;
      line-height: ${styles.lineHeight || 1.5};
      letter-spacing: ${styles.letterSpacing || 0}px;
      background: #fff;
    }
    .sec { margin-bottom: ${thermal ? 6 : 12}px; }
    .co-name { font-weight: 800; color: ${accent}; letter-spacing: .3px; line-height: 1.15; }
    .co-tag { font-size: .82em; color: #334155; font-weight: 700; text-transform: uppercase; margin-top: 2px; letter-spacing: .4px; }
    .co-line { font-size: .88em; color: #1e293b; }
    .cust-title, .pay-title { font-weight: 700; color: #334155; font-size: .8em; text-transform: uppercase; margin-bottom: 2px; letter-spacing: .4px; }
    .cust-name { font-size: 1.04em; }
    .cust-line { font-size: .94em; }
    .items { width: 100%; border-collapse: collapse; }
    .items th { text-align: left; font-size: .84em; font-weight: 700; }
    .items td { font-size: .93em; vertical-align: top; }
    .items .brand { font-size: .84em; color: #334155; }
    .items .power { font-size: .84em; color: ${accent}; font-weight: 700; }
    .items .lensunit { font-size: .84em; font-weight: 700; }
    .totals { margin-left: auto; }
    .totals.left { margin-left: 0; }
    .totals .row { display: flex; justify-content: space-between; gap: 24px; padding: 2px 0; }
    .totals .row.grand { font-weight: 800; border-top: 2px solid ${accent}; margin-top: 3px; padding-top: 5px; color: ${accent}; font-size: 1.1em; }
    .payment .row, .meta.rows .row { display: flex; justify-content: space-between; gap: 12px; padding: 1px 0; font-size: .9em; }
    .thank-you { text-align: center; font-weight: 700; margin-top: 8px; }
    .foot-block { font-size: .84em; color: #1e293b; margin-bottom: 4px; }
  `;

  if (thermal) {
    return `<style>
      @page { size: ${pageSize}; margin: ${pageMargin}; }
      ${common}
      body { width: ${dims.w - (m.left ?? 3) - (m.right ?? 3)}mm; }
      .center { text-align: center; }
      .doc-title.plain { font-weight: 800; letter-spacing: 1px; border-top: 1px dashed #000; border-bottom: 1px dashed #000; padding: 3px 0; }
      .items th { border-bottom: 1px dashed #000; padding: 2px 0; }
      .items td { padding: 2px 0; }
      .customer, .meta { border-bottom: 1px dashed #000; padding-bottom: 4px; }
      .totals .row.grand { border-top: 1px dashed #000; color: #000; }
      .sec.totals { border-top: 1px dashed #000; padding-top: 3px; }
      .payment { border-top: 1px dashed #000; padding-top: 3px; }
      .pay-qr { height: 90px; margin-top: 6px; }
      .footer { border-top: 1px dashed #000; padding-top: 4px; text-align: center; }
      img { max-width: 100%; }
    </style>`;
  }

  const contentW = dims.w - (m.left ?? 12) - (m.right ?? 12);
  return `<style>
    @page {
      size: ${pageSize}; margin: ${pageMargin};
      @bottom-right { content: "Page " counter(page) " of " counter(pages); font: 8pt Arial, sans-serif; color: #334155; }
    }
    ${common}
    /* On screen the print window shows the sheet at its printable width, so it matches paper. */
    .wrap { width: 100%; max-width: ${contentW}mm; margin: 0 auto; }
    @media screen { body { padding: 10px 0; } }

    /* Header */
    .company.split { width: 100%; border-collapse: collapse; border-bottom: 3px solid ${accent}; }
    .company.split td { vertical-align: top; padding: 0 0 10px; }
    .company.split td.co-contact { width: 45%; }
    .co-reg { margin-top: 3px; font-weight: 700; }
    .doc-title.banner { padding: 5px 10px; font-weight: 800; font-size: 1.12em; letter-spacing: 2px; color: ${heading}; text-transform: uppercase; background: #f1f5f9; border-top: 1px solid ${rule}; border-bottom: 1px solid ${rule}; }
    .doc-title.plain { font-weight: 800; font-size: 1.12em; letter-spacing: 1.5px; text-transform: uppercase; color: ${heading}; padding: 2px 0; }

    /* Info panels: Bill To / Invoice Details / Payment Information */
    .panel { border: 1px solid ${rule}; border-radius: 4px; padding: 7px 10px; }
    .pair .panel { height: 100%; }
    .panel-title { font-weight: 700; color: #334155; font-size: .78em; text-transform: uppercase; letter-spacing: .5px; margin-bottom: 4px; padding-bottom: 3px; border-bottom: 1px solid #e2e8f0; }
    .kv { width: 100%; border-collapse: collapse; }
    .kv td { padding: 2px 0; vertical-align: top; font-size: .93em; }
    .kv td.k { color: #334155; font-weight: 600; white-space: nowrap; padding-right: 12px; width: 1%; }
    .kv td.v { text-align: right; }
    .pair { display: flex; gap: 14px; align-items: stretch; }
    .pair > .pair-l, .pair > .pair-r { flex: 1 1 0; min-width: 0; }
    .pair.sum { align-items: flex-start; }
    .pair.sum > .pair-r { flex: 0 0 47%; }
    .pair.sum.swap > .pair-r { flex: 1 1 0; }
    .pair.sum.swap > .pair-l { flex: 0 0 47%; }
    .pay-qr { height: 84px; margin-top: 6px; }
    .meta.grid { width: 100%; border-collapse: collapse; font-size: .92em; }
    .meta.grid td { padding: 5px 9px; border: 1px solid ${rule}; }
    .meta.grid td.k { font-weight: 700; color: #334155; background: #f8fafc; width: 16%; white-space: nowrap; }
    .sec.customer { border: 1px solid ${rule}; border-radius: 4px; padding: 7px 10px; }
    .status-badge { display: inline-block; padding: 0 7px; border-radius: 3px; font-weight: 800; font-size: .86em; letter-spacing: .4px; border: 1.5px solid currentColor; white-space: nowrap; line-height: 1.5; }
    .status-badge.paid { color: #047857; background: #ecfdf5; }
    .status-badge.partial { color: #b45309; background: #fffbeb; }
    .status-badge.unpaid { color: #b91c1c; background: #fef2f2; }
    .status-badge.neutral { color: #1e293b; background: #f1f5f9; }

    /* Items */
    .items { border: 1px solid ${rule}; }
    .items th { background: ${heading}; color: #fff; padding: 6px 8px; vertical-align: bottom; line-height: 1.25; }
    .items td { padding: 5px 8px; border-bottom: 1px solid ${rule}; line-height: 1.35; }
    .items .num, .items .narrow { white-space: nowrap; width: 1%; }
    .items td.c-name { overflow-wrap: anywhere; word-break: break-word; }
    .items td.c-total { font-weight: 700; }
    .items.zebra tbody tr:nth-child(even) { background: #f8fafc; }

    /* Totals */
    .totals { width: 47%; min-width: 250px; }
    .totals.paired { width: 100%; min-width: 0; }
    .totals .row { padding: 2px 10px; }
    .totals .row .amt { white-space: nowrap; font-variant-numeric: tabular-nums; }
    .totals .row.grand { border-top: 0; margin: 5px 0 3px; padding: 6px 10px; background: ${accent}; color: #fff; border-radius: 3px; font-size: 1.15em; }
    .totals .row.r-paid { color: #047857; font-weight: 700; }
    .totals .row.r-balance { font-weight: 700; }
    .totals .row.r-balance.due { color: #b91c1c; }

    /* Footer */
    .footer { border-top: 1px solid ${rule}; padding-top: 8px; }
    .foot-row { display: flex; justify-content: space-between; align-items: flex-end; gap: 20px; }
    .foot-main { flex: 1 1 auto; min-width: 0; }
    .sign-box { text-align: center; min-width: 180px; flex-shrink: 0; font-size: .86em; }
    .sign-for { font-weight: 700; }
    .sign-space { height: ${styles.__scale < 1 ? 24 : 34}px; }
    .sign-line { border-top: 1px solid #334155; padding-top: 3px; font-weight: 700; }
    .thank-you { margin-top: 8px; font-size: 1.02em; color: ${heading}; }
    .foot-contact { text-align: center; font-size: .8em; color: #334155; margin-top: 2px; }
    img { max-width: 100%; }

    /* Page breaks: item rows, info boxes, totals and the footer never split across two sheets,
       and the items header repeats on every page. */
    .items thead { display: table-header-group; }
    .items tr, .company, .meta, .customer, .pair, .panel, .totals, .payment, .footer {
      break-inside: avoid; page-break-inside: avoid;
    }
    .company, .doc-title { break-after: avoid; page-break-after: avoid; }
  </style>`;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function renderBillHtml(template, model, opts = {}) {
  const assets = opts.assets || { barcodeDataUrl: '', qrDataUrl: '' };
  const thermal = isThermalTemplate(template);
  const styles = { ...(template?.config?.styles || {}) };
  const pageW = paperDimensions(template).w;
  styles.__scale = !thermal && pageW < 180 ? 0.82 : 1;
  const currency = model.company.currency || getCurrencySymbol();
  // A Prescription / Rx print has no lines and no money: the template's item / totals /
  // payment / QR sections are left out.
  const noMoney = model.document?.type === 'PRESCRIPTION';
  const sections = (template?.config?.sections || []).filter((s) => s.visible !== false && RENDERERS[s.id]
    && !(noMoney && ['items', 'totals', 'payment', 'qr'].includes(s.id)));
  const totalsCfg = sections.find((s) => s.id === 'totals')?.config || {};
  const totalsRows = totalsCfg.rows || Object.keys(TOTALS_META);
  const render = (s, layout = {}) => RENDERERS[s.id](model, s.config || {}, thermal, currency, assets, styles, layout);

  // Sales Orders / Invoices: the Prescription box goes between the customer / bill details and
  // the items (or, if the template hides the items, ahead of the totals / payment / footer).
  const rxBox = modelPrescriptionBox(model, { thermal, label: (t) => L(t) });
  const rxBefore = rxBox ? (sections.find((s) => s.id === 'items')
    || sections.find((s) => ['totals', 'payment', 'footer'].includes(s.id))) : null;
  const parts = [];
  for (let i = 0; i < sections.length; i += 1) {
    const s = sections[i];
    const next = sections[i + 1];
    if (s === rxBefore) parts.push(rxBox);
    const pair = !thermal && next ? pairFor(s.id, next.id) : null;
    if (pair) {
      const leftSec = s.id === pair[0] ? s : next;
      const rightSec = s.id === pair[0] ? next : s;
      const left = render(leftSec, { paired: true, totalsRows });
      const right = render(rightSec, { paired: true, totalsRows });
      if (left && right) {
        // Totals the template prints on the left swap sides with the payment box.
        const swap = rightSec.id === 'totals' && totalsCfg.align === 'left';
        const [a, b] = swap ? [right, left] : [left, right];
        parts.push(`<div class="sec pair${rightSec.id === 'totals' ? ' sum' : ''}${swap ? ' swap' : ''}"><div class="pair-l">${a}</div><div class="pair-r">${b}</div></div>`);
        i += 1;
        continue;
      }
    }
    parts.push(render(s));
  }
  if (rxBox && !parts.includes(rxBox)) parts.push(rxBox);
  const bodyInner = parts.filter(Boolean).join('\n');

  const body = thermal ? bodyInner : `<div class="wrap">${bodyInner}</div>`;
  // Same ready routine as the visual engine (utils/printReady.js): waits for images / fonts, and
  // gives a roll receipt an exact @page height (`size: 80mm auto` is invalid CSS, so browsers
  // dropped it and printed the receipt on the printer's default sheet).
  const autoPrint = printReadyScript({ autoPrint: !!opts.autoPrint });
  const m = template?.margins || {};
  const rollMeta = thermal
    ? `<meta name="gtrade-print-kind" content="receipt"/>${paperDimensions(template).h ? '' : `<meta name="gtrade-roll-width" content="${paperDimensions(template).w}" data-margin-v="${(m.top ?? 3) + (m.bottom ?? 3)}"/>`}`
    : '';

  return `<!DOCTYPE html><html ${billHtmlAttrs()}><head><meta charset="utf-8" />${rollMeta}
    <title>${esc(billLabelText(model.document.title || 'Bill'))} ${esc(model.document.number || '')}</title>
    ${buildStyles(template, thermal, styles)}
    <style>${BILL_I18N_CSS}${rxBox ? prescriptionBoxCss('', { thermal }) : ''}</style>
  </head><body>${body}${autoPrint}</body></html>`;
}

export default renderBillHtml;
