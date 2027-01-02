// The latest Receipt / Payment vouchers under the entry form, newest first whatever date they carry:
// vouchers made automatically (an opening balance receipt is often back-dated) show up here at once.
import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert, Button, Chip, IconButton, Paper, Stack, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Tooltip, Typography,
} from '@mui/material';
import { Print as PrintIcon, Refresh as RefreshIcon } from '@mui/icons-material';
import { apiError, finGet, inr } from '../financial/financialApi';
import { formatDate } from '../../utils/localeFormat.js';
import { printVoucher } from '../../utils/printVoucher';
import { VOUCHERS_CHANGED } from '../../utils/openingBalance';

const HEAD = ['Voucher No', 'Date', 'Party', 'Amount', 'Method', 'Account', 'Narration', 'Source', ''];

export default function RecentVouchers({ voucher, title }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      setRows((await finGet('recent-vouchers/', { voucher, branch: 'all' })).rows);
      setError('');
    } catch (e) { setError(apiError(e, 'Could not load the vouchers.')); }
  }, [voucher]);
  useEffect(() => {
    load();
    window.addEventListener(VOUCHERS_CHANGED, load);
    window.addEventListener('focus', load);
    return () => { window.removeEventListener(VOUCHERS_CHANGED, load); window.removeEventListener('focus', load); };
  }, [load]);

  return (
    <Paper variant="outlined" sx={{ mt: 3, borderRadius: 2, overflow: 'hidden' }} className="no-print" data-recent-vouchers={voucher}>
      <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ px: 2, py: 1.25 }}>
        <Typography fontWeight={800}>{title}</Typography>
        <Button size="small" startIcon={<RefreshIcon />} onClick={load} sx={{ textTransform: 'none', fontWeight: 700 }}>Refresh</Button>
      </Stack>
      {error && <Alert severity="error" sx={{ m: 1 }}>{error}</Alert>}
      <TableContainer sx={{ maxHeight: 420 }}>
        <Table size="small" stickyHeader sx={{ minWidth: 950, '& td': { fontSize: 13 } }}>
          <TableHead><TableRow>{HEAD.map((h, i) => <TableCell key={h || i} align={h === 'Amount' ? 'right' : 'left'} sx={{ fontWeight: 800, whiteSpace: 'nowrap' }}>{h}</TableCell>)}</TableRow></TableHead>
          <TableBody>
            {rows && !rows.length && <TableRow><TableCell colSpan={HEAD.length} align="center" sx={{ py: 4, color: 'text.secondary' }}>No vouchers yet.</TableCell></TableRow>}
            {(rows || []).map(r => (
              <TableRow key={r.id} hover sx={r.status === 'REVERSED' ? { '& td': { color: 'text.disabled' } } : undefined}>
                <TableCell sx={{ fontFamily: 'monospace', fontWeight: 700, whiteSpace: 'nowrap' }}>{r.voucher_no}</TableCell>
                <TableCell sx={{ whiteSpace: 'nowrap' }}>{formatDate(r.date)}</TableCell>
                <TableCell sx={{ fontWeight: 700 }}>{r.party || '—'}</TableCell>
                <TableCell align="right" sx={{ fontWeight: 800, whiteSpace: 'nowrap' }}>{inr(r.amount)}</TableCell>
                <TableCell>{[...new Set(r.payments.map(p => p.mode))].join(' + ') || '—'}</TableCell>
                <TableCell>{r.payments.map(p => p.account_name).join(', ') || r.accounts.map(a => a.name).join(', ')}</TableCell>
                <TableCell sx={{ maxWidth: 260 }}><Typography variant="body2" noWrap title={r.narration} sx={{ fontSize: 13 }}>{r.narration}</Typography></TableCell>
                <TableCell>
                  {r.opening ? <Tooltip title={`From opening balance ${r.opening.number}`}><Chip size="small" color="info" variant="outlined" label={`Opening Balance ${r.opening.number}`} /></Tooltip> : r.origin_label}
                  {r.status !== 'POSTED' && <Chip size="small" label={r.status === 'REVERSED' ? `Reversed${r.reversed_by ? ` by ${r.reversed_by}` : ''}` : r.status} sx={{ ml: 0.5 }} />}
                </TableCell>
                <TableCell><Tooltip title="Print"><IconButton size="small" aria-label={`Print ${r.voucher_no}`} onClick={() => printVoucher({ id: r.id })}><PrintIcon fontSize="small" /></IconButton></Tooltip></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
    </Paper>
  );
}
