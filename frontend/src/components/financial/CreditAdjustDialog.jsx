import React, { useEffect, useMemo, useState } from 'react';
import {
  Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Stack, Table,
  TableBody, TableCell, TableHead, TableRow, TextField, Typography,
} from '@mui/material';
import { apiError, finGet, finPost, newIdempotencyKey, today } from './financialApi';
import { fifoAllocate } from '../../utils/billSettlement';
import { formatDate, formatMoney } from '../../utils/localeFormat';
import { notify } from '../../utils/notify';

const num = (v) => parseFloat(v) || 0;
const round2 = (v) => Math.round(v * 100) / 100;
const KIND_LABELS = {
  supplier: { purchase_return: 'Purchase Return', voucher: 'Payment / Advance' },
  customer: { voucher: 'Advance / Receipt', collection: 'On-account receipt', receipt: 'On-account receipt', credit_note: 'Credit Note', sales_return: 'Credit Note' },
};
const WORDS = {
  supplier: { one: 'credit', many: 'credits', title: 'Adjust Supplier Credit',
    help: "Sets credits (returns, advances, payments to the ledger) against open bills. No money moves and the supplier's balance stays the same." },
  customer: { one: 'advance or credit note', many: 'advances and credit notes', title: 'Apply Customer Advance / Credit Note',
    help: "Sets money the customer paid ahead, and credit notes from returns, against open bills. No money moves and the customer's balance stays the same." },
  dealer: { one: 'advance or credit note', many: 'advances and credit notes', title: 'Apply Customer Advance / Credit Note',
    help: "Sets money the customer paid ahead, and credit notes their own bill could not take, against open bills. No money moves and the customer's balance stays the same." },
};

/**
 * Adjust Credit: set a supplier's unapplied credits — purchase returns beyond their bill, "On
 * Account" advances, plain payments to its ledger — or a customer's advances / credit notes against the
 * open bills.
 *
 * The server (POST settlements/adjust/) re-checks every figure under a lock and posts one Journal
 * Voucher that debits and credits the same party ledger: the party's balance does not move,
 * the bills' dues and the credits' available amounts do. Reversing that voucher undoes it.
 */
export default function CreditAdjustDialog({ open, party, onClose, onDone }) {
  const kind = party?.kind || 'supplier';   // supplier | dealer | customer
  const side = kind === 'supplier' ? 'supplier' : 'customer';
  const words = WORDS[kind];
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [credits, setCredits] = useState([]);   // [{...credit, use: ''}]
  const [bills, setBills] = useState([]);       // [{...bill, amount: '', selected}]
  const [date, setDate] = useState(today());
  const [narration, setNarration] = useState('');
  const [saving, setSaving] = useState(false);
  const [key, setKey] = useState(newIdempotencyKey());

  useEffect(() => {
    if (!open || !party?.id) return;
    let alive = true;
    setLoading(true);
    setError('');
    setKey(newIdempotencyKey());
    finGet('settlements/supplier-credits/', { party: party.id, party_kind: kind })
      .then((d) => {
        if (!alive) return;
        setData(d);
        // Default: use every available credit, oldest first, spread over the oldest bills.
        const totalDue = (d.bills || []).reduce((t, b) => t + num(b.due), 0);
        let left = round2(totalDue);
        setCredits((d.credits || []).map((c) => {
          const use = round2(Math.min(num(c.available), Math.max(left, 0)));
          left = round2(left - use);
          return { ...c, use: use > 0 ? String(use) : '' };
        }));
        const picked = round2(Math.min(num(d.available_credit), totalDue));
        setBills(fifoAllocate((d.bills || []).map((b) => ({ ...b, amount: '', selected: false })), picked));
      })
      .catch((e) => alive && setError(apiError(e, `Could not load the ${WORDS[kind].many}.`)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [open, party?.id, kind]);

  const creditTotal = useMemo(() => round2(credits.reduce((t, c) => t + num(c.use), 0)), [credits]);
  const billTotal = useMemo(() => round2(bills.reduce((t, b) => t + (b.selected ? num(b.amount) : 0), 0)), [bills]);
  const problems = useMemo(() => {
    const out = [];
    credits.forEach((c) => { if (num(c.use) > num(c.available) + 0.004) out.push(`${c.number}: more than its available ${formatMoney(c.available)}.`); });
    bills.forEach((b) => { if (b.selected && num(b.amount) > num(b.due) + 0.004) out.push(`${b.number}: more than its due ${formatMoney(b.due)}.`); });
    if (creditTotal <= 0) out.push(`Enter how much of ${words.one === 'advance' ? 'an advance' : 'a credit'} to use.`);
    else if (Math.abs(creditTotal - billTotal) >= 0.005) out.push(`${words.one === 'advance' ? 'Advances' : 'Credits'} used ${formatMoney(creditTotal)} must equal the bills adjusted ${formatMoney(billTotal)}.`);
    return out;
  }, [credits, bills, creditTotal, billTotal, words]);

  const setUse = (id, use) => {
    const next = credits.map((c) => (c.id === id ? { ...c, use } : c));
    setCredits(next);
    setBills((rows) => fifoAllocate(rows, round2(next.reduce((t, c) => t + num(c.use), 0))));
  };
  const setBillAmount = (id, amount) => setBills((rows) => rows.map((b) => (b.id === id ? { ...b, amount, selected: num(amount) > 0 } : b)));

  const save = async () => {
    if (problems.length) return;
    setSaving(true);
    try {
      const res = await finPost('settlements/adjust/', {
        party: party.id, party_kind: kind, date, narration, idempotency_key: key,
        credits: credits.filter((c) => num(c.use) > 0).map((c) => ({ kind: c.kind, id: c.id, amount: round2(num(c.use)).toFixed(2) })),
        allocations: bills.filter((b) => b.selected && num(b.amount) > 0).map((b) => ({ bill: b.id, amount: round2(num(b.amount)).toFixed(2) })),
      });
      notify(`${side === 'customer' ? 'Advance' : 'Credit'} adjustment ${res.entry_number} posted: ${formatMoney(creditTotal)} set against ${party.name}'s bills.`, 'success');
      onDone?.(res);
      onClose();
    } catch (e) {
      setError(apiError(e, 'Could not post the adjustment.'));
      setKey(newIdempotencyKey());
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onClose={saving ? undefined : onClose} maxWidth="lg" fullWidth PaperProps={{ 'data-own-enter': true }}>
      <DialogTitle sx={{ fontWeight: 800 }}>
        {words.title} — {party?.name}
        <Typography variant="body2" color="text.secondary">
          {words.help}
        </Typography>
      </DialogTitle>
      <DialogContent dividers>
        {loading && <Box sx={{ textAlign: 'center', py: 4 }}><CircularProgress /></Box>}
        {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
        {!loading && data && (
          <Stack spacing={2}>
            {!credits.length && <Alert severity="info">{party?.name} has no {words.one} left to adjust.</Alert>}
            {!!credits.length && !bills.length && <Alert severity="info">{party?.name} has no open bills to adjust the {words.one} against.</Alert>}
            {!!credits.length && (
              <Box>
                <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 0.5 }}>Available {words.many}</Typography>
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      {['Voucher No.', 'Date', 'Type', 'Reference', 'Particulars', 'Amount', 'Used', 'Available', 'Use now'].map((h) => (
                        <TableCell key={h} sx={{ fontWeight: 700, bgcolor: '#f1f5f9' }} align={['Amount', 'Used', 'Available', 'Use now'].includes(h) ? 'right' : 'left'}>{h}</TableCell>
                      ))}
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {credits.map((c) => (
                      <TableRow key={`${c.kind}:${c.id}`}>
                        <TableCell sx={{ fontWeight: 700 }}>{c.number}</TableCell>
                        <TableCell>{formatDate(c.date)}</TableCell>
                        <TableCell><Chip size="small" label={KIND_LABELS[side][c.kind] || c.kind} /></TableCell>
                        <TableCell>{c.ref || '—'}</TableCell>
                        <TableCell sx={{ maxWidth: 260 }}><Typography variant="caption">{c.narration}</Typography></TableCell>
                        <TableCell align="right">{formatMoney(c.amount)}</TableCell>
                        <TableCell align="right">{formatMoney(c.used)}</TableCell>
                        <TableCell align="right" sx={{ fontWeight: 700 }}>{formatMoney(c.available)}</TableCell>
                        <TableCell align="right">
                          <TextField size="small" type="number" value={c.use} onChange={(e) => setUse(c.id, e.target.value)}
                            inputProps={{ min: 0, step: '0.01', style: { textAlign: 'right' } }} sx={{ width: 120 }} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Box>
            )}
            {!!bills.length && (
              <Box>
                <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 0.5 }}>Open bills</Typography>
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      {['Bill No.', side === 'customer' ? 'Reference' : 'Supplier Bill', 'Date', 'Bill Total', 'Paid / Returned', 'Due', 'Adjust', 'Due After'].map((h) => (
                        <TableCell key={h} sx={{ fontWeight: 700, bgcolor: '#f1f5f9' }} align={['Bill Total', 'Paid / Returned', 'Due', 'Adjust', 'Due After'].includes(h) ? 'right' : 'left'}>{h}</TableCell>
                      ))}
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {bills.map((b) => (
                      <TableRow key={b.id} selected={b.selected}>
                        <TableCell sx={{ fontWeight: 700 }}>{b.number}</TableCell>
                        <TableCell>{b.ref || '—'}</TableCell>
                        <TableCell>{formatDate(b.date)}</TableCell>
                        <TableCell align="right">{formatMoney(b.total)}</TableCell>
                        <TableCell align="right">{formatMoney(b.paid)}</TableCell>
                        <TableCell align="right" sx={{ fontWeight: 700 }}>{formatMoney(b.due)}</TableCell>
                        <TableCell align="right">
                          <TextField size="small" type="number" value={b.amount} onChange={(e) => setBillAmount(b.id, e.target.value)}
                            inputProps={{ min: 0, step: '0.01', style: { textAlign: 'right' } }} sx={{ width: 120 }} />
                        </TableCell>
                        <TableCell align="right">{formatMoney(Math.max(round2(num(b.due) - (b.selected ? num(b.amount) : 0)), 0))}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Box>
            )}
            <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} alignItems={{ md: 'center' }}>
              <TextField size="small" type="date" label="Adjustment date" value={date} InputLabelProps={{ shrink: true }}
                onChange={(e) => setDate(e.target.value)} sx={{ width: 180 }} />
              <TextField size="small" label="Narration (optional)" value={narration} onChange={(e) => setNarration(e.target.value)} sx={{ flex: 1 }} />
              <Typography variant="body2" sx={{ whiteSpace: 'nowrap' }}>
                {side === 'customer' ? 'Advances' : 'Credits'} used <b>{formatMoney(creditTotal)}</b> · Bills adjusted <b>{formatMoney(billTotal)}</b>
              </Typography>
            </Stack>
            {problems.length > 0 && (credits.length > 0 && bills.length > 0) && (
              <Alert severity="warning">{problems.slice(0, 4).map((p) => <div key={p}>{p}</div>)}</Alert>
            )}
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>Close</Button>
        <Button variant="contained" onClick={save} disabled={saving || loading || problems.length > 0 || !bills.length}>
          {saving ? 'Posting…' : 'Post Adjustment'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
