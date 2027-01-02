// Opening Entries → Customer & Supplier Openings: every opening balance entered on a customer or
// supplier, and a check of older records with a repair that takes a backup first.
import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, LinearProgress, Paper, Stack, Table, TableBody, TableCell,
  TableContainer, TableHead, TableRow, Typography,
} from '@mui/material';
import { apiError, finGet, finPost, inr } from '../financial/financialApi';
import { formatDate } from '../../utils/localeFormat.js';
import { announceVouchers } from '../../utils/openingBalance';

const KIND = { dealer: 'Wholesale Customer', supplier: 'Supplier' };
const head = { fontWeight: 800, whiteSpace: 'nowrap' };

export default function PartyOpeningAudit() {
  const [rows, setRows] = useState([]);
  const [audit, setAudit] = useState(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [done, setDone] = useState(null);

  const load = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const [d, s, a] = await Promise.all([finGet('party-openings/', { kind: 'dealer' }), finGet('party-openings/', { kind: 'supplier' }), finGet('party-openings/audit/')]);
      setRows([...d.results, ...s.results]);
      setAudit(a);
    } catch (e) { setError(apiError(e, 'Could not check the opening balances.')); }
    setBusy(false);
  }, []);
  useEffect(() => { load(); }, [load]);

  const repair = async () => {
    setConfirm(false);
    setBusy(true);
    setError('');
    try {
      const res = await finPost('party-openings/reconcile/');
      setDone(res);
      announceVouchers();
      await load();
    } catch (e) { setError(apiError(e, 'Nothing was repaired.')); setBusy(false); }
  };
  const failed = (done?.results || []).filter(r => r.outcome === 'failed');

  return (
    <Stack spacing={2}>
      {busy && <LinearProgress />}
      {error && <Alert severity="error">{error}</Alert>}
      {done && <Alert severity={failed.length ? 'warning' : 'success'}>
        {done.results.length - failed.length} record(s) repaired.{done.backup ? ` Backup taken first: ${done.backup}.` : ''}
        {failed.map(f => <div key={f.party}>{f.name}: {f.error}</div>)}
      </Alert>}
      {audit && (audit.issues.length === 0
        ? <Alert severity="success">{audit.checked} opening balance(s) checked. No problems found.</Alert>
        : <Paper variant="outlined" sx={{ borderRadius: 2, overflow: 'hidden' }}>
          <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ p: 1.5 }}>
            <Typography fontWeight={800}>{audit.issues.length} thing(s) to look at</Typography>
            <Button variant="contained" size="small" disabled={busy || !audit.fixable} onClick={() => setConfirm(true)}>Repair {audit.fixable} record(s)</Button>
          </Stack>
          <TableContainer><Table size="small">
            <TableHead><TableRow>{['Party', 'Problem', 'Details', 'Repair'].map(h => <TableCell key={h} sx={head}>{h}</TableCell>)}<TableCell sx={head} align="right">Amount</TableCell></TableRow></TableHead>
            <TableBody>{audit.issues.map((i) => (
              <TableRow key={`${i.issue}-${i.party}-${i.detail}`}>
                <TableCell><b>{i.name}</b><Typography variant="caption" display="block" color="text.secondary">{KIND[i.kind]} · {i.code}</Typography></TableCell>
                <TableCell>{i.label}</TableCell><TableCell>{i.detail}</TableCell>
                <TableCell>{i.fixable ? i.fix : <Chip size="small" label="Review by hand" />}</TableCell>
                <TableCell align="right">{inr(i.amount)}</TableCell>
              </TableRow>))}
            </TableBody>
          </Table></TableContainer>
        </Paper>)}
      <Paper variant="outlined" sx={{ borderRadius: 2, overflow: 'hidden' }}>
        <Typography fontWeight={800} sx={{ p: 1.5 }}>Opening balances entered on customers and suppliers</Typography>
        <TableContainer><Table size="small">
          <TableHead><TableRow>{['Party', 'Type', 'Date', 'Entry', 'Vouchers'].map(h => <TableCell key={h} sx={head}>{h}</TableCell>)}
            {['Amount', 'Settled', 'Due'].map(h => <TableCell key={h} sx={head} align="right">{h}</TableCell>)}</TableRow></TableHead>
          <TableBody>
            {!busy && !rows.length && <TableRow><TableCell colSpan={8} align="center" sx={{ py: 4, color: 'text.secondary' }}>None yet. Add one from Wholesale Dealers or Purchases → Suppliers.</TableCell></TableRow>}
            {rows.map(r => (
              <TableRow key={r.id} hover>
                <TableCell><b>{r.party.name}</b><Typography variant="caption" display="block" color="text.secondary">{KIND[r.party.kind]} · {r.party.code}</Typography></TableCell>
                <TableCell>{r.balance_label}</TableCell><TableCell>{formatDate(r.date)}</TableCell><TableCell>{r.entry_number}</TableCell>
                <TableCell>{r.vouchers.map(v => v.number).join(', ') || '—'}</TableCell>
                <TableCell align="right">{inr(r.amount)}</TableCell><TableCell align="right">{inr(r.settled)}</TableCell><TableCell align="right">{inr(r.due)}</TableCell>
              </TableRow>))}
          </TableBody>
        </Table></TableContainer>
      </Paper>
      <Dialog open={confirm} onClose={() => setConfirm(false)} maxWidth="xs">
        <DialogTitle sx={{ fontWeight: 800 }}>Repair {audit?.fixable} opening balance(s)?</DialogTitle>
        <DialogContent>A backup of your data is taken first. Each record is then posted correctly with the same amount and date. Nothing is deleted: an entry that has to change is reversed and stays on record.</DialogContent>
        <DialogActions><Button onClick={() => setConfirm(false)}>Cancel</Button><Button variant="contained" onClick={repair}>Back up and repair</Button></DialogActions>
      </Dialog>
    </Stack>
  );
}
