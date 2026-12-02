// Sales → "Send to WhatsApp" for an Order / Invoice / Quotation: the receipt PDF plus the caption
// that goes with it. Same design as the Eye Test send (eyeTestWhatsApp.js): pure (no React / DOM)
// so it runs under `node --test`; the browser side (download, API send, share sheet / wa.me) lives
// in whatsappPdfShare.js.
//
// Rules (shared with the printed receipt through salesReceipt.js):
//  • titles are ORDER RECEIPT / INVOICE RECEIPT / QUOTATION RECEIPT — never "Tax Invoice";
//  • an order never quotes a delivery time ("Ready in 3 days"); it is "Order Confirmed / Placed"
//    with "We will notify you as soon as your product arrives";
//  • money uses the store's own currency (formatCurrency), never a hard-coded ₹.
//
// Events: 'saved' (New Sale → Invoice / Order / Quotation saved), 'converted' (Orders → Convert to
// Invoice) and 'delivered' (Mark as Delivered / billed on delivery). Default: 'delivered' for a
// handed-over document, else 'saved'.
import { toBillModel } from '../billing/documentAdapters.js';
import { formatCurrency, formatDate, getBusinessPrefs, getTaxLabel } from './localeFormat.js';
import { callingCodeForCountry, normaliseTypedPhone, whatsappLink } from './offerWhatsApp.js';
import {
  ORDER_PLACED_NOTICE, ORDER_PLACED_STATUS, SALES_RECEIPT_TITLES, isDeliveredDoc, salesDocKind, salesKindLabel,
} from './salesReceipt.js';
import { createPdf, fitText, textWidth, wrapText } from './simplePdf.js';

const blank = (v) => v === undefined || v === null || String(v).trim() === '';
const money = (v) => formatCurrency(Number(v) || 0);
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const PLACEHOLDER_NAMES = new Set(['walk-in customer', 'walk-in patient', 'valued customer', 'customer']);

export const SALES_EVENTS = ['saved', 'converted', 'delivered'];

export const storeNameOf = (store = {}) => String(store?.display_name || store?.name || '').trim();

const firstGiven = (...vals) => vals.find((v) => !blank(v));

function itemKind(it) {
  const type = String(it.itemType || it.item_type || '').toUpperCase();
  if (type === 'SERVICE' || type === 'LENS' || type === 'EYE_TEST_FEE') return type === 'EYE_TEST_FEE' ? 'SERVICE' : type;
  const words = `${it.category || it.category_name || ''} ${it.item || it.name || it.display_name || ''}`.toLowerCase();
  if (words.includes('lens')) return 'LENS';
  if (/frame|sunglass|goggle|spectacle/.test(words)) return 'FRAME';
  return 'OTHER';
}

/**
 * One sales document (New Sale snapshot, Orders-list row or API row) → the plain record the
 * message and the PDF are built from. Figures come from the same adapter as the printed bill.
 */
export function salesReceiptRecord(doc = {}) {
  const d = doc || {};
  const model = toBillModel(d, 'SALES_INVOICE');
  const kind = salesDocKind(d);
  const rawItems = Array.isArray(d.items) ? d.items : [];
  const items = model.items.map((it, i) => ({
    name: it.name,
    qty: it.qty,
    qtyText: it.lensQty || String(it.qty ?? 1),
    rate: it.rate,
    total: it.total,
    power: it.power || '',
    kind: rawItems[i] ? itemKind(rawItems[i]) : 'OTHER',
  }));
  const itemSum = round2(items.reduce((s, it) => s + (Number(it.total) || 0), 0));
  const total = model.totals.grandTotal !== null ? round2(model.totals.grandTotal) : itemSum;
  const paid = round2(model.totals.paid ?? 0);
  const balance = model.totals.balance !== null && model.totals.balance !== undefined
    ? round2(model.totals.balance) : round2(Math.max(0, total - paid));
  const byKind = (k) => items.filter((it) => it.kind === k).map((it) => it.name);
  const frames = byKind('FRAME');
  const lenses = byKind('LENS');
  const name = String(model.party.name || '').trim();
  return {
    kind,
    title: SALES_RECEIPT_TITLES[kind],
    number: model.document.number || '',
    date: model.document.date || '',
    customerName: PLACEHOLDER_NAMES.has(name.toLowerCase()) ? '' : name,
    customerCode: model.party.code || '',
    phone: String(firstGiven(d.customerPhone, d.phone, d.customer_phone) || '').trim(),
    address: model.party.address || '',
    salesperson: model.document.salesperson || '',
    items,
    frames,
    lenses,
    others: items.filter((it) => it.kind !== 'FRAME' && it.kind !== 'LENS').map((it) => it.name),
    subtotal: model.totals.subtotal,
    discount: model.totals.discount,
    tax: model.totals.tax,
    total,
    paid,
    balance,
    paymentMode: model.payment.method || '',
    delivered: isDeliveredDoc(d),
    deliveredAt: String(firstGiven(d.deliveredAt, d.delivered_at) || ''),
  };
}

/** PAID / PARTIALLY PAID / UNPAID from the figures (never a stored label). */
export function paymentState(r) {
  if (r.total <= 0.004 || r.balance <= 0.004) return 'PAID';
  return r.paid > 0.004 ? 'PARTIALLY PAID' : 'UNPAID';
}

/** "Paid via Cash" / "Paid ₹400.00 via UPI, Balance ₹200.00" / "Unpaid" — the delivered summary. */
export function paidSummary(r) {
  const via = r.paymentMode ? ` via ${r.paymentMode}` : '';
  switch (paymentState(r)) {
    case 'PAID': return `Paid${via}`;
    case 'PARTIALLY PAID': return `Paid ${money(r.paid)}${via}, Balance ${money(r.balance)}`;
    default: return 'Unpaid';
  }
}

/** "Frame: … / Lens: … / Other: …" in one line, or the plain item list. */
export function itemsText(r) {
  const parts = [];
  if (r.frames.length) parts.push(`Frame: ${r.frames.join(', ')}`);
  if (r.lenses.length) parts.push(`Lens: ${r.lenses.join(', ')}`);
  if (r.others.length) parts.push(r.frames.length || r.lenses.length ? `Other: ${r.others.join(', ')}` : r.others.join(', '));
  return parts.join(' / ') || '-';
}

function storeLines(store = {}) {
  const name = storeNameOf(store);
  const phone = String(store?.phone || store?.whatsapp || '').trim();
  const address = String(store?.document_address
    || [store?.address, store?.city].filter((x) => !blank(x)).join(', ') || '').trim();
  return [name && `*${name}*`, address, phone && `Ph: ${phone}`].filter(Boolean);
}

const defaultEvent = (r) => (r.delivered ? 'delivered' : 'saved');

/** The caption sent with the PDF (also the wa.me text when the PDF is attached by hand). */
export function buildSalesWhatsAppMessage(doc = {}, store = {}, { event, prefs = getBusinessPrefs() } = {}) {
  const r = doc && doc.__salesRecord ? doc : salesReceiptRecord(doc);
  const ev = SALES_EVENTS.includes(event) ? event : defaultEvent(r);
  const name = r.customerName || 'there';
  const storeName = storeNameOf(store) || 'our store';
  const date = formatDate(r.date || new Date(), prefs) || r.date;
  const pdfName = `${salesKindLabel(r.kind)} Receipt PDF`;

  if (ev === 'delivered') {
    return [
      `Hello ${name},`,
      `Your order (${r.number}) from ${storeName} has been *DELIVERED*!`,
      '',
      '*Delivery & Invoice Summary:*',
      `- Customer: ${r.customerName || '-'}`,
      `- Items: ${itemsText(r)}`,
      '- Status: Delivered',
      `- Total Amount: ${money(r.total)} (${paidSummary(r)})`,
      '',
      `Your ${pdfName} is attached above. Thank you for choosing ${storeName}!`,
    ].join('\n');
  }

  if (r.kind === 'ORDER') {
    return [
      `Hello ${name},`,
      `Thank you for your order at ${storeName}! Your *${r.title}* is attached above.`,
      '',
      '*Order Summary:*',
      `- Order No: ${r.number}`,
      `- Date: ${date}`,
      `- Customer: ${r.customerName || '-'}`,
      ...(r.frames.length ? [`- Frame: ${r.frames.join(', ')}`] : []),
      ...(r.lenses.length ? [`- Lens: ${r.lenses.join(', ')}`] : []),
      ...(r.others.length ? [`- ${r.frames.length || r.lenses.length ? 'Other Items' : 'Items'}: ${r.others.join(', ')}`] : []),
      `- Total Amount: ${money(r.total)}`,
      `- Advance Paid: ${money(r.paid)}`,
      `- Balance Due: ${money(r.balance)}`,
      `- Status: ${ORDER_PLACED_STATUS}`,
      '',
      ORDER_PLACED_NOTICE,
      '',
      ...storeLines(store),
    ].join('\n').trim();
  }

  if (r.kind === 'QUOTATION') {
    return [
      `Hello ${name},`,
      `Here is your *${r.title}* from ${storeName} (attached above).`,
      '',
      '*Quotation Summary:*',
      `- Quotation No: ${r.number}`,
      `- Date: ${date}`,
      `- Customer: ${r.customerName || '-'}`,
      `- Items: ${itemsText(r)}`,
      `- Quoted Amount: ${money(r.total)}`,
      '',
      'This is a price quotation, not a bill. Reply here or visit us to confirm your order.',
      '',
      ...storeLines(store),
    ].join('\n').trim();
  }

  const state = paymentState(r);
  return [
    `Hello ${name},`,
    ev === 'converted'
      ? `Your order (${r.number}) at ${storeName} has been billed. Your *${r.title}* is attached above.`
      : `Thank you for shopping at ${storeName}! Your *${r.title}* is attached above.`,
    '',
    '*Invoice Summary:*',
    `- Invoice No: ${r.number}`,
    `- Date: ${date}`,
    `- Customer: ${r.customerName || '-'}`,
    `- Items: ${itemsText(r)}`,
    `- Total Amount: ${money(r.total)}`,
    `- Paid: ${money(r.paid)}${r.paymentMode && r.paid > 0 ? ` (${r.paymentMode})` : ''}`,
    `- Balance Due: ${money(r.balance)} (${state})`,
    '',
    ...storeLines(store),
  ].join('\n').trim();
}

/** "Invoice_Receipt_INV-2026-0012_Nuhman.pdf" — safe on Windows, Android and WhatsApp. */
export function salesPdfFileName(doc = {}) {
  const r = doc && doc.__salesRecord ? doc : salesReceiptRecord(doc);
  const part = (v) => String(v || '').normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '_').slice(0, 40);
  return `${[`${salesKindLabel(r.kind)}_Receipt`, part(r.number), part(r.customerName)].filter(Boolean).join('_')}.pdf`;
}

/** Customer phone → international digits for wa.me ('' when there is no usable number). */
export function customerWhatsAppNumber(doc = {}, prefs = getBusinessPrefs()) {
  const r = doc && doc.__salesRecord ? doc : salesReceiptRecord(doc);
  return normaliseTypedPhone(r.phone, callingCodeForCountry(prefs?.country));
}

// ── PDF ─────────────────────────────────────────────────────────────────────────────────────
const INK = '#0f172a';
const MUTED = '#475569';
const RULE = '#94a3b8';
const BADGES = {
  PAID: { fill: '#dcfce7', stroke: '#16a34a', badge: 'PAID' },
  'PARTIALLY PAID': { fill: '#fef3c7', stroke: '#d97706', badge: 'PART PAID' },
  UNPAID: { fill: '#fee2e2', stroke: '#dc2626', badge: 'UNPAID' },
  ORDER: { fill: '#e0f2fe', stroke: '#0284c7', badge: 'ORDER PLACED' },
  DELIVERED: { fill: '#dcfce7', stroke: '#16a34a', badge: 'DELIVERED' },
  QUOTATION: { fill: '#ede9fe', stroke: '#7c3aed', badge: 'QUOTATION' },
};

function badgeFor(r) {
  if (r.delivered) return BADGES.DELIVERED;
  if (r.kind === 'ORDER') return BADGES.ORDER;
  if (r.kind === 'QUOTATION') return BADGES.QUOTATION;
  return BADGES[paymentState(r)];
}

/** The Order / Invoice / Quotation receipt as PDF bytes (A4). */
export function buildSalesReceiptPdf(doc = {}, store = {}, prefs = getBusinessPrefs()) {
  const r = doc && doc.__salesRecord ? doc : salesReceiptRecord(doc);
  const storeName = storeNameOf(store) || 'Optical Store';
  const pdf = createPdf({ title: `${r.title} ${r.number}`.trim(), author: storeName });
  const PW = pdf.width;
  const PH = pdf.height;
  const M = 40;
  const CW = PW - 2 * M;
  const FOOTER_H = 112;
  let y = 46;
  const ensure = (h) => { if (y + h > PH - FOOTER_H) { pdf.addPage(); y = 46; } };
  const dash = (v) => (blank(v) ? '-' : String(v).trim());

  // Header — store identity.
  pdf.text(PW / 2, y, fitText(storeName.toUpperCase(), 19, true, CW), { size: 19, bold: true, align: 'center' });
  y += 16;
  const address = store?.document_address || [store?.address, store?.city, store?.state, store?.pin_code].filter((x) => !blank(x)).join(', ');
  wrapText(address, 9.5, false, CW, 2).forEach((line) => { pdf.text(PW / 2, y, line, { size: 9.5, color: MUTED, align: 'center' }); y += 12; });
  const contact = [store?.phone && `Ph: ${store.phone}`, store?.email, store?.gstin && `GSTIN: ${store.gstin}`].filter(Boolean).join('  |  ');
  if (contact) { pdf.text(PW / 2, y, fitText(contact, 9.5, false, CW), { size: 9.5, color: MUTED, align: 'center' }); y += 12; }
  y += 2;
  pdf.line(M, y, PW - M, y, { width: 1.6 });
  y += 24;

  // Title + status badge.
  const style = badgeFor(r);
  pdf.text(M, y, r.title, { size: 14, bold: true });
  const badgeW = textWidth(style.badge, 9, true) + 18;
  pdf.rect(PW - M - badgeW, y - 12.5, badgeW, 17, { fill: style.fill, stroke: style.stroke, width: 1 });
  pdf.text(PW - M - badgeW / 2, y, style.badge, { size: 9, bold: true, color: style.stroke, align: 'center' });
  y += 14;

  // Document + customer details.
  const fields = [
    [`${salesKindLabel(r.kind)} No`, r.number], ['Date', formatDate(r.date || new Date(), prefs) || r.date],
    ['Customer', r.customerName], ['Phone', r.phone],
    ...(r.customerCode ? [['Customer ID', r.customerCode]] : []),
    ...(r.salesperson ? [['Salesman', r.salesperson]] : []),
    ...(r.delivered && r.deliveredAt ? [['Delivered on', formatDate(r.deliveredAt, prefs) || r.deliveredAt]] : []),
  ];
  const rows = Math.ceil(fields.length / 2);
  const boxH = 12 + rows * 17;
  pdf.rect(M, y, CW, boxH, { fill: '#f8fafc', stroke: '#cbd5e1' });
  const colW = CW / 2;
  let fy = y + 20;
  for (let i = 0; i < fields.length; i += 2) {
    [fields[i], fields[i + 1]].forEach((f, c) => {
      if (!f) return;
      const x = M + 10 + c * colW;
      pdf.text(x, fy, f[0], { size: 9.5, color: MUTED });
      pdf.text(x + 80, fy, fitText(dash(f[1]), 10, true, colW - 94), { size: 10, bold: true });
    });
    fy += 17;
  }
  y += boxH + 18;

  // Items.
  const cols = [
    { head: '#', w: 26, align: 'center' },
    { head: 'Item', w: CW - 26 - 70 - 90 - 100, align: 'left' },
    { head: 'Qty', w: 70, align: 'center' },
    { head: 'Rate', w: 90, align: 'right' },
    { head: 'Amount', w: 100, align: 'right' },
  ];
  const colX = [];
  cols.reduce((x, c) => { colX.push(x); return x + c.w; }, M);
  const cellText = (ci, text, ty, opts) => {
    const c = cols[ci];
    const x = c.align === 'center' ? colX[ci] + c.w / 2 : c.align === 'right' ? colX[ci] + c.w - 6 : colX[ci] + 6;
    pdf.text(x, ty, fitText(text, opts.size, opts.bold, c.w - 10), { ...opts, align: c.align });
  };
  ensure(40);
  pdf.rect(M, y, CW, 20, { fill: '#e2e8f0' });
  cols.forEach((c, ci) => cellText(ci, c.head, y + 13.5, { size: 9.5, bold: true }));
  y += 20;
  (r.items.length ? r.items : [{ name: 'No items', qtyText: '', rate: null, total: null, power: '' }]).forEach((it, i) => {
    const powerLines = it.power ? wrapText(it.power, 8.5, false, cols[1].w - 12, 2) : [];
    const h = 18 + powerLines.length * 11;
    ensure(h + 4);
    cellText(0, r.items.length ? String(i + 1) : '', y + 13, { size: 10 });
    cellText(1, it.name, y + 13, { size: 10, bold: true });
    powerLines.forEach((line, li) => pdf.text(colX[1] + 6, y + 25 + li * 11, line, { size: 8.5, color: MUTED }));
    cellText(2, it.qtyText || '', y + 13, { size: 10 });
    cellText(3, it.rate === null || it.rate === undefined ? '' : money(it.rate), y + 13, { size: 10 });
    cellText(4, it.total === null || it.total === undefined ? '' : money(it.total), y + 13, { size: 10 });
    y += h;
    pdf.line(M, y, PW - M, y, { width: 0.4, color: '#cbd5e1' });
  });
  y += 14;

  // Totals.
  const totals = [
    ...(r.subtotal !== null && r.subtotal !== undefined && round2(r.subtotal) !== r.total ? [['Subtotal', money(r.subtotal)]] : []),
    ...(Number(r.discount) > 0 ? [['Discount', `- ${money(r.discount)}`]] : []),
    ...(Number(r.tax) > 0 ? [[`${getTaxLabel(prefs)} (incl.)`, money(r.tax)]] : []),
    [r.kind === 'QUOTATION' ? 'Quoted Amount' : 'Net Total', money(r.total)],
    ...(r.kind === 'QUOTATION' ? [] : [
      [r.kind === 'ORDER' ? 'Advance Paid' : `Paid${r.paymentMode && r.paid > 0 ? ` (${r.paymentMode})` : ''}`, money(r.paid)],
      ['Balance Due', money(r.balance)],
    ]),
  ];
  ensure(totals.length * 17 + 70);
  totals.forEach(([label, amt]) => {
    pdf.text(PW - M - 120, y, fitText(label, 10.5, true, 220), { size: 10.5, bold: true, align: 'right' });
    pdf.text(PW - M - 4, y, amt, { size: 10.5, bold: true, align: 'right' });
    y += 16;
  });
  y += 6;

  // Status box — what the customer looks for. Never a delivery time.
  let statusLabel;
  let statusLines;
  if (r.delivered) {
    statusLabel = 'Status:';
    statusLines = [`Delivered${r.deliveredAt ? ` on ${formatDate(r.deliveredAt, prefs) || r.deliveredAt}` : ''} - ${paidSummary(r)}`];
  } else if (r.kind === 'ORDER') {
    statusLabel = 'Status:';
    statusLines = [ORDER_PLACED_STATUS, ORDER_PLACED_NOTICE];
  } else if (r.kind === 'QUOTATION') {
    statusLabel = 'Note:';
    statusLines = ['This is a price quotation, not a bill.'];
  } else {
    statusLabel = 'Payment Status:';
    statusLines = [`${paymentState(r)}${r.balance > 0.004 ? ` (Balance ${money(r.balance)})` : ''}`];
  }
  const labelW = textWidth(`${statusLabel} `, 11, true);
  const wrapped = statusLines.flatMap((line, i) => wrapText(line, i === 0 ? 11 : 10, i === 0, CW - 24 - labelW, 3)
    .map((text) => ({ text, bold: i === 0 })));
  const sumH = 14 + wrapped.length * 15;
  ensure(sumH + 8);
  pdf.rect(M, y, CW, sumH, { fill: style.fill, stroke: style.stroke, width: 1 });
  pdf.text(M + 12, y + 19, statusLabel, { size: 11, bold: true, color: style.stroke });
  wrapped.forEach((line, i) => pdf.text(M + 12 + labelW, y + 19 + i * 15, line.text, { size: line.bold ? 11 : 10, bold: line.bold, color: INK }));
  y += sumH;

  // Footer — the customer on the left, the store's signature / contact on the right.
  const fy0 = PH - FOOTER_H + 8;
  pdf.line(M, fy0, PW - M, fy0, { width: 0.8, color: RULE });
  const half = CW / 2 - 10;
  let ly = fy0 + 18;
  pdf.text(M, ly, 'Customer', { size: 9, bold: true, color: MUTED });
  ly += 14;
  pdf.text(M, ly, fitText(dash(r.customerName), 11, true, half), { size: 11, bold: true });
  ly += 13;
  [r.phone && `Ph: ${r.phone}`, r.address].filter((x) => !blank(x)).slice(0, 2)
    .forEach((line) => { pdf.text(M, ly, fitText(line, 9.5, false, half), { size: 9.5, color: MUTED }); ly += 12; });
  const rx0 = PW - M;
  let ry = fy0 + 18;
  pdf.text(rx0, ry, fitText(`For ${storeName}`, 10.5, true, half), { size: 10.5, bold: true, align: 'right' });
  ry += 30;
  pdf.line(rx0 - 150, ry, rx0, ry, { width: 0.8 });
  ry += 12;
  pdf.text(rx0, ry, 'Authorised Signatory', { size: 9.5, align: 'right' });
  pdf.text(PW / 2, PH - 18, `This is a computer-generated ${r.title.toLowerCase()}.`, { size: 8, color: '#94a3b8', align: 'center' });
  return pdf.output();
}

/** Everything the share step needs for one document. */
export function buildSalesShare(doc = {}, store = {}, { event, prefs = getBusinessPrefs() } = {}) {
  const record = { ...salesReceiptRecord(doc), __salesRecord: true };
  const message = buildSalesWhatsAppMessage(record, store, { event, prefs });
  const phone = customerWhatsAppNumber(record, prefs);
  return {
    message,
    phone,
    kind: record.kind,
    title: record.title,
    waUrl: whatsappLink(phone, message),
    fileName: salesPdfFileName(record),
    pdf: buildSalesReceiptPdf(record, store, prefs),
  };
}
