import React, { useEffect, useRef, useState } from 'react';
import {
  Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Divider,
  FormControlLabel, MenuItem, Radio, RadioGroup, Stack, Table, TableBody, TableCell, TableHead, TableRow,
  TextField, Typography,
} from '@mui/material';
import {
  DeleteForever as DeleteIcon, Block as VoidIcon, Undo as ReverseIcon, WarningAmber as WarningIcon,
  Link as LinkIcon, Send as SendIcon,
} from '@mui/icons-material';
import {
  closeDeleteDialog, deleteApi, describeDeleteError, subscribeDeleteDialog,
} from '../utils/deleteManager';
import { notify } from '../utils/notify';
import { formatCurrency } from '../utils/localeFormat.js';

const DEFAULT_REASONS = [
  { value: 'DUPLICATE', label: 'Duplicate Entry' },
  { value: 'INCORRECT', label: 'Incorrect Entry' },
  { value: 'MISTAKE', label: 'Created by Mistake' },
  { value: 'WRONG_PARTY', label: 'Wrong Customer / Supplier' },
  { value: 'OTHER', label: 'Other' },
];

const ACTION_UI = {
  delete: { title: 'PERMANENT DELETE CONFIRMATION', verb: 'delete', button: 'Yes, Delete', Icon: DeleteIcon,
    warning: 'This action will permanently delete this record from the database.' },
  void: { title: 'VOID / CANCEL CONFIRMATION', verb: 'void', button: 'Yes, Void', Icon: VoidIcon,
    warning: 'Voiding keeps the record and its number but cancels its stock, payment and accounting effects '
      + 'with correcting entries. The original stays in the audit history.' },
  reverse: { title: 'REVERSAL CONFIRMATION', verb: 'reverse', button: 'Yes, Reverse', Icon: ReverseIcon,
    warning: 'Reversing posts a counter entry that cancels this one. Both stay on the books for audit.' },
};

const STATE_COLORS = { DRAFT: 'default', UNPOSTED: 'info', POSTED: 'warning', VOIDED: 'error' };

const fmtDate = (d) => (d ? new Date(`${String(d).slice(0, 10)}T00:00:00`).toLocaleDateString() : '—');

function ReasonFields({ reasons, required, code, setCode, text, setText, disabled }) {
  return (
    <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} sx={{ mt: 2 }}>
      <TextField select size="small" label={`Reason${required ? ' *' : ' (optional)'}`} value={code}
        onChange={(e) => setCode(e.target.value)} sx={{ minWidth: 220 }} disabled={disabled}
        data-delete-field="reason">
        {!required && <MenuItem value="">— None —</MenuItem>}
        {(reasons || DEFAULT_REASONS).map(r => <MenuItem key={r.value} value={r.value}>{r.label}</MenuItem>)}
      </TextField>
      <TextField size="small" fullWidth label={code === 'OTHER' ? 'Explain the reason *' : 'Details (optional)'}
        value={text} onChange={(e) => setText(e.target.value)} disabled={disabled} inputProps={{ maxLength: 500 }} />
    </Stack>
  );
}

function SingleDialog({ info }) {
  const [snap, setSnap] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [action, setAction] = useState('');
  const [code, setCode] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const running = useRef(false);

  useEffect(() => {
    let alive = true;
    deleteApi.preview(info.docType, info.id)
      .then((data) => {
        if (!alive) return;
        setSnap(data);
        const first = data.actions?.find(a => a.permitted) || data.actions?.[0];
        setAction(first?.action || '');
      })
      .catch((e) => alive && setLoadError(describeDeleteError(e)));
    return () => { alive = false; };
  }, [info.docType, info.id]);

  const chosen = snap?.actions?.find(a => a.action === action);
  const ui = ACTION_UI[action] || ACTION_UI.delete;
  const needsReason = !!snap?.reason_required;
  const reasonOk = (!needsReason || code) && (code !== 'OTHER' || text.trim());
  const canRun = !!chosen && chosen.permitted && !snap?.blocked && reasonOk && !busy;
  const canRequest = !!chosen && !chosen.permitted && !snap?.blocked && !snap?.pending_request;

  const run = async () => {
    if (running.current || !canRun) return;   // double-click guard
    running.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await deleteApi.execute({ doc_type: snap.doc_type, id: snap.record_id, action,
        reason_code: code, reason_text: text.trim() });
      const done = { delete: 'deleted', void: 'voided', reverse: 'reversed' }[action] || 'updated';
      notify(`${snap.doc_label} ${snap.document_number} ${done}.${res.reversal_entry_number ? ` Reversal ${res.reversal_entry_number}.` : ''}`, 'success');
      closeDeleteDialog(res);
    } catch (e) {
      setError(describeDeleteError(e));
      // The record changed meanwhile: show its fresh state.
      if (e?.response?.data?.preview) setSnap(s => ({ ...s, ...e.response.data.preview }));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  const sendRequest = async () => {
    if (running.current) return;
    if (!code || (code === 'OTHER' && !text.trim())) { setError('Choose a reason for the request.'); return; }
    running.current = true;
    setBusy(true);
    setError('');
    try {
      await deleteApi.sendRequest({ doc_type: snap.doc_type, id: snap.record_id, action, reason_code: code,
        reason_text: text.trim() });
      notify(`Deletion request sent for ${snap.doc_label} ${snap.document_number}. An administrator will review it.`, 'success');
      closeDeleteDialog(null);
    } catch (e) {
      setError(describeDeleteError(e));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  const hint = info.hint || {};
  const blocking = (snap?.dependencies || []).filter(d => d.blocking);
  const linked = (snap?.dependencies || []).filter(d => !d.blocking);

  return (
    <Dialog open onClose={() => !busy && closeDeleteDialog(null)} maxWidth="sm" fullWidth
      data-delete-dialog="single">
      <DialogTitle sx={{ fontWeight: 900, display: 'flex', alignItems: 'center', gap: 1, color: 'error.main',
        letterSpacing: 0.3 }}>
        <ui.Icon color="error" /> {snap ? ui.title : 'PERMANENT DELETE CONFIRMATION'}
      </DialogTitle>
      <DialogContent dividers>
        {!snap && !loadError && (
          <Stack direction="row" spacing={1.5} alignItems="center" sx={{ py: 2 }}>
            <CircularProgress size={22} />
            <Typography variant="body2">Checking {hint.label || 'the record'} {hint.number || ''} and what depends on it…</Typography>
          </Stack>
        )}
        {loadError && <Alert severity="error">{loadError}</Alert>}
        {snap && (
          <>
            <Typography variant="body1" sx={{ mb: 1.5 }}>
              You are about to <b>{ui.verb}</b> this record.
            </Typography>
            <Table size="small" sx={{ mb: 2, '& td': { py: 0.6 } }}>
              <TableBody>
                <TableRow><TableCell sx={{ fontWeight: 700, width: 170 }}>Document Type</TableCell><TableCell>{snap.doc_label}</TableCell></TableRow>
                <TableRow><TableCell sx={{ fontWeight: 700 }}>Document Number</TableCell><TableCell sx={{ fontWeight: 800 }} data-delete-number>{snap.document_number}</TableCell></TableRow>
                {snap.party && <TableRow><TableCell sx={{ fontWeight: 700 }}>{snap.party_label}</TableCell><TableCell>{snap.party}</TableCell></TableRow>}
                {snap.date && <TableRow><TableCell sx={{ fontWeight: 700 }}>Date</TableCell><TableCell>{fmtDate(snap.date)}</TableCell></TableRow>}
                {snap.amount != null && <TableRow><TableCell sx={{ fontWeight: 700 }}>Amount</TableCell><TableCell>{formatCurrency(Number(snap.amount) || 0)}</TableCell></TableRow>}
                <TableRow><TableCell sx={{ fontWeight: 700 }}>Status</TableCell>
                  <TableCell>
                    <Chip size="small" label={snap.state_label} color={STATE_COLORS[snap.state] || 'default'} sx={{ fontWeight: 700, mr: 1 }} />
                    {snap.status && <Typography component="span" variant="caption" color="text.secondary">{snap.status}</Typography>}
                  </TableCell>
                </TableRow>
              </TableBody>
            </Table>

            {!snap.actions?.length && (
              <Alert severity="info" sx={{ mb: 2 }}>
                This {snap.doc_label.toLowerCase()} cannot be deleted, voided or reversed in its current status.
              </Alert>
            )}
            {snap.actions?.length > 1 && (
              <RadioGroup row value={action} onChange={(e) => setAction(e.target.value)} sx={{ mb: 1 }}>
                {snap.actions.map(a => <FormControlLabel key={a.action} value={a.action} control={<Radio size="small" />} label={a.label} />)}
              </RadioGroup>
            )}

            {blocking.length > 0 && (
              <Alert severity="error" icon={<LinkIcon />} sx={{ mb: 2 }}>
                <Typography variant="subtitle2" fontWeight={800}>Linked records must be dealt with first</Typography>
                {blocking.map((d, i) => (
                  <Box key={i} sx={{ mt: 0.75 }}>
                    <Typography variant="body2"><b>{d.kind}:</b> {d.detail}</Typography>
                    {d.hint && <Typography variant="caption" color="text.secondary">{d.hint}</Typography>}
                  </Box>
                ))}
              </Alert>
            )}

            {chosen && !snap.blocked && (
              <>
                <Alert severity="warning" icon={<WarningIcon />} sx={{ mb: 1.5 }}>
                  <Typography variant="subtitle2" fontWeight={900}>WARNING:</Typography>
                  <Typography variant="body2">{ui.warning}</Typography>
                  <Typography variant="body2" fontWeight={800} sx={{ mt: 0.5 }}>This action cannot be undone.</Typography>
                </Alert>
                {(chosen.effects?.length > 0 || linked.length > 0) && (
                  <Box sx={{ mb: 1, pl: 0.5 }}>
                    <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 0.5 }}>What will happen</Typography>
                    <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
                      {chosen.effects.map((e, i) => <li key={`e${i}`}><Typography variant="body2">{e}</Typography></li>)}
                      {linked.map((d, i) => (
                        <li key={`d${i}`}><Typography variant="body2"><b>{d.kind}:</b> {d.detail}{d.hint ? ` — ${d.hint}` : ''}</Typography></li>
                      ))}
                    </Box>
                  </Box>
                )}
                {!chosen.permitted && (
                  <Alert severity="info" sx={{ mt: 1 }}>
                    Your account does not have the <b>{chosen.permission.replace(/_/g, ' ')}</b> permission.
                    {snap.pending_request
                      ? ` A request by ${snap.pending_request.requested_by_name} is already waiting for approval.`
                      : ' You can send a deletion request to an administrator.'}
                  </Alert>
                )}
                {(chosen.permitted || canRequest) && (
                  <ReasonFields reasons={snap.reasons} required={needsReason || !chosen.permitted} code={code}
                    setCode={setCode} text={text} setText={setText} disabled={busy} />
                )}
                {chosen.permitted && (
                  <Typography variant="body1" fontWeight={800} sx={{ mt: 2 }}>Are you sure you want to continue?</Typography>
                )}
              </>
            )}
            {error && <Alert severity="error" sx={{ mt: 2 }} data-delete-error>{error}</Alert>}
          </>
        )}
      </DialogContent>
      <DialogActions sx={{ px: 3, py: 1.5 }}>
        <Button onClick={() => closeDeleteDialog(null)} disabled={busy} variant="outlined" data-delete-cancel>
          No, Cancel
        </Button>
        {canRequest && (
          <Button onClick={sendRequest} disabled={busy} variant="contained" color="warning"
            startIcon={busy ? <CircularProgress size={16} color="inherit" /> : <SendIcon />}>
            Request Approval
          </Button>
        )}
        {chosen?.permitted && !snap?.blocked && (
          <Button onClick={run} disabled={!canRun} variant="contained" color="error" data-delete-confirm
            startIcon={busy ? <CircularProgress size={16} color="inherit" /> : <ui.Icon />}>
            {busy ? 'Working…' : ui.button}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}

function BulkDialog({ info }) {
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [code, setCode] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const running = useRef(false);

  useEffect(() => {
    let alive = true;
    deleteApi.bulkPreview(info.items)
      .then(d => alive && setData(d))
      .catch(e => alive && setLoadError(describeDeleteError(e)));
    return () => { alive = false; };
  }, [info.items]);

  const eligible = (data?.rows || []).filter(r => r.eligible);
  const run = async () => {
    if (running.current || !eligible.length) return;
    if (code === 'OTHER' && !text.trim()) { setError('Explain the reason when choosing "Other".'); return; }
    running.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await deleteApi.bulkExecute({ items: eligible.map(r => ({ doc_type: r.doc_type, id: r.record_id })),
        reason_code: code, reason_text: text.trim() });
      notify(`${res.deleted} record(s) deleted${res.failed ? `, ${res.failed} could not be deleted` : ''}.`,
        res.failed ? 'warning' : 'success');
      closeDeleteDialog(res);
    } catch (e) {
      setError(describeDeleteError(e));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog open onClose={() => !busy && closeDeleteDialog(null)} maxWidth="md" fullWidth data-delete-dialog="bulk">
      <DialogTitle sx={{ fontWeight: 900, color: 'error.main', display: 'flex', alignItems: 'center', gap: 1 }}>
        <DeleteIcon color="error" /> PERMANENT DELETE CONFIRMATION — Multiple Records
      </DialogTitle>
      <DialogContent dividers>
        {!data && !loadError && <Stack direction="row" spacing={1.5} alignItems="center"><CircularProgress size={22} /><Typography>Checking the selected records…</Typography></Stack>}
        {loadError && <Alert severity="error">{loadError}</Alert>}
        {data && (
          <>
            <Stack direction="row" spacing={1} sx={{ mb: 1.5 }} flexWrap="wrap" useFlexGap>
              <Chip label={`${data.total} selected`} sx={{ fontWeight: 700 }} />
              <Chip color="error" label={`${data.eligible} will be deleted`} sx={{ fontWeight: 700 }} />
              {data.blocked > 0 && <Chip color="warning" label={`${data.blocked} cannot be deleted`} sx={{ fontWeight: 700 }} />}
              {data.doc_types?.length > 0 && <Chip variant="outlined" label={data.doc_types.join(', ')} />}
            </Stack>
            <Box sx={{ maxHeight: 320, overflow: 'auto', border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
              <Table size="small" stickyHeader>
                <TableHead><TableRow>
                  <TableCell>Document</TableCell><TableCell>Number</TableCell><TableCell>Party</TableCell>
                  <TableCell>Status</TableCell><TableCell>Result</TableCell>
                </TableRow></TableHead>
                <TableBody>
                  {data.rows.map(r => (
                    <TableRow key={`${r.doc_type}:${r.record_id}`} sx={{ bgcolor: r.eligible ? undefined : 'action.hover' }}>
                      <TableCell>{r.doc_label || r.doc_type}</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>{r.document_number || '—'}</TableCell>
                      <TableCell>{r.party || '—'}</TableCell>
                      <TableCell>{r.state_label || '—'}</TableCell>
                      <TableCell>
                        {r.eligible
                          ? <Chip size="small" color="error" label="Delete" />
                          : <Typography variant="caption" color="warning.dark">Blocked: {r.reason}</Typography>}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Box>
            {eligible.length > 0 ? (
              <>
                <Alert severity="warning" icon={<WarningIcon />} sx={{ mt: 2 }}>
                  <b>WARNING:</b> Deleting these records may permanently remove their associated information from
                  the system. <b>This action cannot be undone.</b> Posted documents are never deleted in bulk — void
                  or reverse them one at a time.
                </Alert>
                <ReasonFields required={false} code={code} setCode={setCode} text={text} setText={setText} disabled={busy} />
                <Typography fontWeight={800} sx={{ mt: 2 }}>Are you sure you want to continue?</Typography>
              </>
            ) : (
              <Alert severity="info" sx={{ mt: 2 }}>None of the selected records can be deleted in bulk.</Alert>
            )}
            {error && <Alert severity="error" sx={{ mt: 2 }}>{error}</Alert>}
          </>
        )}
      </DialogContent>
      <DialogActions sx={{ px: 3, py: 1.5 }}>
        <Button variant="outlined" onClick={() => closeDeleteDialog(null)} disabled={busy}>No, Cancel</Button>
        {eligible.length > 0 && (
          <Button variant="contained" color="error" onClick={run} disabled={busy}
            startIcon={busy ? <CircularProgress size={16} color="inherit" /> : <DeleteIcon />}>
            {busy ? 'Deleting…' : `Yes, Delete ${eligible.length}`}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}

function LocalDialog({ info }) {
  const h = info.hint || {};
  return (
    <Dialog open onClose={() => closeDeleteDialog(false)} maxWidth="xs" fullWidth data-delete-dialog="local">
      <DialogTitle sx={{ fontWeight: 900, color: 'error.main' }}>PERMANENT DELETE CONFIRMATION</DialogTitle>
      <DialogContent dividers>
        <Typography sx={{ mb: 1 }}>You are about to delete this record.</Typography>
        <Typography variant="body2"><b>Document Type:</b> {h.label}</Typography>
        <Typography variant="body2"><b>Document Number:</b> {h.number || '—'}</Typography>
        {h.party && <Typography variant="body2"><b>Party:</b> {h.party}</Typography>}
        <Divider sx={{ my: 1.5 }} />
        <Alert severity="warning">
          This copy exists only in this browser — it was never saved to the server. <b>This action cannot be undone.</b>
        </Alert>
        <Typography fontWeight={800} sx={{ mt: 2 }}>Are you sure you want to continue?</Typography>
      </DialogContent>
      <DialogActions>
        <Button variant="outlined" onClick={() => closeDeleteDialog(false)}>No, Cancel</Button>
        <Button variant="contained" color="error" onClick={() => closeDeleteDialog(true)}>Yes, Delete</Button>
      </DialogActions>
    </Dialog>
  );
}

// Mounted once in App.jsx. Renders whichever confirmation utils/deleteManager.js asked for.
export default function DeleteManagerHost() {
  const [info, setInfo] = useState(null);
  useEffect(() => subscribeDeleteDialog(setInfo), []);
  if (!info) return null;
  if (info.mode === 'bulk') return <BulkDialog key={info.openedAt} info={info} />;
  if (info.mode === 'local') return <LocalDialog key={info.openedAt} info={info} />;
  return <SingleDialog key={info.openedAt} info={info} />;
}
