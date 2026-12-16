// Retail bill arithmetic — the browser's copy of backend apps/sales/bill_math.py. Keep the two in
// step: the server re-prices every New Sale save with its copy, so any difference shows up as a
// bill total that changes after saving. Both sides have tests on the same figures
// (npm run test:bill-math / apps.sales.tests.test_service_tax_discount).
//
// - A line: gross = qty × price; its own discount comes off; then its share of the bill-level
//   discount (coupon / overall); tax is charged on what is left. Exclusive tax is added on top;
//   inclusive tax is carved out of the price (total stays the price).
// - The bill-level discount is split over the lines in proportion to their amount after their own
//   discount; the rounding residue goes to the largest line, so the shares add up exactly.
// - Every figure is rounded half-up to 2 places per line (worked in whole paise here).
// - A Service Master service is taxed only when its Tax Applicable switch is ON (default OFF, 0%).

export const TAX_EXCLUSIVE = 'EXCLUSIVE';
export const TAX_INCLUSIVE = 'INCLUSIVE';

const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};
// Half-up to a whole number (the 1e-9 nudge absorbs binary noise such as 100.49999999999999).
const roundHalfUp = (v) => (v < 0 ? -Math.round(-v + 1e-9) : Math.round(v + 1e-9));
const toPaise = (rupees) => roundHalfUp(num(rupees) * 100);
const toRupees = (paise) => paise / 100;

/** { applicable, rate, taxType } a Service Master record bills at. OFF → 0%, whatever is stored. */
export function serviceTaxConfig(service) {
  if (!service) return { applicable: false, rate: 0, taxType: TAX_EXCLUSIVE };
  const applicable = service.taxApplicable ?? service.tax_applicable;
  const rate = num(service.taxRate ?? service.tax_percentage);
  let taxType = String(service.taxType ?? service.tax_type ?? TAX_EXCLUSIVE).toUpperCase();
  if (taxType !== TAX_INCLUSIVE) taxType = TAX_EXCLUSIVE;
  if (applicable === false || applicable === 'false' || rate <= 0) {
    return { applicable: false, rate: 0, taxType: TAX_EXCLUSIVE };
  }
  return { applicable: true, rate, taxType };
}

/** /api/sales/services/ row → the shape New Sale, Administration and Wholesale use. */
export function mapServiceRecord(s) {
  const cfg = serviceTaxConfig({
    // Rows from a server older than the Tax Applicable switch: a stored rate meant "taxed".
    tax_applicable: s.tax_applicable === undefined ? num(s.tax_percentage) > 0 : s.tax_applicable,
    tax_percentage: s.tax_percentage,
    tax_type: s.tax_type,
  });
  return {
    id: String(s.id),
    code: s.service_code || '',
    name: s.name || '',
    description: s.description || '',
    category: s.category || '',
    price: num(s.default_price),
    taxApplicable: cfg.applicable,
    taxRate: cfg.rate,
    taxType: cfg.taxType,
    configuredTaxRate: num(s.configured_tax_percentage ?? s.tax_percentage),
    isActive: s.is_active !== false,
  };
}

/** Short label for a service's tax: "Tax OFF" / "5% (Excl.)" / "5% (Incl.)". */
export function serviceTaxLabel(service) {
  const { applicable, rate, taxType } = serviceTaxConfig(service);
  if (!applicable) return 'Tax OFF';
  return `${rate}% (${taxType === TAX_INCLUSIVE ? 'Incl.' : 'Excl.'})`;
}

/** One line, in rupees. `discount` = the line's own ₹ discount; `billShare` = its part of the
 *  bill-level discount. Discounts never take a line below zero. */
export function lineAmounts({ qty = 1, price = 0, discount = 0, rate = 0, inclusive = false, billShare = 0 } = {}) {
  const r = Math.max(num(rate), 0);
  const gross = roundHalfUp(num(qty) * num(price) * 100);
  const disc = Math.min(Math.max(toPaise(discount), 0), Math.max(gross, 0));
  const afterLine = gross - disc;
  const share = Math.min(Math.max(toPaise(billShare), 0), Math.max(afterLine, 0));
  const base = afterLine - share;
  const incl = Boolean(inclusive) && r > 0;
  let taxable;
  let tax;
  let total;
  if (incl) {
    taxable = roundHalfUp((base * 100) / (100 + r));
    tax = base - taxable;
    total = base;
  } else {
    taxable = base;
    tax = roundHalfUp((base * r) / 100);
    total = base + tax;
  }
  return {
    gross: toRupees(gross), discount: toRupees(disc), billShare: toRupees(share), taxable: toRupees(taxable),
    tax: toRupees(tax), total: toRupees(total), rate: r, inclusive: incl,
  };
}

/** Split `total` (₹) over `weights` in proportion; the residue goes to the (first) largest weight. */
export function allocate(total, weights) {
  const t = toPaise(total);
  const w = weights.map(x => Math.max(toPaise(x), 0));
  const wsum = w.reduce((a, b) => a + b, 0);
  if (t <= 0 || wsum <= 0) return w.map(() => 0);
  const parts = w.map(x => roundHalfUp((t * x) / wsum));
  let biggest = 0;
  w.forEach((x, i) => { if (x > w[biggest]) biggest = i; });
  parts[biggest] += t - parts.reduce((a, b) => a + b, 0);
  return parts.map(toRupees);
}

/** `lines`: [{qty, price, discount, rate, inclusive}] → { lines: [...lineAmounts], totals }.
 *  The bill-level discount is capped at what the lines leave after their own discounts. */
export function computeBill(lines, billDiscount = 0) {
  const first = lines.map(l => lineAmounts({ ...l, billShare: 0 }));
  const room = first.reduce((s, r) => s + toPaise(r.gross) - toPaise(r.discount), 0);
  const bill = toRupees(Math.min(Math.max(toPaise(billDiscount), 0), Math.max(room, 0)));
  const shares = allocate(bill, first.map(r => r.gross - r.discount));
  const out = lines.map((l, i) => lineAmounts({ ...l, billShare: shares[i] }));
  const sum = (key) => toRupees(out.reduce((s, r) => s + toPaise(r[key]), 0));
  const totals = {
    gross: sum('gross'),
    lineDiscount: sum('discount'),
    billDiscount: sum('billShare'),
    taxable: sum('taxable'),
    tax: sum('tax'),
    net: sum('total'),
  };
  totals.discount = toRupees(toPaise(totals.lineDiscount) + toPaise(totals.billDiscount));
  return { lines: out, totals };
}
