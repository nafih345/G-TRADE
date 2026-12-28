// New Sale → "Apply Discount to All Products": one entry that puts a discount on every eligible
// product line at once. It does NOT create a second discount system — the result lands in each
// line's own discount (InvoiceItem.discount_amount), which billMath.js / bill_math.py already
// price, tax and book. The bulk part is only kept apart (row.bulkDisc → InvoiceItem.
// bulk_discount_share) so the summary can show "Product Discount" and "Bulk Discount" without
// counting anything twice, and so re-applying REPLACES the previous bulk discount instead of
// stacking on top of it.
//
// Two methods, never mixed up:
//   PER_LINE   — the amount is given to EACH eligible product line (10 lines × ₹100 = ₹1,000).
//   DISTRIBUTE — the amount is ONE total split over the eligible lines in proportion to what each
//                line has left after its own discount (₹1,000 over 10 lines = ₹1,000 in all).
// A line's bulk share never takes it below zero: the room is gross − its own discount.
// Everything is worked in whole paise and rounded half-up, like billMath.js.

export const BULK_PER_LINE = 'PER_LINE';
export const BULK_DISTRIBUTE = 'DISTRIBUTE';

const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};
const roundHalfUp = (v) => (v < 0 ? -Math.round(-v + 1e-9) : Math.round(v + 1e-9));
const toPaise = (rupees) => roundHalfUp(num(rupees) * 100);
const toRupees = (paise) => paise / 100;

/** A line's own discount and its bulk share as they actually apply: own first (capped at the
 *  gross), then the bulk share capped at what own leaves. All in rupees. */
export function splitLineDiscount({ gross = 0, own = 0, bulk = 0 } = {}) {
  const g = Math.max(toPaise(gross), 0);
  const o = Math.min(Math.max(toPaise(own), 0), g);
  const b = Math.min(Math.max(toPaise(bulk), 0), g - o);
  return { own: toRupees(o), bulk: toRupees(b), total: toRupees(o + b) };
}

/**
 * Work out the bulk share of every line.
 * `lines`: [{ gross, own, eligible }] — `own` = the line's own discount (₹), `eligible` = takes a
 * bulk discount (product lines with a price; services / zero-price lines don't).
 * Returns { shares: [₹ per line, 0 for ineligible], total, eligibleCount, cappedCount, error }.
 * `error` is set (and shares are all 0) when nothing can be applied:
 *   'amount'      — amount missing, zero or negative;
 *   'no_lines'    — no eligible line with anything left to discount;
 *   'exceeds'     — DISTRIBUTE total is more than the eligible lines have left.
 * PER_LINE never errors on size: a line with less room than the amount gets its room
 * (counted in cappedCount so the screen can say so).
 */
export function planBulkDiscount(lines, { method = BULK_PER_LINE, amount = 0 } = {}) {
  const zero = lines.map(() => 0);
  const amt = toPaise(amount);
  const rooms = lines.map((l) => {
    if (!l || !l.eligible) return 0;
    const g = Math.max(toPaise(l.gross), 0);
    return Math.max(g - Math.min(Math.max(toPaise(l.own), 0), g), 0);
  });
  const eligibleCount = rooms.filter((r) => r > 0).length;
  const base = { shares: zero, total: 0, eligibleCount, cappedCount: 0, room: toRupees(rooms.reduce((a, b) => a + b, 0)) };
  if (!(amt > 0)) return { ...base, error: 'amount' };
  if (!eligibleCount) return { ...base, error: 'no_lines' };

  if (method === BULK_DISTRIBUTE) {
    const roomSum = rooms.reduce((a, b) => a + b, 0);
    if (amt > roomSum) return { ...base, error: 'exceeds' };
    const parts = rooms.map((r) => roundHalfUp((amt * r) / roomSum));
    // Residue (rounding) goes to the largest line, as billMath.allocate does; then any part that
    // still overshoots its room (only possible at the very edge) hands the excess on.
    let biggest = 0;
    rooms.forEach((r, i) => { if (r > rooms[biggest]) biggest = i; });
    parts[biggest] += amt - parts.reduce((a, b) => a + b, 0);
    let excess = 0;
    parts.forEach((p, i) => { if (p > rooms[i]) { excess += p - rooms[i]; parts[i] = rooms[i]; } });
    for (let i = 0; excess > 0 && i < parts.length; i += 1) {
      const give = Math.min(rooms[i] - parts[i], excess);
      if (give > 0) { parts[i] += give; excess -= give; }
    }
    return { ...base, shares: parts.map(toRupees), total: toRupees(amt) };
  }

  let capped = 0;
  const parts = rooms.map((r) => {
    if (r <= 0) return 0;
    if (amt > r) { capped += 1; return r; }
    return amt;
  });
  return { ...base, shares: parts.map(toRupees), total: toRupees(parts.reduce((a, b) => a + b, 0)), cappedCount: capped };
}
