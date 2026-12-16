// Real transactions for the designer's "preview with a real document" mode and for reprints.
// Read-only: only GET requests to the existing ERP endpoints. Each loader returns rows of
// { id, number, date, party, amount, doc } where `doc` is the raw record the matching
// documentAdapters.toBillModel adapter understands.
import axios from 'axios';
import { returnPrintDoc } from '../components/returns/returnsApi';

const unwrap = (res) => {
  const d = res?.data;
  return Array.isArray(d) ? d : (d?.results || []);
};
const amt = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

function readLocal(key) {
  try { return JSON.parse(localStorage.getItem(key) || '[]'); } catch { return []; }
}

// Raw API record -> the shape the matching documentAdapters adapter reads. Shared with the
// Ledger's "Show Bill", which loads one record by id.
export function wholesaleInvoiceDoc(w) {
  const d = w.details && Object.keys(w.details).length ? w.details : {};
  // The POS record is the source of truth; the row's own columns fill any gap.
  return {
    invoiceNo: w.invoice_number, date: w.invoice_date, dueDate: w.due_date, orderRef: w.order_ref,
    amountReceived: w.paid_amount, dueAmount: w.due_amount, status: w.status,
    ...d,
    summary: { grandTotal: w.grand_total, ...(d.summary || {}) },
  };
}

export const wholesaleCollectionDoc = (c) => ({ ...c, invoice_number: c.invoice_number });

// The POS keeps the returned lines locally (the database row is header-only).
export function wholesaleReturnDoc(r, local = readLocal('optical_wholesale_returns')) {
  const l = local.find((x) => x.returnNo === r.return_number) || {};
  return {
    returnNo: r.return_number, invoiceNo: r.invoice_number, date: r.return_date, reason: r.reason,
    action_taken: r.action_taken, amount: r.return_amount, customer: l.customer, items: l.items || [],
    summary: { grandTotal: r.return_amount },
  };
}

async function salesDocs(documentType, search) {
  const params = new URLSearchParams({ document_type: documentType });
  if (search) params.set('search', search);
  const rows = unwrap(await axios.get(`/api/sales/invoices/?${params}`));
  return rows.map((inv) => ({
    id: inv.id,
    number: inv.invoice_number,
    date: inv.invoice_date,
    party: inv.customer_name || '',
    amount: amt(inv.net_amount),
    doc: inv,
  }));
}

// Saved eye examinations (newest first). Each prints from its own saved values.
async function eyeExams(search) {
  const params = new URLSearchParams({ page_size: '50', ordering: '-examination_date' });
  if (search) params.set('search', search);
  const rows = unwrap(await axios.get(`/api/sales/eye-examinations/?${params}`));
  return rows.map((e) => ({
    id: e.id, number: e.test_no ? `Test ${e.test_no}` : '', date: String(e.examination_date || '').slice(0, 10),
    party: e.patient_name || '', amount: null, doc: { ...e, __exam: true },
  }));
}

const LOADERS = {
  SALES_INVOICE: (q) => salesDocs('INVOICE', q),
  ORDER_BILL: (q) => salesDocs('ORDER', q),
  LENS_ORDER: (q) => salesDocs('ORDER', q),
  ORDER_RX: (q) => salesDocs('ORDER', q),
  PRESCRIPTION: async (q) => {
    const rows = unwrap(await axios.get('/api/sales/prescriptions/'));
    const needle = String(q || '').toLowerCase();
    return rows
      .filter((r) => !needle || `${r.customer_name} ${r.invoice_number}`.toLowerCase().includes(needle))
      .map((r) => ({ id: r.id, number: r.invoice_number || r.customer_code || '', date: r.prescription_date,
        party: r.customer_name || '', amount: null, doc: r }));
  },
  QUOTATION: (q) => salesDocs('QUOTATION', q),
  EYE_TEST_REPORT: (q) => eyeExams(q),
  CLINICAL_EXAM: (q) => eyeExams(q),
  EYE_TEST_RX: (q) => eyeExams(q),
  WHOLESALE_BILL: async () => {
    const rows = unwrap(await axios.get('/api/sales/wholesale/invoices/'));
    return rows.map((w) => ({
      id: w.id,
      number: w.invoice_number,
      date: w.invoice_date,
      party: w.details?.customer?.name || '',
      amount: amt(w.grand_total),
      doc: wholesaleInvoiceDoc(w),
    }));
  },
  PURCHASE_BILL: async (q) => {
    const rows = unwrap(await axios.get(`/api/purchase/invoices/${q ? `?search=${encodeURIComponent(q)}` : ''}`));
    return rows.map((p) => ({
      id: p.id, number: p.invoice_number, date: p.purchase_date, party: p.supplier_name || '', amount: amt(p.grand_total), doc: p,
    }));
  },
  PAYMENT_RECEIPT: async () => {
    const [retail, wholesale] = await Promise.all([
      axios.get('/api/sales/payments/').then(unwrap).catch(() => []),
      axios.get('/api/sales/wholesale/collections/').then(unwrap).catch(() => []),
    ]);
    return [
      ...retail.map((p) => ({ id: p.id, number: p.receipt_no || '', date: p.payment_date, party: p.customer_name || '', amount: amt(p.amount), doc: p })),
      ...wholesale.map((c) => ({
        id: c.id, number: c.receipt_number, date: c.payment_date, party: 'Wholesale dealer', amount: amt(c.amount_paid),
        doc: wholesaleCollectionDoc(c),
      })),
    ];
  },
  SALES_RETURN: async (q) => {
    const [retail, rows] = await Promise.all([
      axios.get('/api/sales/returns/', { params: { search: q || undefined, page_size: 50 } }).then(unwrap).catch(() => []),
      axios.get('/api/sales/wholesale/returns/').then(unwrap).catch(() => []),
    ]);
    const local = readLocal('optical_wholesale_returns');
    return [
      ...retail.map((r) => returnRow('sales', r)),
      ...rows.map((r) => {
        const doc = wholesaleReturnDoc(r, local);
        return { id: r.id, number: r.return_number, date: r.return_date, party: doc.customer?.name || '', amount: amt(r.return_amount), doc };
      }),
    ];
  },
  // Purchase → Purchase Return (apps/inventory/returns.py).
  PURCHASE_RETURN: async (q) => unwrap(await axios.get('/api/purchase/returns/', { params: { search: q || undefined, page_size: 50 } }))
    .map((r) => returnRow('purchase', r)),
};

function returnRow(kind, r) {
  return { id: r.id, number: r.return_number, date: r.return_date, party: r.party?.name || '', amount: amt(r.total_amount), doc: returnPrintDoc(kind, r) };
}

export const REAL_DOC_NOTES = {
  PURCHASE_RETURN: 'Purchase returns come from Purchase → Purchase Return.',
  SALES_RETURN: 'Sales returns come from Sales → Sales Return and Wholesale → Sales Return. Wholesale returned lines are shown when this browser processed the return.',
};

export async function loadRealDocuments(documentType, search = '') {
  const loader = LOADERS[documentType];
  if (!loader) return [];
  const rows = await loader(search);
  const q = search.trim().toLowerCase();
  return rows
    .filter((r) => !q || [r.number, r.party].some((v) => String(v || '').toLowerCase().includes(q)))
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
    .slice(0, 100);
}
