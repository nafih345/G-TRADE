// Invoice Payment History: rules shared by the Payment History panel (Update Invoice dialog).
// The server is the authority (backend apps/sales/payment_corrections.py); these only stop an
// obviously wrong request before it is sent and word what the screen shows.
// Tests: src/utils/__tests__/paymentHistory.test.js (npm run test:payment-history).

// The pay modes a receipt can be corrected to / recorded in — the exact labels New Sale writes.
export const PAYMENT_MODES = [
  { key: 'cash', label: 'Cash' },
  { key: 'upi', label: 'UPI' },
  { key: 'card', label: 'Card' },
  { key: 'bank', label: 'Bank Transfer' },
];
export const BANK_MODE_KEYS = ['card', 'upi', 'bank'];

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const toAmount = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? round2(n) : 0;
};

// 'cash' | 'card' | 'upi' | 'bank' | 'cheque' | 'other' for a saved Payment.method label.
export const modeKeyOf = (method) => {
  const m = String(method || '').trim().toLowerCase();
  if (!m || m.includes('cash')) return 'cash';
  if (m.includes('cheque') || m.includes('check')) return 'cheque';
  if (['upi', 'gpay', 'phonepe', 'paytm'].some((w) => m.includes(w))) return 'upi';
  if (['bank', 'transfer', 'neft', 'rtgs', 'imps'].some((w) => m.includes(w))) return 'bank';
  if (m.includes('card')) return 'card';
  return 'other';
};

export const modeLabel = (key) => (PAYMENT_MODES.find((m) => m.key === key) || {}).label || key;
export const modeNeedsBank = (key) => BANK_MODE_KEYS.includes(key);

const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * What a correction form changes, compared with the saved receipt. `form`:
 * {mode, bankAccount, reference, paymentDate, amount, reason}; `payment` is a history row.
 * Returns {changed: [...field names], errors: {field: text}, body} — body is the POST payload.
 */
export function planCorrection(payment, form, { canEditAmount = false, today = todayIso() } = {}) {
  const errors = {};
  const mode = form.mode;
  if (!PAYMENT_MODES.some((m) => m.key === mode)) errors.method = 'Choose Cash, UPI, Card or Bank Transfer.';
  const bank = modeNeedsBank(mode) ? (form.bankAccount || '') : '';
  if (modeNeedsBank(mode) && !bank) errors.bank_account = `Select the bank account the ${modeLabel(mode)} payment went into.`;
  const reference = modeNeedsBank(mode) ? String(form.reference || '').trim() : '';
  if (reference.length > 80) errors.reference_no = 'The reference is longer than 80 characters.';
  const date = String(form.paymentDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) errors.payment_date = 'Enter the payment date.';
  else if (date > today) errors.payment_date = 'A payment date cannot be in the future.';
  const amount = toAmount(form.amount);
  if (!(amount > 0)) errors.amount = 'The amount must be more than zero.';

  const changed = [];
  if (modeLabel(mode) !== (payment.method || 'Cash')) changed.push('method');
  if ((bank || null) !== (payment.bank_account || null)) changed.push('bank_account');
  if (reference !== (payment.reference_no || '')) changed.push('reference_no');
  if (date !== payment.payment_date) changed.push('payment_date');
  if (amount !== toAmount(payment.amount)) changed.push('amount');

  if (changed.includes('amount') && !canEditAmount) errors.amount = 'Only an Administrator or Accountant can change the amount.';
  const reason = String(form.reason || '').trim();
  if ((changed.includes('amount') || changed.includes('payment_date')) && !reason) {
    errors.reason = 'Give the reason for changing the amount or date.';
  }

  const body = {
    method: modeLabel(mode), bank_account: bank || null, reference_no: reference,
    payment_date: date, reason, expected_updated_at: payment.updated_at || undefined,
  };
  if (changed.includes('amount')) body.amount = amount.toFixed(2);
  return { changed, errors, body };
}

/**
 * A split payment being added: lines [{mode, amount, bankAccount, reference}], against the bill's
 * balance. Returns {total, lines (amount > 0 only), errors: [text], payload}.
 */
export function planAddPayments(lines, balanceDue, { paymentDate = todayIso(), stated = null } = {}) {
  const errors = [];
  const kept = (lines || []).filter((l) => toAmount(l.amount) > 0);
  if ((lines || []).some((l) => String(l.amount ?? '').trim() !== '' && toAmount(l.amount) < 0)) {
    errors.push('Amounts cannot be negative.');
  }
  const total = round2(kept.reduce((s, l) => s + toAmount(l.amount), 0));
  if (!kept.length) errors.push('Enter at least one amount.');
  kept.forEach((l) => {
    if (modeNeedsBank(l.mode) && !l.bankAccount) errors.push(`Select the bank account for the ${modeLabel(l.mode)} amount.`);
  });
  if (stated !== null && stated !== '' && toAmount(stated) !== total) {
    errors.push(`The methods add up to ${total.toFixed(2)}, not ${toAmount(stated).toFixed(2)}.`);
  }
  if (total > round2(balanceDue) + 0.009) errors.push(`Receiving ${total.toFixed(2)} is more than the balance due ${round2(balanceDue).toFixed(2)}.`);
  return {
    total,
    lines: kept,
    errors,
    payload: {
      total: total.toFixed(2),
      payments: kept.map((l) => ({
        method: modeLabel(l.mode), amount: toAmount(l.amount).toFixed(2), payment_date: paymentDate,
        bank_account: modeNeedsBank(l.mode) ? l.bankAccount : null,
        reference_no: modeNeedsBank(l.mode) ? String(l.reference || '').trim() : '',
      })),
    },
  };
}

const FIELD_WORDS = {
  method: 'Payment Method Corrected', bank_account: 'Bank account', reference_no: 'Reference',
  payment_date: 'Payment date', amount: 'Amount',
};

// "Payment Method Corrected: Cash → UPI · Bank account: — → HDFC" for one audit row.
export function describeCorrection(c, fmtMoney = (v) => String(v)) {
  const parts = [];
  (c.changed_fields || []).forEach((f) => {
    if (f === 'method') parts.push(`${FIELD_WORDS[f]}: ${c.old_method || '—'} → ${c.new_method || '—'}`);
    else if (f === 'bank_account') parts.push(`${FIELD_WORDS[f]}: ${c.old_bank_name || '—'} → ${c.new_bank_name || '—'}`);
    else if (f === 'reference_no') parts.push(`${FIELD_WORDS[f]}: ${c.old_reference || '—'} → ${c.new_reference || '—'}`);
    else if (f === 'payment_date') parts.push(`${FIELD_WORDS[f]}: ${c.old_payment_date} → ${c.new_payment_date}`);
    else if (f === 'amount') parts.push(`${FIELD_WORDS[f]}: ${fmtMoney(c.old_amount)} → ${fmtMoney(c.new_amount)}`);
  });
  return parts.join(' · ');
}

// The summary tiles, in order (only modes with money, plus the totals).
export function summaryTiles(summary) {
  if (!summary) return [];
  const tiles = [
    { key: 'invoice_total', label: 'Invoice Total', value: summary.invoice_total },
    { key: 'total_paid', label: 'Total Paid', value: summary.total_paid, tone: 'success' },
    { key: 'advance_paid', label: 'Paid at Billing / Advance', value: summary.advance_paid },
  ];
  [['cash', 'Cash Paid'], ['upi', 'UPI Paid'], ['card', 'Card Paid'], ['bank', 'Bank Paid'], ['other', 'Other Payments']]
    .forEach(([key, label]) => {
      if (toAmount(summary[key]) !== 0 || key === 'cash' || key === 'upi' || key === 'bank') {
        tiles.push({ key, label, value: summary[key] });
      }
    });
  tiles.push({ key: 'balance_due', label: 'Balance Due', value: summary.balance_due,
    tone: toAmount(summary.balance_due) > 0 ? 'warning' : 'success' });
  return tiles;
}
