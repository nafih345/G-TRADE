import React, { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Box, Card, CardContent, Typography, Grid, Button, Table, TableBody,
  TableCell, TableContainer, TableHead, TableRow, TableFooter, Paper, Dialog,
  DialogTitle, DialogContent, DialogActions, TextField, MenuItem,
  Stack, Chip, Divider, Avatar, InputAdornment, IconButton, Tooltip, CircularProgress, Alert
} from '@mui/material';
import {
  Assessment as ReportsIcon,
  Search as SearchIcon,
  PictureAsPdf as PdfIcon,
  TableChart as ExcelIcon,
  Print as PrintIcon,
  CalendarMonth as CalendarIcon,
  Payment as PaymentIcon,
  People as CustomerIcon,
  Inventory2 as ProductIcon,
  RequestQuote as GstIcon,
  ReceiptLong as InvoiceIcon,
  ShoppingCartCheckout as OrderIcon,
  AccountBalanceWallet as OutstandingIcon,
  TrendingUp as TrendingUpIcon,
  Edit as EditIcon,
  Visibility as ViewIcon,
  ExpandMore as ExpandMoreIcon,
  ChevronRight as ChevronRightIcon
} from '@mui/icons-material';
import { ensureEditAccess } from '../utils/editPermissions';
import { notify } from '../utils/notify';
import DeleteActionButton from '../components/common/DeleteActionButton';
import axios from 'axios';
import {
  LS_KEYS, WHOLESALE_API, readLS, writeLS, fetchAllPages, mapDealerFromApi, syncWholesaleInvoices,
} from './wholesale/wholesaleConstants';
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip as RechartsTooltip, ResponsiveContainer
} from 'recharts';
import { businessToday, formatCurrency, getTaxLabel, getTaxRegLabel, isGstSplit } from '../utils/localeFormat.js';
import { DateRangeBar } from '../components/reports/reportUi';
import WholesaleOrderReport from './wholesale/WholesaleOrderReport';
import { describeApiError } from '../utils/apiWriteGuard';

// ---- Report sections available in this hub ----
const REPORT_TABS = [
  { id: 'sales-register', name: 'Sales Register', icon: <InvoiceIcon /> },
  { id: 'orders', name: 'Order Report', icon: <OrderIcon /> },
  { id: 'customer-summary', name: 'Customer Summary', icon: <CustomerIcon /> },
  { id: 'product-movement', name: 'Product Movement', icon: <ProductIcon /> },
  { id: 'gst-summary', get name() { return `${getTaxLabel()} Summary`; }, icon: <GstIcon /> },
  { id: 'outstanding', name: 'Outstanding / Receivables', icon: <OutstandingIcon /> }
];


const inr = (n) => `${formatCurrency(parseFloat(n) || 0)}`;
const inr0 = (n) => `${formatCurrency(Math.round(parseFloat(n) || 0))}`;

// Normalise a stored wholesale invoice into a flat shape the reports use.
function normaliseInvoice(raw) {
  const s = raw.summary || {};
  const items = Array.isArray(raw.items) ? raw.items : [];
  const subtotal = s.subtotal ?? items.reduce((a, it) => a + (parseFloat(it.rate) || 0) * (parseFloat(it.qty) || 0), 0);
  const discount = s.totalDiscount ?? 0;
  const gst = s.totalGst ?? 0;
  const grandTotal = s.grandTotal ?? (subtotal - discount + gst);
  const paid = raw.amountReceived ?? (raw.payMode === 'Credit Sale' ? 0 : grandTotal);
  const due = raw.dueAmount ?? Math.max(0, grandTotal - paid);
  return {
    invoiceNo: raw.invoiceNo || raw.id || '—',
    date: raw.date || businessToday(),
    customerName: raw.customer?.name || 'Walk-in Wholesale',
    customerCode: raw.customer?.code || '',
    customerGstin: raw.customer?.gstin || '',
    salesExec: raw.customer?.salesExec || '—',
    payMode: raw.payMode || 'Cash',
    refNo: raw.refNo || '',
    linkedOrder: raw.linkedOrder?.orderNumber || raw.details?.linkedOrder?.orderNumber || '',
    items,
    totalQty: s.totalQty ?? items.reduce((a, it) => a + (parseFloat(it.qty) || 0), 0),
    lineCount: items.length,
    subtotal,
    discount,
    taxable: subtotal - discount,
    gst,
    grandTotal,
    paid,
    due,
    status: due > 0 ? (paid > 0 ? 'Partial' : 'Unpaid') : 'Paid',
    raw
  };
}

export default function WholesaleReports() {
  const navigate = useNavigate();
  const [invoicesRaw, setInvoicesRaw] = useState([]);
  const [expandedCustomer, setExpandedCustomer] = useState('');
  const [openingEdit, setOpeningEdit] = useState('');

  // "Edit Bill": checks the wholesale edit permission (admin approval + reason when Direct Edit
  // is off), then opens the invoice in the Wholesale POS, which saves the correction in place.
  const editBill = async (inv) => {
    const raw = inv.raw || inv;
    if (!raw.backendId) {
      notify(`${inv.invoiceNo} is only saved on this device so far. It can be edited once it has synced to the server.`, 'warning');
      return;
    }
    setOpeningEdit(inv.invoiceNo);
    try {
      const allowed = await ensureEditAccess({ module: 'wholesale', recordId: raw.backendId, recordRef: inv.invoiceNo });
      if (allowed) navigate(`/wholesale/pos?edit=${encodeURIComponent(inv.invoiceNo)}&checked=1`);
    } finally {
      setOpeningEdit('');
    }
  };

  const editButton = (inv) => (
    <Tooltip title={`Edit bill ${inv.invoiceNo}`}>
      <span>
        <IconButton size="small" aria-label={`Edit bill ${inv.invoiceNo}`} disabled={Boolean(openingEdit)} onClick={(e) => { e.stopPropagation(); editBill(inv); }}>
          {openingEdit === inv.invoiceNo ? <CircularProgress size={14} /> : <EditIcon sx={{ fontSize: 17 }} />}
        </IconButton>
      </span>
    </Tooltip>
  );
  // Delete / Void through the central Delete Management dialog. The server decides: an
  // unbilled invoice is deleted, a billed one is voided (stock restored, journal reversed).
  // Either way it leaves this register, and the local cache is purged so it cannot reappear.
  const dropInvoice = (inv) => {
    const raw = inv.raw || inv;
    const keep = (r) => !((raw.backendId && r.backendId === raw.backendId) || (r.invoiceNo && r.invoiceNo === inv.invoiceNo));
    setInvoicesRaw(prev => prev.filter(keep));
    writeLS(LS_KEYS.invoices, readLS(LS_KEYS.invoices, []).filter(keep));
    if (detailInvoice && detailInvoice.invoiceNo === inv.invoiceNo) setDetailInvoice(null);
    window.dispatchEvent(new Event('optical_stock_updated'));
  };
  const deleteButton = (inv) => (
    <span onClick={(e) => e.stopPropagation()}>
      <DeleteActionButton
        docType="wholesale.invoice"
        id={(inv.raw || inv).backendId}
        label="Wholesale Invoice"
        number={inv.invoiceNo}
        party={inv.customerName}
        onDone={() => dropInvoice(inv)}
        onLocalDelete={() => dropInvoice(inv)}
      />
    </span>
  );
  const [customers, setCustomers] = useState([]);

  const [activeTab, setActiveTab] = useState('sales-register');
  const [range, setRange] = useState(() => { const to = businessToday(); return { from: `${to.slice(0, 8)}01`, to }; });
  const rangeLabel = range.from === range.to ? range.from : `${range.from} → ${range.to}`;
  const [payModeFilter, setPayModeFilter] = useState('All');
  const [customerFilter, setCustomerFilter] = useState('All');
  const [search, setSearch] = useState('');
  const [detailInvoice, setDetailInvoice] = useState(null);
  const [syncError, setSyncError] = useState('');
  const [syncRun, setSyncRun] = useState(0);
  const onOrders = activeTab === 'orders'; // reads the orders from the server; the rest is bills

  // ---- Load data written by the Wholesale POS terminal ----
  // The database is the source of truth (WholesaleInvoice.details + Dealer); the local cache
  // renders instantly and covers offline use until the sync answers.
  useEffect(() => {
    let cancelled = false;
    setInvoicesRaw(readLS(LS_KEYS.invoices, []));
    setCustomers(readLS(LS_KEYS.customers, []));
    (async () => {
      let dealers = readLS(LS_KEYS.customers, []);
      try {
        const rows = await fetchAllPages(axios, `${WHOLESALE_API}/dealers/`);
        if (rows.length) dealers = rows.map(mapDealerFromApi);
      } catch (e) {}
      let failed = '';
      const invoices = await syncWholesaleInvoices(axios, dealers, { onError: (e) => { failed = describeApiError(e, 'Could not load the invoices.'); } });
      if (cancelled) return;
      setSyncError(failed);
      setCustomers(dealers);
      setInvoicesRaw(invoices);
    })();
    return () => { cancelled = true; };
  }, [syncRun]);

  // Drafts were never billed and cancelled invoices were reversed — neither is revenue.
  const allInvoices = useMemo(() => invoicesRaw
    .filter(inv => inv.orderStatus !== 'Draft' && inv.status !== 'Draft' && inv.status !== 'Cancelled' && inv.orderStatus !== 'Cancelled')
    .map(normaliseInvoice), [invoicesRaw]);

  const payModes = useMemo(
    () => ['All', ...Array.from(new Set(allInvoices.map(i => i.payMode))).filter(Boolean)],
    [allInvoices]
  );
  const customerNames = useMemo(
    () => ['All', ...Array.from(new Set(allInvoices.map(i => i.customerName))).filter(Boolean)],
    [allInvoices]
  );

  // ---- Apply global filters ----
  const invoices = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allInvoices.filter(inv => {
      const day = String(inv.date || '').slice(0, 10);
      if (range.from && day < range.from) return false;
      if (range.to && day > range.to) return false;
      if (payModeFilter !== 'All' && inv.payMode !== payModeFilter) return false;
      if (customerFilter !== 'All' && inv.customerName !== customerFilter) return false;
      if (q) {
        const hay = `${inv.invoiceNo} ${inv.customerName} ${inv.customerCode} ${inv.customerGstin} ${inv.payMode}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allInvoices, range, payModeFilter, customerFilter, search]);

  // ---- KPI roll-up ----
  const kpi = useMemo(() => {
    const revenue = invoices.reduce((a, i) => a + i.grandTotal, 0);
    const taxable = invoices.reduce((a, i) => a + i.taxable, 0);
    const gst = invoices.reduce((a, i) => a + i.gst, 0);
    const discount = invoices.reduce((a, i) => a + i.discount, 0);
    const units = invoices.reduce((a, i) => a + i.totalQty, 0);
    const due = invoices.reduce((a, i) => a + i.due, 0);
    const paid = invoices.reduce((a, i) => a + i.paid, 0);
    const byMode = {};
    invoices.forEach(i => { if (i.paid > 0) byMode[i.payMode] = (byMode[i.payMode] || 0) + i.paid; });
    return {
      revenue, taxable, gst, discount, units, due, paid, byMode,
      count: invoices.length,
      avgTicket: invoices.length ? revenue / invoices.length : 0
    };
  }, [invoices]);

  // ---- Revenue trend (by day) ----
  const trend = useMemo(() => {
    const map = new Map();
    invoices.forEach(i => {
      map.set(i.date, (map.get(i.date) || 0) + i.grandTotal);
    });
    return Array.from(map.entries())
      .sort((a, b) => new Date(a[0]) - new Date(b[0]))
      .map(([date, value]) => ({ date: date.slice(5), value: Math.round(value) }));
  }, [invoices]);

  // ---- Customer-wise summary ----
  const customerSummary = useMemo(() => {
    const map = new Map();
    invoices.forEach(i => {
      const cur = map.get(i.customerName) || {
        customerName: i.customerName, customerCode: i.customerCode, salesExec: i.salesExec,
        invoices: 0, qty: 0, taxable: 0, gst: 0, total: 0, due: 0, discount: 0, paid: 0
      };
      cur.invoices += 1;
      cur.qty += i.totalQty;
      cur.discount += i.discount;
      cur.paid += i.paid;
      cur.taxable += i.taxable;
      cur.gst += i.gst;
      cur.total += i.grandTotal;
      cur.due += i.due;
      map.set(i.customerName, cur);
    });
    return Array.from(map.values()).sort((a, b) => b.total - a.total);
  }, [invoices]);

  // ---- Product-wise movement ----
  const productMovement = useMemo(() => {
    const map = new Map();
    invoices.forEach(inv => {
      inv.items.forEach(it => {
        const key = it.code || it.barcode || it.name;
        const cur = map.get(key) || {
          code: it.code || it.barcode || '—', name: it.name || '—', brand: it.brand || '—',
          category: it.category || '—', qty: 0, gross: 0, gst: 0, total: 0
        };
        const base = (parseFloat(it.rate) || 0) * (parseFloat(it.qty) || 0);
        const disc = base * ((parseFloat(it.discount) || 0) / 100);
        const gross = base - disc;
        const gst = gross * ((parseFloat(it.gst) || 0) / 100);
        cur.qty += parseFloat(it.qty) || 0;
        cur.gross += gross;
        cur.gst += gst;
        cur.total += gross + gst;
        map.set(key, cur);
      });
    });
    return Array.from(map.values()).sort((a, b) => b.total - a.total);
  }, [invoices]);

  // ---- GST rate-wise summary ----
  const gstSummary = useMemo(() => {
    const map = new Map();
    invoices.forEach(inv => {
      inv.items.forEach(it => {
        const rate = parseFloat(it.gst) || 0;
        const base = (parseFloat(it.rate) || 0) * (parseFloat(it.qty) || 0);
        const disc = base * ((parseFloat(it.discount) || 0) / 100);
        const taxable = base - disc;
        const tax = taxable * (rate / 100);
        const cur = map.get(rate) || { rate, taxable: 0, cgst: 0, sgst: 0, total: 0 };
        cur.taxable += taxable;
        cur.cgst += tax / 2;
        cur.sgst += tax / 2;
        cur.total += tax;
        map.set(rate, cur);
      });
    });
    return Array.from(map.values()).sort((a, b) => a.rate - b.rate);
  }, [invoices]);

  // ---- Outstanding / receivables ----
  const outstanding = useMemo(() => {
    // Prefer live customer-ledger balances; fall back to invoice dues in range.
    const fromLedger = customers
      .filter(c => parseFloat(c.outstanding || 0) > 0)
      .map(c => ({
        customerName: c.name, customerCode: c.code, salesExec: c.salesExec || '—',
        creditLimit: parseFloat(c.creditLimit || 0), creditDays: c.creditDays || 30,
        outstanding: parseFloat(c.outstanding || 0),
        lastPurchase: c.lastPurchaseDate || '—'
      }))
      .sort((a, b) => b.outstanding - a.outstanding);
    if (fromLedger.length) return fromLedger;
    return customerSummary
      .filter(c => c.due > 0)
      .map(c => ({
        customerName: c.customerName, customerCode: c.customerCode, salesExec: c.salesExec,
        creditLimit: 0, creditDays: 30, outstanding: c.due, lastPurchase: '—'
      }));
  }, [customers, customerSummary]);

  // ---- CSV export for the active report ----
  const exportCsv = () => {
    let headers = [];
    let rows = [];
    if (activeTab === 'sales-register') {
      headers = ['Document', 'Invoice No', 'Linked Order', 'Date', 'Customer', 'Code', 'Items', 'Qty', 'Discount', 'Bill Amount', 'Paid', 'Due', 'Pay Mode', 'Status'];
      rows = invoices.map(i => ['Invoice', i.invoiceNo, i.linkedOrder, i.date, i.customerName, i.customerCode, i.lineCount, i.totalQty, i.discount.toFixed(2), i.grandTotal.toFixed(2), i.paid.toFixed(2), i.due.toFixed(2), i.payMode, i.status]);
      rows.push(['Gross Total', `${invoices.length} bills`, '', '', '', '', '', kpi.units, kpi.discount.toFixed(2), kpi.revenue.toFixed(2), kpi.paid.toFixed(2), kpi.due.toFixed(2), '', '']);
    } else if (activeTab === 'customer-summary') {
      headers = ['Customer', 'Code', 'Sales Exec', 'Invoices', 'Qty', 'Discount', 'Total Business', 'Paid', 'Due'];
      rows = customerSummary.map(c => [c.customerName, c.customerCode, c.salesExec, c.invoices, c.qty, c.discount.toFixed(2), c.total.toFixed(2), c.paid.toFixed(2), c.due.toFixed(2)]);
      rows.push(['Gross Total', '', '', kpi.count, kpi.units, kpi.discount.toFixed(2), kpi.revenue.toFixed(2), kpi.paid.toFixed(2), kpi.due.toFixed(2)]);
    } else if (activeTab === 'product-movement') {
      headers = ['Code', 'Product', 'Brand', 'Category', 'Qty Sold', 'Sales Value'];
      rows = productMovement.map(p => [p.code, p.name, p.brand, p.category, p.qty, p.total.toFixed(2)]);
      rows.push(['Gross Total', '', '', '', productMovement.reduce((a, p) => a + p.qty, 0), productMovement.reduce((a, p) => a + p.total, 0).toFixed(2)]);
    } else if (activeTab === 'gst-summary') {
      headers = isGstSplit() ? ['GST Rate %', 'Taxable Value', 'CGST', 'SGST', 'Total Tax'] : [`${getTaxLabel()} Rate %`, 'Taxable Value', 'Total Tax'];
      rows = gstSummary.map(g => [g.rate, g.taxable.toFixed(2), g.cgst.toFixed(2), g.sgst.toFixed(2), g.total.toFixed(2)]);
    } else {
      headers = ['Customer', 'Code', 'Sales Exec', 'Credit Limit', 'Credit Days', 'Outstanding', 'Last Purchase'];
      rows = outstanding.map(o => [o.customerName, o.customerCode, o.salesExec, o.creditLimit.toFixed(2), o.creditDays, o.outstanding.toFixed(2), o.lastPurchase]);
    }
    const csv = [headers, ...rows]
      .map(r => r.map(c => `"${String(c ?? '').replace(/"/g, '""')}"`).join(','))
      .join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Wholesale_${activeTab}_${new Date().toISOString().split('T')[0]}.csv`;
    a.click();
    window.URL.revokeObjectURL(url);
  };

  const activeReport = REPORT_TABS.find(t => t.id === activeTab) || REPORT_TABS[0];

  return (
    <Box sx={{ p: 2.5, bgcolor: '#ffffff', minHeight: '100vh' }}>
      {/* HEADER */}
      <Paper
        elevation={0}
        variant="outlined"
        sx={{
          p: 2, px: 3, mb: 2.5, borderRadius: 4, bgcolor: '#ffffff', borderColor: '#cbd5e1',
          boxShadow: '0 2px 8px rgba(0,0,0,0.04)', display: 'flex', justifyContent: 'space-between',
          alignItems: 'center', flexWrap: 'wrap', gap: 2
        }}
      >
        <Stack direction="row" spacing={2} alignItems="center">
          <Avatar sx={{ bgcolor: '#4f46e5', width: 44, height: 44 }}>
            <ReportsIcon sx={{ color: '#ffffff' }} />
          </Avatar>
          <Box>
            <Typography variant="h6" fontWeight={850} color="#0f172a">
              Wholesale Reports & Analytics
            </Typography>
            <Typography variant="caption" color="text.secondary" fontWeight={600}>
              B2B Sales Register, Customer Ledger, Product Movement & Receivables ({getTaxLabel()} in its own tab)
            </Typography>
          </Box>
        </Stack>

        <Stack direction="row" spacing={1.5} sx={{ flexWrap: 'wrap', gap: 1 }}>
          <Button variant="outlined" color="error" size="small" startIcon={<PdfIcon />} onClick={() => window.print()} sx={{ fontWeight: 800, borderRadius: 3 }}>
            Export PDF
          </Button>
          <Button variant="contained" color="success" size="small" startIcon={<ExcelIcon />} onClick={exportCsv} disabled={onOrders} title={onOrders ? 'Use Export CSV in the Order Report' : ''} sx={{ fontWeight: 800, borderRadius: 3, bgcolor: '#10b981', '&:hover': { bgcolor: '#059669' } }}>
            Export Excel
          </Button>
          <Button variant="outlined" color="primary" size="small" startIcon={<PrintIcon />} onClick={() => window.print()} sx={{ fontWeight: 800, borderRadius: 3 }}>
            Print
          </Button>
        </Stack>
      </Paper>

      {/* FILTER TOOLBAR */}
      <Card variant="outlined" sx={{ p: 2, mb: 2.5, borderRadius: 4, bgcolor: '#ffffff', borderColor: '#e2e8f0' }}>
        <DateRangeBar from={range.from} to={range.to} onChange={setRange} />
        {!onOrders && <Grid container spacing={2} alignItems="center">
          <Grid item xs={12} sm={6} md={4}>
            <TextField
              fullWidth size="small" placeholder={`Search invoice no, customer, ${getTaxRegLabel()}...`}
              value={search} onChange={(e) => setSearch(e.target.value)}
              InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon sx={{ fontSize: 18 }} /></InputAdornment> }}
            />
          </Grid>
          <Grid item xs={6} sm={3} md={2.5}>
            <TextField
              fullWidth select size="small" label="Customer" value={customerFilter}
              onChange={(e) => setCustomerFilter(e.target.value)}
              InputProps={{ startAdornment: <CustomerIcon color="action" sx={{ mr: 1, fontSize: 18 }} /> }}
            >
              {customerNames.map(c => <MenuItem key={c} value={c}>{c === 'All' ? 'All Customers' : c}</MenuItem>)}
            </TextField>
          </Grid>
          <Grid item xs={6} sm={3} md={2.5}>
            <TextField
              fullWidth select size="small" label="Payment Mode" value={payModeFilter}
              onChange={(e) => setPayModeFilter(e.target.value)}
              InputProps={{ startAdornment: <PaymentIcon color="action" sx={{ mr: 1, fontSize: 18 }} /> }}
            >
              {payModes.map(p => <MenuItem key={p} value={p}>{p === 'All' ? 'All Modes' : p}</MenuItem>)}
            </TextField>
          </Grid>
        </Grid>}
      </Card>

      {syncError && !onOrders && (
        <Alert severity="error" sx={{ mb: 2 }} action={<Button color="inherit" size="small" onClick={() => setSyncRun(n => n + 1)}>Retry</Button>}>
          {syncError} Showing the bills saved on this device — some may be missing.
        </Alert>
      )}

      {/* KPI SCORECARDS */}
      {!onOrders && <Grid container spacing={2} sx={{ mb: 2.5 }}>
        {[
          { label: 'GROSS TOTAL SALES', value: inr(kpi.revenue), sub: `${kpi.count} invoice(s)`, color: '#2563eb' },
          { label: 'UNITS DISPATCHED', value: kpi.units.toLocaleString('en-IN'), sub: `Avg ticket ${inr0(kpi.avgTicket)}`, color: '#0891b2' },
          { label: 'TOTAL PAID', value: inr(kpi.paid), sub: Object.entries(kpi.byMode).map(([m, v]) => `${m} ${inr0(v)}`).join(' · ') || '—', color: '#059669' },
          { label: 'DISCOUNT GIVEN', value: inr(kpi.discount), sub: 'On wholesale rates', color: '#7c3aed' },
          { label: 'OUTSTANDING DUE', value: inr(kpi.due), sub: 'Unpaid on filtered bills', color: '#dc2626' }
        ].map((c) => (
          <Grid item xs={12} sm={6} md={2.4} key={c.label}>
            <Paper variant="outlined" sx={{ p: 2, borderRadius: 0, borderLeft: `4px solid ${c.color}`, bgcolor: '#ffffff', height: '100%' }}>
              <Typography variant="caption" color="text.secondary" fontWeight={800}>{c.label}</Typography>
              <Typography variant="h6" fontWeight={900} sx={{ color: c.color, mt: 0.5 }}>{c.value}</Typography>
              <Typography variant="caption" color="text.secondary">{c.sub}</Typography>
            </Paper>
          </Grid>
        ))}
      </Grid>}

      {/* REVENUE TREND */}
      {!onOrders && trend.length > 1 && (
        <Card variant="outlined" sx={{ p: 2, mb: 2.5, borderRadius: 4, bgcolor: '#ffffff', borderColor: '#e2e8f0' }}>
          <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1.5 }}>
            <TrendingUpIcon sx={{ color: 'primary.main', fontSize: 18 }} />
            <Typography variant="subtitle2" fontWeight={850} color="#0f172a">Revenue Trend ({rangeLabel})</Typography>
          </Stack>
          <Box sx={{ width: '100%', height: 220 }}>
            <ResponsiveContainer>
              <AreaChart data={trend} margin={{ top: 4, right: 12, left: 0, bottom: 0 }}>
                <defs>
                  <linearGradient id="wsRev" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#4f46e5" stopOpacity={0.35} />
                    <stop offset="95%" stopColor="#4f46e5" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="date" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} width={70} tickFormatter={(v) => `${formatCurrency(v / 1000, { decimals: 0 })}k`} />
                <RechartsTooltip formatter={(v) => inr0(v)} />
                <Area type="monotone" dataKey="value" stroke="#4f46e5" strokeWidth={2} fill="url(#wsRev)" />
              </AreaChart>
            </ResponsiveContainer>
          </Box>
        </Card>
      )}

      {/* REPORT SWITCHER */}
      <Card variant="outlined" sx={{ p: 1.5, mb: 2.5, borderRadius: 4, bgcolor: '#ffffff', borderColor: '#e2e8f0' }}>
        <Stack direction="row" spacing={1} sx={{ flexWrap: 'wrap', gap: 1 }}>
          {REPORT_TABS.map(t => (
            <Chip
              key={t.id}
              icon={t.icon}
              label={t.name}
              onClick={() => setActiveTab(t.id)}
              color={activeTab === t.id ? 'primary' : 'default'}
              variant={activeTab === t.id ? 'filled' : 'outlined'}
              sx={{ fontWeight: 800, fontSize: '0.8rem', py: 2, px: 0.5, borderRadius: 2.5, cursor: 'pointer' }}
            />
          ))}
        </Stack>
      </Card>

      {/* REPORT CONTENT */}
      {onOrders ? <WholesaleOrderReport range={range} /> : <Card variant="outlined" sx={{ borderRadius: 4, bgcolor: '#ffffff', borderColor: '#e2e8f0', overflow: 'hidden' }}>
        <Box sx={{ p: 2.5, bgcolor: '#0f172a', color: '#ffffff', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
          <Typography variant="subtitle1" fontWeight={850} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            {activeReport.icon} {activeReport.name}
          </Typography>
          <Typography variant="caption" sx={{ color: '#94a3b8' }}>
            {rangeLabel} • {invoices.length} invoice(s) matched
          </Typography>
        </Box>

        {invoices.length === 0 ? (
          <Box sx={{ py: 8, textAlign: 'center' }}>
            <ReportsIcon sx={{ fontSize: 52, color: 'text.disabled', mb: 1 }} />
            <Typography variant="h6" fontWeight={800} color="text.secondary">No wholesale invoices for this period</Typography>
            <Typography variant="body2" color="text.secondary">
              Complete a sale in the Wholesale POS terminal — it will appear here automatically.
            </Typography>
          </Box>
        ) : (
          <TableContainer sx={{ overflowX: 'auto' }}>
            {/* ---- SALES REGISTER ---- */}
            {activeTab === 'sales-register' && (
              <Table size="small" sx={{ minWidth: 1050 }}>
                <TableHead sx={{ '& th': { bgcolor: '#f1f5f9', fontWeight: 850, whiteSpace: 'nowrap' } }}>
                  <TableRow>
                    <TableCell>Document</TableCell>
                    <TableCell>Date</TableCell>
                    <TableCell>Customer</TableCell>
                    <TableCell align="center">Items</TableCell>
                    <TableCell align="center">Qty</TableCell>
                    <TableCell align="right">Discount</TableCell>
                    <TableCell align="right">Bill Amount</TableCell>
                    <TableCell align="right">Paid</TableCell>
                    <TableCell align="right">Due</TableCell>
                    <TableCell>Pay Mode</TableCell>
                    <TableCell align="center">Status</TableCell>
                    <TableCell align="center">Actions</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {invoices.map((i) => (
                    <TableRow key={i.invoiceNo} hover sx={{ cursor: 'pointer' }} onClick={() => setDetailInvoice(i)}>
                      <TableCell>
                        <Chip label="Invoice" size="small" color="primary" variant="outlined" sx={{ height: 20, fontWeight: 800, mr: 0.75 }} />
                        <Typography component="span" variant="body2" sx={{ fontWeight: 800, color: 'primary.main' }}>{i.invoiceNo}</Typography>
                        {i.linkedOrder && <Typography variant="caption" color="text.secondary" display="block">From order {i.linkedOrder}</Typography>}
                      </TableCell>
                      <TableCell>{i.date}</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>
                        {i.customerName}
                        {i.customerCode && <Typography variant="caption" color="text.secondary" display="block">{i.customerCode}</Typography>}
                      </TableCell>
                      <TableCell align="center">{i.lineCount}</TableCell>
                      <TableCell align="center">{i.totalQty}</TableCell>
                      <TableCell align="right" sx={{ color: '#7c3aed' }}>{i.discount ? inr(i.discount) : '—'}</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 850, color: 'primary.main' }}>{inr(i.grandTotal)}</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 700, color: '#059669' }}>{inr(i.paid)}</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 700, color: i.due > 0 ? '#dc2626' : '#059669' }}>{inr(i.due)}</TableCell>
                      <TableCell>{i.payMode}</TableCell>
                      <TableCell align="center">
                        <Chip
                          label={i.status}
                          size="small"
                          color={i.status === 'Paid' ? 'success' : i.status === 'Partial' ? 'warning' : 'error'}
                          sx={{ fontWeight: 800 }}
                        />
                      </TableCell>
                      <TableCell align="center" sx={{ whiteSpace: 'nowrap' }}>
                        <Tooltip title="Show bill"><IconButton size="small" aria-label={`Show bill ${i.invoiceNo}`} onClick={(e) => { e.stopPropagation(); setDetailInvoice(i); }}><ViewIcon sx={{ fontSize: 17 }} /></IconButton></Tooltip>
                        {editButton(i)}
                        {deleteButton(i)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
                <TableFooter>
                  <TableRow sx={{ '& td': { fontWeight: 900, color: '#0f172a', bgcolor: '#e2e8f0', borderTop: '2px solid #0f172a', fontSize: '0.9rem' } }}>
                    <TableCell colSpan={4}>Gross Total — {kpi.count} bill(s)</TableCell>
                    <TableCell align="center">{kpi.units}</TableCell>
                    <TableCell align="right" sx={{ color: '#7c3aed' }}>{inr(kpi.discount)}</TableCell>
                    <TableCell align="right" sx={{ color: 'primary.main' }}>{inr(kpi.revenue)}</TableCell>
                    <TableCell align="right" sx={{ color: '#059669' }}>{inr(kpi.paid)}</TableCell>
                    <TableCell align="right" sx={{ color: '#dc2626' }}>{inr(kpi.due)}</TableCell>
                    <TableCell colSpan={3} />
                  </TableRow>
                </TableFooter>
              </Table>
            )}

            {/* ---- CUSTOMER SUMMARY ---- */}
            {activeTab === 'customer-summary' && (
              <Table size="small" sx={{ minWidth: 900 }}>
                <TableHead sx={{ '& th': { bgcolor: '#f1f5f9', fontWeight: 850, whiteSpace: 'nowrap' } }}>
                  <TableRow>
                    <TableCell>Customer</TableCell>
                    <TableCell>Sales Exec</TableCell>
                    <TableCell align="center">Invoices</TableCell>
                    <TableCell align="center">Qty</TableCell>
                    <TableCell align="right">Discount</TableCell>
                    <TableCell align="right">Total Business</TableCell>
                    <TableCell align="right">Paid</TableCell>
                    <TableCell align="right">Outstanding</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {customerSummary.map((c) => {
                    const open = expandedCustomer === c.customerName;
                    const bills = open ? invoices.filter(i => i.customerName === c.customerName) : [];
                    return (
                    <React.Fragment key={c.customerName}>
                    <TableRow hover sx={{ cursor: 'pointer' }} onClick={() => setExpandedCustomer(open ? '' : c.customerName)} aria-expanded={open}>
                      <TableCell sx={{ fontWeight: 700 }}>
                        <Stack direction="row" spacing={0.5} alignItems="flex-start">
                          {open ? <ExpandMoreIcon sx={{ fontSize: 18, mt: 0.1 }} /> : <ChevronRightIcon sx={{ fontSize: 18, mt: 0.1 }} />}
                          <Box>
                            {c.customerName}
                            {c.customerCode && <Typography variant="caption" color="text.secondary" display="block">{c.customerCode}</Typography>}
                          </Box>
                        </Stack>
                      </TableCell>
                      <TableCell>{c.salesExec}</TableCell>
                      <TableCell align="center">{c.invoices}</TableCell>
                      <TableCell align="center">{c.qty}</TableCell>
                      <TableCell align="right" sx={{ color: '#7c3aed' }}>{c.discount ? inr(c.discount) : '—'}</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 850, color: 'primary.main' }}>{inr(c.total)}</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 700, color: '#059669' }}>{inr(c.paid)}</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 700, color: c.due > 0 ? '#dc2626' : '#059669' }}>{inr(c.due)}</TableCell>
                    </TableRow>
                    {open && (
                      <TableRow>
                        <TableCell colSpan={8} sx={{ bgcolor: '#ffffff', py: 1, pl: 5 }}>
                          <Table size="small" sx={{ border: '1px solid #e2e8f0' }}>
                            <TableHead sx={{ '& th': { bgcolor: '#f8fafc', fontWeight: 800, fontSize: '0.74rem' } }}>
                              <TableRow>
                                <TableCell>Invoice No</TableCell>
                                <TableCell>Date</TableCell>
                                <TableCell align="center">Qty</TableCell>
                                <TableCell align="right">Grand Total</TableCell>
                                <TableCell align="right">Due</TableCell>
                                <TableCell>Pay Mode</TableCell>
                                <TableCell align="center">Status</TableCell>
                                <TableCell align="center">Actions</TableCell>
                              </TableRow>
                            </TableHead>
                            <TableBody>
                              {bills.map(b => (
                                <TableRow key={b.invoiceNo} hover>
                                  <TableCell sx={{ fontWeight: 800, color: 'primary.main' }}>{b.invoiceNo}</TableCell>
                                  <TableCell>{b.date}</TableCell>
                                  <TableCell align="center">{b.totalQty}</TableCell>
                                  <TableCell align="right" sx={{ fontWeight: 800 }}>{inr(b.grandTotal)}</TableCell>
                                  <TableCell align="right" sx={{ color: b.due > 0 ? '#dc2626' : '#059669', fontWeight: 700 }}>{inr(b.due)}</TableCell>
                                  <TableCell>{b.payMode}</TableCell>
                                  <TableCell align="center"><Chip label={b.status} size="small" color={b.status === 'Paid' ? 'success' : b.status === 'Partial' ? 'warning' : 'error'} sx={{ fontWeight: 800, height: 20 }} /></TableCell>
                                  <TableCell align="center" sx={{ whiteSpace: 'nowrap' }}>
                                    <Tooltip title="Show bill"><IconButton size="small" aria-label={`Show bill ${b.invoiceNo}`} onClick={() => setDetailInvoice(b)}><ViewIcon sx={{ fontSize: 17 }} /></IconButton></Tooltip>
                                    {editButton(b)}
                                    {deleteButton(b)}
                                  </TableCell>
                                </TableRow>
                              ))}
                            </TableBody>
                          </Table>
                        </TableCell>
                      </TableRow>
                    )}
                    </React.Fragment>
                    );
                  })}
                </TableBody>
                <TableFooter>
                  <TableRow sx={{ '& td': { fontWeight: 900, color: '#0f172a', bgcolor: '#e2e8f0', borderTop: '2px solid #0f172a', fontSize: '0.9rem' } }}>
                    <TableCell colSpan={2}>Gross Total — {customerSummary.length} customer(s)</TableCell>
                    <TableCell align="center">{kpi.count}</TableCell>
                    <TableCell align="center">{kpi.units}</TableCell>
                    <TableCell align="right" sx={{ color: '#7c3aed' }}>{inr(kpi.discount)}</TableCell>
                    <TableCell align="right" sx={{ color: 'primary.main' }}>{inr(kpi.revenue)}</TableCell>
                    <TableCell align="right" sx={{ color: '#059669' }}>{inr(kpi.paid)}</TableCell>
                    <TableCell align="right" sx={{ color: '#dc2626' }}>{inr(kpi.due)}</TableCell>
                  </TableRow>
                </TableFooter>
              </Table>
            )}

            {/* ---- PRODUCT MOVEMENT ---- */}
            {activeTab === 'product-movement' && (
              <Table size="small" sx={{ minWidth: 900 }}>
                <TableHead sx={{ '& th': { bgcolor: '#f1f5f9', fontWeight: 850, whiteSpace: 'nowrap' } }}>
                  <TableRow>
                    <TableCell>Code</TableCell>
                    <TableCell>Product</TableCell>
                    <TableCell>Brand</TableCell>
                    <TableCell>Category</TableCell>
                    <TableCell align="center">Qty Sold</TableCell>
                    <TableCell align="right">Sales Value</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {productMovement.map((p) => (
                    <TableRow key={p.code + p.name} hover>
                      <TableCell sx={{ fontFamily: 'monospace', fontWeight: 700, color: 'primary.main' }}>{p.code}</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>{p.name}</TableCell>
                      <TableCell>{p.brand}</TableCell>
                      <TableCell>{p.category}</TableCell>
                      <TableCell align="center" sx={{ fontWeight: 800 }}>{p.qty}</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 850, color: 'primary.main' }}>{inr(p.total)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
                <TableFooter>
                  <TableRow sx={{ '& td': { fontWeight: 900, color: '#0f172a', bgcolor: '#e2e8f0', borderTop: '2px solid #0f172a', fontSize: '0.9rem' } }}>
                    <TableCell colSpan={4}>Gross Total — {productMovement.length} product(s)</TableCell>
                    <TableCell align="center">{productMovement.reduce((a, p) => a + p.qty, 0)}</TableCell>
                    <TableCell align="right" sx={{ color: 'primary.main' }}>{inr(productMovement.reduce((a, p) => a + p.total, 0))}</TableCell>
                  </TableRow>
                </TableFooter>
              </Table>
            )}

            {/* ---- GST SUMMARY ---- */}
            {activeTab === 'gst-summary' && (
              <Table size="small" sx={{ minWidth: 640 }}>
                <TableHead sx={{ '& th': { bgcolor: '#f1f5f9', fontWeight: 850, whiteSpace: 'nowrap' } }}>
                  <TableRow>
                    <TableCell>{getTaxLabel()} Slab</TableCell>
                    <TableCell align="right">Taxable Value</TableCell>
                    {isGstSplit() && <TableCell align="right">CGST</TableCell>}
                    {isGstSplit() && <TableCell align="right">SGST</TableCell>}
                    <TableCell align="right">Total Tax</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {gstSummary.map((g) => (
                    <TableRow key={g.rate} hover>
                      <TableCell sx={{ fontWeight: 800 }}>{g.rate}%</TableCell>
                      <TableCell align="right">{inr(g.taxable)}</TableCell>
                      {isGstSplit() && <TableCell align="right">{inr(g.cgst)}</TableCell>}
                      {isGstSplit() && <TableCell align="right">{inr(g.sgst)}</TableCell>}
                      <TableCell align="right" sx={{ fontWeight: 850, color: '#b45309' }}>{inr(g.total)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
                <TableFooter>
                  <TableRow sx={{ '& td': { fontWeight: 900, color: '#0f172a', borderTop: '2px solid #e2e8f0', fontSize: '0.85rem' } }}>
                    <TableCell>TOTAL</TableCell>
                    <TableCell align="right">{inr(gstSummary.reduce((a, g) => a + g.taxable, 0))}</TableCell>
                    {isGstSplit() && <TableCell align="right">{inr(gstSummary.reduce((a, g) => a + g.cgst, 0))}</TableCell>}
                    {isGstSplit() && <TableCell align="right">{inr(gstSummary.reduce((a, g) => a + g.sgst, 0))}</TableCell>}
                    <TableCell align="right" sx={{ color: '#b45309' }}>{inr(gstSummary.reduce((a, g) => a + g.total, 0))}</TableCell>
                  </TableRow>
                </TableFooter>
              </Table>
            )}

            {/* ---- OUTSTANDING ---- */}
            {activeTab === 'outstanding' && (
              <Table size="small" sx={{ minWidth: 900 }}>
                <TableHead sx={{ '& th': { bgcolor: '#f1f5f9', fontWeight: 850, whiteSpace: 'nowrap' } }}>
                  <TableRow>
                    <TableCell>Customer</TableCell>
                    <TableCell>Sales Exec</TableCell>
                    <TableCell align="right">Credit Limit</TableCell>
                    <TableCell align="center">Terms</TableCell>
                    <TableCell align="right">Outstanding</TableCell>
                    <TableCell align="center">Utilisation</TableCell>
                    <TableCell>Last Purchase</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {outstanding.length === 0 ? (
                    <TableRow><TableCell colSpan={7} align="center" sx={{ py: 5, color: 'text.secondary' }}>No outstanding balances 🎉</TableCell></TableRow>
                  ) : outstanding.map((o) => {
                    const util = o.creditLimit > 0 ? o.outstanding / o.creditLimit : 0;
                    const color = util >= 0.9 ? '#dc2626' : util >= 0.6 ? '#d97706' : '#059669';
                    return (
                      <TableRow key={o.customerName} hover>
                        <TableCell sx={{ fontWeight: 700 }}>
                          {o.customerName}
                          {o.customerCode && <Typography variant="caption" color="text.secondary" display="block">{o.customerCode}</Typography>}
                        </TableCell>
                        <TableCell>{o.salesExec}</TableCell>
                        <TableCell align="right">{o.creditLimit > 0 ? inr0(o.creditLimit) : '—'}</TableCell>
                        <TableCell align="center">{o.creditDays}d</TableCell>
                        <TableCell align="right" sx={{ fontWeight: 850, color: '#dc2626' }}>{inr(o.outstanding)}</TableCell>
                        <TableCell align="center" sx={{ fontWeight: 800, color }}>
                          {o.creditLimit > 0 ? `${(util * 100).toFixed(0)}%` : '—'}
                        </TableCell>
                        <TableCell>{o.lastPurchase}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
                <TableFooter>
                  <TableRow sx={{ '& td': { fontWeight: 900, color: '#0f172a', borderTop: '2px solid #e2e8f0', fontSize: '0.85rem' } }}>
                    <TableCell colSpan={4}>Gross Total Receivable</TableCell>
                    <TableCell align="right" sx={{ color: '#dc2626' }}>{inr(outstanding.reduce((a, o) => a + o.outstanding, 0))}</TableCell>
                    <TableCell colSpan={2} />
                  </TableRow>
                </TableFooter>
              </Table>
            )}
          </TableContainer>
        )}
      </Card>}

      {/* INVOICE DRILL-DOWN */}
      <Dialog open={!!detailInvoice} onClose={() => setDetailInvoice(null)} maxWidth="md" fullWidth>
        <DialogTitle sx={{ fontWeight: 850, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span>Wholesale Invoice #{detailInvoice?.invoiceNo}</span>
          <Stack direction="row" spacing={1}>
            {detailInvoice && (
              <Button
                size="small" variant="outlined" disabled={Boolean(openingEdit)}
                startIcon={openingEdit === detailInvoice.invoiceNo ? <CircularProgress size={14} /> : <EditIcon />}
                onClick={() => editBill(detailInvoice)}
              >
                Edit Bill
              </Button>
            )}
            <Button size="small" variant="contained" startIcon={<PrintIcon />} onClick={() => window.print()}>Print</Button>
          </Stack>
        </DialogTitle>
        <DialogContent dividers>
          {detailInvoice && (
            <Box sx={{ p: 1 }}>
              <Grid container spacing={2} sx={{ mb: 2 }}>
                <Grid item xs={12} sm={6}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700} display="block">Billed To</Typography>
                  <Typography variant="subtitle2" fontWeight={850}>{detailInvoice.customerName}</Typography>
                  <Typography variant="caption" display="block">Code: {detailInvoice.customerCode || 'N/A'}</Typography>
                  <Typography variant="caption" display="block">{getTaxRegLabel()}: {detailInvoice.customerGstin || 'N/A'}</Typography>
                </Grid>
                <Grid item xs={12} sm={6} sx={{ textAlign: { sm: 'right' } }}>
                  <Typography variant="caption" display="block">Date: {detailInvoice.date}</Typography>
                  <Typography variant="caption" display="block">Payment: {detailInvoice.payMode} {detailInvoice.refNo ? `(Ref: ${detailInvoice.refNo})` : ''}</Typography>
                  <Chip
                    label={detailInvoice.status}
                    size="small"
                    color={detailInvoice.status === 'Paid' ? 'success' : detailInvoice.status === 'Partial' ? 'warning' : 'error'}
                    sx={{ fontWeight: 800, mt: 0.5 }}
                  />
                </Grid>
              </Grid>

              <TableContainer component={Paper} variant="outlined">
                <Table size="small">
                  <TableHead sx={{ bgcolor: '#f1f5f9' }}>
                    <TableRow sx={{ '& th': { fontWeight: 800 } }}>
                      <TableCell>#</TableCell>
                      <TableCell>Item</TableCell>
                      <TableCell align="center">Qty</TableCell>
                      <TableCell align="right">Rate</TableCell>
                      <TableCell align="center">Disc %</TableCell>
                      <TableCell align="center">{getTaxLabel()} %</TableCell>
                      <TableCell align="right">Total</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {detailInvoice.items.map((it, idx) => {
                      const base = (parseFloat(it.rate) || 0) * (parseFloat(it.qty) || 0);
                      const gross = base - base * ((parseFloat(it.discount) || 0) / 100);
                      const total = gross * (1 + (parseFloat(it.gst) || 0) / 100);
                      return (
                        <TableRow key={idx}>
                          <TableCell>{idx + 1}</TableCell>
                          <TableCell>
                            <Typography variant="body2" fontWeight={700}>{it.name}</Typography>
                            <Typography variant="caption" color="text.secondary">{it.code} • {it.brand}</Typography>
                          </TableCell>
                          <TableCell align="center">{it.qty}</TableCell>
                          <TableCell align="right">{inr(it.rate)}</TableCell>
                          <TableCell align="center">{it.discount || 0}%</TableCell>
                          <TableCell align="center">{it.gst || 0}%</TableCell>
                          <TableCell align="right" sx={{ fontWeight: 700 }}>{inr(total)}</TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </TableContainer>

              <Stack spacing={0.6} sx={{ mt: 2, alignItems: 'flex-end' }}>
                <Typography variant="caption">Subtotal: {inr(detailInvoice.subtotal)}</Typography>
                <Typography variant="caption" sx={{ color: '#dc2626' }}>Discount: −{inr(detailInvoice.discount)}</Typography>
                <Typography variant="caption" sx={{ color: '#b45309' }}>{getTaxLabel()}: +{inr(detailInvoice.gst)}</Typography>
                <Divider sx={{ width: 180 }} />
                <Typography variant="subtitle1" fontWeight={900} color="primary.main">Grand Total: {inr(detailInvoice.grandTotal)}</Typography>
                <Typography variant="caption" sx={{ color: detailInvoice.due > 0 ? '#dc2626' : '#059669' }}>
                  Paid: {inr(detailInvoice.paid)} • Due: {inr(detailInvoice.due)}
                </Typography>
              </Stack>
            </Box>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDetailInvoice(null)}>Close</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
