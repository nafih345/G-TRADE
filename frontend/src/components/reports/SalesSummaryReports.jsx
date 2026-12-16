// Plain sales reports on the real bills (GET /api/sales/invoices/report/ and
// /api/sales/invoices/customer-balances/), shared by Sales → Reports and Reports → Sales & Revenue
// Hub. Every money table ends with a bold Gross Total row. Tax appears only in the tax report.
// Figures: utils/salesReportMath.js (unit-tested).
import React, { Fragment, useMemo, useState } from 'react';
import {
  Alert, Box, Chip, FormControlLabel, IconButton, InputAdornment, LinearProgress, Paper, Switch, Table, TableBody,
  TableCell, TableContainer, TableHead, TableRow, TextField, Tooltip, Typography,
} from '@mui/material';
import { KeyboardArrowDown as ExpandIcon, KeyboardArrowRight as CollapsedIcon, Search as SearchIcon } from '@mui/icons-material';
import { downloadCsv } from '../accounts/reportKit';
import { getTaxLabel, isTaxEnabled } from '../../utils/localeFormat.js';
import {
  anyTax, billProfitRows, categoryRevenue, docLabel, groupByDay, groupByMonth, itemProfitRows, ITEM_CATEGORIES,
  monthEndYmd, monthStartYmd, num, paidBreakdown, paymentModeLabel, saleRows, sumBy, summarize, todayYmd,
} from '../../utils/salesReportMath.js';
import { DateRangeBar, GrossTotalRow, headSx, money, SummaryStrip, timeOf, useReportData } from './reportUi';

const REPORT_URL = '/api/sales/invoices/report/';
const DOC_COLORS = { INVOICE: 'primary', ORDER: 'warning', QUOTATION: 'default' };

function useSalesRows(from, to) {
  return useReportData(REPORT_URL, { date_from: from, date_to: to },
    { pick: (d) => ({ rows: Array.isArray(d?.results) ? d.results : [], canViewCost: !!d?.can_view_cost }), initial: { rows: [], canViewCost: false } });
}

function useRange(defaultFrom = monthStartYmd(), defaultTo = todayYmd()) {
  const [range, setRange] = useState({ from: defaultFrom, to: defaultTo });
  return [range, setRange];
}

function Shell({ title, subtitle, children, loading, error }) {
  return (
    <Box>
      {title && (
        <Box sx={{ mb: 1.5 }}>
          <Typography variant="h6" fontWeight={850}>{title}</Typography>
          {subtitle && <Typography variant="body2" color="text.secondary">{subtitle}</Typography>}
        </Box>
      )}
      {loading && <LinearProgress sx={{ mb: 1 }} />}
      {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
      {children}
    </Box>
  );
}

const Empty = ({ span, text }) => (
  <TableRow><TableCell colSpan={span} align="center" sx={{ py: 5, color: 'text.secondary' }}>{text}</TableCell></TableRow>
);

const DocCell = ({ row }) => (
  <Box>
    <Chip size="small" label={docLabel(row.document_type)} color={DOC_COLORS[row.document_type] || 'default'} variant="outlined"
      sx={{ height: 20, fontWeight: 800, mr: 0.75 }} />
    <Typography component="span" variant="body2" fontWeight={800} color="primary.main">{row.invoice_number}</Typography>
  </Box>
);

const fileRange = (r) => (r.from === r.to ? r.from : `${r.from}_to_${r.to}`);

// ------------------------------------------------------------------------------------------------
// A. Daily Sales Summary — date rows expand to every bill of that day
// ------------------------------------------------------------------------------------------------

export function DailySalesSummary({ title = 'Daily Sales Summary' }) {
  const [range, setRange] = useRange(todayYmd(), todayYmd());
  const { data, loading, error, reload } = useSalesRows(range.from, range.to);
  const days = useMemo(() => groupByDay(data.rows), [data.rows]);
  const total = useMemo(() => summarize(data.rows), [data.rows]);
  // One day on screen (Today, or a single date picked): show its bills straight away.
  const [open, setOpen] = useState({});
  const isOpen = (date) => (open[date] !== undefined ? open[date] : days.length === 1);
  const showBank = total.bank > 0 || total.other > 0;
  const cols = showBank ? 11 : 10;

  const exportCsv = () => {
    const header = ['Date', 'Time', 'Document Type', 'Document No', 'Customer', 'Payment Mode', 'Cash', 'Card', 'UPI', 'Bank / Other', 'Balance', 'Discount', 'Bill Amount'];
    const lines = [];
    days.forEach((d) => d.rows.forEach((r) => {
      const b = paidBreakdown(r);
      lines.push([r.invoice_date, timeOf(r.created_at), docLabel(r.document_type), r.invoice_number, r.customer?.name || '',
        paymentModeLabel(r), b.cash, b.card, b.upi, b.bank + b.other, num(r.totals.balance), num(r.totals.discount), num(r.totals.net)]);
    }));
    lines.push(['Gross Total', '', '', `${total.docs} bills`, '', '', total.cash, total.card, total.upi, total.bank + total.other, total.balance, total.discount, total.net]);
    downloadCsv(`Daily_Sales_${fileRange(range)}.csv`, header, lines);
  };

  return (
    <Shell title={title} subtitle="Every Tax Invoice and Order, day by day. Click a date to see its bills." loading={loading} error={error}>
      <DateRangeBar from={range.from} to={range.to} onChange={setRange} onReload={reload} onCsv={exportCsv} csvDisabled={!days.length} />
      <SummaryStrip items={[
        { label: 'Bills', value: String(total.docs), hint: `${total.invoices} invoice(s) · ${total.orders} order(s)`, color: '#475569' },
        { label: 'Discount', value: money(total.discount), color: '#7c3aed' },
        { label: 'Total Paid', value: money(total.paid), hint: `Cash ${money(total.cash)} · Card ${money(total.card)} · UPI ${money(total.upi)}`, color: '#059669' },
        { label: 'Balance / Pending', value: money(total.balance), color: '#dc2626' },
        { label: 'Gross Total Sales', value: money(total.net), hint: 'Bill amounts after discount', color: '#2563eb' },
      ]} />
      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2.5 }}>
        <Table size="small" sx={{ '& td, & th': { px: 1 } }}>
          <TableHead sx={headSx}>
            <TableRow>
              <TableCell>Date / Time</TableCell>
              <TableCell>Document</TableCell>
              <TableCell>Customer</TableCell>
              <TableCell>Payment Mode</TableCell>
              <TableCell align="right">Cash</TableCell>
              <TableCell align="right">Card</TableCell>
              <TableCell align="right">UPI</TableCell>
              {showBank && <TableCell align="right">Bank / Other</TableCell>}
              <TableCell align="right">Balance</TableCell>
              <TableCell align="right">Discount</TableCell>
              <TableCell align="right">Bill Amount</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {!loading && !days.length && <Empty span={cols} text="No invoices or orders in this period." />}
            {days.map((d) => {
              const s = d.summary;
              const expanded = isOpen(d.date);
              return (
                <Fragment key={d.date}>
                  <TableRow hover onClick={() => setOpen((o) => ({ ...o, [d.date]: !expanded }))}
                    sx={{ cursor: 'pointer', '& td': { bgcolor: '#f8fafc', fontWeight: 800 } }}>
                    <TableCell>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, whiteSpace: 'nowrap' }}>
                        <IconButton size="small" sx={{ p: 0.25 }}>{expanded ? <ExpandIcon fontSize="small" /> : <CollapsedIcon fontSize="small" />}</IconButton>
                        {d.date}
                      </Box>
                    </TableCell>
                    <TableCell colSpan={3}>
                      {s.docs} bill{s.docs === 1 ? '' : 's'} · {s.invoices} invoice{s.invoices === 1 ? '' : 's'} · {s.orders} order{s.orders === 1 ? '' : 's'}
                    </TableCell>
                    <TableCell align="right">{money(s.cash)}</TableCell>
                    <TableCell align="right">{money(s.card)}</TableCell>
                    <TableCell align="right">{money(s.upi)}</TableCell>
                    {showBank && <TableCell align="right">{money(s.bank + s.other)}</TableCell>}
                    <TableCell align="right" sx={{ color: s.balance > 0 ? 'error.main' : undefined }}>{money(s.balance)}</TableCell>
                    <TableCell align="right">{money(s.discount)}</TableCell>
                    <TableCell align="right" sx={{ color: 'primary.main' }}>{money(s.net)}</TableCell>
                  </TableRow>
                  {expanded && d.rows.map((r) => {
                    const b = paidBreakdown(r);
                    const bal = num(r.totals.balance);
                    return (
                      <TableRow key={r.id} hover>
                        <TableCell sx={{ pl: 5, color: 'text.secondary', whiteSpace: 'nowrap' }}>{timeOf(r.created_at) || '—'}</TableCell>
                        <TableCell><DocCell row={r} /></TableCell>
                        <TableCell sx={{ fontWeight: 700 }}>{r.customer?.name || 'Walk-in Customer'}</TableCell>
                        <TableCell>{paymentModeLabel(r)}</TableCell>
                        <TableCell align="right">{b.cash ? money(b.cash) : '—'}</TableCell>
                        <TableCell align="right">{b.card ? money(b.card) : '—'}</TableCell>
                        <TableCell align="right">{b.upi ? money(b.upi) : '—'}</TableCell>
                        {showBank && <TableCell align="right">{b.bank + b.other ? money(b.bank + b.other) : '—'}</TableCell>}
                        <TableCell align="right" sx={{ color: bal > 0 ? 'error.main' : 'text.secondary', fontWeight: bal > 0 ? 800 : 400 }}>{bal > 0 ? money(bal) : '—'}</TableCell>
                        <TableCell align="right">{num(r.totals.discount) ? money(r.totals.discount) : '—'}</TableCell>
                        <TableCell align="right" sx={{ fontWeight: 800 }}>{money(r.totals.net)}</TableCell>
                      </TableRow>
                    );
                  })}
                </Fragment>
              );
            })}
            {days.length > 0 && (
              <GrossTotalRow labelSpan={4} label={`Gross Total — ${total.docs} bill${total.docs === 1 ? '' : 's'}${range.from === range.to ? ` on ${range.from}` : ` from ${range.from} to ${range.to}`}`}
                cells={[money(total.cash), money(total.card), money(total.upi), ...(showBank ? [money(total.bank + total.other)] : []),
                  money(total.balance), money(total.discount), { value: money(total.net), sx: { color: 'primary.main' } }]} />
            )}
          </TableBody>
        </Table>
      </TableContainer>
    </Shell>
  );
}

// ------------------------------------------------------------------------------------------------
// B. Monthly Sales Summary
// ------------------------------------------------------------------------------------------------

export function MonthlySalesSummary({ title = 'Monthly Sales Summary' }) {
  const [range, setRange] = useRange();
  const { data, loading, error, reload } = useSalesRows(range.from, range.to);
  const months = useMemo(() => groupByMonth(data.rows), [data.rows]);
  const total = useMemo(() => summarize(data.rows), [data.rows]);
  const pickMonth = (ym) => {
    if (!ym) return;
    const end = monthEndYmd(ym);
    setRange({ from: `${ym}-01`, to: end > todayYmd() ? todayYmd() : end });
  };

  const exportCsv = () => {
    const header = ['Month', 'From', 'To', 'Invoices', 'Orders', 'Gross Sales', 'Discount', 'Net Sales', 'Cash', 'Card', 'UPI', 'Bank / Other', 'Total Paid', 'Pending Balance'];
    const lines = months.map((m) => { const s = m.summary; return [m.label, m.from, m.to, s.invoices, s.orders, s.gross, s.discount, s.net, s.cash, s.card, s.upi, s.bank + s.other, s.paid, s.balance]; });
    lines.push(['Gross Total', range.from, range.to, total.invoices, total.orders, total.gross, total.discount, total.net, total.cash, total.card, total.upi, total.bank + total.other, total.paid, total.balance]);
    downloadCsv(`Monthly_Sales_${fileRange(range)}.csv`, header, lines);
  };

  return (
    <Shell title={title} subtitle="Sales and payments between any two dates, month by month." loading={loading} error={error}>
      <DateRangeBar from={range.from} to={range.to} onChange={setRange} onReload={reload} onCsv={exportCsv} csvDisabled={!months.length}>
        <TextField size="small" type="month" label="Month" InputLabelProps={{ shrink: true }} sx={{ width: 165 }}
          value={range.from.slice(0, 7) === range.to.slice(0, 7) ? range.from.slice(0, 7) : ''} onChange={(e) => pickMonth(e.target.value)} />
      </DateRangeBar>
      <SummaryStrip items={[
        { label: 'Gross Sales', value: money(total.gross), hint: `${total.docs} bill(s) before discount`, color: '#475569' },
        { label: 'Discounts', value: money(total.discount), color: '#7c3aed' },
        { label: 'Net Sales', value: money(total.net), color: '#2563eb' },
        { label: 'Total Paid', value: money(total.paid), hint: `Cash ${money(total.cash)} · Card ${money(total.card)} · UPI ${money(total.upi)}`, color: '#059669' },
        { label: 'Pending Balance', value: money(total.balance), color: '#dc2626' },
      ]} />
      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2.5 }}>
        <Table size="small">
          <TableHead sx={headSx}>
            <TableRow>
              <TableCell>Month</TableCell>
              <TableCell>Bills</TableCell>
              <TableCell align="right">Gross Sales</TableCell>
              <TableCell align="right">Discount</TableCell>
              <TableCell align="right">Net Sales</TableCell>
              <TableCell align="right">Cash</TableCell>
              <TableCell align="right">Card</TableCell>
              <TableCell align="right">UPI</TableCell>
              <TableCell align="right">Bank / Other</TableCell>
              <TableCell align="right">Total Paid</TableCell>
              <TableCell align="right">Pending</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {!loading && !months.length && <Empty span={11} text="No invoices or orders in this period." />}
            {months.map((m) => {
              const s = m.summary;
              return (
                <TableRow key={m.month} hover>
                  <TableCell sx={{ fontWeight: 800 }}>
                    {m.label}
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>{m.from} → {m.to} · {m.days} trading day{m.days === 1 ? '' : 's'}</Typography>
                  </TableCell>
                  <TableCell>{s.docs} <Typography component="span" variant="caption" color="text.secondary">({s.invoices} inv · {s.orders} ord)</Typography></TableCell>
                  <TableCell align="right">{money(s.gross)}</TableCell>
                  <TableCell align="right">{money(s.discount)}</TableCell>
                  <TableCell align="right" sx={{ fontWeight: 800, color: 'primary.main' }}>{money(s.net)}</TableCell>
                  <TableCell align="right">{money(s.cash)}</TableCell>
                  <TableCell align="right">{money(s.card)}</TableCell>
                  <TableCell align="right">{money(s.upi)}</TableCell>
                  <TableCell align="right">{money(s.bank + s.other)}</TableCell>
                  <TableCell align="right" sx={{ fontWeight: 800, color: 'success.main' }}>{money(s.paid)}</TableCell>
                  <TableCell align="right" sx={{ color: s.balance > 0 ? 'error.main' : undefined, fontWeight: 700 }}>{money(s.balance)}</TableCell>
                </TableRow>
              );
            })}
            {months.length > 0 && (
              <GrossTotalRow label="Gross Total" cells={[{ value: `${total.docs}`, align: 'left' }, money(total.gross), money(total.discount),
                { value: money(total.net), sx: { color: 'primary.main' } }, money(total.cash), money(total.card), money(total.upi),
                money(total.bank + total.other), money(total.paid), money(total.balance)]} />
            )}
          </TableBody>
        </Table>
      </TableContainer>
    </Shell>
  );
}

// ------------------------------------------------------------------------------------------------
// Customer Sales Ledger & Balances / Customers Of Sales
// ------------------------------------------------------------------------------------------------

export function CustomerSalesLedger({ title = 'Customer Sales Ledger & Balances' }) {
  const [range, setRange] = useRange();
  const [search, setSearch] = useState('');
  const [dueOnly, setDueOnly] = useState(false);
  const { data, loading, error, reload } = useReportData('/api/sales/invoices/customer-balances/',
    { date_from: range.from, date_to: range.to }, { pick: (d) => (Array.isArray(d?.results) ? d.results : []), initial: [] });

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return data.filter((r) => (!dueOnly || num(r.outstanding) > 0)
      && (!q || [r.name, r.code, r.phone].join(' ').toLowerCase().includes(q)));
  }, [data, search, dueOnly]);
  const t = useMemo(() => ({
    bills: rows.reduce((s, r) => s + (r.bills || 0), 0), billed: sumBy(rows, 'billed'), discount: sumBy(rows, 'discount'),
    paid: sumBy(rows, 'paid'), invoiceDue: sumBy(rows, 'invoice_due'), orderBalance: sumBy(rows, 'order_balance'), outstanding: sumBy(rows, 'outstanding'),
  }), [rows]);

  const exportCsv = () => downloadCsv(`Customer_Sales_Balances_${fileRange(range)}.csv`,
    ['Customer', 'Patient Code', 'Phone', 'Bills', 'Invoices', 'Orders', 'Billed', 'Discount', 'Paid', 'Invoice Due', 'Order Balance', 'Total Outstanding', 'Last Bill'],
    [...rows.map((r) => [r.name, r.code, r.phone, r.bills, r.invoices, r.orders, r.billed, r.discount, r.paid, r.invoice_due, r.order_balance, r.outstanding, r.last_bill_date]),
      ['Gross Total', '', '', t.bills, '', '', t.billed, t.discount, t.paid, t.invoiceDue, t.orderBalance, t.outstanding, '']]);

  return (
    <Shell title={title} subtitle="Billed and paid in the chosen dates; the balance is everything the customer owes today, from any date." loading={loading} error={error}>
      <DateRangeBar from={range.from} to={range.to} onChange={setRange} onReload={reload} onCsv={exportCsv} csvDisabled={!rows.length}>
        <TextField size="small" placeholder="Name, code or phone" value={search} onChange={(e) => setSearch(e.target.value)} sx={{ width: 220 }}
          InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }} />
        <FormControlLabel control={<Switch size="small" checked={dueOnly} onChange={(e) => setDueOnly(e.target.checked)} />} label="Only with balance" />
      </DateRangeBar>
      <SummaryStrip items={[
        { label: 'Customers', value: String(rows.length), color: '#475569' },
        { label: 'Billed', value: money(t.billed), hint: `${t.bills} bill(s) in range`, color: '#2563eb' },
        { label: 'Paid', value: money(t.paid), color: '#059669' },
        { label: 'Total Outstanding', value: money(t.outstanding), hint: `Invoices ${money(t.invoiceDue)} · Orders ${money(t.orderBalance)}`, color: '#dc2626' },
      ]} />
      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2.5 }}>
        <Table size="small">
          <TableHead sx={headSx}>
            <TableRow>
              <TableCell>Customer</TableCell>
              <TableCell>Bills</TableCell>
              <TableCell align="right">Billed</TableCell>
              <TableCell align="right">Discount</TableCell>
              <TableCell align="right">Paid</TableCell>
              <TableCell align="right">Invoice Due</TableCell>
              <TableCell align="right">Order Balance</TableCell>
              <TableCell align="right">Total Outstanding</TableCell>
              <TableCell>Last Bill</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {!loading && !rows.length && <Empty span={9} text={data.length ? 'No customers match.' : 'No customer sales in this period.'} />}
            {rows.map((r) => (
              <TableRow key={r.customer_id || r.name} hover>
                <TableCell>
                  <Typography variant="body2" fontWeight={800}>{r.name}</Typography>
                  <Typography variant="caption" color="text.secondary">{[r.code, r.phone].filter(Boolean).join(' · ')}</Typography>
                </TableCell>
                <TableCell>{r.bills ? `${r.bills} (${r.invoices} inv · ${r.orders} ord)` : '—'}</TableCell>
                <TableCell align="right">{money(r.billed)}</TableCell>
                <TableCell align="right">{money(r.discount)}</TableCell>
                <TableCell align="right" sx={{ color: 'success.main', fontWeight: 700 }}>{money(r.paid)}</TableCell>
                <TableCell align="right">{money(r.invoice_due)}</TableCell>
                <TableCell align="right">{money(r.order_balance)}</TableCell>
                <TableCell align="right" sx={{ fontWeight: 850, color: num(r.outstanding) > 0 ? 'error.main' : 'text.secondary' }}>{money(r.outstanding)}</TableCell>
                <TableCell>{r.last_bill_date || '—'}</TableCell>
              </TableRow>
            ))}
            {rows.length > 0 && (
              <GrossTotalRow cells={[{ value: String(t.bills), align: 'left' }, money(t.billed), money(t.discount), money(t.paid), money(t.invoiceDue),
                money(t.orderBalance), { value: money(t.outstanding), sx: { color: 'error.main' } }, '']} />
            )}
          </TableBody>
        </Table>
      </TableContainer>
    </Shell>
  );
}

// ------------------------------------------------------------------------------------------------
// Profit reports (cost from the product's cost price; only for users who may see cost)
// ------------------------------------------------------------------------------------------------

const CostHidden = () => (
  <Alert severity="info" sx={{ mb: 2 }}>
    Profit needs cost prices, which are hidden for your user. The owner can allow it in Settings → Pricing Rules → Show Cost Price.
  </Alert>
);
const CostMissing = () => (
  <Tooltip title="This product has no cost price in the Product Master, so its profit is overstated.">
    <Chip size="small" color="warning" label="No cost" sx={{ height: 18, fontSize: '0.65rem', fontWeight: 800, ml: 0.75 }} />
  </Tooltip>
);
const pct = (v) => `${num(v).toFixed(1)}%`;

export function SaleItemsProfit({ title = 'Sale Items Profit' }) {
  const [range, setRange] = useRange();
  const { data, loading, error, reload } = useSalesRows(range.from, range.to);
  const items = useMemo(() => itemProfitRows(data.rows), [data.rows]);
  const t = { qty: sumBy(items, 'qty'), revenue: sumBy(items, 'revenue'), cost: sumBy(items, 'cost'), profit: sumBy(items, 'profit') };
  const exportCsv = () => downloadCsv(`Sale_Items_Profit_${fileRange(range)}.csv`,
    ['Item', 'Code', 'Category', 'Qty', 'Bills', 'Sales Value', 'Cost', 'Profit', 'Margin %'],
    [...items.map((i) => [i.name, i.code, ITEM_CATEGORIES[i.category], i.qty, i.bills, i.revenue, i.cost, i.profit, i.margin]),
      ['Gross Total', '', '', t.qty, '', t.revenue, t.cost, t.profit, t.revenue ? ((t.profit / t.revenue) * 100).toFixed(2) : 0]]);

  return (
    <Shell title={title} subtitle="Selling value (after discount, before tax) against cost price, per item, on Tax Invoices." loading={loading} error={error}>
      <DateRangeBar from={range.from} to={range.to} onChange={setRange} onReload={reload} onCsv={exportCsv} csvDisabled={!items.length} />
      {!loading && !data.canViewCost && <CostHidden />}
      <SummaryStrip items={[
        { label: 'Sales Value', value: money(t.revenue), color: '#2563eb' },
        { label: 'Cost', value: money(t.cost), color: '#b45309' },
        { label: 'Profit', value: money(t.profit), hint: t.revenue ? `Margin ${pct((t.profit / t.revenue) * 100)}` : '', color: '#059669' },
      ]} />
      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2.5 }}>
        <Table size="small">
          <TableHead sx={headSx}>
            <TableRow>
              <TableCell>Item</TableCell><TableCell>Category</TableCell><TableCell align="right">Qty</TableCell><TableCell align="right">Bills</TableCell>
              <TableCell align="right">Sales Value</TableCell><TableCell align="right">Cost</TableCell><TableCell align="right">Profit</TableCell><TableCell align="right">Margin</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {!loading && !items.length && <Empty span={8} text={data.canViewCost ? 'No items sold on Tax Invoices in this period.' : 'Cost prices are hidden for your user.'} />}
            {items.map((i) => (
              <TableRow key={i.key} hover>
                <TableCell><Typography variant="body2" fontWeight={800} component="span">{i.name}</Typography>{i.costMissing && <CostMissing />}
                  {i.code && <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>{i.code}</Typography>}</TableCell>
                <TableCell>{ITEM_CATEGORIES[i.category]}</TableCell>
                <TableCell align="right">{i.qty}</TableCell>
                <TableCell align="right">{i.bills}</TableCell>
                <TableCell align="right">{money(i.revenue)}</TableCell>
                <TableCell align="right">{money(i.cost)}</TableCell>
                <TableCell align="right" sx={{ fontWeight: 800, color: i.profit < 0 ? 'error.main' : 'success.main' }}>{money(i.profit)}</TableCell>
                <TableCell align="right">{pct(i.margin)}</TableCell>
              </TableRow>
            ))}
            {items.length > 0 && (
              <GrossTotalRow labelSpan={2} cells={[String(t.qty), '', money(t.revenue), money(t.cost), { value: money(t.profit), sx: { color: 'success.main' } },
                t.revenue ? pct((t.profit / t.revenue) * 100) : '—']} />
            )}
          </TableBody>
        </Table>
      </TableContainer>
    </Shell>
  );
}

export function BillWiseProfit({ title = 'Bill wise Sales Profit' }) {
  const [range, setRange] = useRange();
  const { data, loading, error, reload } = useSalesRows(range.from, range.to);
  const bills = useMemo(() => billProfitRows(data.rows), [data.rows]);
  const t = { discount: sumBy(bills, 'discount'), net: sumBy(bills, 'net'), revenue: sumBy(bills, 'revenue'), cost: sumBy(bills, 'cost'), profit: sumBy(bills, 'profit') };
  const exportCsv = () => downloadCsv(`Bill_Wise_Profit_${fileRange(range)}.csv`,
    ['Invoice', 'Date', 'Customer', 'Discount', 'Bill Amount', 'Sales Value', 'Cost', 'Profit', 'Margin %'],
    [...bills.map((b) => [b.number, b.date, b.customer, b.discount, b.net, b.revenue, b.cost, b.profit, b.margin]),
      ['Gross Total', '', '', t.discount, t.net, t.revenue, t.cost, t.profit, '']]);

  return (
    <Shell title={title} subtitle="Profit on each Tax Invoice: selling value (after discount, before tax) minus the cost of what was sold." loading={loading} error={error}>
      <DateRangeBar from={range.from} to={range.to} onChange={setRange} onReload={reload} onCsv={exportCsv} csvDisabled={!bills.length} />
      {!loading && !data.canViewCost && <CostHidden />}
      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2.5 }}>
        <Table size="small">
          <TableHead sx={headSx}>
            <TableRow>
              <TableCell>Invoice</TableCell><TableCell>Date</TableCell><TableCell>Customer</TableCell><TableCell align="right">Discount</TableCell>
              <TableCell align="right">Bill Amount</TableCell><TableCell align="right">Sales Value</TableCell><TableCell align="right">Cost</TableCell>
              <TableCell align="right">Profit</TableCell><TableCell align="right">Margin</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {!loading && !bills.length && <Empty span={9} text={data.canViewCost ? 'No Tax Invoices in this period.' : 'Cost prices are hidden for your user.'} />}
            {bills.map((b) => (
              <TableRow key={b.id} hover>
                <TableCell sx={{ fontWeight: 800, color: 'primary.main' }}>{b.number}{b.costMissing && <CostMissing />}</TableCell>
                <TableCell>{b.date}</TableCell>
                <TableCell>{b.customer || 'Walk-in Customer'}</TableCell>
                <TableCell align="right">{money(b.discount)}</TableCell>
                <TableCell align="right">{money(b.net)}</TableCell>
                <TableCell align="right">{money(b.revenue)}</TableCell>
                <TableCell align="right">{money(b.cost)}</TableCell>
                <TableCell align="right" sx={{ fontWeight: 800, color: b.profit < 0 ? 'error.main' : 'success.main' }}>{money(b.profit)}</TableCell>
                <TableCell align="right">{pct(b.margin)}</TableCell>
              </TableRow>
            ))}
            {bills.length > 0 && (
              <GrossTotalRow labelSpan={3} cells={[money(t.discount), money(t.net), money(t.revenue), money(t.cost),
                { value: money(t.profit), sx: { color: 'success.main' } }, t.revenue ? pct((t.profit / t.revenue) * 100) : '—']} />
            )}
          </TableBody>
        </Table>
      </TableContainer>
    </Shell>
  );
}

// ------------------------------------------------------------------------------------------------
// Sales Pending (bills with a balance still to collect)
// ------------------------------------------------------------------------------------------------

const daysSince = (iso) => {
  const d = iso ? new Date(`${iso}T00:00:00`) : null;
  if (!d || Number.isNaN(d.getTime())) return '';
  return Math.max(0, Math.round((new Date(`${todayYmd()}T00:00:00`) - d) / 86400000));
};

export function SalesPendingReport({ title = 'Sales Pending Report' }) {
  const [range, setRange] = useRange();
  const { data, loading, error, reload } = useSalesRows(range.from, range.to);
  const rows = useMemo(() => saleRows(data.rows).filter((r) => num(r.totals.balance) > 0), [data.rows]);
  const t = summarize(rows);
  const exportCsv = () => downloadCsv(`Sales_Pending_${fileRange(range)}.csv`,
    ['Document Type', 'Document No', 'Date', 'Customer', 'Phone', 'Bill Amount', 'Paid', 'Balance', 'Days Pending'],
    [...rows.map((r) => [docLabel(r.document_type), r.invoice_number, r.invoice_date, r.customer?.name, r.customer?.phone, num(r.totals.net), num(r.totals.paid), num(r.totals.balance), daysSince(r.invoice_date)]),
      ['Gross Total', '', '', '', '', t.net, t.paid, t.balance, '']]);

  return (
    <Shell title={title} subtitle="Invoices and orders from the chosen dates that still have a balance to collect." loading={loading} error={error}>
      <DateRangeBar from={range.from} to={range.to} onChange={setRange} onReload={reload} onCsv={exportCsv} csvDisabled={!rows.length} />
      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2.5 }}>
        <Table size="small">
          <TableHead sx={headSx}>
            <TableRow>
              <TableCell>Document</TableCell><TableCell>Date</TableCell><TableCell>Customer</TableCell>
              <TableCell align="right">Bill Amount</TableCell><TableCell align="right">Paid</TableCell><TableCell align="right">Balance</TableCell><TableCell align="right">Days</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {!loading && !rows.length && <Empty span={7} text="Nothing pending — every bill in this period is fully paid." />}
            {rows.map((r) => (
              <TableRow key={r.id} hover>
                <TableCell><DocCell row={r} /></TableCell>
                <TableCell>{r.invoice_date}</TableCell>
                <TableCell><Typography variant="body2" fontWeight={700}>{r.customer?.name || 'Walk-in Customer'}</Typography>
                  <Typography variant="caption" color="text.secondary">{r.customer?.phone}</Typography></TableCell>
                <TableCell align="right">{money(r.totals.net)}</TableCell>
                <TableCell align="right" sx={{ color: 'success.main' }}>{money(r.totals.paid)}</TableCell>
                <TableCell align="right" sx={{ fontWeight: 850, color: 'error.main' }}>{money(r.totals.balance)}</TableCell>
                <TableCell align="right">{daysSince(r.invoice_date)}</TableCell>
              </TableRow>
            ))}
            {rows.length > 0 && <GrossTotalRow labelSpan={3} cells={[money(t.net), money(t.paid), { value: money(t.balance), sx: { color: 'error.main' } }, '']} />}
          </TableBody>
        </Table>
      </TableContainer>
    </Shell>
  );
}

// ------------------------------------------------------------------------------------------------
// Item category revenue (Frames / Lenses / Eye tests / Services)
// ------------------------------------------------------------------------------------------------

export function CategoryRevenueReport({ title = 'Product Category Revenue' }) {
  const [range, setRange] = useRange();
  const { data, loading, error, reload } = useSalesRows(range.from, range.to);
  const cats = useMemo(() => categoryRevenue(data.rows).filter((c) => c.bills > 0 || c.amount > 0), [data.rows]);
  const t = { qty: sumBy(cats, 'qty'), amount: sumBy(cats, 'amount') };
  const exportCsv = () => downloadCsv(`Category_Revenue_${fileRange(range)}.csv`, ['Category', 'Bills', 'Qty', 'Sales'],
    [...cats.map((c) => [c.label, c.bills, c.qty, c.amount]), ['Gross Total', '', t.qty, t.amount]]);
  return (
    <Shell title={title} subtitle="Line totals of Tax Invoices and Orders by item type." loading={loading} error={error}>
      <DateRangeBar from={range.from} to={range.to} onChange={setRange} onReload={reload} onCsv={exportCsv} csvDisabled={!cats.length} />
      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2.5 }}>
        <Table size="small">
          <TableHead sx={headSx}>
            <TableRow><TableCell>Category</TableCell><TableCell align="right">Bills</TableCell><TableCell align="right">Qty</TableCell><TableCell align="right">Sales</TableCell><TableCell align="right">Share</TableCell></TableRow>
          </TableHead>
          <TableBody>
            {!loading && !cats.length && <Empty span={5} text="No items sold in this period." />}
            {cats.map((c) => (
              <TableRow key={c.category} hover>
                <TableCell sx={{ fontWeight: 800 }}>{c.label}</TableCell>
                <TableCell align="right">{c.bills}</TableCell>
                <TableCell align="right">{c.qty}</TableCell>
                <TableCell align="right" sx={{ fontWeight: 800 }}>{money(c.amount)}</TableCell>
                <TableCell align="right">{t.amount ? pct((c.amount / t.amount) * 100) : '—'}</TableCell>
              </TableRow>
            ))}
            {cats.length > 0 && <GrossTotalRow cells={['', String(t.qty), money(t.amount), '100%']} />}
          </TableBody>
        </Table>
      </TableContainer>
    </Shell>
  );
}

// ------------------------------------------------------------------------------------------------
// Tax (GST / VAT) Sales Report — the only sales report that shows tax
// ------------------------------------------------------------------------------------------------

export function TaxSalesReport() {
  const label = getTaxLabel();
  const [range, setRange] = useRange();
  const { data, loading, error, reload } = useSalesRows(range.from, range.to);
  const bills = useMemo(() => saleRows(data.rows).filter((r) => String(r.document_type).toUpperCase() === 'INVOICE'), [data.rows]);
  const slabs = useMemo(() => {
    const map = new Map();
    bills.forEach((r) => (r.lines || []).forEach((l) => {
      const rate = num(l.tax_rate);
      const s = map.get(rate) || { rate, taxable: 0, tax: 0, lines: 0 };
      s.tax += num(l.tax);
      s.taxable += num(l.total) - num(l.tax);
      s.lines += 1;
      map.set(rate, s);
    }));
    return [...map.values()].sort((a, b) => a.rate - b.rate);
  }, [bills]);
  const t = { taxable: bills.reduce((s, r) => s + num(r.totals.net) - num(r.totals.tax), 0), tax: bills.reduce((s, r) => s + num(r.totals.tax), 0), net: bills.reduce((s, r) => s + num(r.totals.net), 0) };
  const exportCsv = () => downloadCsv(`${label}_Sales_${fileRange(range)}.csv`, ['Invoice', 'Date', 'Customer', 'Taxable Value', label, 'Invoice Total'],
    [...bills.map((r) => [r.invoice_number, r.invoice_date, r.customer?.name, (num(r.totals.net) - num(r.totals.tax)).toFixed(2), num(r.totals.tax), num(r.totals.net)]),
      ['Gross Total', '', '', t.taxable.toFixed(2), t.tax.toFixed(2), t.net.toFixed(2)]]);

  return (
    <Shell title={`${label} Sales Report`} subtitle={`Taxable value and ${label} on every Tax Invoice — the one sales report that shows tax.`} loading={loading} error={error}>
      <DateRangeBar from={range.from} to={range.to} onChange={setRange} onReload={reload} onCsv={exportCsv} csvDisabled={!bills.length} />
      {!isTaxEnabled() && <Alert severity="info" sx={{ mb: 2 }}>Tax is switched off for this business (Settings → Business & Localization), so new bills carry no {label}.</Alert>}
      {isTaxEnabled() && !anyTax(bills) && bills.length > 0 && <Alert severity="info" sx={{ mb: 2 }}>No {label} was charged on the invoices in this period.</Alert>}
      {slabs.length > 0 && (
        <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2.5, mb: 2 }}>
          <Table size="small">
            <TableHead sx={headSx}><TableRow><TableCell>{label} Rate</TableCell><TableCell align="right">Lines</TableCell><TableCell align="right">Taxable Value</TableCell><TableCell align="right">{label}</TableCell></TableRow></TableHead>
            <TableBody>
              {slabs.map((s) => (
                <TableRow key={s.rate}><TableCell sx={{ fontWeight: 800 }}>{s.rate}%</TableCell><TableCell align="right">{s.lines}</TableCell>
                  <TableCell align="right">{money(s.taxable)}</TableCell><TableCell align="right">{money(s.tax)}</TableCell></TableRow>
              ))}
              <GrossTotalRow cells={[String(sumBy(slabs, 'lines')), money(sumBy(slabs, 'taxable')), money(sumBy(slabs, 'tax'))]} />
            </TableBody>
          </Table>
        </TableContainer>
      )}
      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2.5 }}>
        <Table size="small">
          <TableHead sx={headSx}>
            <TableRow><TableCell>Invoice</TableCell><TableCell>Date</TableCell><TableCell>Customer</TableCell>
              <TableCell align="right">Taxable Value</TableCell><TableCell align="right">{label}</TableCell><TableCell align="right">Invoice Total</TableCell></TableRow>
          </TableHead>
          <TableBody>
            {!loading && !bills.length && <Empty span={6} text="No Tax Invoices in this period." />}
            {bills.map((r) => (
              <TableRow key={r.id} hover>
                <TableCell sx={{ fontWeight: 800, color: 'primary.main' }}>{r.invoice_number}</TableCell>
                <TableCell>{r.invoice_date}</TableCell>
                <TableCell>{r.customer?.name || 'Walk-in Customer'}</TableCell>
                <TableCell align="right">{money(num(r.totals.net) - num(r.totals.tax))}</TableCell>
                <TableCell align="right">{money(r.totals.tax)}</TableCell>
                <TableCell align="right" sx={{ fontWeight: 800 }}>{money(r.totals.net)}</TableCell>
              </TableRow>
            ))}
            {bills.length > 0 && <GrossTotalRow labelSpan={3} cells={[money(t.taxable), money(t.tax), money(t.net)]} />}
          </TableBody>
        </Table>
      </TableContainer>
    </Shell>
  );
}
