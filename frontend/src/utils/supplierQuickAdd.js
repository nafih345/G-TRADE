// Supplier Master helpers shared by the Supplier Master dialog (pages/Purchases.jsx) and the
// screens that open it to create a supplier in place (Purchase Entry F4, Lens Purchase Order
// "+ Add Supplier"). The dialog, the API (/api/purchase/suppliers/) and its validation stay the
// single source of truth: these helpers only shape what goes in and what comes back.

export const SUPPLIER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a supplier saved on the server (a browser-only row has no UUID and can't be a PO's vendor). */
export const isServerSupplier = (s) => Boolean(s) && SUPPLIER_UUID_RE.test(String(s.id ?? s));

export const blankSupplierInput = () => ({
  name: '', supplierCode: '', contactPerson: '', phone: '', email: '', gstin: '', address: '', city: '',
  paymentTerms: 'Net 30', accountNumber: '',
});

// Backend fields are snake_case; the Purchase screens read camelCase. Without this mapping,
// Contact Person / Payment Terms / Balance / Supplier Code render blank for any supplier loaded
// from the database rather than just created in this session.
export const toSupplierRow = (s) => ({
  id: s.id,
  supplierCode: s.supplier_code || '',
  name: s.name,
  contactPerson: s.contact_person || '',
  phone: s.phone || '',
  email: s.email || '',
  gstin: s.gstin || '',
  address: s.address || '',
  city: s.city || '',
  paymentTerms: s.payment_terms || 'Net 30',
  accountNumber: s.account_number || '',
  balance: parseFloat(s.outstanding_balance || 0),
});

export const normSupplierName = (v) => (v || '').toString().trim().replace(/\s+/g, ' ').toLowerCase();

/** Same company already registered (case / spacing-insensitive), other than `excludeId`. */
export const findDuplicateSupplier = (suppliers = [], name, excludeId = null) => {
  const key = normSupplierName(name);
  if (!key) return null;
  return suppliers.find((s) => normSupplierName(s.name) === key && String(s.id) !== String(excludeId ?? '')) || null;
};

/** {error} when the form can't be sent, else {payload} for POST/PATCH /api/purchase/suppliers/.
 *  Optional fields go as null when blank so the server's length / format checks don't trip on ''. */
export const supplierPayloadFromInput = (input = {}) => {
  const name = (input.name || '').toString().trim().replace(/\s+/g, ' ');
  if (!name) return { error: 'Please enter the Supplier Company Name.' };
  const opt = (v) => {
    const s = (v ?? '').toString().trim();
    return s || null;
  };
  return {
    payload: {
      name,
      supplier_code: opt(input.supplierCode) || undefined,
      contact_person: opt(input.contactPerson),
      phone: opt(input.phone),
      email: opt(input.email),
      gstin: opt(input.gstin),
      address: opt(input.address),
      city: opt(input.city),
      payment_terms: opt(input.paymentTerms) || 'Net 30',
      account_number: opt(input.accountNumber),
    },
  };
};

/** DRF field errors ({field: ["msg"]}) as one readable line, so a rejected save says why. */
export const describeSupplierApiError = (err, labels = {}) => {
  const data = err?.response?.data;
  if (!data) return '';
  if (typeof data === 'string') return data.length < 200 ? data : '';
  if (data.detail) return String(data.detail);
  const names = {
    email: 'Email', supplier_code: 'Supplier Code', name: 'Company Name', phone: 'Phone', city: 'City',
    account_number: 'Bank Account Number', contact_person: 'Contact Person', ...labels,
  };
  return Object.entries(data)
    .map(([k, v]) => `${names[k] || k}: ${Array.isArray(v) ? v.join(' ') : String(v)}`)
    .join(' | ');
};

/** The list with `row` in it once (replaced by id, else added first). */
export const mergeSupplierRow = (suppliers = [], row) => {
  if (!row?.id) return suppliers;
  const at = suppliers.findIndex((s) => String(s.id) === String(row.id));
  if (at < 0) return [row, ...suppliers];
  return suppliers.map((s, i) => (i === at ? { ...s, ...row } : s));
};

/** Options for one lens row's supplier list: every server supplier except the PO supplier (shown
 *  as the row's "follow the PO" default) — but a row's own explicit pick is always kept, so it never
 *  renders blank after the main supplier is changed to it. */
export const rowSupplierOptions = (suppliers = [], headerSupplier = '', rowSupplier = '') => suppliers.filter(
  (s) => String(s.id) !== String(headerSupplier || '') || String(s.id) === String(rowSupplier || ''),
);
