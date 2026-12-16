// Windows Local Subscriptions console tabs (cloud vendor console, /superadmin/licences):
// Dashboard, Installation Requests, Payments, Drafts, Reminders and Settings. Every number comes
// from the server (vendor_licensing/subscriptions.py); nothing here decides a rule.
import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import {
  Alert, Box, Button, Card, Checkbox, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
  FormControlLabel, Grid, IconButton, InputAdornment, LinearProgress, MenuItem, Stack, Table, TableBody, TableCell,
  TableContainer, TableHead, TableRow, TextField, Tooltip, Typography,
} from '@mui/material';
import { Delete as DeleteIcon, Refresh as RefreshIcon, Search as SearchIcon } from '@mui/icons-material';
import { apiErrorMessage } from '../../../utils/apiError';
import { notify } from '../../../utils/notify';
import { fmtDate, fmtDateTime, isReauth } from '../clientApi';
import { INSTALLATION_STATUS, LIC_API, PAYMENT_STATUS, shortInstall } from './licenceApi';
import { PaymentStatusChip, PaymentsTable, Stat, moneyByCurrency } from './SubscriptionParts';
import KeyReveal from './KeyReveal';

const REMINDER_LABEL = { UPCOMING: 'Expiring soon', EXPIRED: 'Expired', GRACE_ENDED: 'Grace period ended' };

export function DashboardTab({ onOpenLicence, onGo, refreshSignal }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(() => axios.get(`${LIC_API}dashboard/`).then(({ data }) => { setD(data); setError(''); })
    .catch((err) => setError(apiErrorMessage(err, 'Could not load the dashboard.'))), []);
  useEffect(() => { load(); }, [load, refreshSignal]);
  if (error) return <Alert severity="error">{error}</Alert>;
  if (!d) return <LinearProgress />;
  const c = d.counts;
  const list = (rows, empty, overdue) => (
    <Table size="small">
      <TableHead><TableRow><TableCell>Client</TableCell><TableCell>Subscription</TableCell><TableCell>Expiry</TableCell><TableCell>Payment</TableCell></TableRow></TableHead>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={r.id} hover sx={{ cursor: 'pointer' }} onClick={() => onOpenLicence(r.id)}>
            <TableCell>{r.client_name}{r.trial && <Chip size="small" label="Trial" sx={{ ml: 1 }} />}</TableCell>
            <TableCell sx={{ fontFamily: 'monospace' }}>{r.lic_id}<Typography variant="caption" display="block" color="text.secondary" sx={{ fontFamily: 'inherit' }}>{r.plan}</Typography></TableCell>
            <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmtDate(r.expires_on)}
              <Typography variant="caption" display="block" color={overdue ? 'error.main' : 'warning.main'}>
                {overdue ? `${-r.days_left} days ago` : (r.days_left === 0 ? 'today' : `in ${r.days_left} days`)}
              </Typography>
            </TableCell>
            <TableCell><PaymentStatusChip status={r.payment_status} /></TableCell>
          </TableRow>
        ))}
        {!rows.length && <TableRow><TableCell colSpan={4} align="center" sx={{ py: 2, color: 'text.secondary' }}>{empty}</TableCell></TableRow>}
      </TableBody>
    </Table>
  );
  return (
    <Box data-testid="subscriptions-dashboard">
      <Stack direction="row" flexWrap="wrap" useFlexGap spacing={1.5} sx={{ mb: 2 }}>
        <Stat label="Clients" value={d.clients_total} onClick={() => onGo('clients')} />
        <Stat label="Active subscriptions" value={c.active} tone="success.main" onClick={() => onGo('subscriptions', { status: 'ACTIVE' })} />
        <Stat label="Paid" value={c.paid_active} hint="Active, not trial, not free" />
        <Stat label="Trial" value={c.trial} onClick={() => onGo('subscriptions', { trial: 'true' })} />
        <Stat label="Free" value={c.free} onClick={() => onGo('subscriptions', { cycle: 'FREE' })} />
        <Stat label="Lifetime" value={c.lifetime} onClick={() => onGo('subscriptions', { cycle: 'LIFETIME' })} />
        <Stat label={`Expiring (${Math.max(...(d.reminder_days || [30]))} days)`} value={d.expiring.length} tone="warning.main" />
        <Stat label="In grace period" value={c.in_grace} tone="warning.main" />
        <Stat label="Expired" value={c.expired} tone="error.main" onClick={() => onGo('subscriptions', { status: 'EXPIRED' })} />
        <Stat label="Suspended" value={c.suspended} onClick={() => onGo('subscriptions', { status: 'SUSPENDED' })} />
        <Stat label="Revoked" value={c.revoked} onClick={() => onGo('subscriptions', { status: 'REVOKED' })} />
        <Stat label="Not activated yet" value={c.pending_activation} onClick={() => onGo('subscriptions', { activation: 'NOT_ACTIVATED' })} />
        <Stat label="Installation requests" value={d.pending_installation_requests} tone={d.pending_installation_requests ? 'warning.main' : undefined} onClick={() => onGo('requests')} />
        <Stat label="Pending payments" value={d.pending_payments.count} hint={moneyByCurrency(d.pending_payments.due)} onClick={() => onGo('payments')} />
        <Stat label="Drafts" value={d.drafts} onClick={() => onGo('drafts')} />
      </Stack>
      <Stack direction="row" flexWrap="wrap" useFlexGap spacing={1.5} sx={{ mb: 3 }}>
        <Stat label={`Revenue — ${d.revenue.month_label}`} value={moneyByCurrency(d.revenue.month)} />
        <Stat label={`Revenue — ${d.revenue.year_label}`} value={moneyByCurrency(d.revenue.year)} />
        <Stat label="Amount due" value={moneyByCurrency(d.pending_payments.due)} tone={d.pending_payments.count ? 'warning.main' : undefined} />
      </Stack>
      <Grid container spacing={2}>
        <Grid item xs={12} md={6}>
          <Card variant="outlined" sx={{ p: 1.5 }}>
            <Typography variant="subtitle2" fontWeight={700} gutterBottom>Expiring soon</Typography>
            {list(d.expiring, 'Nothing expires in the reminder window.')}
          </Card>
        </Grid>
        <Grid item xs={12} md={6}>
          <Card variant="outlined" sx={{ p: 1.5 }}>
            <Typography variant="subtitle2" fontWeight={700} gutterBottom>Expired — in grace period</Typography>
            {list(d.in_grace, 'No subscription is in its grace period.', true)}
          </Card>
        </Grid>
      </Grid>
    </Box>
  );
}

function ApproveDialog({ row, onClose, onDone }) {
  const [search, setSearch] = useState(row.client_code || row.lic_id || '');
  const [options, setOptions] = useState([]);
  const [licenceId, setLicenceId] = useState(row.licence_id || '');
  const [meta, setMeta] = useState({ name: row.name || '', device_name: row.device_name || '', installed_on: row.installed_on || '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  useEffect(() => {
    const t = setTimeout(() => {
      axios.get(`${LIC_API}licences/`, { params: { search: search.trim() || undefined, edition: 'WINDOWS_LOCAL', page_size: 25 } })
        .then(({ data }) => setOptions(data.results || [])).catch(() => setOptions([]));
    }, 250);
    return () => clearTimeout(t);
  }, [search]);
  const approve = async () => {
    setBusy(true); setError('');
    try {
      const { data } = await axios.post(`${LIC_API}installation-requests/${row.id}/approve/`, { licence_id: licenceId, ...meta, installed_on: meta.installed_on || undefined });
      setResult(data);
      onDone();
    } catch (err) {
      if (!isReauth(err)) setError(apiErrorMessage(err, 'The request could not be approved.'));
    } finally {
      setBusy(false);
    }
  };
  if (result) {
    const key = result.installation_key || result.key;
    return (
      <Dialog open onClose={onClose} maxWidth="md" fullWidth>
        <DialogTitle>Installation approved — {result.lic_id}</DialogTitle>
        <DialogContent dividers>
          {key ? <KeyReveal licence={result} keyText={key} note="Signed key for this installation only. Send it to the customer: they paste it in Licence Details → Activate (offline)." />
            : <Alert severity="success">Approved.</Alert>}
        </DialogContent>
        <DialogActions><Button variant="contained" onClick={onClose}>Done</Button></DialogActions>
      </Dialog>
    );
  }
  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="md" fullWidth aria-labelledby="approve-title">
      <DialogTitle id="approve-title">Approve installation {shortInstall(row.install_id)}</DialogTitle>
      <DialogContent dividers>
        <Typography variant="body2" sx={{ mb: 2 }}>
          From <b>{row.requester_business}</b> · {row.requester_email}{row.requester_phone ? ` · ${row.requester_phone}` : ''}
          {row.requester_reference ? ` · reference ${row.requester_reference}` : ''}{row.message ? ` — “${row.message}”` : ''}
        </Typography>
        <TextField fullWidth size="small" label="Find the subscription (client, client ID, licence ID)" value={search}
          onChange={(e) => setSearch(e.target.value)} sx={{ mb: 1 }}
          InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }} />
        <TextField select fullWidth size="small" label="Subscription" value={licenceId} onChange={(e) => setLicenceId(e.target.value)}
          helperText="Must belong to the requesting client. The first installation binds the subscription; more PCs need room in its installation limit.">
          {options.map((l) => (
            <MenuItem key={l.id} value={l.id}>
              {l.lic_id} · {l.client.name} · {l.subscription || l.plan.name} · {l.installation_count ?? 0}/{l.installation_limit ?? '∞'} installations
            </MenuItem>
          ))}
          {licenceId && !options.some((l) => l.id === licenceId) && <MenuItem value={licenceId}>{row.lic_id || licenceId}</MenuItem>}
        </TextField>
        <Grid container columnSpacing={2} sx={{ mt: 1 }}>
          <Grid item xs={12} sm={4}><TextField fullWidth size="small" label="Installation name" value={meta.name} onChange={(e) => setMeta({ ...meta, name: e.target.value })} /></Grid>
          <Grid item xs={12} sm={4}><TextField fullWidth size="small" label="Device / PC name" value={meta.device_name} onChange={(e) => setMeta({ ...meta, device_name: e.target.value })} /></Grid>
          <Grid item xs={12} sm={4}><TextField fullWidth size="small" type="date" label="Installation date" InputLabelProps={{ shrink: true }} value={meta.installed_on} onChange={(e) => setMeta({ ...meta, installed_on: e.target.value })} /></Grid>
        </Grid>
        {error && <Alert severity="error" sx={{ mt: 2 }}>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="contained" onClick={approve} disabled={busy || !licenceId} startIcon={busy ? <CircularProgress size={16} color="inherit" /> : null}>
          Approve and sign key
        </Button>
      </DialogActions>
    </Dialog>
  );
}

export function InstallationRequestsTab({ onChanged }) {
  const [status, setStatus] = useState('PENDING');
  const [rows, setRows] = useState(null);
  const [approving, setApproving] = useState(null);
  const [rejecting, setRejecting] = useState(null);
  const [reason, setReason] = useState('');
  const load = useCallback(() => axios.get(`${LIC_API}installation-requests/`, { params: { status } })
    .then(({ data }) => setRows(data)).catch((err) => { setRows([]); notify(apiErrorMessage(err, 'Could not load the requests.'), 'error'); }), [status]);
  useEffect(() => { load(); }, [load]);
  const reject = async () => {
    try {
      await axios.post(`${LIC_API}installation-requests/${rejecting.id}/reject/`, { reason });
      notify('Request rejected.', 'success');
      setRejecting(null); setReason(''); load(); onChanged?.();
    } catch (err) {
      if (!isReauth(err)) notify(apiErrorMessage(err, 'Could not reject the request.'), 'error');
    }
  };
  return (
    <Box>
      <Stack direction="row" spacing={2} alignItems="center" sx={{ mb: 2 }}>
        <Typography variant="body2" color="text.secondary" sx={{ flex: 1 }}>
          Customers send their installation request from the public page <b>/#/installation-request</b> (or by e-mail; then add it under the
          subscription). Approving signs a key for that PC only.
        </Typography>
        <TextField select size="small" label="Status" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 170 }}>
          {['PENDING', 'APPROVED', 'REJECTED', 'ALL'].map((k) => <MenuItem key={k} value={k}>{k === 'ALL' ? 'All' : INSTALLATION_STATUS[k].label}</MenuItem>)}
        </TextField>
        <Tooltip title="Refresh"><IconButton onClick={load} aria-label="Refresh requests"><RefreshIcon /></IconButton></Tooltip>
      </Stack>
      <Card variant="outlined">
        {!rows ? <LinearProgress /> : (
          <TableContainer>
            <Table size="small" aria-label="Installation requests">
              <TableHead>
                <TableRow sx={{ '& th': { fontWeight: 700, whiteSpace: 'nowrap' } }}>
                  <TableCell>Received</TableCell><TableCell>Business</TableCell><TableCell>Contact</TableCell><TableCell>Matched client</TableCell>
                  <TableCell>Installation</TableCell><TableCell>Status</TableCell><TableCell align="right">Actions</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.map((r) => {
                  const st = INSTALLATION_STATUS[r.status] || { label: r.status };
                  return (
                    <TableRow key={r.id}>
                      <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmtDateTime(r.created_at)}</TableCell>
                      <TableCell>{r.requester_business}{r.message && <Typography variant="caption" display="block" color="text.secondary">{r.message}</Typography>}</TableCell>
                      <TableCell>{r.requester_email}<Typography variant="caption" display="block" color="text.secondary">{[r.requester_phone, r.requester_reference].filter(Boolean).join(' · ')}</Typography></TableCell>
                      <TableCell>{r.client_name ? `${r.client_name} (${r.client_code})` : <Typography variant="caption" color="warning.main">Not matched</Typography>}</TableCell>
                      <TableCell title={r.install_id}>{shortInstall(r.install_id)}<Typography variant="caption" display="block" color="text.secondary">{[r.name, r.device_name].filter(Boolean).join(' · ')}</Typography></TableCell>
                      <TableCell><Chip size="small" variant="outlined" label={st.label} color={st.color} />
                        {r.decided_by && <Typography variant="caption" display="block" color="text.secondary">{r.decided_by} · {fmtDate(r.decided_at)}{r.decision_reason ? ` — ${r.decision_reason}` : ''}</Typography>}
                      </TableCell>
                      <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                        {r.status === 'PENDING' && (
                          <>
                            <Button size="small" variant="contained" onClick={() => setApproving(r)}>Approve</Button>
                            <Button size="small" color="error" onClick={() => setRejecting(r)}>Reject</Button>
                          </>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
                {!rows.length && <TableRow><TableCell colSpan={7} align="center" sx={{ py: 4, color: 'text.secondary' }}>No requests.</TableCell></TableRow>}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </Card>
      {approving && <ApproveDialog row={approving} onClose={() => setApproving(null)} onDone={() => { load(); onChanged?.(); }} />}
      {rejecting && (
        <Dialog open onClose={() => setRejecting(null)} maxWidth="xs" fullWidth>
          <DialogTitle>Reject request from {rejecting.requester_business}</DialogTitle>
          <DialogContent dividers>
            <TextField fullWidth size="small" autoFocus label="Reason (required)" value={reason} onChange={(e) => setReason(e.target.value)} />
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setRejecting(null)}>Cancel</Button>
            <Button color="error" variant="contained" disabled={reason.trim().length < 3} onClick={reject}>Reject</Button>
          </DialogActions>
        </Dialog>
      )}
    </Box>
  );
}

export function PaymentsTab({ catalog, refreshSignal }) {
  const [rows, setRows] = useState(null);
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => { const t = setTimeout(() => setQuery(search.trim()), 300); return () => clearTimeout(t); }, [search]);
  const load = useCallback(() => axios.get(`${LIC_API}payments/`, { params: { status: status || undefined, search: query || undefined, edition: 'WINDOWS_LOCAL' } })
    .then(({ data }) => setRows(data)).catch((err) => { setRows([]); notify(apiErrorMessage(err, 'Could not load the payments.'), 'error'); }), [status, query]);
  useEffect(() => { load(); }, [load, refreshSignal]);
  return (
    <Box>
      <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} sx={{ mb: 2 }}>
        <TextField size="small" placeholder="Search client, licence ID, reference" value={search} onChange={(e) => setSearch(e.target.value)} sx={{ flex: 1 }}
          InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }} inputProps={{ 'aria-label': 'Search payments' }} />
        <TextField select size="small" label="Status" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 180 }}>
          <MenuItem value="">All</MenuItem>
          <MenuItem value="PENDING,PARTIAL">Open (pending / part paid)</MenuItem>
          {Object.entries(PAYMENT_STATUS).map(([k, v]) => <MenuItem key={k} value={k}>{v.label}</MenuItem>)}
        </TextField>
        <Tooltip title="Refresh"><IconButton onClick={load} aria-label="Refresh payments"><RefreshIcon /></IconButton></Tooltip>
      </Stack>
      <Card variant="outlined">
        {!rows ? <LinearProgress /> : <TableContainer><PaymentsTable catalog={catalog} rows={rows} onChanged={load} /></TableContainer>}
      </Card>
    </Box>
  );
}

export function DraftsTab({ onResume, refreshSignal }) {
  const [rows, setRows] = useState(null);
  const load = useCallback(() => axios.get(`${LIC_API}drafts/`).then(({ data }) => setRows(data)).catch(() => setRows([])), []);
  useEffect(() => { load(); }, [load, refreshSignal]);
  const resume = async (id) => {
    try {
      const { data } = await axios.get(`${LIC_API}drafts/${id}/`);
      onResume(data);
    } catch (err) {
      notify(apiErrorMessage(err, 'Could not open the draft.'), 'error');
    }
  };
  const discard = async (d) => {
    if (!window.confirm(`Discard the draft “${d.title}”? It is kept in the audit history.`)) return;
    try {
      await axios.delete(`${LIC_API}drafts/${d.id}/`);
      notify('Draft discarded.', 'success');
      load();
    } catch (err) {
      if (!isReauth(err)) notify(apiErrorMessage(err, 'Could not discard the draft.'), 'error');
    }
  };
  if (!rows) return <LinearProgress />;
  return (
    <Card variant="outlined">
      <Table size="small" aria-label="Drafts">
        <TableHead><TableRow><TableCell>Draft</TableCell><TableCell>Saved</TableCell><TableCell>By</TableCell><TableCell align="right">Actions</TableCell></TableRow></TableHead>
        <TableBody>
          {rows.map((d) => (
            <TableRow key={d.id}>
              <TableCell>{d.title}</TableCell>
              <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmtDateTime(d.updated_at)}</TableCell>
              <TableCell>{d.updated_by || d.created_by}</TableCell>
              <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                <Button size="small" variant="contained" onClick={() => resume(d.id)}>Continue</Button>
                <Tooltip title="Discard"><IconButton size="small" aria-label={`Discard draft ${d.title}`} onClick={() => discard(d)}><DeleteIcon fontSize="inherit" /></IconButton></Tooltip>
              </TableCell>
            </TableRow>
          ))}
          {!rows.length && <TableRow><TableCell colSpan={4} align="center" sx={{ py: 4, color: 'text.secondary' }}>No drafts. “Save draft” in the wizard keeps one here.</TableCell></TableRow>}
        </TableBody>
      </Table>
    </Card>
  );
}

export function RemindersTab({ onOpenLicence }) {
  const [rows, setRows] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => axios.get(`${LIC_API}reminders/`).then(({ data }) => setRows(data)).catch(() => setRows([])), []);
  useEffect(() => { load(); }, [load]);
  const run = async () => {
    setBusy(true);
    try {
      const { data } = await axios.post(`${LIC_API}expiry/run/`, {});
      notify(data.skipped ? 'Expiry check skipped (ran moments ago).' : `Expiry check done: ${(data.UPCOMING || 0) + (data.EXPIRED || 0) + (data.GRACE_ENDED || 0)} new notice(s).`, 'success');
      load();
    } catch (err) {
      if (!isReauth(err)) notify(apiErrorMessage(err, 'The expiry check failed.'), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Box>
      <Stack direction="row" alignItems="center" spacing={2} sx={{ mb: 2 }}>
        <Typography variant="body2" color="text.secondary" sx={{ flex: 1 }}>
          Expiry notices are recorded once per subscription and threshold (reminder days in Settings). Subscriptions are never deleted:
          an expired one shows its grace period, then the customer&apos;s installation becomes read-only until renewed.
        </Typography>
        <Button variant="outlined" onClick={run} disabled={busy}>Run expiry check now</Button>
      </Stack>
      <Card variant="outlined">
        {!rows ? <LinearProgress /> : (
          <Table size="small" aria-label="Expiry reminders">
            <TableHead><TableRow><TableCell>When</TableCell><TableCell>Notice</TableCell><TableCell>Client</TableCell><TableCell>Subscription</TableCell><TableCell>Expiry</TableCell><TableCell>E-mail</TableCell></TableRow></TableHead>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.id} hover sx={{ cursor: 'pointer' }} onClick={() => onOpenLicence(r.licence_id)}>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmtDateTime(r.created_at)}</TableCell>
                  <TableCell>{REMINDER_LABEL[r.kind] || r.kind}{r.kind === 'UPCOMING' ? ` (${r.threshold_days} days)` : ''}</TableCell>
                  <TableCell>{r.client_name}</TableCell>
                  <TableCell sx={{ fontFamily: 'monospace' }}>{r.lic_id}</TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmtDate(r.expires_on)}</TableCell>
                  <TableCell title={r.detail}>{r.email_status || '—'}</TableCell>
                </TableRow>
              ))}
              {!rows.length && <TableRow><TableCell colSpan={6} align="center" sx={{ py: 4, color: 'text.secondary' }}>No notices yet.</TableCell></TableRow>}
            </TableBody>
          </Table>
        )}
      </Card>
    </Box>
  );
}

export function SettingsTab({ onSaved }) {
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    axios.get(`${LIC_API}settings/`).then(({ data }) => setForm({
      tiers: data.tiers.map((t) => ({ ...t })), reminder_days: data.reminder_days.join(', '),
      default_grace_days: data.default_grace_days, email_reminders: data.email_reminders,
    })).catch((err) => setError(apiErrorMessage(err, 'Could not load the settings.')));
  }, []);
  if (!form) return error ? <Alert severity="error">{error}</Alert> : <LinearProgress />;
  const setTier = (i, patch) => setForm((f) => ({ ...f, tiers: f.tiers.map((t, j) => (j === i ? { ...t, ...patch } : t)) }));
  const save = async () => {
    setBusy(true); setError('');
    try {
      const days = form.reminder_days.split(/[\s,]+/).filter(Boolean).map(Number);
      await axios.patch(`${LIC_API}settings/`, {
        tiers: form.tiers.filter((t) => (t.key || '').trim()).map((t) => ({ key: t.key.trim().toUpperCase(), label: (t.label || t.key).trim() })),
        reminder_days: days, default_grace_days: Number(form.default_grace_days), email_reminders: Boolean(form.email_reminders),
      });
      notify('Settings saved.', 'success');
      onSaved?.();
    } catch (err) {
      if (!isReauth(err)) setError(apiErrorMessage(err, 'The settings could not be saved.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card variant="outlined" sx={{ p: 2, maxWidth: 760 }}>
      <Typography variant="subtitle2" fontWeight={700} gutterBottom>Customer editions</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>Shown on plans and subscriptions (e.g. Standard / Professional / Enterprise). An edition used by an active plan cannot be removed.</Typography>
      {form.tiers.map((t, i) => (
        // eslint-disable-next-line react/no-array-index-key
        <Stack direction="row" spacing={1} key={i} sx={{ mb: 1 }}>
          <TextField size="small" label="Key" value={t.key} onChange={(e) => setTier(i, { key: e.target.value.toUpperCase() })} inputProps={{ maxLength: 20 }} />
          <TextField size="small" label="Label" value={t.label} onChange={(e) => setTier(i, { label: e.target.value })} sx={{ flex: 1 }} inputProps={{ maxLength: 40 }} />
          <IconButton aria-label={`Remove edition ${t.key}`} onClick={() => setForm((f) => ({ ...f, tiers: f.tiers.filter((_, j) => j !== i) }))}><DeleteIcon fontSize="small" /></IconButton>
        </Stack>
      ))}
      <Button size="small" onClick={() => setForm((f) => ({ ...f, tiers: [...f.tiers, { key: '', label: '' }] }))}>Add edition</Button>
      <Grid container columnSpacing={2} sx={{ mt: 2 }}>
        <Grid item xs={12} sm={6}>
          <TextField fullWidth size="small" label="Reminder days before expiry" value={form.reminder_days}
            onChange={(e) => setForm({ ...form, reminder_days: e.target.value })} helperText="Comma-separated, e.g. 30, 15, 7, 1" />
        </Grid>
        <Grid item xs={12} sm={6}>
          <TextField fullWidth size="small" type="number" label="Default grace days (new plans)" value={form.default_grace_days}
            onChange={(e) => setForm({ ...form, default_grace_days: e.target.value })} inputProps={{ min: 0, max: 90 }} helperText="0 to 90" />
        </Grid>
        <Grid item xs={12}>
          <FormControlLabel control={<Checkbox checked={Boolean(form.email_reminders)} onChange={(e) => setForm({ ...form, email_reminders: e.target.checked })} />}
            label="E-mail expiry reminders to the client (needs the server's SMTP settings; otherwise recorded as skipped)" />
        </Grid>
      </Grid>
      {error && <Alert severity="error" sx={{ mt: 1 }}>{error}</Alert>}
      <Stack direction="row" justifyContent="flex-end" sx={{ mt: 1 }}>
        <Button variant="contained" onClick={save} disabled={busy}>Save settings</Button>
      </Stack>
    </Card>
  );
}
