// Shared pieces of the Windows Local Subscriptions console: the payment form (wizard, renew,
// upgrade, record payment), the payments table with its update dialog, and a subscription's
// installations. Amounts shown here are a display mirror; the server recomputes and stores them.
import React, { useState } from 'react';
import axios from 'axios';
import {
  Alert, Box, Button, Checkbox, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
  FormControlLabel, Grid, IconButton, MenuItem, Stack, Table, TableBody, TableCell, TableHead, TableRow, TextField,
  Tooltip, Typography,
} from '@mui/material';
import { ContentCopy as CopyIcon } from '@mui/icons-material';
import { apiErrorMessage } from '../../../utils/apiError';
import { notify } from '../../../utils/notify';
import { copy, fmtDate, fmtDateTime, isReauth } from '../clientApi';
import {
  INSTALLATION_STATUS, LIC_API, PAID_STATUSES, PAYMENT_STATUS, needsException, paymentAmounts, priceText, shortInstall,
} from './licenceApi';

const FALLBACK_STATUSES = Object.entries(PAYMENT_STATUS).map(([key, v]) => ({ key, label: v.label }));
const FALLBACK_METHODS = ['CASH', 'UPI', 'BANK_TRANSFER', 'CARD', 'CHEQUE', 'OTHER'].map((key) => ({ key, label: key }));

export const money = (value, currency) => priceText(value ?? 0, currency);

export function PaymentStatusChip({ status }) {
  if (!status) return null;
  const meta = PAYMENT_STATUS[status] || { label: status, color: 'default' };
  return <Chip size="small" variant="outlined" label={meta.label} color={meta.color} />;
}

/** Price / discount / tax / status / method / reference / date / notes, plus the approval for a
 *  pending payment (Trial or Exception with a reason). `exception` = { kind, reason } or null. */
export function PaymentFields({
  catalog, value, onChange, errors = {}, disabled, exception, onExceptionChange, exceptionKinds = ['EXCEPTION'],
  trialActive = false,
}) {
  const set = (patch) => onChange({ ...value, ...patch });
  const a = paymentAmounts(value.plan_price, value.discount, value.tax_percent, value.tax_inclusive);
  const statuses = catalog?.payment_statuses?.length ? catalog.payment_statuses : FALLBACK_STATUSES;
  const methods = catalog?.payment_methods?.length ? catalog.payment_methods : FALLBACK_METHODS;
  const paid = PAID_STATUSES.includes(value.status);
  const err = (k) => errors[k] || a.errors[k];
  const tf = (key, label, props = {}) => (
    <TextField fullWidth size="small" label={label} value={value[key] ?? ''} disabled={disabled}
      onChange={(e) => set({ [key]: e.target.value })} error={Boolean(err(key))} helperText={err(key) || props.helperText || ' '}
      {...props} />
  );
  const pending = needsException(value);
  return (
    <Box aria-label="Payment">
      <Grid container columnSpacing={2}>
        <Grid item xs={6} sm={3}>{tf('plan_price', `Plan price (${value.currency})`, { type: 'number', inputProps: { min: 0, step: '0.01' } })}</Grid>
        <Grid item xs={6} sm={3}>{tf('discount', 'Discount', { type: 'number', inputProps: { min: 0, step: '0.01' } })}</Grid>
        <Grid item xs={6} sm={3}>{tf('tax_percent', `${value.tax_label || 'Tax'} %`, { type: 'number', inputProps: { min: 0, max: 100, step: '0.01' } })}</Grid>
        <Grid item xs={6} sm={3}>
          <FormControlLabel control={<Checkbox size="small" checked={Boolean(value.tax_inclusive)} disabled={disabled}
            onChange={(e) => set({ tax_inclusive: e.target.checked })} />} label={<Typography variant="body2">Price includes tax</Typography>} />
        </Grid>
      </Grid>
      <Box sx={{ display: 'flex', gap: 3, flexWrap: 'wrap', mb: 1.5, p: 1, bgcolor: 'action.hover', borderRadius: 1, fontSize: 14 }}
        data-testid="payment-totals">
        <span>Taxable: <b>{money(a.taxable, value.currency)}</b></span>
        <span>{value.tax_label || 'Tax'}: <b>{money(a.tax_amount, value.currency)}</b></span>
        <span>Final amount: <b>{money(a.total, value.currency)}</b></span>
      </Box>
      <Grid container columnSpacing={2}>
        <Grid item xs={12} sm={4}>
          {tf('status', 'Payment status', {
            select: true,
            children: statuses.filter((s) => s.key !== 'REFUNDED').map((s) => <MenuItem key={s.key} value={s.key}>{s.label}</MenuItem>),
          })}
        </Grid>
        {paid && (
          <>
            <Grid item xs={12} sm={4}>
              {tf('method', 'Payment method', {
                select: true, children: methods.map((m) => <MenuItem key={m.key} value={m.key}>{m.label}</MenuItem>),
              })}
            </Grid>
            <Grid item xs={12} sm={4}>{tf('paid_on', 'Payment date', { type: 'date', InputLabelProps: { shrink: true }, helperText: 'Blank = today' })}</Grid>
          </>
        )}
        {value.status === 'PARTIAL' && (
          <Grid item xs={12} sm={4}>{tf('amount_paid', 'Amount received', { type: 'number', inputProps: { min: 0, step: '0.01' } })}</Grid>
        )}
        {paid && <Grid item xs={12} sm={value.status === 'PARTIAL' ? 8 : 12}>{tf('reference', 'Transaction / reference no.', { inputProps: { maxLength: 120 } })}</Grid>}
        <Grid item xs={12}>{tf('notes', 'Payment notes', { multiline: true, minRows: 1, inputProps: { maxLength: 2000 } })}</Grid>
      </Grid>
      {pending && onExceptionChange && !trialActive && (
        <Box sx={{ border: 1, borderColor: 'warning.main', borderRadius: 1, p: 1.5 }}>
          <Typography variant="body2" sx={{ mb: 1 }}>
            Payment of <b>{money(a.total, value.currency)}</b> is pending. The licence is generated only after the payment is
            recorded, or when you approve activation before payment.
          </Typography>
          <FormControlLabel control={(
            <Checkbox size="small" checked={Boolean(exception)} disabled={disabled}
              onChange={(e) => onExceptionChange(e.target.checked ? { kind: exceptionKinds[exceptionKinds.length - 1], reason: '' } : null)} />
          )} label={<Typography variant="body2">Approve activation before payment</Typography>} />
          {exception && (
            <Grid container columnSpacing={2}>
              {exceptionKinds.length > 1 && (
                <Grid item xs={12} sm={4}>
                  <TextField select fullWidth size="small" label="Approved as" value={exception.kind} disabled={disabled}
                    onChange={(e) => onExceptionChange({ ...exception, kind: e.target.value })}>
                    {exceptionKinds.map((k) => <MenuItem key={k} value={k}>{k === 'TRIAL' ? 'Trial' : 'Exception'}</MenuItem>)}
                  </TextField>
                </Grid>
              )}
              <Grid item xs={12} sm={exceptionKinds.length > 1 ? 8 : 12}>
                <TextField fullWidth size="small" label="Reason (kept in the audit history)" value={exception.reason}
                  disabled={disabled} onChange={(e) => onExceptionChange({ ...exception, reason: e.target.value })}
                  error={Boolean(errors.payment_exception)} helperText={errors.payment_exception || ' '} inputProps={{ maxLength: 1000 }} />
              </Grid>
            </Grid>
          )}
        </Box>
      )}
      {pending && trialActive && (
        <Alert severity="info">Trial: the licence is generated now; the payment stays pending until you record it.</Alert>
      )}
    </Box>
  );
}

function PaymentUpdateDialog({ catalog, payment, onClose, onSaved }) {
  const [form, setForm] = useState({
    status: payment.status === 'PENDING' ? 'PAID' : payment.status, amount_paid: payment.amount_paid || '',
    method: payment.method || '', reference: payment.reference || '', paid_on: payment.paid_on || '', notes: payment.notes || '',
    reason: '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const methods = catalog?.payment_methods?.length ? catalog.payment_methods : FALLBACK_METHODS;
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const save = async () => {
    setBusy(true); setError('');
    try {
      const body = { status: form.status, method: form.method, reference: form.reference, notes: form.notes, reason: form.reason };
      if (form.status === 'PARTIAL' || form.status === 'REFUNDED') body.amount_paid = String(form.amount_paid || 0);
      if (form.paid_on) body.paid_on = form.paid_on;
      const { data } = await axios.patch(`${LIC_API}payments/${payment.id}/`, body);
      onSaved(data);
    } catch (err) {
      if (!isReauth(err)) setError(apiErrorMessage(err, 'The payment could not be updated.'));
    } finally {
      setBusy(false);
    }
  };
  const statuses = ['PENDING', 'PAID', 'PARTIAL', 'COMPLIMENTARY', 'REFUNDED'];
  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth aria-labelledby="payment-update-title">
      <DialogTitle id="payment-update-title">Update payment · {payment.lic_id}</DialogTitle>
      <DialogContent dividers>
        <Typography variant="body2" sx={{ mb: 2 }}>
          {payment.client_name} · {payment.kind} · total <b>{money(payment.total, payment.currency)}</b>
          {' '}· received {money(payment.amount_paid, payment.currency)}
        </Typography>
        <Grid container columnSpacing={2}>
          <Grid item xs={12} sm={6}>
            <TextField select fullWidth size="small" label="Status" value={form.status} onChange={(e) => set('status', e.target.value)} helperText=" ">
              {statuses.map((s) => <MenuItem key={s} value={s}>{PAYMENT_STATUS[s].label}</MenuItem>)}
            </TextField>
          </Grid>
          {(form.status === 'PARTIAL' || form.status === 'REFUNDED') && (
            <Grid item xs={12} sm={6}>
              <TextField fullWidth size="small" type="number" label={form.status === 'REFUNDED' ? 'Amount refunded' : 'Amount received'}
                value={form.amount_paid} onChange={(e) => set('amount_paid', e.target.value)} helperText=" " />
            </Grid>
          )}
          {PAID_STATUSES.includes(form.status) && (
            <>
              <Grid item xs={12} sm={6}>
                <TextField select fullWidth size="small" label="Method" value={form.method} onChange={(e) => set('method', e.target.value)} helperText=" ">
                  {methods.map((m) => <MenuItem key={m.key} value={m.key}>{m.label}</MenuItem>)}
                </TextField>
              </Grid>
              <Grid item xs={12} sm={6}>
                <TextField fullWidth size="small" type="date" label="Payment date" InputLabelProps={{ shrink: true }}
                  value={form.paid_on} onChange={(e) => set('paid_on', e.target.value)} helperText="Blank = today" />
              </Grid>
              <Grid item xs={12}>
                <TextField fullWidth size="small" label="Reference" value={form.reference} onChange={(e) => set('reference', e.target.value)} helperText=" " />
              </Grid>
            </>
          )}
          <Grid item xs={12}>
            <TextField fullWidth size="small" label="Notes" value={form.notes} onChange={(e) => set('notes', e.target.value)} helperText=" " />
          </Grid>
          <Grid item xs={12}>
            <TextField fullWidth size="small" label={form.status === 'REFUNDED' ? 'Reason for the refund (required)' : 'Reason (optional)'}
              value={form.reason} onChange={(e) => set('reason', e.target.value)} />
          </Grid>
        </Grid>
        {error && <Alert severity="error" sx={{ mt: 2 }}>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="contained" onClick={save} disabled={busy} startIcon={busy ? <CircularProgress size={16} color="inherit" /> : null}>
          Save payment
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** Payments (newest first) with an Update action for open / paid rows. */
export function PaymentsTable({ catalog, rows, onChanged, showClient = true }) {
  const [editing, setEditing] = useState(null);
  return (
    <>
      <Table size="small" aria-label="Payments">
        <TableHead>
          <TableRow sx={{ '& th': { fontWeight: 700, whiteSpace: 'nowrap' } }}>
            <TableCell>Date</TableCell>{showClient && <TableCell>Client</TableCell>}<TableCell>Subscription</TableCell>
            <TableCell>Type</TableCell><TableCell align="right">Total</TableCell><TableCell align="right">Received</TableCell>
            <TableCell align="right">Balance</TableCell><TableCell>Status</TableCell><TableCell>Method / ref.</TableCell>
            <TableCell>By</TableCell><TableCell />
          </TableRow>
        </TableHead>
        <TableBody>
          {(rows || []).map((p) => (
            <TableRow key={p.id}>
              <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmtDate(p.paid_on || p.created_at)}</TableCell>
              {showClient && <TableCell>{p.client_name}<Typography variant="caption" display="block" color="text.secondary">{p.client_code}</Typography></TableCell>}
              <TableCell sx={{ fontFamily: 'monospace', whiteSpace: 'nowrap' }}>{p.lic_id}</TableCell>
              <TableCell>{p.kind}</TableCell>
              <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>{money(p.total, p.currency)}</TableCell>
              <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>{money(p.amount_paid, p.currency)}</TableCell>
              <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>{Number(p.balance) ? money(p.balance, p.currency) : '—'}</TableCell>
              <TableCell>
                <PaymentStatusChip status={p.status} />
                {p.exception_kind && (
                  <Tooltip title={p.exception_reason || ''}><Chip size="small" sx={{ ml: 0.5 }} label={p.exception_kind === 'TRIAL' ? 'Trial' : 'Exception'} /></Tooltip>
                )}
              </TableCell>
              <TableCell>{[p.method, p.reference].filter(Boolean).join(' · ') || '—'}</TableCell>
              <TableCell sx={{ whiteSpace: 'nowrap' }}>{p.updated_by || p.created_by}</TableCell>
              <TableCell align="right">
                {p.status !== 'REFUNDED' && <Button size="small" onClick={() => setEditing(p)}>Update</Button>}
              </TableCell>
            </TableRow>
          ))}
          {!(rows || []).length && (
            <TableRow><TableCell colSpan={11} align="center" sx={{ py: 3, color: 'text.secondary' }}>No payments recorded.</TableCell></TableRow>
          )}
        </TableBody>
      </Table>
      {editing && (
        <PaymentUpdateDialog catalog={catalog} payment={editing} onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); notify('Payment updated.', 'success'); onChanged?.(); }} />
      )}
    </>
  );
}

/** A subscription's installations: the primary binding plus additional PCs with their own keys. */
export function InstallationsTable({ rows, onChanged, canRelease = true, showLicence = false }) {
  const [releasing, setReleasing] = useState(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const copyKey = async (row) => {
    try {
      const { data } = await axios.post(`${LIC_API}installations/${row.id}/key/`, {});
      copy(data.key);
    } catch (err) {
      if (!isReauth(err)) notify(apiErrorMessage(err, 'Could not read the key.'), 'error');
    }
  };
  const release = async () => {
    setBusy(true);
    try {
      await axios.post(`${LIC_API}installations/${releasing.id}/release/`, { reason });
      notify('Installation released.', 'success');
      setReleasing(null); setReason('');
      onChanged?.();
    } catch (err) {
      if (!isReauth(err)) notify(apiErrorMessage(err, 'Could not release the installation.'), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Table size="small" aria-label="Installations">
        <TableHead>
          <TableRow sx={{ '& th': { fontWeight: 700, whiteSpace: 'nowrap' } }}>
            {showLicence && <TableCell>Subscription</TableCell>}
            <TableCell>Installation</TableCell><TableCell>Name / device</TableCell><TableCell>Installed</TableCell>
            <TableCell>Status</TableCell><TableCell>Activated</TableCell><TableCell>Last check-in</TableCell><TableCell />
          </TableRow>
        </TableHead>
        <TableBody>
          {(rows || []).map((r) => {
            const st = INSTALLATION_STATUS[r.status] || { label: r.status, color: 'default' };
            return (
              <TableRow key={r.id || `primary-${r.install_id}`}>
                {showLicence && <TableCell sx={{ fontFamily: 'monospace' }}>{r.lic_id}</TableCell>}
                <TableCell title={r.install_id} sx={{ whiteSpace: 'nowrap' }}>
                  {shortInstall(r.install_id)} {r.primary && <Chip size="small" label="Primary" sx={{ ml: 0.5 }} />}
                </TableCell>
                <TableCell>{[r.name, r.device_name].filter(Boolean).join(' · ') || '—'}</TableCell>
                <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmtDate(r.installed_on)}</TableCell>
                <TableCell><Chip size="small" variant="outlined" label={st.label} color={st.color} /></TableCell>
                <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmtDateTime(r.activated_at)}</TableCell>
                <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmtDateTime(r.last_checkin_at)}</TableCell>
                <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                  {!r.primary && r.key_available && (
                    <Tooltip title="Copy this installation's licence key">
                      <IconButton size="small" aria-label={`Copy key for installation ${shortInstall(r.install_id)}`} onClick={() => copyKey(r)}>
                        <CopyIcon fontSize="inherit" />
                      </IconButton>
                    </Tooltip>
                  )}
                  {canRelease && !r.primary && r.status === 'APPROVED' && (
                    <Button size="small" color="warning" onClick={() => setReleasing(r)}>Release</Button>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
          {!(rows || []).length && (
            <TableRow><TableCell colSpan={showLicence ? 8 : 7} align="center" sx={{ py: 3, color: 'text.secondary' }}>No installation registered yet.</TableCell></TableRow>
          )}
        </TableBody>
      </Table>
      {releasing && (
        <Dialog open onClose={busy ? undefined : () => setReleasing(null)} maxWidth="xs" fullWidth>
          <DialogTitle>Release installation {shortInstall(releasing.install_id)}</DialogTitle>
          <DialogContent dividers>
            <Typography variant="body2" sx={{ mb: 2 }}>
              Frees one installation slot. The PC&apos;s data is never touched. Its key keeps working offline until it expires
              or the PC checks in online.
            </Typography>
            <TextField fullWidth size="small" autoFocus label="Reason (required)" value={reason} onChange={(e) => setReason(e.target.value)} />
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setReleasing(null)} disabled={busy}>Cancel</Button>
            <Button color="warning" variant="contained" onClick={release} disabled={busy || reason.trim().length < 3}>Release</Button>
          </DialogActions>
        </Dialog>
      )}
    </>
  );
}

export function Stat({ label, value, tone, hint, onClick }) {
  return (
    <Box onClick={onClick} title={hint}
      sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 1.5, minWidth: 140, flex: '1 1 140px', cursor: onClick ? 'pointer' : 'default',
        '&:hover': onClick ? { bgcolor: 'action.hover' } : undefined }}>
      <Typography variant="caption" color="text.secondary">{label}</Typography>
      <Typography variant="h6" fontWeight={800} color={tone || 'text.primary'}>{value}</Typography>
    </Box>
  );
}

export const moneyByCurrency = (bucket) => {
  const entries = Object.entries(bucket || {});
  if (!entries.length) return money(0, 'INR');
  return entries.map(([cur, amount]) => money(amount, cur)).join(' + ');
};

export const Row = ({ children }) => <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} flexWrap="wrap" useFlexGap>{children}</Stack>;
