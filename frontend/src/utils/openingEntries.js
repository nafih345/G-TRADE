// Pure helpers for Accounts → Opening Entries (components/accounts/OpeningEntries.jsx). They mirror
// the server's opening_entries.build_line so the grid's live totals match what Post will book;
// the server stays the authority (it re-validates and recomputes every row).
export const PARTY_KINDS = { RECEIVABLE: ['customer', 'dealer'], PAYABLE: ['supplier'] };

const num = (v) => parseFloat(v) || 0;
export const round2 = (v) => Math.round(v * 100) / 100;

/** {debit, credit, dep} a row books. Inventory = |qty| × unit cost (a negative qty in an adjustment
 *  is a credit); a party row with an invoice amount books the balance (amount − paid); a fixed asset's
 *  accumulated depreciation is an extra credit. */
export function rowAmounts(r) {
  let debit = num(r.debit);
  let credit = num(r.credit);
  if (r.category === 'INVENTORY') {
    // The server keeps the unit cost to the paisa before multiplying.
    const v = round2(Math.abs(num(r.quantity)) * round2(num(r.unit_cost)));
    [debit, credit] = num(r.quantity) >= 0 ? [v, 0] : [0, v];
  } else if (PARTY_KINDS[r.category] && r.bill_amount !== '' && r.bill_amount != null) {
    const bal = Math.max(round2(num(r.bill_amount) - num(r.paid_amount)), 0);
    [debit, credit] = r.category === 'RECEIVABLE' ? [bal, 0] : [0, bal];
  }
  const dep = r.category === 'FIXED_ASSET' ? num(r.accumulated_depreciation) : 0;
  return { debit, credit, dep };
}

/** {dr, cr, diff} over the rows (accumulated depreciation counts on the credit side). */
export function entryTotals(rows) {
  const t = (rows || []).reduce((acc, r) => {
    const a = rowAmounts(r);
    return { dr: round2(acc.dr + a.debit), cr: round2(acc.cr + a.credit + a.dep) };
  }, { dr: 0, cr: 0 });
  return { ...t, diff: round2(t.dr - t.cr) };
}
