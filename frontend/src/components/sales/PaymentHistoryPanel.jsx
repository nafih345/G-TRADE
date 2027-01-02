import React, { useCallback, useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import {
  Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Divider,
  IconButton, MenuItem, Stack, Table, TableBody, TableCell, TableHead, TableRow, TextField, Tooltip, Typography,
} from '@mui/material';
import {
  Add as AddIcon, Delete as RemoveIcon, Edit as EditIcon, History as HistoryIcon, Payments as PaymentsIcon,
} from '@mui/icons-material';
import PaymentModeDetails from '../common/PaymentModeDetails';
import { formatCurrency, formatDate } from '../../utils/localeFormat.js';
import { apiErrorMessage } from '../../utils/apiError';
import { notify } from '../../utils/notify';
import { ensureEditAccess } from '../../utils/editPermissions';
import {
  PAYMENT_MODES, describeCorrection, modeKeyOf, modeNeedsBank, planAddPayments, planCorrection, summaryTiles, toAmount,
} from '../../utils/paymentHistory';

const money = (v) => formatCurrency(toAmount(v));
const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const fieldError = (data) => {
  if (!data || typeof data !== 'object') return '';
  if (data.detail) return String(data.detail);
  const first = Object.values(data)[0];
  return Array.isArray(first) ? String(first[0]) : (typeof first === 'string' ? first : '');
};

/**
 * Update Invoice → Payment Details: every receipt saved on the bill (one row per payment, never
 * merged), a per-mode summary, Edit (correct pay mode / bank / reference / date, amount for
 * Administrator / Accountant), View History (the audit trail) and Add Payment (split over modes).
 *
 * Server: GET /api/sales/invoices/<id>/payment-history/, POST /api/sales/payments/<id>/correct/,
 * POST /api/sales/invoices/<id>/add-payments/ (backend apps/sales/payment_corrections.py).
 * `onChanged(history)` runs after every successful change so the list row can follow.
 */
export default function PaymentHistoryPanel({ invoiceId, invoiceRef = '', onChanged }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null);     // history row being corrected
  const [historyFor, setHistoryFor] = useState(null); // row whose audit trail is shown (or 'all')
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await axios.get(`/api/sales/invoices/${invoiceId}/payment-history/`, { __silentError: true });
      setData(res.data);
    } catch (err) {
      setError(apiErrorMessage(err, 'The payment history could not be loaded.'));
    } finally {
      setLoading(false);
    }
  }, [invoiceId]);

  useEffect(() => { load(); }, [load]);

  const applied = (next) => {
    setData(next);
    onChanged?.(next);
  };

  const startEdit = async (row) => {
    if (data?.permissions?.edit_needs_approval) {
      const ok = await ensureEditAccess({ module: 'sales', recordId: String(invoiceId), recordRef: invoiceRef });
      if (!ok) return;
    }
    setEditing(row);
  };

  if (loading && !data) {
    return <Box sx={{ py: 3, textAlign: 'center' }}><CircularProgress size={24} /></Box>;
  }
  if (error && !data) {
    return (
      <Alert severity="error" action={<Button size="small" onClick={load}>Retry</Button>}>{error}</Alert>
    );
  }
  const s = data?.summary || {};
  const perms = data?.permissions || {};
  const rows = data?.payments || [];
  const corrections = data?.corrections || [];
  const balanceDue = toAmount(s.balance_due);

  return (
    <Box>
      <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" sx={{ mb: 1.5 }}>
        {summaryTiles(s).map((t) => (
          <Box key={t.key} sx={{
            px: 1.5, py: 0.75, borderRadius: 2, border: '1px solid', minWidth: 112,
            borderColor: t.tone === 'warning' ? 'warning.light' : t.tone === 'success' ? 'success.light' : 'divider',
            bgcolor: t.tone === 'warning' ? '#fffbeb' : t.tone === 'success' ? '#f0fdf4' : '#f8fafc',
          }}>
            <Typography variant="caption" color="text.secondary" display="block">{t.label}</Typography>
            <Typography variant="body2" fontWeight={800}>{money(t.value)}</Typography>
          </Box>
        ))}
        <Box sx={{ px: 1.5, py: 0.75, borderRadius: 2, border: '1px solid', borderColor: 'divider', bgcolor: '#f8fafc' }}>
          <Typography variant="caption" color="text.secondary" display="block">Payments</Typography>
          <Typography variant="body2" fontWeight={800}>{s.payment_count || 0}</Typography>
        </Box>
      </Stack>

      {toAmount(s.advance_applied) > 0 && (
        <Alert severity="info" sx={{ mb: 1.5 }}>
          {money(s.advance_applied)} of Total Paid came from the customer's advance. It was received earlier, so it has no
          payment row here. Undo it by reversing its adjustment voucher in Accounts.
        </Alert>
      )}
      {toAmount(s.without_receipt) !== 0 && (
        <Alert severity="info" sx={{ mb: 1.5 }}>
          {money(s.without_receipt)} of Total Paid was recorded on this bill before payments were kept one by one,
          so it has no payment row (and no pay mode) to correct.
        </Alert>
      )}

      <Table size="small" sx={{ '& td, & th': { px: 1 } }}>
        <TableHead>
          <TableRow>
            <TableCell sx={{ fontWeight: 800 }}>Payment Date</TableCell>
            <TableCell sx={{ fontWeight: 800 }}>Payment</TableCell>
            <TableCell sx={{ fontWeight: 800 }}>Payment Method</TableCell>
            <TableCell sx={{ fontWeight: 800 }} align="right">Amount</TableCell>
            <TableCell sx={{ fontWeight: 800 }}>Reference / Transaction ID</TableCell>
            <TableCell sx={{ fontWeight: 800 }}>Status</TableCell>
            <TableCell sx={{ fontWeight: 800 }} align="right">Actions</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {rows.length === 0 && (
            <TableRow><TableCell colSpan={7}>
              <Typography variant="body2" color="text.secondary">No payments recorded on this bill yet.</Typography>
            </TableCell></TableRow>
          )}
          {rows.map((p) => (
            <TableRow key={p.id} hover>
              <TableCell>{p.payment_date ? formatDate(p.payment_date) : '—'}</TableCell>
              <TableCell>
                <Typography variant="body2" fontWeight={700}>{p.kind}</Typography>
                <Typography variant="caption" color="text.secondary">{p.receipt_no}</Typography>
              </TableCell>
              <TableCell>
                <Typography variant="body2" fontWeight={700}>{p.method}</Typography>
                {p.bank_account_name && <Typography variant="caption" color="text.secondary">{p.bank_account_name}</Typography>}
              </TableCell>
              <TableCell align="right" sx={{ fontWeight: 800 }}>{money(p.amount)}</TableCell>
              <TableCell>{p.reference_no || <Typography component="span" variant="caption" color="text.secondary">—</Typography>}</TableCell>
              <TableCell>
                <Chip size="small" label={p.status} color={p.is_live ? 'success' : 'default'} variant="outlined" />
                {p.corrections > 0 && <Chip size="small" label={`Corrected ×${p.corrections}`} color="info" sx={{ ml: 0.5 }} />}
              </TableCell>
              <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                <Tooltip title={p.editable ? 'Edit payment' : p.not_editable_reason}>
                  <span>
                    <IconButton size="small" color="primary" disabled={!p.editable || !perms.can_edit_method}
                      onClick={() => startEdit(p)} aria-label={`Edit payment ${p.receipt_no}`}>
                      <EditIcon fontSize="small" />
                    </IconButton>
                  </span>
                </Tooltip>
                <Tooltip title="View history">
                  <span>
                    <IconButton size="small" disabled={!p.corrections} onClick={() => setHistoryFor(p)}
                      aria-label={`History of payment ${p.receipt_no}`}>
                      <HistoryIcon fontSize="small" />
                    </IconButton>
                  </span>
                </Tooltip>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>

      <Stack direction="row" spacing={1} justifyContent="space-between" sx={{ mt: 1.5 }}>
        <Button size="small" startIcon={<HistoryIcon />} disabled={!corrections.length} onClick={() => setHistoryFor('all')}
          sx={{ textTransform: 'none', fontWeight: 700 }}>
          View Payment Audit History{corrections.length ? ` (${corrections.length})` : ''}
        </Button>
        {perms.can_add_payment && balanceDue > 0 && (
          <Button size="small" variant="contained" color="warning" startIcon={<AddIcon />} onClick={() => setAdding(true)}
            sx={{ textTransform: 'none', fontWeight: 700 }}>
            Add Payment ({money(balanceDue)} due)
          </Button>
        )}
      </Stack>

      {editing && (
        <PaymentEditDialog payment={editing} canEditAmount={!!perms.can_edit_amount}
          onClose={() => setEditing(null)}
          onSaved={(next) => { setEditing(null); applied(next); }}
          onStale={() => { setEditing(null); load(); }} />
      )}
      {historyFor && (
        <CorrectionHistoryDialog
          title={historyFor === 'all' ? 'Payment audit history' : `History — ${historyFor.receipt_no}`}
          rows={historyFor === 'all' ? corrections : corrections.filter((c) => c.payment === historyFor.id)}
          onClose={() => setHistoryFor(null)} />
      )}
      {adding && (
        <AddPaymentDialog invoiceId={invoiceId} balanceDue={balanceDue}
          onClose={() => setAdding(false)}
          onSaved={(next) => { setAdding(false); applied(next); }} />
      )}
    </Box>
  );
}

function PaymentEditDialog({ payment, canEditAmount, onClose, onSaved, onStale }) {
  const initialMode = PAYMENT_MODES.some((m) => m.key === modeKeyOf(payment.method)) ? modeKeyOf(payment.method) : 'cash';
  const [form, setForm] = useState({
    mode: initialMode, bankAccount: payment.bank_account || '', reference: payment.reference_no || '',
    paymentDate: payment.payment_date || todayIso(), amount: payment.amount, reason: '',
  });
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState('');
  const [touched, setTouched] = useState(false);
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const plan = useMemo(() => planCorrection(payment, form, { canEditAmount }), [payment, form, canEditAmount]);
  const errors = touched ? plan.errors : {};

  const save = async () => {
    setTouched(true);
    if (Object.keys(plan.errors).length || !plan.changed.length || saving) return;
    setSaving(true);
    setServerError('');
    try {
      const res = await axios.post(`/api/sales/payments/${payment.id}/correct/`, plan.body, { __silentError: true });
      notify(`Payment ${payment.receipt_no} updated — ${plan.changed.includes('amount') ? 'amount' : 'method'} corrected, no new payment created.`, 'success');
      onSaved(res.data);
    } catch (err) {
      const body = err?.response?.data;
      if (err?.response?.status === 409 && body?.code === 'stale') {
        notify(fieldError(body), 'warning');
        onStale();
        return;
      }
      setServerError(fieldError(body) || apiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onClose={saving ? undefined : onClose} maxWidth="xs" fullWidth PaperProps={{ sx: { borderRadius: 3 }, 'data-own-enter': true }}>
      <DialogTitle sx={{ fontWeight: 800 }}>Edit Payment — {payment.receipt_no}</DialogTitle>
      <Divider />
      <DialogContent sx={{ pt: 2 }}>
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1.5 }}>
          Saved as {payment.method} · {money(payment.amount)} on {formatDate(payment.payment_date)}.
          Correcting it updates this payment and its accounts entry; it does not add a payment.
        </Typography>
        <Stack spacing={1.75}>
          <TextField select size="small" label="Payment Method" value={form.mode} error={!!errors.method}
            helperText={errors.method} onChange={(e) => set({ mode: e.target.value })} autoFocus>
            {PAYMENT_MODES.map((m) => <MenuItem key={m.key} value={m.key}>{m.label}</MenuItem>)}
          </TextField>
          {modeNeedsBank(form.mode) && (
            <Box>
              <PaymentModeDetails method={form.mode === 'bank' ? 'Bank Transfer' : form.mode.toUpperCase()} required
                bankAccount={form.bankAccount} onBankAccountChange={(id) => set({ bankAccount: id || '' })}
                reference={form.reference} onReferenceChange={(v) => set({ reference: v })} />
              {errors.bank_account && <Typography variant="caption" color="error">{errors.bank_account}</Typography>}
            </Box>
          )}
          <TextField size="small" type="number" label="Payment Amount" value={form.amount}
            disabled={!canEditAmount} error={!!errors.amount}
            helperText={errors.amount || (!canEditAmount ? 'Only an Administrator or Accountant can change the amount.' : '')}
            onChange={(e) => set({ amount: e.target.value })} inputProps={{ min: 0, step: '0.01' }} />
          <TextField size="small" type="date" label="Payment Date" InputLabelProps={{ shrink: true }}
            value={form.paymentDate} error={!!errors.payment_date}
            helperText={errors.payment_date || 'Keeps the original date unless you change it. The invoice date is not changed.'}
            inputProps={{ max: todayIso() }} onChange={(e) => set({ paymentDate: e.target.value })} />
          <TextField size="small" label="Reason for correction" value={form.reason} error={!!errors.reason}
            helperText={errors.reason || 'Required when the amount or date changes.'} multiline minRows={1}
            onChange={(e) => set({ reason: e.target.value })} inputProps={{ maxLength: 500 }} />
        </Stack>
        {touched && !plan.changed.length && <Alert severity="info" sx={{ mt: 2 }}>Nothing has been changed.</Alert>}
        {serverError && <Alert severity="error" sx={{ mt: 2 }}>{serverError}</Alert>}
      </DialogContent>
      <DialogActions sx={{ p: 2 }}>
        <Button onClick={onClose} disabled={saving}>Cancel</Button>
        <Button variant="contained" onClick={save} disabled={saving} sx={{ fontWeight: 700 }}
          startIcon={saving ? <CircularProgress size={16} color="inherit" /> : <EditIcon />}>
          Update Payment
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function CorrectionHistoryDialog({ title, rows, onClose }) {
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth PaperProps={{ sx: { borderRadius: 3 } }}>
      <DialogTitle sx={{ fontWeight: 800 }}>{title}</DialogTitle>
      <Divider />
      <DialogContent>
        {!rows.length && <Typography variant="body2" color="text.secondary">No corrections recorded.</Typography>}
        <Table size="small">
          {rows.length > 0 && (
            <TableHead>
              <TableRow>
                <TableCell sx={{ fontWeight: 800 }}>Corrected</TableCell>
                <TableCell sx={{ fontWeight: 800 }}>Payment</TableCell>
                <TableCell sx={{ fontWeight: 800 }}>Change</TableCell>
                <TableCell sx={{ fontWeight: 800 }}>Reason</TableCell>
                <TableCell sx={{ fontWeight: 800 }}>Accounts</TableCell>
              </TableRow>
            </TableHead>
          )}
          <TableBody>
            {rows.map((c) => (
              <TableRow key={c.id}>
                <TableCell>
                  <Typography variant="body2">{new Date(c.corrected_at).toLocaleString()}</Typography>
                  <Typography variant="caption" color="text.secondary">by {c.corrected_by || '—'}</Typography>
                </TableCell>
                <TableCell>{c.receipt_no}</TableCell>
                <TableCell>{describeCorrection(c, money)}</TableCell>
                <TableCell>{c.reason || '—'}</TableCell>
                <TableCell>
                  <Typography variant="caption" display="block">Was {c.old_entry_number || '—'}</Typography>
                  {c.reversal_entry_number && <Typography variant="caption" display="block">Reversed by {c.reversal_entry_number}</Typography>}
                  <Typography variant="caption" display="block">Now {c.new_entry_number || '—'}</Typography>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>
    </Dialog>
  );
}

const blankLine = (mode = 'cash') => ({ key: Math.random().toString(36).slice(2), mode, amount: '', bankAccount: '', reference: '' });

function AddPaymentDialog({ invoiceId, balanceDue, onClose, onSaved }) {
  const [lines, setLines] = useState(() => [{ ...blankLine('cash'), amount: String(balanceDue) }]);
  const [paymentDate, setPaymentDate] = useState(todayIso());
  const [saving, setSaving] = useState(false);
  const [touched, setTouched] = useState(false);
  const [serverError, setServerError] = useState('');
  const plan = useMemo(() => planAddPayments(lines, balanceDue, { paymentDate }), [lines, balanceDue, paymentDate]);
  const setLine = (key, patch) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const unused = PAYMENT_MODES.find((m) => !lines.some((l) => l.mode === m.key));

  const save = async () => {
    setTouched(true);
    if (plan.errors.length || saving) return;
    setSaving(true);
    setServerError('');
    try {
      const res = await axios.post(`/api/sales/invoices/${invoiceId}/add-payments/`, plan.payload, { __silentError: true });
      notify(`${plan.lines.length > 1 ? `${plan.lines.length} payments` : 'Payment'} of ${money(plan.total)} recorded.`, 'success');
      onSaved(res.data);
    } catch (err) {
      setServerError(fieldError(err?.response?.data) || apiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onClose={saving ? undefined : onClose} maxWidth="sm" fullWidth PaperProps={{ sx: { borderRadius: 3 }, 'data-own-enter': true }}>
      <DialogTitle sx={{ fontWeight: 800, display: 'flex', alignItems: 'center', gap: 1 }}>
        <PaymentsIcon color="warning" /> Add Payment
      </DialogTitle>
      <Divider />
      <DialogContent sx={{ pt: 2 }}>
        <Typography variant="body2" sx={{ mb: 1.5 }}>Balance due <b>{money(balanceDue)}</b>. Split it over several methods if the customer paid that way.</Typography>
        <Stack spacing={1.5}>
          {lines.map((l) => (
            <Box key={l.key} sx={{ p: 1.25, border: '1px solid', borderColor: 'divider', borderRadius: 2 }}>
              <Stack direction="row" spacing={1} alignItems="flex-start">
                <TextField select size="small" label="Method" value={l.mode} sx={{ width: 160 }}
                  onChange={(e) => setLine(l.key, { mode: e.target.value, bankAccount: '' })}>
                  {PAYMENT_MODES.map((m) => <MenuItem key={m.key} value={m.key}>{m.label}</MenuItem>)}
                </TextField>
                <TextField size="small" type="number" label="Amount" value={l.amount} sx={{ flex: 1 }}
                  inputProps={{ min: 0, step: '0.01' }} onChange={(e) => setLine(l.key, { amount: e.target.value })} />
                <IconButton size="small" disabled={lines.length === 1} aria-label="Remove method"
                  onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}><RemoveIcon fontSize="small" /></IconButton>
              </Stack>
              {modeNeedsBank(l.mode) && (
                <PaymentModeDetails method={l.mode === 'bank' ? 'Bank Transfer' : l.mode.toUpperCase()} required sx={{ mt: 1 }}
                  bankAccount={l.bankAccount} onBankAccountChange={(id) => setLine(l.key, { bankAccount: id || '' })}
                  reference={l.reference} onReferenceChange={(v) => setLine(l.key, { reference: v })} />
              )}
            </Box>
          ))}
        </Stack>
        <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mt: 1.5 }}>
          <Button size="small" startIcon={<AddIcon />} disabled={!unused} onClick={() => setLines((ls) => [...ls, blankLine(unused.key)])}
            sx={{ textTransform: 'none', fontWeight: 700 }}>Add another method</Button>
          <Typography variant="subtitle2" fontWeight={800}>Total Received: {money(plan.total)}</Typography>
        </Stack>
        <TextField size="small" type="date" label="Payment Date" InputLabelProps={{ shrink: true }} sx={{ mt: 2 }}
          value={paymentDate} inputProps={{ max: todayIso() }} onChange={(e) => setPaymentDate(e.target.value)} />
        {touched && plan.errors.length > 0 && <Alert severity="warning" sx={{ mt: 2 }}>{plan.errors.join(' ')}</Alert>}
        {serverError && <Alert severity="error" sx={{ mt: 2 }}>{serverError}</Alert>}
      </DialogContent>
      <DialogActions sx={{ p: 2 }}>
        <Button onClick={onClose} disabled={saving}>Cancel</Button>
        <Button variant="contained" color="warning" onClick={save} disabled={saving} sx={{ fontWeight: 700 }}
          startIcon={saving ? <CircularProgress size={16} color="inherit" /> : <PaymentsIcon />}>
          Record {money(plan.total)}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
