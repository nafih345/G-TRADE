// Bank Account Master rules on the client. The server (backend apps/financial/banks.py) is the
// authority and repeats every check; these mirror it so forms can say what is wrong before saving.
// Account numbers arrive from the API already masked ("XXXX XXXX 1234"); the full number comes only
// from GET /api/financial/banks/<id>/reveal/ for finance admins.

export const ACCOUNT_TYPES = [
  { value: 'SAVINGS', label: 'Savings' },
  { value: 'CURRENT', label: 'Current' },
  { value: 'OD', label: 'Overdraft (OD)' },
  { value: 'CC', label: 'Cash Credit (CC)' },
  { value: 'FD', label: 'Fixed Deposit' },
  { value: 'OTHER', label: 'Other' },
];

export const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const INDIAN_ACCOUNT_RE = /^\d{9,18}$/;
const GENERIC_ACCOUNT_RE = /^[0-9A-Za-z-]{4,34}$/;
const MASK_RE = /^X{4}\s?X{4}\s?\S{1,4}$/i;
export const FINANCE_ADMIN_ROLES = ['SUPER_ADMIN', 'ADMINISTRATOR', 'ACCOUNTANT'];

export const compactNumber = (value) => String(value ?? '').replace(/[\s-]/g, '');

/** '37287309221234' -> 'XXXX XXXX 1234'. An already-masked value is returned as it is. */
export function maskAccountNumber(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (isMaskedNumber(raw)) return raw;
  const v = compactNumber(raw);
  return v ? `XXXX XXXX ${v.slice(-4)}` : '';
}

export const isMaskedNumber = (value) => MASK_RE.test(String(value ?? '').trim());

export const isIndia = (country) => ['INDIA', 'IN', 'BHARAT'].includes(String(country || '').trim().toUpperCase());

export const accountTypeLabel = (value) => (ACCOUNT_TYPES.find((t) => t.value === value) || {}).label || '';

/** The bank name to show: the bank's own name, else the ledger name. */
export const bankDisplayName = (bank) => (bank && (bank.bank_name || bank.display_bank_name || bank.name)) || '';

/** 'State Bank of India – GreenSol Solutions – XXXX XXXX 1234' (blank parts dropped). */
export function bankLabel(bank) {
  if (!bank) return '';
  if (bank.display_label) return bank.display_label;
  return [bankDisplayName(bank), bank.account_holder, maskAccountNumber(bank.account_number_masked || bank.account_number)]
    .filter(Boolean).join(' – ');
}

/** The three lines a picker shows: bank, holder, masked number. */
export function bankLines(bank) {
  if (!bank) return [];
  return [bankDisplayName(bank), bank.account_holder || '', maskAccountNumber(bank.account_number_masked || bank.account_number)];
}

export function canViewFullAccountNumber(user) {
  if (!user) return false;
  if (user.is_superuser) return true;
  return FINANCE_ADMIN_ROLES.includes(String(user.role || '').toUpperCase());
}

/**
 * Form errors {field: message} for a bank account (empty = OK).
 * `existing`: the other banks (masked rows from the API) for the duplicate check.
 * `original`: the bank being edited (its stored masked number means "unchanged").
 */
export function validateBankForm(form, { existing = [], original = null, confirmNumber } = {}) {
  const errors = {};
  const bankName = String(form.bank_name || '').trim();
  const holder = String(form.account_holder || '').trim();
  const rawNumber = String(form.account_number || '').trim();
  const unchanged = !!original && rawNumber && rawNumber === (original.account_number_masked || original.account_number);
  const number = unchanged ? '' : compactNumber(rawNumber);
  const ifsc = String(form.ifsc_code || '').trim().toUpperCase();
  const india = isIndia(form.country || 'INDIA');

  if (!bankName) errors.bank_name = 'Bank name is required.';
  if (!holder) errors.account_holder = 'Account holder name is required.';
  if (!rawNumber) errors.account_number = 'Account number is required.';
  else if (!unchanged) {
    if (india && !INDIAN_ACCOUNT_RE.test(number)) errors.account_number = 'An Indian bank account number is 9 to 18 digits.';
    else if (!india && !GENERIC_ACCOUNT_RE.test(number)) errors.account_number = 'Account number should be 4–34 letters/digits.';
    else if (confirmNumber !== undefined && compactNumber(confirmNumber) !== number) {
      errors.confirm_account_number = 'The two account numbers do not match.';
    } else {
      const masked = maskAccountNumber(number);
      const clash = existing.find((b) => b.id !== original?.id
        && (b.account_number_masked || b.account_number) === masked
        && (!ifsc || !b.ifsc_code || b.ifsc_code === ifsc)
        && bankDisplayName(b).toLowerCase() === bankName.toLowerCase());
      if (clash) errors.account_number = `Looks like this account is already registered as "${clash.name}" (${masked}).`;
    }
  }
  if (india && rawNumber && !ifsc) errors.ifsc_code = 'IFSC code is required for an Indian bank account.';
  else if (ifsc && !IFSC_RE.test(ifsc)) errors.ifsc_code = 'IFSC is 11 characters: 4 letters, 0, then 6 letters/digits (e.g. SBIN0001234).';
  if (form.account_type && !ACCOUNT_TYPES.some((t) => t.value === form.account_type)) errors.account_type = 'Pick an account type.';
  if (form.opening_balance !== undefined && form.opening_balance !== '' && Number.isNaN(Number(form.opening_balance))) {
    errors.opening_balance = 'Opening balance must be a number.';
  }
  return errors;
}

/** The body sent to the server; a masked number echoed back means "unchanged" there too. */
export function bankPayload(form) {
  const out = {};
  ['account_name', 'bank_name', 'account_holder', 'branch_name', 'address', 'ifsc_code', 'iban_number', 'vat_reg_number',
    'country_code', 'country', 'account_type', 'notes', 'sl_no', 'is_default_bank', 'is_default_card',
    'opening_balance', 'opening_balance_date'].forEach((k) => { if (form[k] !== undefined) out[k] = form[k]; });
  out.account_number = isMaskedNumber(form.account_number) ? form.account_number : compactNumber(form.account_number);
  out.ifsc_code = String(form.ifsc_code || '').trim().toUpperCase();
  if (out.opening_balance === '') delete out.opening_balance;
  if (!out.opening_balance_date) delete out.opening_balance_date;
  return out;
}

/** "Paid From" / "Received In" / "Transfer From" … for a voucher's money line. */
export function bankRoleLabel(voucherType, side = 'source') {
  if (voucherType === 'RECEIPT') return 'Received In (Destination Bank)';
  if (voucherType === 'CONTRA') return side === 'destination' ? 'Transfer To (Destination)' : 'Transfer From (Source)';
  return 'Paid From (Source Bank)';
}
