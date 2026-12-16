// Reports → Purchases & Inventory Hub and Clinical Hub, on real records:
//   Purchase register / purchased items — GET /api/purchase/invoices/report/ (apps/purchasing/purchase_report.py)
//   Stock movement / daily usage / damaged — GET /api/inventory/ledger/movement-report/ (apps/inventory/movement_report.py)
//   Clinical billing — eye test fees and clinical services on the sales bills (GET /api/sales/invoices/report/)
// Plain views: no tax split (that stays in the tax reports); every money table ends in a Gross Total.
import React, { Fragment, useMemo, useState } from 'react';
import {
  Alert, Box, Chip, IconButton, InputAdornment, LinearProgress, Link, MenuItem, Paper, Table, TableBody, TableCell,
  TableContainer, TableHead, TableRow, TextField, Typography,
} from '@mui/material';
import { KeyboardArrowDown as ExpandIcon, KeyboardArrowRight as CollapsedIcon, Search as SearchIcon } from '@mui/icons-material';
import { useNavigate } from 'react-router-dom';
import { downloadCsv } from '../accounts/reportKit';
import { docLabel, ITEM_CATEGORIES, lineCategory, monthStartYmd, num, saleRows, sumBy, todayYmd } from '../../utils/salesReportMath.js';
import { DateRangeBar, GrossTotalRow, headSx, money, SummaryStrip, useReportData } from './reportUi';
import SavedReportsBar from './SavedReportsBar';

const fileRange = (r) => (r.from === r.to ? r.from : `${r.from}_to_${r.to}`);
const Empty = ({ span, text }) => (
  <TableRow><TableCell colSpan={span} align="center" sx={{ py: 5, color: 'text.secondary' }}>{text}</TableCell></TableRow>
);
const Frame = ({ title, subtitle, loading, error, children }) => (
  <Box>
    <Box sx={{ mb: 1.5 }}>
      <Typography variant="h6" fontWeight={850}>{title}</Typography>
      {subtitle && <Typography variant="body2" color="text.secondary">{subtitle}</Typography>}
    </Box>
    {loading && <LinearProgress sx={{ mb: 1 }} />}
    {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
    {children}
  </Box>
);
const KIND_LABEL = { FRAME: 'Frame', LENS: 'Lens', OTHER: 'Other' };

// ------------------------------------------------------------------------------------------------
// Purchases
// ------------------------------------------------------------------------------------------------

/** mode 'bills': one row per Purchase Entry (click for its items). mode 'items': items purchased. */
export function PurchaseRegisterReport({ mode = 'bills' }) {
  const [range, setRange] = useState({ from: mode === 'bills' ? todayYmd() : monthStartYmd(), to: todayYmd() });
  const [search, setSearch] = useState('');
  const [payStatus, setPayStatus] = useState('');
  const navigate = useNavigate();
  const [open, setOpen] = useState(null);
  const { data, loading, error, reload } = useReportData('/api/purchase/invoices/report/', { date_from: range.from, date_to: range.to, payment_status: payStatus },
    { pick: (d) => (Array.isArray(d?.results) ? d.results : []), initial: [] });

  const bills = useMemo(() => {
    const q = search.trim().toLowerCase();
    return data.filter((b) => b.status !== 'CANCELLED' && (!q || [b.invoice_number, b.supplier_invoice_number, b.supplier, b.supplier_code,
      ...b.lines.map((l) => `${l.name} ${l.code} ${l.barcode}`)].join(' ').toLowerCase().includes(q)));
  }, [data, search]);
  const t = { discount: sumBy(bills, 'discount'), total: sumBy(bills, 'total'), paid: sumBy(bills, 'paid'), balance: sumBy(bills, 'balance'), qty: sumBy(bills, 'qty') };
  const byMode = useMemo(() => {
    const m = {};
    bills.forEach((b) => { if (num(b.paid) > 0) m[b.payment_mode] = (m[b.payment_mode] || 0) + num(b.paid); });
    return m;
  }, [bills]);

  const items = useMemo(() => {
    const map = new Map();
    bills.forEach((b) => b.lines.forEach((l) => {
      const key = `${l.code}|${l.name}`;
      const it = map.get(key) || { key, name: l.name, code: l.code, kind: l.kind, category: l.category, suppliers: new Set(), entries: 0, qty: 0, free: 0, value: 0, discount: 0 };
      it.suppliers.add(b.supplier);
      it.entries += 1;
      it.qty += num(l.qty);
      it.free += num(l.free_qty);
      it.value += num(l.value);
      it.discount += num(l.discount);
      map.set(key, it);
    }));
    return [...map.values()].sort((a, b) => b.value - a.value);
  }, [bills]);

  const exportCsv = () => {
    if (mode === 'items') {
      downloadCsv(`Purchased_Items_${fileRange(range)}.csv`, ['Item', 'Code', 'Type', 'Category', 'Suppliers', 'Entries', 'Qty', 'Free', 'Discount', 'Value'],
        [...items.map((i) => [i.name, i.code, KIND_LABEL[i.kind] || i.kind, i.category, [...i.suppliers].join(' | '), i.entries, i.qty, i.free, i.discount.toFixed(2), i.value.toFixed(2)]),
          ['Gross Total', '', '', '', '', '', sumBy(items, 'qty'), sumBy(items, 'free'), sumBy(items, 'discount'), sumBy(items, 'value')]]);
      return;
    }
    downloadCsv(`Purchase_Register_${fileRange(range)}.csv`, ['Entry No', 'Supplier Invoice', 'Date', 'Supplier', 'Supplier Code', 'Document Type', 'Goods Receipt', 'Items', 'Qty', 'Gross', 'Discount', 'Tax', 'Payment Mode', 'Paid', 'Payment References', 'Outstanding', 'Payment Status', 'Bill Total'],
      [...bills.map((b) => [b.invoice_number, b.supplier_invoice_number, b.date, b.supplier, b.supplier_code || '', b.document_type, b.receipt_status || '',
        b.lines.map((l) => `${l.name} x${l.qty} @ ${l.rate}`).join(' | '), b.qty, b.gross, b.discount, b.tax, b.payment_mode, b.paid,
        [...(b.payment_refs || []), ...(b.return_refs || []), ...(b.adjustment_refs || [])].map((r) => `${r.number} ${r.amount}`).join(' | '), b.balance, b.payment_status || '', b.total]),
        ['Gross Total', '', '', '', '', '', '', `${bills.length} entries`, t.qty, '', t.discount, '', '', t.paid, '', t.balance, '', t.total]]);
  };

  return (
    <Frame title={mode === 'items' ? 'Purchased Items' : 'Purchase Register'}
      subtitle={mode === 'items' ? 'What was bought in the period, item by item, across every supplier.' : 'Every Purchase Entry: supplier, items, discount, what was paid and how. Click a row for its items.'}
      loading={loading} error={error}>
      <DateRangeBar from={range.from} to={range.to} onChange={setRange} onReload={reload} onCsv={exportCsv} csvDisabled={!bills.length}>
        <TextField size="small" placeholder="Entry no, supplier, item…" value={search} onChange={(e) => setSearch(e.target.value)} sx={{ width: 230 }}
          InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }} />
        {mode === 'bills' && (
          <TextField size="small" select label="Payment" value={payStatus} onChange={(e) => setPayStatus(e.target.value)} sx={{ width: 150 }}>
            <MenuItem value="">All</MenuItem><MenuItem value="UNPAID">Unpaid</MenuItem><MenuItem value="PARTIAL">Partly paid</MenuItem>
            <MenuItem value="PAID">Paid</MenuItem><MenuItem value="DRAFT">Draft (not received)</MenuItem>
          </TextField>
        )}
        <SavedReportsBar reportKey={`purchase.${mode === 'items' ? 'items' : 'register'}`}
          getParams={() => ({ from: range.from, to: range.to, search })}
          onApply={(p) => { if (p.from && p.to) setRange({ from: p.from, to: p.to }); setSearch(p.search || ''); }} />
      </DateRangeBar>
      <SummaryStrip items={[
        { label: 'Purchase Entries', value: String(bills.length), hint: `${t.qty} units`, color: '#475569' },
        { label: 'Discount', value: money(t.discount), color: '#7c3aed' },
        { label: 'Total Paid', value: money(t.paid), hint: Object.entries(byMode).map(([k, v]) => `${k} ${money(v)}`).join(' · ') || '—', color: '#059669' },
        { label: 'Balance to Pay', value: money(t.balance), color: '#dc2626' },
        { label: 'Gross Total Purchases', value: money(t.total), color: '#0f766e' },
      ]} />
      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2.5 }}>
        {mode === 'items' ? (
          <Table size="small">
            <TableHead sx={headSx}>
              <TableRow><TableCell>Item</TableCell><TableCell>Type</TableCell><TableCell>Supplier(s)</TableCell><TableCell align="right">Entries</TableCell>
                <TableCell align="right">Qty</TableCell><TableCell align="right">Free</TableCell><TableCell align="right">Discount</TableCell><TableCell align="right">Value</TableCell></TableRow>
            </TableHead>
            <TableBody>
              {!loading && !items.length && <Empty span={8} text="Nothing purchased in this period." />}
              {items.map((i) => (
                <TableRow key={i.key} hover>
                  <TableCell><Typography variant="body2" fontWeight={800}>{i.name}</Typography>
                    <Typography variant="caption" color="text.secondary">{[i.code, i.category].filter(Boolean).join(' · ')}</Typography></TableCell>
                  <TableCell>{KIND_LABEL[i.kind] || i.kind}</TableCell>
                  <TableCell>{[...i.suppliers].join(', ')}</TableCell>
                  <TableCell align="right">{i.entries}</TableCell>
                  <TableCell align="right">{i.qty}</TableCell>
                  <TableCell align="right">{i.free || '—'}</TableCell>
                  <TableCell align="right">{money(i.discount)}</TableCell>
                  <TableCell align="right" sx={{ fontWeight: 800 }}>{money(i.value)}</TableCell>
                </TableRow>
              ))}
              {items.length > 0 && <GrossTotalRow labelSpan={4} cells={[String(sumBy(items, 'qty')), String(sumBy(items, 'free')), money(sumBy(items, 'discount')), money(sumBy(items, 'value'))]} />}
            </TableBody>
          </Table>
        ) : (
          <Table size="small">
            <TableHead sx={headSx}>
              <TableRow><TableCell>Entry</TableCell><TableCell>Date</TableCell><TableCell>Supplier</TableCell><TableCell>Items</TableCell>
                <TableCell align="right">Discount</TableCell><TableCell>Payment Mode</TableCell><TableCell align="right">Paid</TableCell>
                <TableCell align="right">Balance</TableCell><TableCell align="right">Bill Total</TableCell></TableRow>
            </TableHead>
            <TableBody>
              {!loading && !bills.length && <Empty span={9} text="No purchase entries in this period." />}
              {bills.map((b) => (
                <Fragment key={b.id}>
                  <TableRow hover onClick={() => setOpen(open === b.id ? null : b.id)} sx={{ cursor: 'pointer' }}>
                    <TableCell>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                        <IconButton size="small" sx={{ p: 0.25 }}>{open === b.id ? <ExpandIcon fontSize="small" /> : <CollapsedIcon fontSize="small" />}</IconButton>
                        <Box>
                          <Typography variant="body2" fontWeight={800} color="primary.main">{b.invoice_number}</Typography>
                          <Chip size="small" variant="outlined" label={b.document_type} sx={{ height: 18, fontSize: '0.65rem', fontWeight: 800 }} />
                          {b.status === 'DRAFT' && <Chip size="small" color="warning" label="Draft" sx={{ height: 18, fontSize: '0.65rem', ml: 0.5 }} />}
                        </Box>
                      </Box>
                    </TableCell>
                    <TableCell>{b.date}</TableCell>
                    <TableCell><Typography variant="body2" fontWeight={700}>{b.supplier}{b.supplier_code ? <Typography component="span" variant="caption" color="text.secondary"> · {b.supplier_code}</Typography> : null}</Typography>
                      {b.supplier_invoice_number && <Typography variant="caption" color="text.secondary">Inv {b.supplier_invoice_number}</Typography>}</TableCell>
                    <TableCell>{b.item_count} item{b.item_count === 1 ? '' : 's'} · {b.qty} units</TableCell>
                    <TableCell align="right">{num(b.discount) ? money(b.discount) : '—'}</TableCell>
                    <TableCell>{b.payment_mode}{b.bank && <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>{b.bank}</Typography>}</TableCell>
                    <TableCell align="right" sx={{ color: 'success.main', fontWeight: 700 }}>{money(b.paid)}</TableCell>
                    <TableCell align="right" sx={{ color: num(b.balance) > 0 ? 'error.main' : 'text.secondary', fontWeight: 700 }}>{money(b.balance)}
                      {b.payment_status && <Typography variant="caption" sx={{ display: 'block', fontWeight: 800 }} color={b.payment_status === 'PAID' ? 'success.main' : 'text.secondary'}>
                        {{ PAID: 'Paid', PARTIAL: 'Partly paid', UNPAID: 'Unpaid', DRAFT: 'Draft', CANCELLED: 'Cancelled' }[b.payment_status] || b.payment_status}</Typography>}</TableCell>
                    <TableCell align="right" sx={{ fontWeight: 850 }}>{money(b.total)}</TableCell>
                  </TableRow>
                  {open === b.id && (
                    <TableRow sx={{ '& td': { bgcolor: '#f1f5f9', fontSize: '0.78rem' } }}>
                      <TableCell sx={{ pl: 6 }} colSpan={9}>
                        <b>Goods receipt:</b> {b.receipt_status || '—'} · <b>Gross:</b> {money(b.gross)} · <b>Tax:</b> {money(b.tax)} · <b>Net:</b> {money(b.total)}
                        {' · '}<b>Paid at entry:</b> {money(b.paid_at_entry ?? b.paid)}
                        {(b.payment_refs || []).length > 0 && <> · <b>Later payments:</b> {b.payment_refs.map((r) => `${r.number} (${r.date}) ${money(r.amount)}`).join(', ')}</>}
                        {(b.return_refs || []).length > 0 && <> · <b>Returned on credit:</b> {b.return_refs.map((r) => `${r.number} (${r.date}) ${money(r.amount)}`).join(', ')}</>}
                        {(b.adjustment_refs || []).length > 0 && <> · <b>Credit adjusted:</b> {b.adjustment_refs.map((r) => `${r.number} (${r.date}) ${money(r.amount)}`).join(', ')}</>}
                        {' · '}<Link component="button" type="button" underline="hover" fontWeight={800}
                          onClick={(e) => { e.stopPropagation(); navigate('/purchase/orders', { state: { openPurchaseEntry: b.id, ref: b.invoice_number } }); }}>Open entry</Link>
                      </TableCell>
                    </TableRow>
                  )}
                  {open === b.id && b.lines.map((l) => (
                    <TableRow key={l.id} sx={{ '& td': { bgcolor: '#f8fafc', fontSize: '0.8rem' } }}>
                      <TableCell sx={{ pl: 6 }} colSpan={3}>{l.name}<Typography variant="caption" color="text.secondary" sx={{ ml: 1 }}>{[KIND_LABEL[l.kind], l.code, l.barcode].filter(Boolean).join(' · ')}</Typography></TableCell>
                      <TableCell>{l.qty}{num(l.free_qty) ? ` + ${l.free_qty} free` : ''} × {money(l.rate)}</TableCell>
                      <TableCell align="right">{num(l.discount) ? money(l.discount) : '—'}</TableCell>
                      <TableCell colSpan={3} />
                      <TableCell align="right">{money(l.value)}</TableCell>
                    </TableRow>
                  ))}
                </Fragment>
              ))}
              {bills.length > 0 && (
                <GrossTotalRow labelSpan={3} label={`Gross Total — ${bills.length} entr${bills.length === 1 ? 'y' : 'ies'}`}
                  cells={[{ value: `${t.qty} units`, align: 'left' }, money(t.discount), '', money(t.paid), money(t.balance), money(t.total)]} />
              )}
            </TableBody>
          </Table>
        )}
      </TableContainer>
    </Frame>
  );
}

// ------------------------------------------------------------------------------------------------
// Inventory
// ------------------------------------------------------------------------------------------------

const MOVE_TITLES = {
  items: ['Item Stock Movement', 'Opening stock, received, sold, returned and adjusted per item in the period, with stock on hand now. Opening stock is the starting position, never a purchase.'],
  days: ['Daily Stock Usage', 'Units sold and received each day.'],
  damaged: ['Damaged Items Report', 'Stock written off by a Subtract adjustment whose reason says damaged, broken, scratched, defective or expired.'],
};

export function StockMovementReport({ view = 'items' }) {
  const [range, setRange] = useState({ from: monthStartYmd(), to: todayYmd() });
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const { data, loading, error, reload } = useReportData('/api/inventory/ledger/movement-report/', { date_from: range.from, date_to: range.to },
    { initial: { items: [], days: [], damaged: [], can_view_cost: false } });
  const showCost = !!data.can_view_cost;
  const [title, subtitle] = MOVE_TITLES[view];

  const categories = useMemo(() => [...new Set((data.items || []).map((i) => i.category).filter(Boolean))].sort(), [data.items]);
  const items = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data.items || []).filter((i) => (!category || i.category === category)
      && (!q || `${i.name} ${i.code} ${i.barcode}`.toLowerCase().includes(q)));
  }, [data.items, search, category]);
  const days = data.days || [];
  const damaged = data.damaged || [];

  const exportCsv = () => {
    if (view === 'days') {
      downloadCsv(`Daily_Stock_Usage_${fileRange(range)}.csv`, ['Date', 'Movements', 'Units Sold', 'Units Out (all)', 'Units In', ...(showCost ? ['Cost of Units Sold'] : [])],
        [...days.map((d) => [d.date, d.movements, d.units_sold, d.units_out, d.units_in, ...(showCost ? [d.sold_cost] : [])]),
          ['Gross Total', sumBy(days, 'movements'), sumBy(days, 'units_sold'), sumBy(days, 'units_out'), sumBy(days, 'units_in'), ...(showCost ? [sumBy(days, 'sold_cost')] : [])]]);
    } else if (view === 'damaged') {
      downloadCsv(`Damaged_Items_${fileRange(range)}.csv`, ['Date', 'Adjustment No', 'Item', 'Code', 'Qty', 'Reason', ...(showCost ? ['Value at Cost'] : [])],
        [...damaged.map((d) => [d.date, d.number, d.name, d.code, d.qty, d.reason, ...(showCost ? [d.value] : [])]),
          ['Gross Total', '', '', '', sumBy(damaged, 'qty'), '', ...(showCost ? [sumBy(damaged, 'value')] : [])]]);
    } else {
      downloadCsv(`Stock_Movement_${fileRange(range)}.csv`, ['Item', 'Code', 'Category', 'Opening Stock', 'Received', 'Sold', 'Sales Returns', 'Purchase Returns', 'Adjusted +', 'Adjusted −', 'Net', 'Stock Now', ...(showCost ? ['Unit Cost', 'Stock Value'] : [])],
        [...items.map((i) => [i.name, i.code, i.category, i.opening || 0, i.received, i.sold, i.returned_in, i.returned_out, i.adjusted_in, i.adjusted_out, i.net, i.stock, ...(showCost ? [i.unit_cost, i.stock_value] : [])]),
          ['Gross Total', '', '', sumBy(items, 'opening'), sumBy(items, 'received'), sumBy(items, 'sold'), sumBy(items, 'returned_in'), sumBy(items, 'returned_out'), sumBy(items, 'adjusted_in'), sumBy(items, 'adjusted_out'), sumBy(items, 'net'), sumBy(items, 'stock'), ...(showCost ? ['', sumBy(items, 'stock_value')] : [])]]);
    }
  };

  return (
    <Frame title={title} subtitle={subtitle} loading={loading} error={error}>
      <DateRangeBar from={range.from} to={range.to} onChange={setRange} onReload={reload} onCsv={exportCsv}
        csvDisabled={view === 'days' ? !days.length : view === 'damaged' ? !damaged.length : !items.length}>
        {view === 'items' && (
          <>
            <TextField size="small" placeholder="Item, code, barcode" value={search} onChange={(e) => setSearch(e.target.value)} sx={{ width: 200 }}
              InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }} />
            <TextField size="small" select label="Category" value={category} onChange={(e) => setCategory(e.target.value)} sx={{ width: 170 }}>
              <MenuItem value="">All categories</MenuItem>
              {categories.map((c) => <MenuItem key={c} value={c}>{c}</MenuItem>)}
            </TextField>
          </>
        )}
      </DateRangeBar>
      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2.5 }}>
        {view === 'days' && (
          <Table size="small">
            <TableHead sx={headSx}><TableRow><TableCell>Date</TableCell><TableCell align="right">Movements</TableCell><TableCell align="right">Units Sold</TableCell>
              <TableCell align="right">Units Out (all)</TableCell><TableCell align="right">Units In</TableCell>{showCost && <TableCell align="right">Cost of Units Sold</TableCell>}</TableRow></TableHead>
            <TableBody>
              {!loading && !days.length && <Empty span={showCost ? 6 : 5} text="No stock movement in this period." />}
              {days.map((d) => (
                <TableRow key={d.date} hover><TableCell sx={{ fontWeight: 800 }}>{d.date}</TableCell><TableCell align="right">{d.movements}</TableCell>
                  <TableCell align="right" sx={{ fontWeight: 800 }}>{d.units_sold}</TableCell><TableCell align="right">{d.units_out}</TableCell>
                  <TableCell align="right">{d.units_in}</TableCell>{showCost && <TableCell align="right">{money(d.sold_cost)}</TableCell>}</TableRow>
              ))}
              {days.length > 0 && <GrossTotalRow cells={[String(sumBy(days, 'movements')), String(sumBy(days, 'units_sold')), String(sumBy(days, 'units_out')), String(sumBy(days, 'units_in')), ...(showCost ? [money(sumBy(days, 'sold_cost'))] : [])]} />}
            </TableBody>
          </Table>
        )}
        {view === 'damaged' && (
          <Table size="small">
            <TableHead sx={headSx}><TableRow><TableCell>Date</TableCell><TableCell>Adjustment</TableCell><TableCell>Item</TableCell><TableCell align="right">Qty</TableCell>
              <TableCell>Reason</TableCell>{showCost && <TableCell align="right">Value at Cost</TableCell>}</TableRow></TableHead>
            <TableBody>
              {!loading && !damaged.length && <Empty span={showCost ? 6 : 5} text="No damaged stock written off in this period." />}
              {damaged.map((d) => (
                <TableRow key={d.id} hover><TableCell>{d.date}</TableCell><TableCell>{d.number || '—'}</TableCell>
                  <TableCell><Typography variant="body2" fontWeight={800}>{d.name}</Typography><Typography variant="caption" color="text.secondary">{d.code}</Typography></TableCell>
                  <TableCell align="right" sx={{ fontWeight: 800, color: 'error.main' }}>{d.qty}</TableCell><TableCell>{d.reason}</TableCell>
                  {showCost && <TableCell align="right">{money(d.value)}</TableCell>}</TableRow>
              ))}
              {damaged.length > 0 && <GrossTotalRow labelSpan={3} cells={[String(sumBy(damaged, 'qty')), '', ...(showCost ? [money(sumBy(damaged, 'value'))] : [])]} />}
            </TableBody>
          </Table>
        )}
        {view === 'items' && (
          <Table size="small">
            <TableHead sx={headSx}><TableRow><TableCell>Item</TableCell><TableCell align="right">Opening Stock</TableCell><TableCell align="right">Received</TableCell><TableCell align="right">Sold</TableCell>
              <TableCell align="right">Returns In / Out</TableCell><TableCell align="right">Adjusted + / −</TableCell><TableCell align="right">Net</TableCell>
              <TableCell align="right">Stock Now</TableCell>{showCost && <TableCell align="right">Stock Value</TableCell>}</TableRow></TableHead>
            <TableBody>
              {!loading && !items.length && <Empty span={showCost ? 9 : 8} text="No stock movement in this period." />}
              {items.map((i) => (
                <TableRow key={i.product_id} hover>
                  <TableCell><Typography variant="body2" fontWeight={800}>{i.name}</Typography>
                    <Typography variant="caption" color="text.secondary">{[i.code, i.category].filter(Boolean).join(' · ')}</Typography></TableCell>
                  <TableCell align="right">{i.opening || '—'}</TableCell>
                  <TableCell align="right">{i.received || '—'}</TableCell>
                  <TableCell align="right" sx={{ fontWeight: 800 }}>{i.sold || '—'}</TableCell>
                  <TableCell align="right">{i.returned_in || 0} / {i.returned_out || 0}</TableCell>
                  <TableCell align="right">{i.adjusted_in || 0} / {i.adjusted_out || 0}</TableCell>
                  <TableCell align="right" sx={{ fontWeight: 800, color: i.net < 0 ? 'error.main' : 'success.main' }}>{i.net > 0 ? `+${i.net}` : i.net}</TableCell>
                  <TableCell align="right" sx={{ fontWeight: 800 }}>{i.stock}</TableCell>
                  {showCost && <TableCell align="right">{money(i.stock_value)}</TableCell>}
                </TableRow>
              ))}
              {items.length > 0 && (
                <GrossTotalRow cells={[String(sumBy(items, 'opening')), String(sumBy(items, 'received')), String(sumBy(items, 'sold')),
                  `${sumBy(items, 'returned_in')} / ${sumBy(items, 'returned_out')}`, `${sumBy(items, 'adjusted_in')} / ${sumBy(items, 'adjusted_out')}`,
                  String(sumBy(items, 'net')), String(sumBy(items, 'stock')), ...(showCost ? [money(sumBy(items, 'stock_value'))] : [])]} />
              )}
            </TableBody>
          </Table>
        )}
      </TableContainer>
      {view === 'items' && <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>Stock Now is the item's current on-hand total; only items that moved in the period are listed. The full stock list with valuation is in Inventory → Stock Overview.</Typography>}
    </Frame>
  );
}

// ------------------------------------------------------------------------------------------------
// Clinical billing — eye test fees and clinical services billed on sales documents
// ------------------------------------------------------------------------------------------------

export function ClinicalBillingReport() {
  const [range, setRange] = useState({ from: monthStartYmd(), to: todayYmd() });
  const { data, loading, error, reload } = useReportData('/api/sales/invoices/report/', { date_from: range.from, date_to: range.to },
    { pick: (d) => (Array.isArray(d?.results) ? d.results : []), initial: [] });
  const rows = useMemo(() => {
    const out = [];
    saleRows(data).forEach((r) => (r.lines || []).forEach((l) => {
      if (lineCategory(l) === 'EYE') out.push({ bill: r, line: l });
    }));
    return out;
  }, [data]);
  const tests = useMemo(() => saleRows(data).filter((r) => r.test_no).length, [data]);
  const total = rows.reduce((s, x) => s + num(x.line.total), 0);
  const exportCsv = () => downloadCsv(`Clinical_Billing_${fileRange(range)}.csv`, ['Date', 'Document', 'Document No', 'Patient', 'Patient Code', 'Test No', 'Service', 'Qty', 'Amount'],
    [...rows.map(({ bill, line }) => [bill.invoice_date, docLabel(bill.document_type), bill.invoice_number, bill.customer?.name, bill.customer?.code, bill.test_no, line.name, line.qty, num(line.total)]),
      ['Gross Total', '', '', '', '', '', `${rows.length} lines`, '', total.toFixed(2)]]);
  return (
    <Frame title="Clinical Billing" subtitle={`Eye test fees and clinical services billed on invoices and orders. ${ITEM_CATEGORIES.EYE} lines only.`} loading={loading} error={error}>
      <DateRangeBar from={range.from} to={range.to} onChange={setRange} onReload={reload} onCsv={exportCsv} csvDisabled={!rows.length} />
      <SummaryStrip items={[
        { label: 'Clinical Lines Billed', value: String(rows.length), color: '#0e7490' },
        { label: 'Bills Linked to an Eye Test', value: String(tests), color: '#475569' },
        { label: 'Clinical Billing Total', value: money(total), color: '#2563eb' },
      ]} />
      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2.5 }}>
        <Table size="small">
          <TableHead sx={headSx}><TableRow><TableCell>Date</TableCell><TableCell>Document</TableCell><TableCell>Patient</TableCell><TableCell>Test No</TableCell>
            <TableCell>Service</TableCell><TableCell align="right">Qty</TableCell><TableCell align="right">Amount</TableCell></TableRow></TableHead>
          <TableBody>
            {!loading && !rows.length && <Empty span={7} text="No eye test fees or clinical services billed in this period." />}
            {rows.map(({ bill, line }) => (
              <TableRow key={line.id} hover>
                <TableCell>{bill.invoice_date}</TableCell>
                <TableCell><Typography variant="body2" fontWeight={800} color="primary.main">{bill.invoice_number}</Typography>
                  <Typography variant="caption" color="text.secondary">{docLabel(bill.document_type)}</Typography></TableCell>
                <TableCell><Typography variant="body2" fontWeight={700}>{bill.customer?.name || 'Walk-in'}</Typography>
                  <Typography variant="caption" color="text.secondary">{bill.customer?.code}</Typography></TableCell>
                <TableCell>{bill.test_no || '—'}</TableCell>
                <TableCell>{line.name}</TableCell>
                <TableCell align="right">{line.qty}</TableCell>
                <TableCell align="right" sx={{ fontWeight: 800 }}>{money(line.total)}</TableCell>
              </TableRow>
            ))}
            {rows.length > 0 && <GrossTotalRow labelSpan={5} cells={[String(sumBy(rows.map((x) => x.line), 'qty')), money(total)]} />}
          </TableBody>
        </Table>
      </TableContainer>
    </Frame>
  );
}

// ------------------------------------------------------------------------------------------------
// Stock Statement — GET /api/inventory/ledger/stock-statement/ (apps/inventory/stock_statement.py)
// ------------------------------------------------------------------------------------------------

/** Product-wise / warehouse-wise statement: opening stock (its own column, at its own cost), purchases,
 *  sales, returns, adjustments, transfers, closing, live available and value — from the stock ledger. */
export function StockStatementReport() {
  const [range, setRange] = useState({ from: monthStartYmd(), to: todayYmd() });
  const [groupBy, setGroupBy] = useState('product');
  const [search, setSearch] = useState('');
  const [supplier, setSupplier] = useState('');
  const [entry, setEntry] = useState('');
  const [applied, setApplied] = useState({ search: '', supplier: '', entry: '' });
  const { data, loading, error, reload } = useReportData('/api/inventory/ledger/stock-statement/',
    { date_from: range.from, date_to: range.to, group_by: groupBy, ...applied },
    { initial: { items: [], summary: {}, can_view_cost: false } });
  const showCost = !!data.can_view_cost;
  const items = data.items || [];
  const s = data.summary || {};
  const wh = groupBy === 'warehouse';

  const cols = [
    ['Product', (i) => i.name], ['SKU', (i) => i.sku], ['Barcode', (i) => i.barcode], ['Supplier', (i) => i.supplier],
    ...(wh ? [['Warehouse', (i) => i.warehouse]] : []), ['Last Purchase Entry', (i) => i.last_purchase_entry],
    ['Opening Qty', (i) => i.opening_total], ...(showCost ? [['Opening Unit Cost', (i) => i.opening_unit_cost], ['Opening Value', (i) => i.opening_value]] : []),
    ['B/F', (i) => i.brought_forward], ['Ordered', (i) => i.ordered ?? ''], ['Received (Purchased)', (i) => i.purchased],
    ['Imported', (i) => i.imported], ['Sold', (i) => i.sold], ['Purchase Returns', (i) => i.purchase_returns],
    ['Sales Returns', (i) => i.sales_returns], ['Adjusted +', (i) => i.adjust_in], ['Adjusted −', (i) => i.adjust_out],
    ['Transfers (net)', (i) => i.transfer_net], ['Closing', (i) => i.closing], ['Available Now', (i) => i.available],
    ...(showCost ? [['Unit Cost', (i) => i.unit_cost], ['Stock Value', (i) => i.stock_value]] : []),
    ['Unreconciled', (i) => i.unreconciled ?? ''],
  ];
  const exportCsv = () => downloadCsv(`Stock_Statement_${groupBy}_${fileRange(range)}.csv`, cols.map((c) => c[0]),
    [...items.map((i) => cols.map((c) => c[1](i))),
      ['Gross Total', ...cols.slice(1).map(([label, f]) => (['Product', 'SKU', 'Barcode', 'Supplier', 'Warehouse', 'Last Purchase Entry', 'Opening Unit Cost', 'Unit Cost', 'Unreconciled'].includes(label)
        ? '' : sumBy(items.map((i) => ({ v: f(i) })), 'v')))]]);

  const submit = (e) => { e?.preventDefault?.(); setApplied({ search: search.trim(), supplier: supplier.trim(), entry: entry.trim() }); };
  const n0 = (v) => (v ? v : '—');

  return (
    <Frame title="Stock Statement"
      subtitle="Opening stock is the starting position (never a purchase). B/F = stock brought forward from before the From date; Closing = B/F + the period's movements; Available = on hand now. Rows whose ledger total differs from the shelf are flagged Unreconciled."
      loading={loading} error={error}>
      <Box component="form" onSubmit={submit}>
        <DateRangeBar from={range.from} to={range.to} onChange={setRange} onReload={reload} onCsv={exportCsv} csvDisabled={!items.length}>
          <TextField size="small" select label="View" value={groupBy} onChange={(e) => setGroupBy(e.target.value)} sx={{ width: 160 }}>
            <MenuItem value="product">Product-wise</MenuItem>
            <MenuItem value="warehouse">Warehouse-wise</MenuItem>
          </TextField>
          <TextField size="small" placeholder="Product, SKU, barcode" value={search} onChange={(e) => setSearch(e.target.value)} onBlur={submit} sx={{ width: 190 }}
            InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }} />
          <TextField size="small" placeholder="Supplier" value={supplier} onChange={(e) => setSupplier(e.target.value)} onBlur={submit} sx={{ width: 150 }} />
          <TextField size="small" placeholder="Purchase Entry No" value={entry} onChange={(e) => setEntry(e.target.value)} onBlur={submit} sx={{ width: 160 }} />
          <button type="submit" style={{ display: 'none' }} aria-hidden="true" />
        </DateRangeBar>
      </Box>
      <SummaryStrip items={[
        { label: 'Products', value: String(s.products || 0), hint: wh ? `${s.rows || 0} product × warehouse rows` : '', color: '#475569' },
        { label: 'Opening Qty', value: String(s.opening_qty || 0), color: '#7c3aed' },
        ...(showCost ? [{ label: 'Opening Stock Value', value: money(s.opening_value), color: '#7c3aed' }] : []),
        { label: 'Available Now', value: String(s.available || 0), color: '#0f766e' },
        ...(showCost ? [{ label: 'Current Stock Value', value: money(s.stock_value), color: '#0f766e' }] : []),
        { label: 'Unreconciled Rows', value: String(s.unreconciled_rows || 0), color: s.unreconciled_rows ? '#dc2626' : '#475569' },
      ]} />
      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2.5, maxHeight: 640 }}>
        <Table size="small" stickyHeader>
          <TableHead sx={headSx}>
            <TableRow>
              <TableCell>Product</TableCell>{wh && <TableCell>Warehouse</TableCell>}<TableCell>Supplier / Last Entry</TableCell>
              <TableCell align="right">Opening Qty</TableCell>{showCost && <TableCell align="right">Opening Cost / Value</TableCell>}
              <TableCell align="right">B/F</TableCell><TableCell align="right">Ordered</TableCell><TableCell align="right">Purchased</TableCell>
              <TableCell align="right">Sold</TableCell><TableCell align="right">Returns P / S</TableCell><TableCell align="right">Adjusted + / −</TableCell>
              <TableCell align="right">Transfers</TableCell><TableCell align="right">Closing</TableCell><TableCell align="right">Available</TableCell>
              {showCost && <TableCell align="right">Unit Cost</TableCell>}{showCost && <TableCell align="right">Stock Value</TableCell>}
            </TableRow>
          </TableHead>
          <TableBody>
            {!loading && !items.length && <Empty span={20} text="No stock for this selection." />}
            {items.map((i) => (
              <TableRow key={`${i.product_id}-${i.warehouse_id || ''}`} hover>
                <TableCell><Typography variant="body2" fontWeight={800}>{i.name}</Typography>
                  <Typography variant="caption" color="text.secondary">{[i.sku, i.barcode].filter(Boolean).join(' · ')}</Typography>
                  {i.unreconciled ? <Chip size="small" color="warning" label={`Unreconciled ${i.unreconciled > 0 ? '+' : ''}${i.unreconciled}`} sx={{ ml: 0.5, height: 18, fontSize: '0.65rem' }} /> : null}</TableCell>
                {wh && <TableCell>{i.warehouse || '—'}</TableCell>}
                <TableCell><Typography variant="body2">{i.supplier || '—'}</Typography>
                  <Typography variant="caption" color="text.secondary">{i.last_purchase_entry}</Typography></TableCell>
                <TableCell align="right" sx={{ fontWeight: 800, color: '#7c3aed' }}>{n0(i.opening_total)}</TableCell>
                {showCost && <TableCell align="right">{i.opening_value && num(i.opening_value) ? <>{money(i.opening_unit_cost)}<Typography variant="caption" sx={{ display: 'block' }}>{money(i.opening_value)}</Typography></> : '—'}</TableCell>}
                <TableCell align="right">{n0(i.brought_forward)}</TableCell>
                <TableCell align="right">{i.ordered ? i.ordered : '—'}</TableCell>
                <TableCell align="right">{n0(i.purchased + (i.imported || 0))}</TableCell>
                <TableCell align="right" sx={{ fontWeight: 800 }}>{n0(i.sold)}</TableCell>
                <TableCell align="right">{i.purchase_returns || 0} / {i.sales_returns || 0}</TableCell>
                <TableCell align="right">{i.adjust_in || 0} / {i.adjust_out || 0}</TableCell>
                <TableCell align="right">{n0(i.transfer_net)}</TableCell>
                <TableCell align="right" sx={{ fontWeight: 800 }}>{i.closing}</TableCell>
                <TableCell align="right" sx={{ fontWeight: 850 }}>{i.available}</TableCell>
                {showCost && <TableCell align="right">{money(i.unit_cost)}</TableCell>}
                {showCost && <TableCell align="right" sx={{ fontWeight: 800 }}>{money(i.stock_value)}</TableCell>}
              </TableRow>
            ))}
            {items.length > 0 && (
              <GrossTotalRow labelSpan={wh ? 3 : 2} cells={[String(sumBy(items, 'opening_total')), ...(showCost ? [money(s.opening_value)] : []),
                String(sumBy(items, 'brought_forward')), String(sumBy(items, 'ordered')), String(sumBy(items, 'purchased') + sumBy(items, 'imported')),
                String(sumBy(items, 'sold')), `${sumBy(items, 'purchase_returns')} / ${sumBy(items, 'sales_returns')}`,
                `${sumBy(items, 'adjust_in')} / ${sumBy(items, 'adjust_out')}`, String(sumBy(items, 'transfer_net')),
                String(sumBy(items, 'closing')), String(sumBy(items, 'available')), ...(showCost ? ['', money(s.stock_value)] : [])]} />
            )}
          </TableBody>
        </Table>
      </TableContainer>
    </Frame>
  );
}
