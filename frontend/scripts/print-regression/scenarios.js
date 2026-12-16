// Regression scenarios (sample data only). Each builds a BillModel from the designer's sample.
export const PRESET_DOC = {
  'wholesale-a4': 'WHOLESALE_BILL', 'job-slip-a5': 'ORDER_BILL', 'quotation-a4': 'QUOTATION', 'purchase-a4': 'PURCHASE_BILL',
  'receipt-a5': 'PAYMENT_RECEIPT', 'sales-return-a4': 'SALES_RETURN', 'purchase-return-a4': 'PURCHASE_RETURN',
  'lens-order-a5': 'LENS_ORDER', 'order-rx-a4': 'ORDER_RX',
  'prescription-a5': 'PRESCRIPTION', 'prescription-a4': 'PRESCRIPTION', 'prescription-80': 'PRESCRIPTION',
  'eye-test-report-a4': 'EYE_TEST_REPORT', 'eye-test-report-a5': 'EYE_TEST_REPORT', 'eye-test-report-a4l': 'EYE_TEST_REPORT',
  'clinical-exam-a4': 'CLINICAL_EXAM', 'eye-test-rx-a4': 'EYE_TEST_RX', 'eye-test-rx-a5l': 'EYE_TEST_RX',
};
const OPTICAL = ['lens-order-a5', 'order-rx-a4', 'prescription-a5', 'prescription-a4', 'prescription-80',
  'eye-test-report-a4', 'eye-test-report-a5', 'eye-test-report-a4l', 'clinical-exam-a4', 'eye-test-rx-a4', 'eye-test-rx-a5l'];
const ITEMS = ['SALES_INVOICE', 'WHOLESALE_BILL', 'ORDER_BILL', 'QUOTATION', 'PURCHASE_BILL', 'SALES_RETURN', 'PURCHASE_RETURN'];
const SALES = ['SALES_INVOICE', 'WHOLESALE_BILL', 'ORDER_BILL'];

const longParty = (m) => {
  const p = { ...m.party, name: 'Dr. Venkataraghavan Subramaniam Ramachandran Iyer (Retd. Chief Medical Officer)',
    address: '14th Floor, Prestige Shantiniketan Tower B, Whitefield Main Road, Near ITPL Gate No. 2, Mahadevapura Post, Bengaluru Urban District, Karnataka 560048, India' };
  return { ...m, party: p, customer: p };
};

export const SCENARIOS = [
  { id: 'one-item', legacy: true, docTypes: ITEMS, build: (s, t) => s(t, { itemCount: 1 }) },
  { id: 'multi-item', legacy: true, docTypes: ITEMS, build: (s, t) => s(t, { itemCount: 8 }) },
  { id: 'long-customer', legacy: true, docTypes: [...ITEMS, 'PAYMENT_RECEIPT'], build: (s, t) => longParty(s(t, { itemCount: 3 })) },
  { id: 'long-description', docTypes: ITEMS, build: (s, t) => s(t, { itemCount: 12, longNames: true }) },
  {
    id: 'discounts', docTypes: SALES,
    build: (s, t) => {
      const m = s(t, { itemCount: 6 });
      const items = m.items.map((it, i) => ({ ...it, discount: i % 2 ? Math.round(it.rate * it.qty * 0.1) : 50, discountPercent: i % 2 ? 10 : null }));
      return { ...m, items, totals: { ...m.totals, additionalDiscount: 200 } };
    },
  },
  {
    id: 'fully-paid', docTypes: SALES,
    build: (s, t) => {
      const m = s(t, { itemCount: 4 });
      const g = m.totals.grandTotal;
      return { ...m, document: { ...m.document, paymentStatus: 'PAID' }, totals: { ...m.totals, paid: g, balance: 0 }, payment: { ...m.payment, paid: g, balance: 0, status: 'PAID' } };
    },
  },
  { id: 'partially-paid', docTypes: SALES, build: (s, t) => s(t, { itemCount: 4 }) },
  { id: 'large-multipage', legacy: true, docTypes: ITEMS, build: (s, t) => s(t, { itemCount: 80, longNames: true }) },
  { id: 'job-slip-rx', presets: ['job-slip-a5'], build: (s) => s('ORDER_BILL', { itemCount: 3 }) },
  { id: 'receipt', docTypes: ['PAYMENT_RECEIPT'], build: (s) => s('PAYMENT_RECEIPT') },
  // Optical order / prescription prints: the full Rx box above the lines (none on a prescription).
  { id: 'optical-rx', presets: OPTICAL, build: (s, t) => s(t, { itemCount: 3 }) },
  { id: 'optical-rx-long', presets: OPTICAL, build: (s, t) => longParty(s(t, { itemCount: 14, longNames: true })) },
];
