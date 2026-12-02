// Run: npm run test:eye-test-whatsapp   (Node's built-in test runner)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPdf, FONT_WIDTH_TABLES, fitText, textWidth, toPdfChars, wrapText } from '../simplePdf.js';
import {
  buildEyeTestPdf, buildEyeTestShare, buildEyeTestWhatsAppMessage, eyeTestPdfFileName,
  patientWhatsAppNumber, paymentKind, paymentStatusShort, paymentStatusText,
} from '../eyeTestWhatsApp.js';
import { callingCodeForCountry } from '../offerWhatsApp.js';

const prefs = { country: 'IN', date_format: 'DD/MM/YYYY', base_currency: 'INR', currency_decimals: 2, number_format: 'INDIAN', show_currency_symbol: true };
const store = { display_name: 'G Opticals', phone: '0484 123456', email: 'shop@example.com', address: 'MG Road', city: 'Kochi' };
const base = {
  testNo: '1042', date: '2026-12-02', patientId: 'P-1007', name: 'Rahul K', phone: '98470 11111', age: '34', gender: 'Male',
  address: 'Kakkanad, Kochi', optometrist: 'Anu', testType: 'GENERAL',
  rx: { od: { sph: '-1.25', cyl: '-0.50', axis: '180', va: '6/6' }, os: { sph: '-1.00', cyl: '', axis: '', va: '6/6' }, odAdd: '', osAdd: '', pd: '62' },
  diagnosis: 'Myopia', advice: 'Use glasses full time', nextVisit: '2027-06-02',
  isFreeTest: false, procedureCharge: 300, medicineCharge: 0, medicalAidCharge: 0, paidAmount: 300, paymentMode: 'UPI', feeStatus: 'PAID',
};
const free = { ...base, isFreeTest: true, procedureCharge: 0, paidAmount: 0, paymentMode: '', feeStatus: 'FREE' };
const latin1 = (bytes) => Array.from(bytes, (b) => String.fromCharCode(b)).join('');

test('width tables cover ASCII 32..126', () => {
  assert.equal(FONT_WIDTH_TABLES.regular.length, 95);
  assert.equal(FONT_WIDTH_TABLES.bold.length, 95);
  assert.ok(textWidth('WWW', 10, true) > textWidth('iii', 10, true));
});

test('text is mapped to what the built-in fonts can draw', () => {
  assert.equal(toPdfChars('₹300'), 'Rs. 300');
  assert.equal(toPdfChars('a − b'), 'a - b');
  assert.equal(toPdfChars('—').charCodeAt(0), 151);
  assert.equal(toPdfChars('മ'), '?');
});

test('fit and wrap stay inside the width', () => {
  const long = 'Kakkanad Infopark Phase Two Road near the Metro Station Kochi Kerala India';
  const fitted = fitText(long, 10, false, 100);
  assert.ok(fitted.endsWith('...'));
  assert.ok(textWidth(fitted, 10, false) <= 100);
  const lines = wrapText(long, 10, false, 120);
  assert.ok(lines.length > 1);
  lines.forEach((l) => assert.ok(textWidth(l, 10, false) <= 120, l));
  const capped = wrapText(long, 10, false, 120, 2);
  assert.equal(capped.length, 2);
  assert.ok(capped[1].endsWith('...'));
  wrapText('Supercalifragilisticexpialidocious', 10, false, 40).forEach((l) => assert.ok(textWidth(l, 10, false) <= 40));
});

test('the PDF is well formed: header, objects, xref offsets, EOF', () => {
  const pdf = createPdf({ title: 'T (1)' });
  pdf.text(40, 40, 'Hello (world) \\ ₹5').line(40, 50, 100, 50).rect(40, 60, 50, 20, { fill: '#eeeeee', stroke: '#000' });
  const s = latin1(pdf.output());
  assert.ok(s.startsWith('%PDF-1.4'));
  assert.ok(s.trimEnd().endsWith('%%EOF'));
  assert.match(s, /\(Hello \\\(world\\\) \\\\ Rs\. 5\) Tj/);
  const xrefAt = Number(s.match(/startxref\n(\d+)/)[1]);
  assert.ok(s.slice(xrefAt).startsWith('xref'));
  const entries = [...s.slice(xrefAt).matchAll(/(\d{10}) 00000 n /g)].map((m) => Number(m[1]));
  entries.forEach((off, i) => assert.ok(s.slice(off).startsWith(`${i + 1} 0 obj`), `object ${i + 1}`));
  // Stream lengths match their content.
  for (const m of s.matchAll(/<< \/Length (\d+) >>\nstream\n/g)) {
    const start = m.index + m[0].length;
    assert.equal(s.slice(start + Number(m[1]), start + Number(m[1]) + 10), '\nendstream');
  }
});

test('payment status wording for each case', () => {
  assert.equal(paymentKind(base), 'PAID');
  assert.match(paymentStatusText(base), /^Paid \(Amount: ₹300\.00 via UPI\)$/);
  assert.match(paymentStatusShort(base), /^Paid ₹300\.00 via UPI$/);
  assert.equal(paymentStatusText({ ...base, paymentMode: 'CASH' }).includes('via Cash'), true);
  assert.equal(paymentStatusText(free), 'No Payment / Free Eye Test');
  assert.equal(paymentStatusShort(free), 'Free Eye Test / No Payment');
  assert.equal(paymentKind({ ...base, paidAmount: 100 }), 'PARTIAL');
  assert.match(paymentStatusText({ ...base, paidAmount: 100 }), /Balance: ₹200\.00/);
  assert.equal(paymentKind({ ...base, paidAmount: 0, paymentMode: '', feeStatus: 'PENDING' }), 'PENDING');
  assert.match(paymentStatusText({ ...base, paidAmount: 0, feeStatus: 'PENDING' }), /^Pending/);
});

test('the caption follows the agreed layout', () => {
  const msg = buildEyeTestWhatsAppMessage(base, store, prefs);
  assert.ok(msg.startsWith('Hello Rahul K,\nThank you for visiting G Opticals.'));
  assert.match(msg, /- Patient Name: Rahul K \(Age: 34\)/);
  assert.match(msg, /\n\n\*Eye Test Summary:\*\n/);
  assert.match(msg, /- Service: Eye Testing & Clinical Checkup/);
  assert.match(msg, /- Payment Status: Paid ₹300\.00 via UPI/);
  assert.match(msg, /- Date: 02\/12\/2026/);
  assert.match(msg, /contact us at 0484 123456\.$/);
  const noAge = buildEyeTestWhatsAppMessage({ ...free, age: '' }, {}, prefs);
  assert.match(noAge, /- Patient Name: Rahul K\n/);
  assert.match(noAge, /Free Eye Test \/ No Payment/);
  assert.match(noAge, /visiting our store/);
});

test('phone, file name and share bundle', () => {
  assert.equal(callingCodeForCountry('in'), '91');
  assert.equal(callingCodeForCountry('QA'), '974');
  assert.equal(patientWhatsAppNumber(base, prefs), '919847011111');
  assert.equal(patientWhatsAppNumber({ ...base, phone: '+974 5555 1234' }, prefs), '97455551234');
  assert.equal(patientWhatsAppNumber({ ...base, phone: '' }, prefs), '');
  assert.equal(eyeTestPdfFileName(base), 'EyeTest_Rahul_K_02-12-2026.pdf');
  assert.equal(eyeTestPdfFileName({ name: 'A/B: C*', date: '2026-01-05' }), 'EyeTest_AB_C_05-01-2026.pdf');
  assert.match(eyeTestPdfFileName({ testNo: '7' }), /^EyeTest_7_\d{2}-\d{2}-\d{4}\.pdf$/);
  const share = buildEyeTestShare(base, store, prefs);
  assert.ok(share.waUrl.startsWith('https://wa.me/919847011111?text=Hello%20Rahul'));
  assert.ok(latin1(share.pdf).startsWith('%PDF'));
});

test('the record PDF carries store, patient, Rx and payment status', () => {
  const s = latin1(buildEyeTestPdf(base, store, prefs));
  for (const needle of ['G OPTICALS', 'Rahul K', 'P-1007', '02/12/2026', 'SPH', 'AXIS', '-1.25', '180', 'PD \\(Pupillary Distance\\): 62',
    'Payment Status:', 'Paid \\(Amount: Rs. 300.00 via UPI\\)', 'For G Opticals', 'Myopia']) {
    assert.ok(s.includes(`(${needle}`) || s.includes(needle), needle);
  }
  assert.match(s, /\/Count 1 /);
  const f = latin1(buildEyeTestPdf({ ...free, rx: { od: {}, os: {} } }, {}, prefs));
  assert.ok(f.includes('No Payment / Free Eye Test'));
  assert.ok(f.includes('No refraction recorded'));
  assert.ok(f.includes('EYE CLINIC'));
});

test('very long notes push onto a second page instead of overflowing', () => {
  const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
  const s = latin1(buildEyeTestPdf({ ...base, diagnosis: words, advice: words, address: words }, { ...store, address: words }, prefs));
  assert.match(s, /\/Count [12] /);
});
