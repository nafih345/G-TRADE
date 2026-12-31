// Visual designer sample documents (design mode only — never saved into a template).
// Shaped like a real BillModel for each document family and flagged `isSample` so the canvas
// can label the preview as sample data. The figures are illustrative and internally
// consistent; the renderer never relies on them for any real document.
import { getCurrencySymbol } from '../utils/localeFormat.js';
import { CLINICAL_FAMILY } from './billFields.js';
import { examParts } from './documentAdapters.js';

// Designer sample for the Eye Test / Clinical / Prescription layouts: one illustrative visit in
// the Recent Examination Directory shape (never printed for a real patient).
const SAMPLE_EXAM = {
  __exam: true, testNo: '1024', date: '2026-10-16', patientId: 'P-1001', name: 'Sample Patient', age: '42', gender: 'Female',
  phone: '98470 12345', address: '12 Sample Street', place: 'Kochi', assignedOptometrist: 'Opt. A. Kumar',
  patientData: { id: 'P-1001', name: 'Sample Patient', age: '42', gender: 'Female', phone: '98470 12345', address: '12 Sample Street', place: 'Kochi', assignedOptometrist: 'Opt. A. Kumar' },
  subjectiveRefraction: { od: { sph: '-1.25', cyl: '-0.50', axis: '180', va: '6/6', prism: '' }, os: { sph: '-1.00', cyl: '-0.25', axis: '170', va: '6/6' },
    odNv: { sph: '+1.50', va: 'N6' }, osNv: { sph: '+1.50', va: 'N6' }, pd: '63' },
  visualAcuity: { distance: { odWo: '6/18', osWo: '6/12', odPinhole: '6/9', osPinhole: '6/9', odWith: '6/6', osWith: '6/6' }, near: { odWith: 'N6', osWith: 'N6' } },
  objectiveRefraction: { autoRefraction: { od: { sph: '-1.50', cyl: '-0.50', axis: '178' }, os: { sph: '-1.25', cyl: '-0.25', axis: '168' } },
    retinoscopy: { od: { sph: '-1.25', cyl: '-0.50', axis: '180' }, os: { sph: '-1.00', cyl: '-0.25', axis: '170' } }, kReading: { odK1: '43.25', odK2: '44.00', osK1: '43.50', osK2: '44.25' } },
  eyeHealth: { iop: { od: '15', os: '16', method: 'NCT' }, anterior: { cornea: 'Clear', conjunctiva: 'Normal' }, posterior: { disc: 'Healthy, C/D 0.3' } },
  binocularVision: { npc: '8 cm' },
  medicalHistory: { chiefComplaints: ['Blurred distance vision', 'Eye strain on screens'], complaintDuration: '3 months', glassesUsage: 'Distance glasses for 2 years' },
  diagnosisData: { primary: 'Myopic astigmatism with early presbyopia', remarks: 'Refraction stable; healthy anterior segment',
    advice: 'Wear glasses full time; 20-20-20 rule for screen work', nextReviewDate: '2027-10-16', testType: 'Comprehensive Eye Test' },
  prescription: { lensRecommendation: 'Progressive 1.56 with blue-cut coating' },
};

const SAMPLE_LINES = [
  { name: 'Ray-Ban RB5154 Clubmaster Frame', brand: 'Ray-Ban', sku: 'RB5154-2000', hsn: '9003', size: '51', color: 'Black Gold', rate: 8490, taxPercent: 12, power: '' },
  { name: 'Single Vision 1.56 Blue-Cut Lens (pair)', brand: 'Essilor', sku: 'ESS-SV156-BC', hsn: '9001', size: '', color: '', rate: 2400, taxPercent: 12, power: 'RE: SPH -1.25 CYL -0.50 | LE: SPH -1.00 CYL 0' },
  { name: 'Lens Cleaning Kit', brand: 'Sample Brand', sku: 'ACC-CLK-01', hsn: '3307', size: '', color: '', rate: 250, taxPercent: 18, power: '' },
  { name: 'Contact Lens Solution 360 ml', brand: 'Bausch + Lomb', sku: 'BL-RENU-360', hsn: '3307', size: '360ml', color: '', rate: 540, taxPercent: 18, power: '' },
  { name: 'Titanium Rimless Frame', brand: 'Lindberg', sku: 'LB-TR-2210', hsn: '9003', size: '52', color: 'Gunmetal', rate: 15800, taxPercent: 12, power: '' },
  { name: 'Progressive 1.67 Lens (pair)', brand: 'Zeiss', sku: 'ZS-PRG-167', hsn: '9001', size: '', color: '', rate: 9800, taxPercent: 12, power: 'RE: SPH +1.50 ADD +2.00 | LE: SPH +1.25 ADD +2.00' },
];
const LONG_NAME = 'Premium handcrafted acetate full-rim optical frame with spring hinges, anti-slip nose pads, matching protective hard case, microfibre cloth and two-year manufacturer warranty';

const round2 = (n) => Math.round(n * 100) / 100;

export const SAMPLE_COUNTS = [3, 12, 40];

const TITLES = {
  SALES_INVOICE: 'INVOICE RECEIPT',
  WHOLESALE_BILL: 'WHOLESALE TAX INVOICE',
  ORDER_BILL: 'ORDER / JOB SLIP',
  PURCHASE_BILL: 'PURCHASE ENTRY / GOODS RECEIPT',
  SALES_RETURN: 'SALES RETURN / CREDIT NOTE',
  PURCHASE_RETURN: 'PURCHASE RETURN / DEBIT NOTE',
  QUOTATION: 'QUOTATION RECEIPT',
  PAYMENT_RECEIPT: 'PAYMENT RECEIPT',
  LENS_ORDER: 'LENS ORDER CONFIRMATION',
  ORDER_RX: 'ORDER & PRESCRIPTION',
  PRESCRIPTION: 'PRESCRIPTION',
  EYE_TEST_REPORT: 'EYE TEST REPORT',
  CLINICAL_EXAM: 'CLINICAL EXAMINATION REPORT',
  EYE_TEST_RX: 'EYE TEST & PRESCRIPTION',
};
const NUMBERS = {
  PURCHASE_BILL: 'PE-2026-0418',
  PAYMENT_RECEIPT: 'RCPT-000231',
  SALES_RETURN: 'SR-000045',
  PURCHASE_RETURN: 'RTV-000012',
  QUOTATION: 'QT-000318',
  ORDER_BILL: 'ORD-002741',
  LENS_ORDER: 'ORD-002741',
  ORDER_RX: 'ORD-002741',
  PRESCRIPTION: 'ORD-002741',
  EYE_TEST_REPORT: '1024',
  CLINICAL_EXAM: '1024',
  EYE_TEST_RX: '1024',
};

function sampleItems(itemCount, purchase, longNames) {
  return Array.from({ length: itemCount }, (_, i) => {
    const src = SAMPLE_LINES[i % SAMPLE_LINES.length];
    const qty = (i % 3) + 1;
    const rate = purchase ? round2(src.rate * 0.55) : src.rate;
    const discount = i % 4 === 1 ? round2(rate * qty * 0.05) : 0;
    const taxable = rate * qty - discount;
    const taxAmount = round2((taxable * src.taxPercent) / 100);
    return {
      name: longNames && i % 2 === 0 ? `${src.name} — ${LONG_NAME}` : src.name,
      description: '',
      brand: src.brand,
      sku: src.sku,
      modelNo: src.sku.split('-')[0],
      barcode: `890123450${String(1000 + i).slice(-4)}`,
      hsn: src.hsn,
      variant: [src.size, src.color].filter(Boolean).join(' / '),
      size: src.size,
      color: src.color,
      power: purchase ? '' : src.power,
      batch: purchase ? `B${24100 + i}` : '',
      expiry: purchase ? '2028-03-31' : '',
      qty,
      freeQty: purchase ? (i % 5 === 0 ? 1 : 0) : null,
      unit: 'pcs',
      mrp: purchase ? src.rate : null,
      rate,
      discount,
      discountPercent: discount ? 5 : null,
      taxPercent: src.taxPercent,
      taxAmount,
      total: round2(taxable + taxAmount),
      itemType: 'PRODUCT',
    };
  });
}

function sampleParty(type, purchase, receipt, longNames) {
  if (purchase) {
    return {
      role: 'supplier', label: 'Supplier',
      name: longNames ? 'Vision Optics & Ophthalmic Instruments Distributors (South India) Private Limited' : 'Vision Optics Distributors Pvt Ltd',
      code: 'SUP-0042', phone: '+91 98450 22110', email: 'accounts@visionoptics.example',
      address: '14, Industrial Estate, Peenya\nBengaluru, Karnataka 560058', gstin: '29AABCV1234K1Z2', shippingAddress: '',
    };
  }
  let label = 'Bill To';
  if (receipt) label = 'Received From';
  else if (type === 'QUOTATION') label = 'Prepared For';
  const wholesale = type === 'WHOLESALE_BILL';
  return {
    role: 'customer', label,
    name: longNames ? 'Anitha Krishnamoorthy Venkataraman Subramaniam' : 'Anitha Krishnan',
    code: 'P-10234', phone: '+91 90000 11111', email: 'anitha@example.com',
    address: '12 Beach View Apartments, Marine Drive\nKochi, Kerala 682001',
    gstin: wholesale ? '32AAFCA9876B1Z3' : '',
    shippingAddress: wholesale ? 'Godown 3, Kalamassery Industrial Area\nKochi 683104' : '',
  };
}

/** A sample BillModel for `documentType`. `company` should be the real store identity
 *  (resolveCompany) so the designer shows the shop's own header. */
export function sampleBillModel(documentType = 'SALES_INVOICE', { company = {}, itemCount = 3, longNames = false } = {}) {
  const type = documentType === 'RETURN_BILL' ? 'SALES_RETURN' : documentType;
  const purchase = type === 'PURCHASE_BILL' || type === 'PURCHASE_RETURN';
  const receipt = type === 'PAYMENT_RECEIPT';
  const rxOnly = CLINICAL_FAMILY.includes(type);
  const isReturn = type === 'SALES_RETURN' || type === 'PURCHASE_RETURN';
  const quotation = type === 'QUOTATION';
  const items = receipt || rxOnly ? [] : sampleItems(itemCount, purchase, longNames);

  const subtotal = round2(items.reduce((s, it) => s + it.rate * it.qty, 0));
  const discount = round2(items.reduce((s, it) => s + (it.discount || 0), 0));
  const tax = round2(items.reduce((s, it) => s + it.taxAmount, 0));
  const exact = subtotal - discount + tax;
  const grandTotal = receipt ? 12500 : Math.round(exact);
  const roundOff = receipt ? null : round2(grandTotal - exact);
  let paid = Math.round(grandTotal * 0.6);
  if (receipt) paid = 12500;
  if (quotation || rxOnly) paid = null;
  const balance = receipt || paid === null ? null : round2(grandTotal - paid);
  const half = paid ? Math.round(paid / 2) : 0;
  const party = sampleParty(type, purchase, receipt, longNames);

  let paymentStatus = 'PARTIALLY PAID';
  if (receipt) paymentStatus = 'RECEIVED';
  if (quotation || rxOnly) paymentStatus = '';

  return {
    isSample: true,
    company: {
      name: 'Your Store Name', tagline: '', address: 'Store address (Settings → Store Profile)', phone: '', email: '',
      website: '', gstin: '', pan: '', logoDataUrl: '', currency: getCurrencySymbol(), bankDetails: '', upiId: '',
      ...company,
    },
    document: {
      type,
      title: TITLES[type] || 'INVOICE',
      number: NUMBERS[type] || 'INV-002741',
      orderNumber: receipt ? '' : 'ORD-002741',
      reference: purchase ? 'VOD/26-27/1182' : '',
      date: '2026-10-16',
      dueDate: quotation ? '2026-10-31' : '2026-10-30',
      deliveryDate: '2026-10-20',
      status: purchase ? 'CONFIRMED' : '',
      paymentStatus,
      fulfillmentStatus: 'In Lab Processing',
      orderStatus: 'Order Confirmed',
      salesperson: 'Dr. Priya R',
      branch: 'Main Branch',
      preparedBy: 'admin',
      printedAt: '2026-10-16T10:30:00',
      notes: 'Sample note — the real document’s notes print here.',
      terms: '',
    },
    party,
    customer: party,
    items,
    totals: rxOnly ? Object.fromEntries(['subtotal', 'discount', 'additionalDiscount', 'taxableAmount', 'tax', 'cgst', 'sgst',
      'igst', 'cess', 'shipping', 'otherCharges', 'roundOff', 'grandTotal', 'paid', 'balance', 'refund'].map((k) => [k, null])) : {
      subtotal: receipt ? null : subtotal,
      discount: receipt ? null : discount,
      additionalDiscount: null,
      taxableAmount: null,
      tax: receipt ? null : tax,
      cgst: purchase ? round2(tax / 2) : null,
      sgst: purchase ? round2(tax / 2) : null,
      igst: null,
      cess: null,
      shipping: null,
      otherCharges: null,
      roundOff,
      grandTotal,
      paid,
      balance,
      refund: isReturn ? grandTotal : null,
    },
    payment: {
      method: receipt ? 'UPI' : 'Cash + UPI',
      reference: receipt ? 'UPI Ref 6281 9922 1034' : '',
      splits: receipt || !paid ? [] : [{ mode: 'Cash', amount: half }, { mode: 'UPI', amount: paid - half }],
      paid,
      balance,
      status: paymentStatus,
      bankDetails: company.bankDetails || '',
      upiId: company.upiId || '',
    },
    receipt: { amount: receipt ? 12500 : null, invoiceNumber: receipt ? 'INV-002741' : '' },
    return: isReturn
      ? { reason: 'Customer did not like the frame colour', originalInvoice: 'INV-002611', action: 'Credit Note Issued' }
      : { reason: '', originalInvoice: '', action: '' },
    footer: {},
    // Sales Orders / Invoices print the Prescription box (prescriptionBox.js) — shown here so the
    // designer preview matches the printed bill.
    ...(CLINICAL_FAMILY.includes(type) ? clinicalSample() : {}),
    prescription: CLINICAL_FAMILY.includes(type) ? examParts(SAMPLE_EXAM).prescription
      : ['SALES_INVOICE', 'ORDER_BILL', 'LENS_ORDER', 'ORDER_RX'].includes(type) ? {
      re: { sph: '-1.25', cyl: '-0.50', axis: '180', va: '6/6', add: '+1.50', pd: '31.5', prism: '', base: '' },
      le: { sph: '-1.00', cyl: '', axis: '', va: '6/6', add: '+1.50', pd: '31.5', prism: '0.5', base: 'IN' },
      pd: '63', lens: 'Single Vision 1.56 Blue-Cut Lens (pair)', remarks: '', source: 'Test No 1024',
      distancePd: '63', nearPd: '60', doctor: 'Opt. A. Kumar', date: '2026-12-12', nextReview: '2027-12-12',
      notes: 'Use for distance and computer work.',
    } : null,
  };
}

function clinicalSample() {
  const { patient, exam } = examParts(SAMPLE_EXAM);
  return { patient, exam };
}
