// Wholesale Reports → Order Report: the same orders, statuses and dates as the Wholesale Orders
// list (server: apps/sales/wholesale_order_report.py). Order Value, Billed, Paid and Outstanding
// are separate columns: an order is not a sale until it is billed.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Box, Button, Card, Chip, CircularProgress, Collapse, MenuItem, Stack, Table, TableBody, TableCell,
  TableContainer, TableFooter, TableHead, TablePagination, TableRow, TextField, ToggleButton, ToggleButtonGroup, Typography,
} from '@mui/material';
import { FileDownload as CsvIcon } from '@mui/icons-material';
import axios from 'axios';
import { WHOLESALE_API } from './wholesaleConstants';
import { STATUS_META, latestOnly } from './wholesaleOrders';
import { GrossTotalRow, SummaryStrip, headSx, money } from '../../components/reports/reportUi';
import { describeApiError } from '../../utils/apiWriteGuard';
import { notify } from '../../utils/notify';
import { getTaxLabel, shortDay } from '../../utils/localeFormat.js';

const URL_REPORT = `${WHOLESALE_API}/orders/report/`;
const VIEWS = [['all', 'All'], ['pending', 'Pending'], ['billed', 'Billed'], ['cancelled', 'Cancelled'], ['other', 'Other']];
const GROUPS = [['orders', 'Order-wise'], ['by_customer', 'Customer-wise'], ['by_date', 'Date-wise'], ['by_product', 'Product-wise'], ['by_status', 'Status-wise']];
const statusLabel = (s) => STATUS_META[s]?.label || s || 'No status';
const when = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

const GROUP_LABEL = {
  by_customer: ['Customer', (r) => `${r.dealer_name}${r.dealer_code ? ` (${r.dealer_code})` : ''}`],
  by_date: ['Order Date', (r) => shortDay(r.date)],
  by_status: ['Status', (r) => statusLabel(r.status)],
};

// [heading, value(row), is money?]
const groupColumns = (group) => (group === 'by_product' ? [
  ['Product', (r) => [r.name, r.code, r.brand, r.color, r.size].filter((v) => v && v !== '—').join(' · ')],
  ['Orders', (r) => r.orders], ['Ordered Qty', (r) => r.units], ['Pending Qty', (r) => r.pending_units], ['Billed Qty', (r) => r.billed_units],
  ['Gross', (r) => r.gross, true], ['Discount', (r) => r.discount, true], [getTaxLabel(), (r) => r.tax, true], ['Order Value', (r) => r.order_value, true],
] : [
  GROUP_LABEL[group],
  ['Orders', (r) => r.orders], ['Qty', (r) => r.units], ['Order Value', (r) => r.order_value, true], ['Cancelled Value', (r) => r.cancelled_value, true],
  ['Billed Value', (r) => r.billed_value, true], ['Paid', (r) => r.paid, true], ['Returns / Credit', (r) => r.credited, true], ['Outstanding', (r) => r.outstanding, true],
]);

const ORDER_COLUMNS = () => [
  ['Order No.', (r) => r.order_number], ['Date', (r) => shortDay(r.order_date)], ['Customer', (r) => r.dealer_name],
  ['Products', (r) => r.items.map((i) => `${i.name} × ${i.qty}`).join(', ')], ['Qty', (r) => r.units],
  ['Gross', (r) => r.gross, true], ['Discount', (r) => r.discount, true], [getTaxLabel(), (r) => r.tax, true], ['Net', (r) => r.net, true],
  ['Status', (r) => statusLabel(r.status)], ['Bill No.', (r) => r.invoice_number], ['Billed Value', (r) => r.billed_value, true],
  ['Paid', (r) => r.paid, true], ['Outstanding', (r) => r.outstanding, true],
  ['Cancelled', (r) => [when(r.cancelled_at), r.cancelled_by, r.cancel_reason].filter(Boolean).join(' · ')],
];

export default function WholesaleOrderReport({ range }) {
  const [view, setView] = useState('all');
  const [group, setGroup] = useState('orders');
  const [dealer, setDealer] = useState('');
  const [dealers, setDealers] = useState([]);
  const [search, setSearch] = useState('');
  const [product, setProduct] = useState('');
  const [typed, setTyped] = useState({ search: '', product: '' }); // once typing pauses
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(50);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [open, setOpen] = useState('');
  const [exporting, setExporting] = useState(false);
  const begin = useRef(latestOnly()).current;

  useEffect(() => {
    const t = setTimeout(() => { setTyped({ search: search.trim(), product: product.trim() }); setPage(0); }, 300);
    return () => clearTimeout(t);
  }, [search, product]);
  useEffect(() => { setPage(0); }, [range.from, range.to]);

  const params = useMemo(() => Object.fromEntries(Object.entries({
    view, dealer, search: typed.search, product: typed.product, date_from: range.from, date_to: range.to,
  }).filter(([, v]) => v)), [view, dealer, typed, range.from, range.to]);

  useEffect(() => {
    const isCurrent = begin();
    setLoading(true);
    setError('');
    axios.get(URL_REPORT, { params: { ...params, page: page + 1, page_size: pageSize } })
      .then((res) => { if (isCurrent()) { setData(res.data); setLoading(false); } })
      .catch((e) => { if (isCurrent()) { setData(null); setError(describeApiError(e, 'Could not load the order report.')); setLoading(false); } });
  }, [params, page, pageSize, reload, begin]);

  // Customers to filter by: everyone with an order in this period (kept while one is selected).
  useEffect(() => { if (data && !dealer) setDealers(data.by_customer); }, [data, dealer]);

  const pick = (set) => (value) => { set(value); setPage(0); };
  const t = data?.totals || {};
  const columns = group === 'orders' ? ORDER_COLUMNS() : groupColumns(group);
  const rows = data ? (group === 'orders' ? data.results : data[group]) : [];

  const exportCsv = async () => {
    setExporting(true);
    try {
      let all = rows;
      if (group === 'orders') {
        all = [];
        for (let p = 1; p === 1 || all.length < data.count; p += 1) {
          const res = await axios.get(URL_REPORT, { params: { ...params, page: p, page_size: 500 } });
          if (!res.data.results.length) break;
          all.push(...res.data.results);
        }
      }
      const cell = (c) => `"${String(c ?? '').replace(/"/g, '""')}"`;
      const csv = [columns.map(([h]) => h), ...all.map((r) => columns.map(([, value]) => value(r)))].map((r) => r.map(cell).join(',')).join('\n');
      const link = document.createElement('a');
      link.href = window.URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8;' }));
      link.download = `Wholesale_Orders_${view}_${group.replace('by_', '')}_${range.from || 'start'}_${range.to || 'today'}.csv`;
      link.click();
      window.URL.revokeObjectURL(link.href);
    } catch (e) {
      notify(describeApiError(e, 'The report could not be exported.'), 'error');
    } finally {
      setExporting(false);
    }
  };

  const toggle = { fontWeight: 800, textTransform: 'none', px: 1.5, whiteSpace: 'nowrap' };
  return (
    <Box data-testid="wholesale-order-report">
      <Card variant="outlined" sx={{ p: 2, mb: 2 }}>
        <Stack direction="row" spacing={1.5} useFlexGap flexWrap="wrap" alignItems="center">
          <ToggleButtonGroup size="small" exclusive value={view} onChange={(_, v) => v && pick(setView)(v)} aria-label="Order status">
            {VIEWS.map(([k, label]) => <ToggleButton key={k} value={k} sx={toggle}>{label}</ToggleButton>)}
          </ToggleButtonGroup>
          <TextField select size="small" label="Customer" value={dealer} onChange={(e) => pick(setDealer)(e.target.value)} sx={{ minWidth: 200 }}>
            <MenuItem value="">All Customers</MenuItem>
            {dealers.map((d) => <MenuItem key={d.dealer} value={d.dealer}>{d.dealer_name}</MenuItem>)}
          </TextField>
          <TextField size="small" label="Order no. / customer / bill no." value={search} onChange={(e) => setSearch(e.target.value)} sx={{ minWidth: 220 }} />
          <TextField size="small" label="Product" value={product} onChange={(e) => setProduct(e.target.value)} sx={{ minWidth: 160 }} />
          <Box sx={{ flexGrow: 1 }} />
          <Button size="small" variant="outlined" startIcon={exporting ? <CircularProgress size={14} /> : <CsvIcon />} onClick={exportCsv}
            disabled={exporting || loading || !rows.length} sx={{ textTransform: 'none', fontWeight: 700 }}>Export CSV</Button>
        </Stack>
        <ToggleButtonGroup size="small" exclusive value={group} onChange={(_, v) => v && setGroup(v)} sx={{ mt: 1.5, flexWrap: 'wrap' }} aria-label="Report type">
          {GROUPS.map(([k, label]) => <ToggleButton key={k} value={k} sx={toggle}>{label}</ToggleButton>)}
        </ToggleButtonGroup>
      </Card>

      {error && <Alert severity="error" sx={{ mb: 2 }} action={<Button color="inherit" size="small" onClick={() => setReload((n) => n + 1)}>Retry</Button>}>{error}</Alert>}

      {data && (
        <SummaryStrip items={[
          { label: 'Orders', value: t.orders },
          { label: 'Order Value', value: money(t.order_value), hint: 'Cancelled orders not included' },
          { label: 'Billed Value', value: money(t.billed_value), hint: Number(t.unposted_value) > 0 ? `${money(t.unposted_value)} waiting for delivery` : '' },
          { label: 'Paid', value: money(t.paid) },
          { label: 'Outstanding', value: money(t.outstanding) },
          { label: 'Cancelled Value', value: money(t.cancelled_value) },
        ]} />
      )}

      {!error && (
        <Card variant="outlined">
          <TableContainer>
            <Table size="small" aria-label="Wholesale order report">
              <TableHead sx={headSx}>
                <TableRow>{columns.map(([h, , isMoney]) => <TableCell key={h} align={isMoney ? 'right' : 'left'}>{h}</TableCell>)}</TableRow>
              </TableHead>
              <TableBody>
                {loading && <TableRow><TableCell colSpan={columns.length} align="center" sx={{ py: 5 }}><CircularProgress size={24} /></TableCell></TableRow>}
                {!loading && !rows.length && (
                  <TableRow><TableCell colSpan={columns.length} align="center" sx={{ py: 5, color: 'text.secondary' }}>No wholesale orders for these filters.</TableCell></TableRow>
                )}
                {!loading && rows.map((r, i) => (
                  <React.Fragment key={r.id || r.dealer || r.date || `${group}-${i}`}>
                    <TableRow hover onClick={() => group === 'orders' && setOpen(open === r.id ? '' : r.id)} sx={{ cursor: group === 'orders' ? 'pointer' : 'default' }}>
                      {columns.map(([h, value, isMoney]) => (
                        <TableCell key={h} align={isMoney ? 'right' : 'left'} sx={{ whiteSpace: h === 'Products' || h === 'Product' ? 'normal' : 'nowrap', minWidth: h === 'Products' ? 220 : undefined }}>
                          {h === 'Status' ? <Chip size="small" label={value(r)} color={STATUS_META[r.status]?.color || 'default'} sx={{ fontWeight: 800 }} /> : isMoney ? money(value(r)) : value(r)}
                        </TableCell>
                      ))}
                    </TableRow>
                    {group === 'orders' && open === r.id && (
                      <TableRow><TableCell colSpan={columns.length} sx={{ bgcolor: '#f8fafc' }}>
                        <Collapse in>
                          {r.items.map((it, n) => (
                            <Typography key={n} variant="body2">
                              {n + 1}. {[it.name, it.code, it.brand, it.color, it.size].filter((v) => v && v !== '—').join(' · ')} — {it.qty} × {money(it.rate)}, discount {money(it.discount)}, {getTaxLabel()} {money(it.tax)}, net {money(it.net)}
                            </Typography>
                          ))}
                        </Collapse>
                      </TableCell></TableRow>
                    )}
                  </React.Fragment>
                ))}
              </TableBody>
              {!loading && rows.length > 0 && !['orders', 'by_product'].includes(group) && (
                <TableFooter>
                  <GrossTotalRow cells={columns.slice(1).map(([, value, isMoney]) => ({ align: isMoney ? 'right' : 'left', value: isMoney ? money(value(t)) : value(t) }))} />
                </TableFooter>
              )}
            </Table>
          </TableContainer>
          {group === 'orders' && data && (
            <TablePagination component="div" count={data.count} page={data.count ? page : 0} onPageChange={(_, p) => setPage(p)}
              rowsPerPage={pageSize} rowsPerPageOptions={[25, 50, 100, 200]} onRowsPerPageChange={(e) => { setPageSize(Number(e.target.value)); setPage(0); }} />
          )}
        </Card>
      )}
    </Box>
  );
}
