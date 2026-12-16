// Run: npm run test:bank-accounts   (Node's built-in test runner)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bankLabel, bankLines, bankPayload, bankRoleLabel, canViewFullAccountNumber, isMaskedNumber, maskAccountNumber,
  validateBankForm,
} from '../bankAccounts.js';

const SBI = {
  id: 'a', name: 'State Bank of India', bank_name: 'State Bank of India', account_holder: 'GreenSol Solutions',
  account_number: 'XXXX XXXX 1234', account_number_masked: 'XXXX XXXX 1234', ifsc_code: 'SBIN0001234',
};
const good = { bank_name: 'HDFC Bank', account_holder: 'GreenSol Solutions', account_number: '50100200309012', ifsc_code: 'HDFC0001234', country: 'INDIA' };

test('masking keeps only the last four characters', () => {
  assert.equal(maskAccountNumber('37287309221234'), 'XXXX XXXX 1234');
  assert.equal(maskAccountNumber('3728 7309 2212-34'), 'XXXX XXXX 1234');
  assert.equal(maskAccountNumber(''), '');
  assert.equal(maskAccountNumber('XXXX XXXX 9012'), 'XXXX XXXX 9012');
  assert.ok(isMaskedNumber('XXXX XXXX 9012'));
  assert.ok(!isMaskedNumber('50100200309012'));
});

test('picker label = bank – holder – masked number (TEST 8)', () => {
  assert.equal(bankLabel(SBI), 'State Bank of India – GreenSol Solutions – XXXX XXXX 1234');
  assert.deepEqual(bankLines(SBI), ['State Bank of India', 'GreenSol Solutions', 'XXXX XXXX 1234']);
  assert.equal(bankLabel({ name: 'Bank Account' }), 'Bank Account'); // legacy bank, nothing invented
  assert.equal(bankLabel({ ...SBI, display_label: 'from server' }), 'from server');
});

test('holder, number, bank name are mandatory; IFSC for Indian accounts (TEST 2/3)', () => {
  assert.deepEqual(validateBankForm(good), {});
  assert.ok(validateBankForm({ ...good, account_holder: ' ' }).account_holder);
  assert.ok(validateBankForm({ ...good, account_number: '' }).account_number);
  assert.ok(validateBankForm({ ...good, bank_name: '' }).bank_name);
  assert.ok(validateBankForm({ ...good, account_number: '12AB' }).account_number);
  assert.ok(validateBankForm({ ...good, ifsc_code: '' }).ifsc_code);
  assert.ok(validateBankForm({ ...good, ifsc_code: 'HDFC1234567' }).ifsc_code);
  assert.deepEqual(validateBankForm({ ...good, country: 'UAE', ifsc_code: '', account_number: 'AE07033123456789' }), {});
  assert.ok(validateBankForm(good, { confirmNumber: '50100200309013' }).confirm_account_number);
  assert.deepEqual(validateBankForm(good, { confirmNumber: '5010 0200 3090 12' }), {});
});

test('duplicate check and unchanged masked numbers on edit', () => {
  const dup = { ...good, bank_name: 'State Bank of India', ifsc_code: 'SBIN0001234', account_number: '37287309221234' };
  assert.match(validateBankForm(dup, { existing: [SBI] }).account_number, /already registered/);
  // Editing SBI itself: the masked number echoed back is "unchanged", not a malformed number.
  assert.deepEqual(validateBankForm({ ...SBI, country: 'INDIA' }, { existing: [SBI], original: SBI }), {});
});

test('payload compacts the number and keeps a masked echo as is', () => {
  assert.equal(bankPayload({ ...good, account_number: '5010 0200 3090 12' }).account_number, '50100200309012');
  assert.equal(bankPayload(SBI).account_number, 'XXXX XXXX 1234');
  assert.equal(bankPayload({ ...good, ifsc_code: 'hdfc0001234' }).ifsc_code, 'HDFC0001234');
  assert.equal(bankPayload({ ...good, opening_balance: '' }).opening_balance, undefined);
});

test('full number only for finance admins (TEST 14, client side)', () => {
  assert.ok(canViewFullAccountNumber({ role: 'ACCOUNTANT' }));
  assert.ok(canViewFullAccountNumber({ role: 'MANAGER', is_superuser: true }));
  assert.ok(!canViewFullAccountNumber({ role: 'MANAGER' }));
  assert.ok(!canViewFullAccountNumber(null));
});

test('voucher bank role labels distinguish source and destination', () => {
  assert.equal(bankRoleLabel('PAYMENT'), 'Paid From (Source Bank)');
  assert.equal(bankRoleLabel('RECEIPT'), 'Received In (Destination Bank)');
  assert.equal(bankRoleLabel('CONTRA', 'source'), 'Transfer From (Source)');
  assert.equal(bankRoleLabel('CONTRA', 'destination'), 'Transfer To (Destination)');
});

// TEST 13 — voucher print shows the bank actually used, masked, and honours the print options.
import { buildVoucherPrintHtml } from '../voucherPrint.js';

const PV = {
  title: 'Payment Voucher', voucher_type: 'PV', voucher_no: 'PV-2026-00012', date: '2026-12-14', status: 'POSTED',
  party: 'Hoya Lens India', amount: '1500.00', reference: 'RENT-12', narration: 'December rent', posted_by: 'boss',
  accounts: [{ code: '5101', name: 'Rent', amount: '1500.00', memo: 'Rent Dec' }],
  payments: [{ mode: 'Bank', amount: '1500.00', account_name: 'State Bank of India', reference: 'UTR998877',
    bank: { bank_name: 'State Bank of India', account_holder: 'GreenSol Solutions', account_number_masked: 'XXXX XXXX 1234',
      ifsc_code: 'SBIN0001234', branch_name: 'Manjeri' } }],
  bills: [],
};

test('payment voucher print carries payee, mode, bank, holder, masked A/c, IFSC, UTR, narration, signature', () => {
  const html = buildVoucherPrintHtml(PV, { store: { name: 'G Opticals' }, currency: '₹' });
  for (const s of ['PV-2026-00012', '14-12-2026', 'Paid To (Payee)', 'Hoya Lens India', 'Bank Transfer', 'State Bank of India',
    'GreenSol Solutions', 'XXXX XXXX 1234', 'SBIN0001234', 'Manjeri', 'UTR998877', 'December rent', 'Authorised Signatory',
    'Paid From (Bank Account)', '₹1,500.00']) {
    assert.ok(html.includes(s), `missing ${s}`);
  }
  assert.ok(!/\d{9,}/.test(html.replace(/PV-\d{4}-\d+/g, '')), 'no long digit run (full A/c no) in the print');
  assert.ok(buildVoucherPrintHtml(PV, { currency: 'INR' }).includes('INR 1,500.00'));
});

test('print options hide fields; transfers print source and destination', () => {
  const html = buildVoucherPrintHtml(PV, { settings: { account_holder: false, ifsc_code: false, signature: false } });
  assert.ok(!html.includes('GreenSol Solutions'));
  assert.ok(!html.includes('SBIN0001234'));
  assert.ok(!html.includes('Authorised Signatory'));
  assert.ok(html.includes('XXXX XXXX 1234'));
  const cv = {
    ...PV, title: 'Contra Entry', voucher_type: 'CV', payments: [{ mode: 'Bank', amount: '2000', reference: 'UTR55' }],
    transfer: {
      source: [{ code: '100201', name: 'SBI', bank: { ...PV.payments[0].bank } }],
      destination: [{ code: '100202', name: 'HDFC', bank: { bank_name: 'HDFC Bank', account_holder: 'GreenSol Solutions', account_number_masked: 'XXXX XXXX 9012' } }],
    },
  };
  const out = buildVoucherPrintHtml(cv);
  assert.ok(out.includes('Transfer From (Source): SBI'));
  assert.ok(out.includes('Transfer To (Destination): HDFC'));
  assert.ok(out.includes('XXXX XXXX 9012'));
  assert.ok(out.includes('UTR55'));
});
