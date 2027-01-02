// Opening balance of one wholesale customer / supplier. OpeningBalanceFields goes inside the New
// Dealer / New Supplier forms; OpeningBalanceDialog adds or changes it on an existing party.
import React, { useEffect, useState } from 'react';
import {
  Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Grid, MenuItem,
  Stack, TextField, Typography,
} from '@mui/material';
import PaymentModeDetails from '../common/PaymentModeDetails';
import { apiError, finGet, finPost, inr } from '../financial/financialApi';
import { formatDate } from '../../utils/localeFormat.js';
import { notify } from '../../utils/notify';
import {
  ALREADY_COUNTED, OPENING_METHODS, announceVouchers, balanceTypes, blankOpening, movesCash, openingEffect, openingForm, openingPayload,
} from '../../utils/openingBalance';

export function OpeningBalanceFields({ kind, value, onChange, disabled = false }) {
  const set = (patch) => onChange({ ...value, ...patch });
  const field = (k) => ({ fullWidth: true, size: 'small', disabled, value: value[k] ?? '', onChange: (e) => set({ [k]: e.target.value }) });
  const advance = value.balance_type === 'ADVANCE';
  const entered = Number(String(value.amount || '').replace(/,/g, '')) > 0;
  const effect = openingEffect(kind, value);
  const partial = entered && !advance && kind === 'dealer';
  const pays = entered && (advance || movesCash(kind, value));
  return (
    <Grid container spacing={1.5} data-opening-balance={kind}>
      <Grid item xs={12} sm={5}>
        <TextField select label="Balance Type" {...field('balance_type')}>
          {balanceTypes(kind).map(t => <MenuItem key={t.value} value={t.value}>{t.label}</MenuItem>)}
        </TextField>
      </Grid>
      <Grid item xs={6} sm={3}><TextField label="Amount" {...field('amount')} inputProps={{ inputMode: 'decimal', 'aria-label': 'Opening balance amount' }} /></Grid>
      <Grid item xs={6} sm={4}><TextField type="date" label="As on Date" InputLabelProps={{ shrink: true }} {...field('date')} /></Grid>
      {entered && <Grid item xs={12}><TextField label="Narration / Remarks" {...field('narration')} inputProps={{ maxLength: 500 }} /></Grid>}
      {partial && <>
        <Grid item xs={6}><TextField label="Amount already received (optional)" {...field('received_amount')} inputProps={{ inputMode: 'decimal' }} /></Grid>
        <Grid item xs={6}><TextField type="date" label="Received on" InputLabelProps={{ shrink: true }} {...field('received_date')} /></Grid>
      </>}
      {pays && <Grid item xs={12} sm={6}>
        <TextField select label={kind === 'dealer' ? 'Received by' : 'Paid by'} {...field('payment_method')}>
          {OPENING_METHODS.map(x => <MenuItem key={x} value={x}>{x}</MenuItem>)}
          {advance && <MenuItem value={ALREADY_COUNTED}>Already in my opening cash / bank (no voucher)</MenuItem>}
        </TextField>
      </Grid>}
      {pays && ['Bank Transfer', 'UPI', 'Card'].includes(value.payment_method) && <Grid item xs={12}>
        <PaymentModeDetails method={value.payment_method} bankAccount={value.bank_account} onBankAccountChange={(id) => set({ bank_account: id })}
          reference={value.ref_no} onReferenceChange={(ref_no) => set({ ref_no })} required disabled={disabled} />
      </Grid>}
      {effect && <Grid item xs={12}><Typography variant="caption" color="text.secondary">{effect}</Typography></Grid>}
    </Grid>
  );
}

export default function OpeningBalanceDialog({ kind, party, onClose, onSaved, canWrite }) {
  const [detail, setDetail] = useState(null);
  const [form, setForm] = useState(() => blankOpening(kind));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [reason, setReason] = useState('');
  const [removing, setRemoving] = useState(false);
  const path = `party-openings/${kind}/${party.id}/`;

  useEffect(() => {
    let live = true;
    finGet(path).then(d => { if (live) { setDetail(d); setForm(openingForm(kind, d)); } })
      .catch(e => live && setError(apiError(e, 'Could not load the opening balance.')));
    return () => { live = false; };
  }, [path, kind]);

  const cur = detail?.current;
  const locked = (cur?.locked_by || []).length > 0;
  const elsewhere = detail?.opening_entry;
  const readOnly = !canWrite || locked || !!elsewhere;

  const send = async (payload) => {
    setSaving(true);
    setError('');
    try {
      const d = await finPost(path, { ...payload, expected: cur?.id || '', reason });
      const made = (d.current?.vouchers || []).filter(v => v.automatic);
      notify(d.current
        ? `Opening balance saved as ${d.current.entry_number}.${made.length && d.current.voucher_type === 'OB' ? ` Voucher ${made.map(v => v.number).join(', ')} created.` : ''}`
        : 'Opening balance removed.', 'success');
      announceVouchers();
      onSaved?.(d);
      onClose();
    } catch (e) {
      setError(apiError(e, 'The opening balance was not saved.'));
    } finally {
      setSaving(false);
    }
  };
  const save = () => {
    const { payload, error: why } = openingPayload(kind, form);
    if (why) { setError(why); return; }
    if (!payload) { setError('Enter an amount.'); return; }
    send(payload);
  };

  return (
    <Dialog open onClose={() => !saving && onClose()} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ fontWeight: 900 }}>Opening Balance — {party.name}</DialogTitle>
      <DialogContent dividers>
        {error && <Alert severity="error" sx={{ mb: 1.5 }}>{error}</Alert>}
        {!detail ? (!error && <Box sx={{ py: 4, textAlign: 'center' }}><CircularProgress size={24} /></Box>) : <>
          {cur && (
            <Box sx={{ mb: 2, p: 1.25, border: '1px solid #cbd5e1', borderRadius: 1, bgcolor: '#f8fafc' }}>
              <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                <Typography variant="body2" fontWeight={800}>{cur.balance_label} {inr(cur.amount)}</Typography>
                <Typography variant="caption" color="text.secondary">{formatDate(cur.date)} · {cur.entry_number}</Typography>
                {cur.balance_type !== 'ADVANCE' && <Typography variant="caption" color="text.secondary">Settled {inr(cur.settled)} · Due {inr(cur.due)}</Typography>}
                {cur.balance_type === 'ADVANCE' && Number(cur.settled) > 0 && <Typography variant="caption" color="text.secondary">Applied to bills {inr(cur.settled)} · Left {inr(cur.unused)}</Typography>}
              </Stack>
              {cur.vouchers.map(v => <Chip key={v.id} size="small" variant="outlined" sx={{ mt: 0.75, mr: 0.5 }}
                label={`${v.type === 'RV' ? 'Receipt' : v.type === 'PV' ? 'Payment' : 'Voucher'} ${v.number} · ${inr(v.amount)}`} />)}
            </Box>
          )}
          {locked && <Alert severity="info" sx={{ mb: 1.5 }}>Already {cur.balance_type === 'ADVANCE' ? 'applied to bills' : 'settled'} by {cur.locked_by.join(', ')}. Reverse {cur.locked_by.length > 1 ? 'those vouchers' : 'that voucher'} before changing it.</Alert>}
          {elsewhere && <Alert severity="info" sx={{ mb: 1.5 }}>Already entered in {elsewhere.number} ({inr(elsewhere.amount)}) under Accounts → Opening Entries. Correct it there.</Alert>}
          {detail.legacy && !elsewhere && <Alert severity="warning" sx={{ mb: 1.5 }}>
            {detail.legacy.posted_as ? `An older opening balance is posted as ${detail.legacy.posted_as}.` : 'An older opening balance was typed but never posted to the ledger.'} Saving brings it onto the ledger correctly.
          </Alert>}
          {!elsewhere && <OpeningBalanceFields kind={kind} value={form} onChange={setForm} disabled={readOnly || saving} />}
          {cur && !readOnly && <TextField fullWidth size="small" sx={{ mt: 1.5 }} label="Reason for the change" value={reason} disabled={saving}
            onChange={(e) => setReason(e.target.value)} helperText="The posted entry is reversed and a corrected one is posted. Both stay on record." />}
          {detail.history.length > 0 && <Box sx={{ mt: 2 }}>
            <Typography variant="caption" fontWeight={800} color="text.secondary">HISTORY</Typography>
            {detail.history.map((h) => <Typography key={h.at} variant="caption" display="block" color="text.secondary">
              {new Date(h.at).toLocaleString()} · {h.actor || 'System'} · {h.summary}</Typography>)}
          </Box>}
        </>}
      </DialogContent>
      <DialogActions>
        {cur && !readOnly && (removing
          ? <Button color="error" variant="contained" disabled={saving} onClick={() => send({ amount: '0' })} sx={{ mr: 'auto' }}>Confirm removal</Button>
          : <Button color="error" disabled={saving} onClick={() => setRemoving(true)} sx={{ mr: 'auto' }}>Remove</Button>)}
        <Button onClick={onClose} disabled={saving}>{readOnly ? 'Close' : 'Cancel'}</Button>
        {!readOnly && detail && <Button variant="contained" onClick={save} disabled={saving} sx={{ fontWeight: 800 }}>{saving ? 'Saving…' : 'Save Opening Balance'}</Button>}
      </DialogActions>
    </Dialog>
  );
}
