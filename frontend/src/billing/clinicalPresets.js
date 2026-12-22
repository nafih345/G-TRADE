// Built-in Eye Test / Clinical / Prescription layout, used only when no saved template can be
// loaded (first run before the server seeded its starters, or the template list could not be
// fetched). Mirrors backend apps/billing/bill_presets.py eye_test_page() (A4 / A5 portrait) so
// an offline print looks like the starter the designer offers.
import { defaultClinicalConfig } from './clinicalBlock.js';

const E = (id, type, x, y, w, h, style = {}, extra = {}) => ({ id, type, x, y, w, h, style, ...extra });
const LABEL = { color: '#64748b', fontWeight: 600 };
const metaList = (id, x, y, w, h, rows, labelWidth = 24, fontSize = 8.5) => E(id, 'fieldList', x, y, w, h, { fontSize }, {
  fields: rows.map(([field, label]) => ({ field, label })), layout: 'rows', labelWidth, hideEmpty: true, separator: ':', labelStyle: LABEL,
});

export function clinicalLayoutConfig(docType, W = 186, { primary = '#0f766e', nameSize = 16 } = {}) {
  const small = W < 150;
  const metaW = small ? 56 : 66;
  const leftW = W - metaW - 3;
  const [logoW, logoH] = small ? [20, 15] : [26, 19];
  const panelY = logoH + 5.5;
  const panelH = small ? 17 : 19;
  const half = (W - 6) / 2;
  const lw = small ? 22 : 25;
  const pf = small ? 7.5 : 8.5;
  const header = [
    E('logo', 'logo', 0, 0, logoW, logoH, {}, { fit: 'contain' }),
    E('company', 'companyBlock', logoW + 3, 0, leftW - logoW - 3, logoH + 2, { fontSize: small ? 7 : 8, lineHeight: 1.3, shrinkToFit: true }, {
      show: { name: true, tagline: true, address: true, phone: true, email: true, website: !small, gstin: false, pan: false },
      nameSize, nameColor: primary, protected: true,
    }),
    E('title', 'field', W - metaW, 0, metaW, 8, { fontSize: small ? 11 : 13, fontWeight: 800, align: 'right', color: primary, uppercase: true, shrinkToFit: true },
      { field: 'document.title', labelPosition: 'none', hideIfEmpty: false, protected: true }),
    // Mirrors bill_presets.eye_test_page: a Prescription names its order (row hidden when blank).
    metaList('meta', W - metaW, 9, metaW, 12, docType === 'PRESCRIPTION'
      ? [['document.orderNumber', 'Order No'], ['exam.number', 'Test No'], ['exam.date', 'Date']]
      : [['exam.number', 'Test No'], ['exam.date', 'Date'], ['exam.time', 'Time']], 18),
    E('rule', 'line', 0, logoH + 3.5, W, 1, {}, { orientation: 'h', thickness: 0.7, color: primary }),
    E('pbox', 'box', 0, panelY, W, panelH, { bg: '#f8fafc', borderWidth: 0.3, borderColor: '#cbd5e1', radius: 1.5 }),
    { ...metaList('patient', 2, panelY + 1.2, half, panelH - 2, [['patient.name', 'Patient Name'], ['patient.id', 'Patient ID'], ['patient.ageGender', 'Age / Gender'], ['patient.phone', 'Mobile']], lw, pf), hideEmpty: false },
    { ...metaList('visit', 4 + half, panelY + 1.2, half - 2, panelH - 2, [['exam.number', 'Exam No'], ['exam.date', 'Exam Date'], ['exam.examiner', 'Doctor / Optom.'], ['patient.address', 'Address']], lw, pf), hideEmpty: false },
  ];
  const sigW = small ? 50 : 60;
  const summary = [
    E('examiner', 'field', W - sigW, 0, sigW, 5, { fontSize: 8.5, fontWeight: 700, align: 'center' }, { field: 'exam.examiner', labelPosition: 'none', hideIfEmpty: true }),
    E('sign', 'signature', W - sigW, 5, sigW, 11, { fontSize: 8, align: 'center' }, { label: 'Doctor / Optometrist Signature', showLine: true, showCompany: false }),
    E('disclaimer', 'text', 0, 6, W - sigW - 6, 10, { fontSize: 7, color: '#64748b', lineHeight: 1.3 },
      { text: 'This report records the examination on the date shown. Please bring it on your next visit.' }),
  ];
  const footer = [
    E('frule', 'line', 0, 0, W, 1, {}, { orientation: 'h', thickness: 0.3, color: '#cbd5e1' }),
    E('fnote', 'text', 0, 1.2, W - 40, 4.5, { fontSize: 7, color: '#64748b' }, { text: '{{company.name}} · {{company.phone}}' }),
    E('fpage', 'pageNumber', W - 40, 1.2, 40, 4.5, { fontSize: 7, color: '#64748b', align: 'right' }, { format: 'Page {page} of {pages}' }),
  ];
  const clinical = defaultClinicalConfig(docType);
  clinical.style = { ...clinical.style, titleColor: primary, fontSize: small ? 8 : 8.5, valueSize: small ? 9.5 : 10.5 };
  return {
    schema: 2,
    theme: { name: 'Teal', useBrand: false, primary, accent: '#0f172a', text: '#0f172a', muted: '#64748b', border: '#cbd5e1', headerBg: '#0f172a', headerText: '#ffffff', fontFamily: "'Segoe UI', Arial, sans-serif", fontSize: small ? 8 : 8.5, lineHeight: 1.3 },
    format: { currencySymbol: '₹', decimals: 2, dateFormat: 'DD-MM-YYYY', thousands: 'indian', zeroAsDash: false },
    page: { headerOnEveryPage: true, summaryAt: 'after-items', background: '' },
    bands: {
      header: { height: panelY + panelH + 1, elements: header },
      items: { visible: false, marginTop: 0, marginBottom: 0, table: { columns: [] } },
      summary: { height: 17, elements: summary },
      footer: { height: 6, elements: footer },
      clinical,
    },
  };
}

const TITLES = {
  EYE_TEST_REPORT: 'Eye Test Report (A4)', CLINICAL_EXAM: 'Clinical Examination Report (A4)',
  EYE_TEST_RX: 'Eye Test + Prescription (A4)', PRESCRIPTION: 'Prescription / Rx (A4)',
};

/** Offline fallback template for a clinical document type. */
export function clinicalFallbackTemplate(docType) {
  return {
    id: `preset-clinical-${docType}`, name: TITLES[docType] || 'Eye Test Report (A4)', template_type: 'CUSTOM',
    paper_size: 'A4', orientation: 'portrait', margins: { top: 12, right: 12, bottom: 12, left: 12 },
    is_active: true, is_default: false, is_preset: true,
    config: clinicalLayoutConfig(docType, 186, { primary: docType === 'PRESCRIPTION' || docType === 'CLINICAL_EXAM' ? '#1e3a8a' : '#0f766e' }),
  };
}
