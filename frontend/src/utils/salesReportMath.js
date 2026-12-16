// Pure figures for the sales reports (Sales → Reports and Reports → Sales & Revenue Hub), built
// from the rows of GET /api/sales/invoices/report/ (backend apps/sales/sales_report.py). No React,
// no network: tested with `npm run test:sales-reports`.
//
// What counts as a sale: Tax Invoices and Orders that aren't cancelled. A quotation is a price
// offer, not a sale, and an order converted to an invoice is the same row (converted in place),
// so nothing is counted twice.

export const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

export const SALE_TYPES = ['INVOICE', 'ORDER'];
export const DOC_LABELS = { INVOICE: 'Invoice', ORDER: 'Order', QUOTATION: 'Quotation' };
export const docLabel = (type) => DOC_LABELS[String(type || '').toUpperCase()] || 'Invoice';

export const isCancelled = (row) => String(row?.status || '').toUpperCase() === 'CANCELLED';
export const isSale = (row) => SALE_TYPES.includes(String(row?.document_type || '').toUpperCase()) && !isCancelled(row);
export const saleRows = (rows) => (Array.isArray(rows) ? rows.filter(isSale) : []);

// Payment-mode buckets shown in the reports. Bank transfers and cheques go to Bank.
export const PAY_BUCKETS = ['cash', 'card', 'upi', 'bank'];
export const PAY_BUCKET_LABELS = { cash: 'Cash', card: 'Card', upi: 'UPI', bank: 'Bank', other: 'Other' };
const bucketOf = (mode) => {
  const m = String(mode || '').toLowerCase();
  if (m.includes('cash')) return 'cash';
  if (m.includes('card') || m.includes('pos')) return 'card';
  if (m.includes('upi') || m.includes('gpay') || m.includes('phonepe') || m.includes('paytm')) return 'upi';
  if (m.includes('bank') || m.includes('neft') || m.includes('rtgs') || m.includes('imps') || m.includes('cheque')) return 'bank';
  return 'other';
};

/** {cash, card, upi, bank, other, total} actually paid on one bill (all its receipts). When the
 * receipts don't add up to the bill's paid figure (older bills paid before receipts existed), the
 * difference goes to the bill's own payment mode, so the buckets always sum to `paid`. */
export function paidBreakdown(row) {
  const out = { cash: 0, card: 0, upi: 0, bank: 0, other: 0 };
  const modes = Array.isArray(row?.payment?.modes) ? row.payment.modes : [];
  let seen = 0;
  modes.forEach((m) => {
    const amount = num(m.amount);
    out[bucketOf(m.mode)] += amount;
    seen += amount;
  });
  const paid = num(row?.totals?.paid);
  const rest = round2(paid - seen);
  if (rest > 0.004) {
    const label = row?.payment?.mode;
    const bucket = label && !['split', 'unpaid', '—'].includes(String(label).toLowerCase()) ? bucketOf(label) : 'other';
    out[bucket] += rest;
  }
  Object.keys(out).forEach((k) => { out[k] = round2(out[k]); });
  return { ...out, total: round2(PAY_BUCKETS.reduce((s, k) => s + out[k], 0) + out.other) };
}

/** "Cash", "Card", "Split", "Unpaid" … for one bill. */
export function paymentModeLabel(row) {
  const b = paidBreakdown(row);
  const used = [...PAY_BUCKETS, 'other'].filter((k) => b[k] > 0);
  if (used.length > 1) return 'Split';
  if (used.length === 1) return PAY_BUCKET_LABELS[used[0]];
  return num(row?.totals?.net) > 0 ? 'Unpaid' : '—';
}

const emptySummary = () => ({
  docs: 0, invoices: 0, orders: 0, gross: 0, discount: 0, tax: 0, net: 0, paid: 0, balance: 0,
  cash: 0, card: 0, upi: 0, bank: 0, other: 0,
});

/** Totals for a set of rows (only sales are counted; pass saleRows(...) or raw rows). */
export function summarize(rows) {
  const s = emptySummary();
  saleRows(rows).forEach((r) => {
    s.docs += 1;
    if (String(r.document_type).toUpperCase() === 'ORDER') s.orders += 1;
    else s.invoices += 1;
    s.gross += num(r.totals?.gross);
    s.discount += num(r.totals?.discount);
    s.tax += num(r.totals?.tax);
    s.net += num(r.totals?.net);
    s.paid += num(r.totals?.paid);
    s.balance += num(r.totals?.balance);
    const b = paidBreakdown(r);
    PAY_BUCKETS.forEach((k) => { s[k] += b[k]; });
    s.other += b.other;
  });
  Object.keys(s).forEach((k) => { s[k] = round2(s[k]); });
  return s;
}

/** [{date, rows (newest first), summary}] newest day first. */
export function groupByDay(rows) {
  const map = new Map();
  saleRows(rows).forEach((r) => {
    const day = r.invoice_date || '';
    if (!map.has(day)) map.set(day, []);
    map.get(day).push(r);
  });
  return [...map.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
    .map(([date, list]) => ({
      date,
      rows: [...list].sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || ''))),
      summary: summarize(list),
    }));
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December'];
export const monthLabel = (ym) => {
  const [y, m] = String(ym || '').split('-');
  const name = MONTH_NAMES[parseInt(m, 10) - 1];
  return name ? `${name} ${y}` : ym;
};

/** [{month: 'YYYY-MM', label, from, to, summary}] newest month first; from/to are the first and
 * last bill dates actually inside the month (the range may start or end mid-month). */
export function groupByMonth(rows) {
  const map = new Map();
  saleRows(rows).forEach((r) => {
    const month = String(r.invoice_date || '').slice(0, 7);
    if (!map.has(month)) map.set(month, []);
    map.get(month).push(r);
  });
  return [...map.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
    .map(([month, list]) => {
      const days = list.map((r) => r.invoice_date).filter(Boolean).sort();
      return { month, label: monthLabel(month), from: days[0] || '', to: days[days.length - 1] || '', days: new Set(days).size, summary: summarize(list) };
    });
}

// ---- item categories ---------------------------------------------------------------------------

const EYE_WORDS = /(eye\s*(test|exam|check)|refraction|consult|clinical|optometr|examination)/i;
export const ITEM_CATEGORIES = { EYE: 'Eye / Clinical', FRAME: 'Frame', LENS: 'Lens', SERVICE: 'Service', OTHER: 'Other' };

/** EYE / FRAME / LENS / SERVICE / OTHER for one report line. */
export function lineCategory(line) {
  const kind = String(line?.kind || '').toUpperCase();
  if (kind === 'SERVICE') {
    const svc = line?.service || {};
    if (String(svc.kind || '').toUpperCase() === 'EYE_TEST_FEE' || EYE_WORDS.test(`${line?.name || ''} ${line?.category || ''}`)) return 'EYE';
    return 'SERVICE';
  }
  if (kind === 'FRAME' || kind === 'LENS') return kind;
  return 'OTHER';
}

/** {EYE: [lines], FRAME: [...], LENS: [...], SERVICE: [...], OTHER: [...]} for one bill. */
export function linesByCategory(row) {
  const out = { EYE: [], FRAME: [], LENS: [], SERVICE: [], OTHER: [] };
  (row?.lines || []).forEach((l) => { out[lineCategory(l)].push(l); });
  return out;
}

/** Revenue per category over the sales in `rows`: [{category, label, bills, qty, amount}]. */
export function categoryRevenue(rows) {
  const acc = {};
  Object.keys(ITEM_CATEGORIES).forEach((k) => { acc[k] = { category: k, label: ITEM_CATEGORIES[k], bills: new Set(), qty: 0, amount: 0 }; });
  saleRows(rows).forEach((r) => {
    (r.lines || []).forEach((l) => {
      const c = acc[lineCategory(l)];
      c.bills.add(r.id);
      c.qty += num(l.qty);
      c.amount += num(l.total);
    });
  });
  return Object.values(acc).map((c) => ({ ...c, bills: c.bills.size, amount: round2(c.amount) }));
}

// ---- profit (only when the server sent cost: Settings → Pricing Rules → Show Cost Price) ---------

export const hasCosting = (rows) => saleRows(rows).some((r) => r.costing);

/** Sale Items Profit: one row per product sold (Tax Invoices only — an open order isn't final). */
export function itemProfitRows(rows) {
  const map = new Map();
  saleRows(rows).filter((r) => String(r.document_type).toUpperCase() === 'INVOICE' && r.costing).forEach((r) => {
    (r.lines || []).forEach((l) => {
      const key = [l.code, l.name].join('|');
      if (!map.has(key)) {
        map.set(key, { key, name: l.name, code: l.code || '', brand: l.brand || '', category: lineCategory(l), qty: 0, revenue: 0, cost: 0, profit: 0, bills: new Set(), costMissing: false });
      }
      const it = map.get(key);
      it.qty += num(l.qty);
      it.revenue += num(l.revenue);
      it.cost += num(l.cost);
      it.profit += num(l.profit);
      it.bills.add(r.id);
      if (l.cost_missing) it.costMissing = true;
    });
  });
  return [...map.values()]
    .map((it) => ({ ...it, bills: it.bills.size, revenue: round2(it.revenue), cost: round2(it.cost), profit: round2(it.profit), margin: it.revenue ? round2((it.profit / it.revenue) * 100) : 0 }))
    .sort((a, b) => b.profit - a.profit);
}

/** Bill wise Sales Profit: one row per Tax Invoice. */
export function billProfitRows(rows) {
  return saleRows(rows).filter((r) => String(r.document_type).toUpperCase() === 'INVOICE' && r.costing).map((r) => {
    const revenue = num(r.costing.revenue);
    const profit = num(r.costing.profit);
    return {
      id: r.id, number: r.invoice_number, date: r.invoice_date, customer: r.customer?.name || '',
      discount: num(r.totals?.discount), net: num(r.totals?.net), revenue, cost: num(r.costing.cost), profit,
      margin: revenue ? round2((profit / revenue) * 100) : 0,
      costMissing: (r.lines || []).some((l) => l.cost_missing),
    };
  });
}

export const sumBy = (list, key) => round2((list || []).reduce((s, x) => s + num(x?.[key]), 0));

/** True when any bill in the rows actually carries tax — the tax figures are hidden otherwise. */
export const anyTax = (rows) => (rows || []).some((r) => num(r?.totals?.tax) > 0);

// ---- dates -------------------------------------------------------------------------------------

export const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const todayYmd = (now = new Date()) => ymd(now);
export const monthStartYmd = (now = new Date()) => ymd(new Date(now.getFullYear(), now.getMonth(), 1));
export const monthEndYmd = (ym) => {
  const [y, m] = String(ym).split('-').map((x) => parseInt(x, 10));
  return ymd(new Date(y, m, 0));
};
