// Eye Test → "Send to WhatsApp": the Clinical Record & Receipt PDF plus the caption that goes
// with it, for one saved visit (a billRecordFromExam record) and the Store & Clinic Profile.
// Pure (no React / DOM) so it runs under `node --test`; the browser side (share sheet / download
// + wa.me chat) lives in eyeTestWhatsAppShare.js.
import { eyeTestFeeTotal, eyeTestReceiptNo } from './eyeTestBill.js';
import { formatCurrency, formatDate, getBusinessPrefs } from './localeFormat.js';
import { callingCodeForCountry, normaliseTypedPhone, whatsappLink } from './offerWhatsApp.js';
import { createPdf, fitText, textWidth, wrapText } from './simplePdf.js';
import { professionalRoleLabel } from './professionalNames.js';

const blank = (v) => v === undefined || v === null || String(v).trim() === '';
const money = (v) => formatCurrency(Number(v) || 0);

/** "UPI" / "Cash" — how the fee was collected, as the patient reads it. */
export const shortPayMode = (mode) => (String(mode || '').toUpperCase() === 'UPI' ? 'UPI' : 'Cash');

export const storeNameOf = (store = {}) => String(store.display_name || store.name || '').trim();

function feeFigures(r) {
  const total = r.isFreeTest ? 0 : eyeTestFeeTotal(r);
  const paid = Number(r.paidAmount) || 0;
  return { total, paid, balance: Math.max(0, total - paid) };
}

/** The payment kind of a visit: FREE, PAID, PARTIAL, UNPAID, PENDING (pay with the sale) or BILLED. */
export function paymentKind(r = {}) {
  const { total, paid, balance } = feeFigures(r);
  if (r.isFreeTest || r.feeStatus === 'FREE' || total <= 0) return 'FREE';
  if (r.feeStatus === 'PENDING') return 'PENDING';
  if (r.feeStatus === 'BILLED') return 'BILLED';
  if (paid <= 0) return 'UNPAID';
  return balance > 0.004 ? 'PARTIAL' : 'PAID';
}

/** The full line printed on the PDF after "Payment Status:". */
export function paymentStatusText(r = {}) {
  const { total, paid, balance } = feeFigures(r);
  const via = shortPayMode(r.paymentMode);
  switch (paymentKind(r)) {
    case 'FREE': return 'No Payment / Free Eye Test';
    case 'PENDING': return `Pending (Amount: ${money(total)} - payable with the frame / lens purchase)`;
    case 'BILLED': return `Billed (Amount: ${money(total)} on ${r.feeInvoiceNumber || 'the frame / lens bill'})`;
    case 'UNPAID': return `Unpaid (Amount due: ${money(total)})`;
    case 'PARTIAL': return `Partly Paid (Amount: ${money(paid)} via ${via}; Balance: ${money(balance)})`;
    default: return `Paid (Amount: ${money(paid)} via ${via})`;
  }
}

/** The shorter wording used in the WhatsApp caption. */
export function paymentStatusShort(r = {}) {
  const { total, paid, balance } = feeFigures(r);
  const via = shortPayMode(r.paymentMode);
  switch (paymentKind(r)) {
    case 'FREE': return 'Free Eye Test / No Payment';
    case 'PENDING': return `${money(total)} pending - payable with your frame / lens purchase`;
    case 'BILLED': return `${money(total)} billed on ${r.feeInvoiceNumber || 'your frame / lens bill'}`;
    case 'UNPAID': return `Unpaid - ${money(total)} due`;
    case 'PARTIAL': return `Paid ${money(paid)} via ${via} (Balance ${money(balance)})`;
    default: return `Paid ${money(paid)} via ${via}`;
  }
}

/** The caption sent with the PDF. */
export function buildEyeTestWhatsAppMessage(r = {}, store = {}, prefs = getBusinessPrefs()) {
  const name = String(r.name || '').trim() || 'there';
  const storeName = storeNameOf(store) || 'our store';
  const storePhone = String(store.phone || store.whatsapp || '').trim();
  const date = formatDate(r.date || new Date(), prefs) || String(r.date || '');
  return [
    `Hello ${name},`,
    `Thank you for visiting ${storeName}. Your Eye Test & Clinical Record details are attached in the PDF above.`,
    '',
    '*Eye Test Summary:*',
    `- Patient Name: ${String(r.name || '').trim() || '-'}${blank(r.age) ? '' : ` (Age: ${String(r.age).trim()})`}`,
    '- Service: Eye Testing & Clinical Checkup',
    `- Payment Status: ${paymentStatusShort(r)}`,
    `- Date: ${date}`,
    '',
    `Please find your detailed Rx & Receipt in the attached PDF. ${storePhone
      ? `For any queries, contact us at ${storePhone}.`
      : 'For any queries, please contact us at the store.'}`,
  ].join('\n');
}

/** "EyeTest_Rahul_K_02-12-2026.pdf" — patient + visit date; safe on Windows, Android and WhatsApp. */
export function eyeTestPdfFileName(r = {}) {
  const part = (v) => String(v || '').normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '_').slice(0, 40);
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(r.date || ''));
  const d = iso ? null : new Date();
  const date = iso ? `${iso[3]}-${iso[2]}-${iso[1]}`
    : `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`;
  return `${['EyeTest', part(r.name) || part(r.testNo) || 'Patient', date].join('_')}.pdf`;
}

/** Patient phone → international digits for wa.me ('' when there is no usable number). */
export function patientWhatsAppNumber(r = {}, prefs = getBusinessPrefs()) {
  return normaliseTypedPhone(r.phone, callingCodeForCountry(prefs?.country));
}

// ── PDF ─────────────────────────────────────────────────────────────────────────────────────
const INK = '#0f172a';
const MUTED = '#475569';
const RULE = '#94a3b8';
const STATUS_STYLE = {
  FREE: { fill: '#e0f2fe', stroke: '#0284c7', badge: 'FREE TEST' },
  PAID: { fill: '#dcfce7', stroke: '#16a34a', badge: 'PAID' },
  PARTIAL: { fill: '#fef3c7', stroke: '#d97706', badge: 'PART PAID' },
  UNPAID: { fill: '#fee2e2', stroke: '#dc2626', badge: 'UNPAID' },
  PENDING: { fill: '#fef3c7', stroke: '#d97706', badge: 'FEE PENDING' },
  BILLED: { fill: '#e0e7ff', stroke: '#4f46e5', badge: 'BILLED' },
};

/** The Clinical Record & Receipt as PDF bytes (A4). */
export function buildEyeTestPdf(r = {}, store = {}, prefs = getBusinessPrefs()) {
  const storeName = storeNameOf(store) || 'Eye Clinic';
  const pdf = createPdf({ title: `Eye Test ${r.testNo || ''} ${r.name || ''}`.trim(), author: storeName });
  const PW = pdf.width;
  const PH = pdf.height;
  const M = 40;
  const CW = PW - 2 * M;
  const FOOTER_H = 112;
  let y = 46;

  const ensure = (h) => { if (y + h > PH - FOOTER_H) { pdf.addPage(); y = 46; } };
  const section = (title) => {
    ensure(40);
    y += 16;
    pdf.text(M, y, title, { size: 10.5, bold: true, color: '#334155' });
    y += 5;
    pdf.line(M, y, PW - M, y, { width: 0.6, color: RULE });
    y += 13;
  };
  const dash = (v) => (blank(v) ? '-' : String(v).trim());

  // Header — store identity.
  pdf.text(PW / 2, y, fitText(storeName.toUpperCase(), 19, true, CW), { size: 19, bold: true, align: 'center' });
  y += 16;
  const address = store.document_address || [store.address, store.city, store.state, store.pin_code].filter((x) => !blank(x)).join(', ');
  wrapText(address, 9.5, false, CW, 2).forEach((line) => { pdf.text(PW / 2, y, line, { size: 9.5, color: MUTED, align: 'center' }); y += 12; });
  const contact = [store.phone && `Ph: ${store.phone}`, store.email, store.gstin && `GSTIN: ${store.gstin}`].filter(Boolean).join('  |  ');
  if (contact) { pdf.text(PW / 2, y, fitText(contact, 9.5, false, CW), { size: 9.5, color: MUTED, align: 'center' }); y += 12; }
  if (store.clinical_reg_no) { pdf.text(PW / 2, y, `Clinical Reg. No: ${store.clinical_reg_no}`, { size: 9.5, color: MUTED, align: 'center' }); y += 12; }
  y += 2;
  pdf.line(M, y, PW - M, y, { width: 1.6 });
  y += 24;

  // Title + status badge.
  const kind = paymentKind(r);
  const style = STATUS_STYLE[kind] || STATUS_STYLE.PAID;
  pdf.text(M, y, 'EYE TEST & CLINICAL RECORD / RECEIPT', { size: 13.5, bold: true });
  const badgeW = textWidth(style.badge, 9, true) + 18;
  pdf.rect(PW - M - badgeW, y - 12.5, badgeW, 17, { fill: style.fill, stroke: style.stroke, width: 1 });
  pdf.text(PW - M - badgeW / 2, y, style.badge, { size: 9, bold: true, color: style.stroke, align: 'center' });
  y += 14;

  // Patient details — two columns in a light box.
  const fields = [
    ['Patient Name', r.name], ['Test No', r.testNo],
    ['Patient ID', r.patientId], ['Date', formatDate(r.date || new Date(), prefs) || r.date],
    ['Age / Gender', [r.age, r.gender].filter((x) => !blank(x)).join(' / ')], ['Phone', r.phone],
    [professionalRoleLabel(r.optometrist, 'Optometrist'), r.optometrist],
    kind === 'PAID' || kind === 'PARTIAL' ? ['Receipt No', eyeTestReceiptNo(r.testNo)] : ['Service', 'Eye Test & Checkup'],
  ];
  const addrLines = wrapText(r.address, 10, false, CW - 20 - 86, 2);
  const rows = Math.ceil(fields.length / 2);
  const boxH = 12 + rows * 17 + addrLines.length * 13 + 4;
  pdf.rect(M, y, CW, boxH, { fill: '#f8fafc', stroke: '#cbd5e1' });
  const colW = CW / 2;
  let fy = y + 20;
  for (let i = 0; i < fields.length; i += 2) {
    [fields[i], fields[i + 1]].forEach((f, c) => {
      if (!f) return;
      const x = M + 10 + c * colW;
      pdf.text(x, fy, f[0], { size: 9.5, color: MUTED });
      pdf.text(x + 86, fy, fitText(dash(f[1]), 10, true, colW - 100), { size: 10, bold: true });
    });
    fy += 17;
  }
  if (addrLines.length) {
    pdf.text(M + 10, fy, 'Address', { size: 9.5, color: MUTED });
    addrLines.forEach((line) => { pdf.text(M + 96, fy, line, { size: 10 }); fy += 13; });
  }
  y += boxH;

  // Prescription.
  section('EXAMINATION / PRESCRIPTION (Rx)');
  const rx = r.rx || {};
  const od = rx.od || {};
  const os = rx.os || {};
  const hasRx = ['sph', 'cyl', 'axis', 'va'].some((k) => !blank(od[k]) || !blank(os[k])) || !blank(rx.odAdd) || !blank(rx.osAdd);
  if (hasRx) {
    const heads = ['Eye', 'SPH', 'CYL', 'AXIS', 'VA', 'ADD'];
    const eyeW = 110;
    const cellW = (CW - eyeW) / 5;
    const colX = (i) => (i === 0 ? M : M + eyeW + (i - 1) * cellW);
    const colWidth = (i) => (i === 0 ? eyeW : cellW);
    const RH = 22;
    const tableRows = [
      heads,
      ['Right Eye (OD)', od.sph, od.cyl, od.axis, od.va, rx.odAdd],
      ['Left Eye (OS)', os.sph, os.cyl, os.axis, os.va, rx.osAdd],
    ];
    ensure(RH * 3 + 20);
    tableRows.forEach((cells, ri) => {
      if (ri === 0) pdf.rect(M, y, CW, RH, { fill: '#e2e8f0' });
      cells.forEach((v, ci) => {
        pdf.rect(colX(ci), y, colWidth(ci), RH, { stroke: RULE, width: 0.6 });
        const bold = ri === 0 || ci === 0;
        const size = ri === 0 ? 9.5 : 10.5;
        const text = fitText(ri === 0 ? v : dash(v), size, bold, colWidth(ci) - 8);
        pdf.text(colX(ci) + colWidth(ci) / 2, y + 14.5, text, { size, bold, align: 'center' });
      });
      y += RH;
    });
    y += 14;
    if (!blank(rx.pd)) { pdf.text(M, y, `PD (Pupillary Distance): ${String(rx.pd).trim()}`, { size: 10, bold: true }); y += 14; }
  } else {
    pdf.text(M, y, 'No refraction recorded for this visit.', { size: 10, color: MUTED });
    y += 14;
  }
  [['Diagnosis', r.diagnosis], ['Advice', r.advice], ['Next visit', r.nextVisit && (formatDate(r.nextVisit, prefs) || r.nextVisit)]]
    .filter(([, v]) => !blank(v))
    .forEach(([label, v]) => {
      const lines = wrapText(v, 10, false, CW - 70, 4);
      ensure(lines.length * 13 + 4);
      pdf.text(M, y, `${label}:`, { size: 10, bold: true, color: '#334155' });
      lines.forEach((line) => { pdf.text(M + 70, y, line, { size: 10 }); y += 13; });
      y += 2;
    });

  // Charges + receipt.
  section('CHARGES & PAYMENT');
  const { total, paid, balance } = feeFigures(r);
  const charges = kind === 'FREE'
    ? [['Eye Examination - Free Test', money(0)]]
    : [['Eye Examination / Procedure Charge', money(r.procedureCharge)],
      ...(Number(r.medicineCharge) ? [['Medicine / Pharmacy Charge', money(r.medicineCharge)]] : []),
      ...(Number(r.medicalAidCharge)
        ? [[`Medical Aid Cover${r.medicalAidName ? ` (${r.medicalAidName})` : ''}`, `- ${money(r.medicalAidCharge)}`]] : [])];
  const totals = kind === 'FREE' ? [['Amount Payable', 'FREE']]
    : [['Total', money(total)],
      ...(kind === 'PAID' || kind === 'PARTIAL' ? [[`Paid (${shortPayMode(r.paymentMode)})`, money(paid)]] : []),
      ...(kind === 'PARTIAL' || kind === 'UNPAID' ? [['Balance Due', money(balance)]] : [])];
  const amtW = 130;
  ensure((charges.length + totals.length) * 19 + 70);
  charges.forEach(([label, amt]) => {
    pdf.text(M + 4, y, fitText(label, 10, false, CW - amtW - 12), { size: 10 });
    pdf.text(PW - M - 4, y, amt, { size: 10, align: 'right' });
    y += 6;
    pdf.line(M, y, PW - M, y, { width: 0.4, color: '#cbd5e1' });
    y += 13;
  });
  totals.forEach(([label, amt]) => {
    pdf.text(PW - M - amtW - 10, y, label, { size: 10.5, bold: true, align: 'right' });
    pdf.text(PW - M - 4, y, amt, { size: 10.5, bold: true, align: 'right' });
    y += 16;
  });
  y += 4;

  // Payment summary — the line the patient looks for.
  const statusLines = wrapText(paymentStatusText(r), 11, true, CW - 24 - textWidth('Payment Status: ', 11, true), 3);
  const sumH = 14 + statusLines.length * 15;
  ensure(sumH + 8);
  pdf.rect(M, y, CW, sumH, { fill: style.fill, stroke: style.stroke, width: 1 });
  const labelW = textWidth('Payment Status: ', 11, true);
  pdf.text(M + 12, y + 19, 'Payment Status:', { size: 11, bold: true, color: style.stroke });
  statusLines.forEach((line, i) => pdf.text(M + 12 + labelW, y + 19 + i * 15, line, { size: 11, bold: true }));
  y += sumH;

  // Footer — the patient on the left, the store's signature / contact on the right.
  const fy0 = PH - FOOTER_H + 8;
  pdf.line(M, fy0, PW - M, fy0, { width: 0.8, color: RULE });
  const half = CW / 2 - 10;
  let ly = fy0 + 18;
  pdf.text(M, ly, 'Customer', { size: 9, bold: true, color: MUTED });
  ly += 14;
  pdf.text(M, ly, fitText(dash(r.name), 11, true, half), { size: 11, bold: true });
  ly += 13;
  [r.phone && `Ph: ${r.phone}`, r.patientId && `Patient ID: ${r.patientId}`, r.address]
    .filter((x) => !blank(x)).slice(0, 3)
    .forEach((line) => { pdf.text(M, ly, fitText(line, 9.5, false, half), { size: 9.5, color: MUTED }); ly += 12; });

  const rx0 = PW - M;
  let ry = fy0 + 18;
  pdf.text(rx0, ry, fitText(`For ${storeName}`, 10.5, true, half), { size: 10.5, bold: true, align: 'right' });
  ry += 30;
  pdf.line(rx0 - 150, ry, rx0, ry, { width: 0.8 });
  ry += 12;
  pdf.text(rx0, ry, fitText(r.optometrist ? `${r.optometrist} (${professionalRoleLabel(r.optometrist, 'Optometrist')})` : 'Authorised Signatory', 9.5, false, half), { size: 9.5, align: 'right' });
  ry += 12;
  const storeContact = [store.phone && `Ph: ${store.phone}`, store.email].filter(Boolean).join('  |  ');
  if (storeContact) pdf.text(rx0, ry, fitText(storeContact, 9, false, half), { size: 9, color: MUTED, align: 'right' });

  pdf.text(PW / 2, PH - 18, 'This is a computer-generated clinical record and receipt.', { size: 8, color: '#94a3b8', align: 'center' });
  return pdf.output();
}

/** Everything the share step needs for one visit. */
export function buildEyeTestShare(r = {}, store = {}, prefs = getBusinessPrefs()) {
  const message = buildEyeTestWhatsAppMessage(r, store, prefs);
  const phone = patientWhatsAppNumber(r, prefs);
  return {
    message,
    phone,
    waUrl: whatsappLink(phone, message),
    fileName: eyeTestPdfFileName(r),
    pdf: buildEyeTestPdf(r, store, prefs),
  };
}
