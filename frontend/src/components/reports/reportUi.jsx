// Shared pieces of the plain (tax-free) reports: Sales → Reports, Reports → every hub, Purchase
// reports. A From / To date bar with Today / This Month, the bold Gross Total footer row, a
// summary-card strip and a small fetch hook. Tax figures belong only in the dedicated tax reports.
import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { Box, Button, Paper, Stack, TableCell, TableRow, TextField, Typography } from '@mui/material';
import { Today as TodayIcon, CalendarMonth as MonthIcon, Refresh as RefreshIcon, FileDownload as CsvIcon } from '@mui/icons-material';
import { formatCurrency } from '../../utils/localeFormat.js';
import { monthStartYmd, num, todayYmd } from '../../utils/salesReportMath.js';

export const money = (v) => formatCurrency(num(v));

/** Bill time in the shop's own clock (the server runs on UTC, so never format it server-side). */
export const timeOf = (iso) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '';
};

/** From / To dates with Today and This Month shortcuts. `onChange({from, to})`. */
export function DateRangeBar({ from, to, onChange, onReload, onCsv, csvDisabled, children }) {
  const today = todayYmd();
  const isToday = from === today && to === today;
  const isMonth = from === monthStartYmd() && to === today;
  return (
    <Stack direction="row" spacing={1.25} alignItems="center" useFlexGap flexWrap="wrap" sx={{ mb: 2 }}>
      <TextField size="small" type="date" label="From Date" value={from} InputLabelProps={{ shrink: true }}
        onChange={(e) => onChange({ from: e.target.value, to: to && e.target.value > to ? e.target.value : to })} sx={{ width: 165 }} />
      <TextField size="small" type="date" label="To Date" value={to} InputLabelProps={{ shrink: true }}
        onChange={(e) => onChange({ from: from && e.target.value < from ? e.target.value : from, to: e.target.value })} sx={{ width: 165 }} />
      <Button size="small" variant={isToday ? 'contained' : 'outlined'} startIcon={<TodayIcon />}
        onClick={() => onChange({ from: today, to: today })} sx={{ fontWeight: 700, textTransform: 'none' }}>
        Today
      </Button>
      <Button size="small" variant={isMonth ? 'contained' : 'outlined'} startIcon={<MonthIcon />}
        onClick={() => onChange({ from: monthStartYmd(), to: today })} sx={{ fontWeight: 700, textTransform: 'none' }}>
        This Month
      </Button>
      {children}
      <Box sx={{ flexGrow: 1 }} />
      {onReload && (
        <Button size="small" startIcon={<RefreshIcon />} onClick={onReload} sx={{ textTransform: 'none', fontWeight: 700 }}>Reload</Button>
      )}
      {onCsv && (
        <Button size="small" variant="outlined" startIcon={<CsvIcon />} onClick={onCsv} disabled={csvDisabled}
          sx={{ textTransform: 'none', fontWeight: 700 }}>
          Export CSV
        </Button>
      )}
    </Stack>
  );
}

/** The bold "Gross Total" footer row. `cells` are the cells after the label cell. */
export function GrossTotalRow({ label = 'Gross Total', labelSpan = 1, cells = [] }) {
  return (
    <TableRow sx={{ '& td': { fontWeight: 900, bgcolor: '#e2e8f0', borderTop: '2px solid #0f172a', fontSize: '0.9rem' } }}>
      <TableCell colSpan={labelSpan}>{label}</TableCell>
      {cells.map((c, i) => (
        <TableCell key={i} align={c?.align || 'right'} sx={c?.sx}>{c?.value ?? c}</TableCell>
      ))}
    </TableRow>
  );
}

/** A row of plain summary cards: [{label, value, hint, color}]. */
export function SummaryStrip({ items }) {
  return (
    <Box sx={{ display: 'grid', gap: 1.5, mb: 2, gridTemplateColumns: { xs: 'repeat(2, minmax(0, 1fr))', md: `repeat(${Math.min(items.length, 6)}, minmax(0, 1fr))` } }}>
      {items.map(({ label, value, hint, color = '#334155' }) => (
        <Paper key={label} variant="outlined" sx={{ p: 1.5, borderRadius: 2.5, borderLeft: `4px solid ${color}`, minWidth: 0 }}>
          <Typography variant="caption" fontWeight={800} color="text.secondary">{String(label).toUpperCase()}</Typography>
          <Typography variant="h6" fontWeight={850} sx={{ color, overflowWrap: 'anywhere' }}>{value}</Typography>
          {hint && <Typography variant="caption" color="text.secondary">{hint}</Typography>}
        </Paper>
      ))}
    </Box>
  );
}

/** GET `url` with `params` whenever they change. Returns {data, loading, error, reload}. */
export function useReportData(url, params, { pick = (d) => d, initial = null } = {}) {
  const [state, setState] = useState({ data: initial, loading: true, error: '' });
  const [tick, setTick] = useState(0);
  const key = JSON.stringify(params || {});
  useEffect(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true, error: '' }));
    axios.get(url, { params: JSON.parse(key) })
      .then((res) => { if (alive) setState({ data: pick(res.data), loading: false, error: '' }); })
      .catch((e) => {
        if (!alive) return;
        const status = e?.response?.status;
        const msg = e?.response?.data?.detail
          || (status === 403 ? 'This report is not included in your plan or your role.' : 'Could not load the report. Check the connection to the server and retry.');
        setState({ data: initial, loading: false, error: msg });
      });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, key, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}

export const headSx = { '& th': { fontWeight: 800, bgcolor: '#f1f5f9', whiteSpace: 'nowrap' } };
