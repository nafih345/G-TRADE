// Opening balance of a wholesale customer (kind 'dealer') or supplier: what the form holds and what
// /api/financial/party-openings/ expects. The server (apps/financial/party_openings.py) checks it all
// again and decides the vouchers; these helpers only shape the form.

import { canOpenModule } from './moduleAccess.js';

export const OWED_TYPE = { dealer: 'RECEIVABLE', supplier: 'PAYABLE' };
export const ALREADY_COUNTED = 'OPENING';
export const OPENING_METHODS = ['Cash', 'Bank Transfer', 'UPI', 'Card'];
const WRITE_ROLES = ['SUPER_ADMIN', 'ADMINISTRATOR', 'ACCOUNTANT'];

export const balanceTypes = (kind) => (kind === 'dealer'
  ? [{ value: 'RECEIVABLE', label: 'Receivable: the customer owes us' }, { value: 'ADVANCE', label: 'Advance / Credit: the customer paid ahead' }]
  : [{ value: 'PAYABLE', label: 'Payable: we owe the supplier' }, { value: 'ADVANCE', label: 'Advance / Debit: we paid ahead' }]);

export const canEnterOpening = (user) => !!user
  && (user.is_superuser === true || WRITE_ROLES.includes(String(user.role || '').toUpperCase()))
  && (canOpenModule(user, 'accounts') || canOpenModule(user, 'financial'));

const day = () => new Date().toISOString().slice(0, 10); // the server's business date is UTC too

export const blankOpening = (kind) => ({
  balance_type: OWED_TYPE[kind], amount: '', date: day(), narration: '', payment_method: 'Cash', bank_account: '',
  ref_no: '', received_amount: '', received_date: day(),
});

/** The form for a saved opening balance, or for an older record the server found on the ledger. */
export const openingForm = (kind, detail) => {
  const cur = detail?.current;
  if (!cur) return { ...blankOpening(kind), ...(detail?.legacy || {}), payment_method: detail?.legacy?.payment_method || 'Cash' };
  const pay = cur.received || cur;
  return {
    ...blankOpening(kind), balance_type: cur.balance_type, amount: cur.amount, date: cur.date, narration: cur.narration,
    payment_method: pay.payment_method || 'Cash', bank_account: pay.bank_account || '', ref_no: pay.ref_no || '',
    received_amount: cur.received?.amount || '', received_date: cur.received?.date || day(),
  };
};

const num = (v) => Number(String(v ?? '').replace(/,/g, '')) || 0;

/** Is money moving now (so a Receipt / Payment Voucher will be made)? */
export const movesCash = (kind, form) => (form.balance_type === 'ADVANCE'
  ? form.payment_method !== ALREADY_COUNTED
  : kind === 'dealer' && num(form.received_amount) > 0);

/** What will be booked, in one sentence. */
export const openingEffect = (kind, form) => {
  if (num(form.amount) <= 0) return '';
  if (form.balance_type === 'ADVANCE') {
    if (!movesCash(kind, form)) return 'Posted as an opening journal. No voucher is made, because this money is already in your opening cash / bank.';
    return kind === 'dealer'
      ? 'A Receipt Voucher is made automatically and appears under Accounts → Receipt Voucher.'
      : 'A Payment Voucher is made automatically and appears under Accounts → Payment Voucher.';
  }
  if (kind === 'supplier') return 'Posted as an opening journal on the supplier ledger. Settle it later with a Payment Voucher.';
  return movesCash(kind, form)
    ? 'Posted as an opening journal, and a Receipt Voucher is made for the amount received.'
    : 'Posted as an opening journal. A Receipt Voucher is made when the money is received.';
};

/** {payload} for the server, {payload: null} for no opening balance, or {error}. */
export const openingPayload = (kind, form) => {
  const raw = String(form?.amount ?? '').trim();
  if (raw && !Number.isFinite(Number(raw.replace(/,/g, '')))) return { error: 'Opening balance is not a number.' };
  const amount = num(raw);
  if (amount < 0) return { error: 'Opening balance cannot be negative. Choose the balance type instead.' };
  if (!amount) return { payload: null };
  if (!form.date) return { error: 'Enter the opening balance date.' };
  const out = { balance_type: form.balance_type, amount: String(amount), date: form.date, narration: (form.narration || '').trim() };
  const advance = form.balance_type === 'ADVANCE';
  if (advance && !movesCash(kind, form)) return { payload: { ...out, payment_method: ALREADY_COUNTED } };
  if (!movesCash(kind, form)) return { payload: out };
  if (form.payment_method === ALREADY_COUNTED) return { error: 'Choose how the money was received.' };
  if (form.payment_method !== 'Cash' && !form.bank_account) return { error: `Select the bank account for the ${form.payment_method} payment.` };
  Object.assign(out, { payment_method: form.payment_method, bank_account: form.payment_method === 'Cash' ? '' : form.bank_account, ref_no: form.ref_no });
  if (!advance) {
    if (num(form.received_amount) > amount) return { error: 'The amount received is more than the opening balance.' };
    if (!form.received_date) return { error: 'Enter the receipt date.' };
    if (form.received_date < form.date) return { error: 'The receipt date is before the opening balance date.' };
    Object.assign(out, { received_amount: String(num(form.received_amount)), received_date: form.received_date });
  }
  return { payload: out };
};

/** Tell open voucher lists that a voucher was just posted. */
export const VOUCHERS_CHANGED = 'optical_vouchers_changed';
export const announceVouchers = () => window.dispatchEvent(new Event(VOUCHERS_CHANGED));
