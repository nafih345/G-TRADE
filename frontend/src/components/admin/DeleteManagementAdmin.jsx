import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert, Box, Button, Card, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, IconButton,
  MenuItem, Pagination, Stack, Tab, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Tabs, TextField,
  Tooltip, Typography,
} from '@mui/material';
import {
  CheckCircle as ApproveIcon, Cancel as RejectIcon, Refresh as RefreshIcon, ExpandMore as ExpandIcon,
  ExpandLess as CollapseIcon, Undo as WithdrawIcon,
} from '@mui/icons-material';
import { deleteApi, describeDeleteError } from '../../utils/deleteManager';
import { notify } from '../../utils/notify';

const fmt = (iso) => (iso ? new Date(iso).toLocaleString() : '');
const RESULT_COLORS = { SUCCESS: 'success', FAILED: 'error', BLOCKED: 'warning', DENIED: 'error', PENDING: 'info', REJECTED: 'default' };
const STATUS_COLORS = { PENDING: 'warning', COMPLETED: 'success', REJECTED: 'default', CANCELLED: 'default', FAILED: 'error' };

// ---- Requests ---------------------------------------------------------------------------------
function RequestsTab() {
  const [rows, setRows] = useState([]);
  const [canApprove, setCanApprove] = useState(false);
  const [status, setStatus] = useState('PENDING');
  const [loading, setLoading] = useState(false);
  const [decide, setDecide] = useState(null);   // { row, verb }
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    deleteApi.requests(status ? { status } : {})
      .then(d => { setRows(d.results || []); setCanApprove(!!d.can_approve); })
      .catch(e => notify(describeDeleteError(e), 'error'))
      .finally(() => setLoading(false));
  }, [status]);
  useEffect(load, [load]);

  const run = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await deleteApi.decide(decide.row.id, decide.verb, note);
      notify(decide.verb === 'approve'
        ? `${decide.row.doc_label} ${decide.row.document_number}: request approved and carried out.`
        : `Request ${decide.verb === 'reject' ? 'rejected' : 'withdrawn'}.`, 'success');
      setDecide(null);
      setNote('');
      load();
    } catch (e) {
      notify(describeDeleteError(e), 'error');
      load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Box>
      <Stack direction="row" spacing={1.5} alignItems="center" sx={{ mb: 2 }}>
        <TextField select size="small" label="Status" value={status} onChange={e => setStatus(e.target.value)} sx={{ minWidth: 180 }}>
          <MenuItem value="">All</MenuItem>
          {['PENDING', 'COMPLETED', 'REJECTED', 'CANCELLED', 'FAILED'].map(s => <MenuItem key={s} value={s}>{s[0] + s.slice(1).toLowerCase()}</MenuItem>)}
        </TextField>
        <IconButton onClick={load}><RefreshIcon /></IconButton>
        {!canApprove && <Typography variant="body2" color="text.secondary">You see your own requests. Approvers see everyone’s.</Typography>}
      </Stack>
      {loading ? <CircularProgress size={24} /> : rows.length === 0 ? (
        <Alert severity="info">No deletion requests{status ? ` with status ${status.toLowerCase()}` : ''}.</Alert>
      ) : (
        <TableContainer component={Card} variant="outlined">
          <Table size="small">
            <TableHead><TableRow>
              <TableCell>Requested</TableCell><TableCell>Document</TableCell><TableCell>Party</TableCell>
              <TableCell>Action</TableCell><TableCell>Reason</TableCell><TableCell>By</TableCell>
              <TableCell>Status</TableCell><TableCell align="right">Decide</TableCell>
            </TableRow></TableHead>
            <TableBody>
              {rows.map(r => (
                <TableRow key={r.id} hover>
                  <TableCell>{fmt(r.created_at)}</TableCell>
                  <TableCell><b>{r.doc_label}</b><br /><Typography variant="caption">{r.document_number}</Typography></TableCell>
                  <TableCell>{r.party || '—'}</TableCell>
                  <TableCell sx={{ textTransform: 'capitalize' }}>{r.action}</TableCell>
                  <TableCell>{[r.reason_label, r.reason_text].filter(Boolean).join(': ') || '—'}</TableCell>
                  <TableCell>{r.requested_by_name}</TableCell>
                  <TableCell>
                    <Chip size="small" color={STATUS_COLORS[r.status] || 'default'} label={r.status} />
                    {r.reviewed_by_name && <Typography variant="caption" display="block">by {r.reviewed_by_name}</Typography>}
                    {r.result_detail && <Typography variant="caption" display="block" color="text.secondary">{r.result_detail}</Typography>}
                  </TableCell>
                  <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                    {r.status === 'PENDING' && canApprove && !r.is_mine && (
                      <>
                        <Tooltip title="Approve and carry it out"><IconButton color="success" onClick={() => setDecide({ row: r, verb: 'approve' })}><ApproveIcon /></IconButton></Tooltip>
                        <Tooltip title="Reject"><IconButton color="error" onClick={() => setDecide({ row: r, verb: 'reject' })}><RejectIcon /></IconButton></Tooltip>
                      </>
                    )}
                    {r.status === 'PENDING' && r.is_mine && (
                      <Tooltip title="Withdraw my request"><IconButton onClick={() => setDecide({ row: r, verb: 'cancel' })}><WithdrawIcon /></IconButton></Tooltip>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}
      {decide && (
        <Dialog open onClose={() => !busy && setDecide(null)} maxWidth="xs" fullWidth>
          <DialogTitle sx={{ fontWeight: 800 }}>
            {decide.verb === 'approve' ? 'Approve deletion request' : decide.verb === 'reject' ? 'Reject deletion request' : 'Withdraw request'}
          </DialogTitle>
          <DialogContent dividers>
            <Typography variant="body2" sx={{ mb: 1 }}>
              <b>{decide.row.doc_label} {decide.row.document_number}</b> — {decide.row.action} requested by {decide.row.requested_by_name}.
            </Typography>
            {decide.verb === 'approve' && (
              <Alert severity="warning" sx={{ mb: 1.5 }}>
                Approving carries out the {decide.row.action} now, in your name. The record is checked again first;
                if it changed or gained linked documents, nothing happens. <b>This action cannot be undone.</b>
              </Alert>
            )}
            {decide.verb !== 'cancel' && (
              <TextField fullWidth size="small" label="Note (optional)" value={note} onChange={e => setNote(e.target.value)} />
            )}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setDecide(null)} disabled={busy}>Cancel</Button>
            <Button variant="contained" color={decide.verb === 'approve' ? 'error' : 'primary'} onClick={run} disabled={busy}
              startIcon={busy ? <CircularProgress size={16} color="inherit" /> : null}>
              {decide.verb === 'approve' ? `Yes, ${decide.row.action}` : decide.verb === 'reject' ? 'Reject' : 'Withdraw'}
            </Button>
          </DialogActions>
        </Dialog>
      )}
    </Box>
  );
}

// ---- Audit history (read-only) ----------------------------------------------------------------
function AuditTab() {
  const [filters, setFilters] = useState({ q: '', result: '', action: '', date_from: '', date_to: '' });
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(null);

  const load = useCallback(() => {
    const params = Object.fromEntries(Object.entries({ ...filters, page }).filter(([, v]) => v));
    deleteApi.audit(params).then(d => { setData(d); setError(''); }).catch(e => setError(describeDeleteError(e)));
  }, [filters, page]);
  useEffect(load, [load]);

  const set = (k) => (e) => { setPage(1); setFilters(f => ({ ...f, [k]: e.target.value })); };
  if (error) return <Alert severity="error">{error}</Alert>;
  return (
    <Box>
      <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5} sx={{ mb: 2 }}>
        <TextField size="small" label="Search number / party / user / reason" value={filters.q} onChange={set('q')} sx={{ minWidth: 280 }} />
        <TextField select size="small" label="Action" value={filters.action} onChange={set('action')} sx={{ minWidth: 140 }}>
          <MenuItem value="">All</MenuItem>
          {['DELETE', 'VOID', 'REVERSE', 'REQUEST', 'REJECT'].map(a => <MenuItem key={a} value={a}>{a}</MenuItem>)}
        </TextField>
        <TextField select size="small" label="Result" value={filters.result} onChange={set('result')} sx={{ minWidth: 140 }}>
          <MenuItem value="">All</MenuItem>
          {Object.keys(RESULT_COLORS).map(a => <MenuItem key={a} value={a}>{a}</MenuItem>)}
        </TextField>
        <TextField size="small" type="date" label="From" InputLabelProps={{ shrink: true }} value={filters.date_from} onChange={set('date_from')} />
        <TextField size="small" type="date" label="To" InputLabelProps={{ shrink: true }} value={filters.date_to} onChange={set('date_to')} />
      </Stack>
      <Alert severity="info" sx={{ mb: 2 }}>
        Every delete, void and reversal — including refused and failed attempts — is recorded here permanently.
        This history cannot be edited or deleted.
      </Alert>
      {!data ? <CircularProgress size={24} /> : (
        <>
          <TableContainer component={Card} variant="outlined">
            <Table size="small">
              <TableHead><TableRow>
                <TableCell /><TableCell>Date & Time</TableCell><TableCell>Document</TableCell><TableCell>Party</TableCell>
                <TableCell>Action</TableCell><TableCell>Result</TableCell><TableCell>Status change</TableCell>
                <TableCell>Reason</TableCell><TableCell>Requested / Confirmed by</TableCell>
              </TableRow></TableHead>
              <TableBody>
                {data.results.map(r => (
                  <React.Fragment key={r.id}>
                    <TableRow hover>
                      <TableCell padding="checkbox">
                        <IconButton size="small" onClick={() => setOpen(open === r.id ? null : r.id)}>
                          {open === r.id ? <CollapseIcon fontSize="small" /> : <ExpandIcon fontSize="small" />}
                        </IconButton>
                      </TableCell>
                      <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmt(r.created_at)}</TableCell>
                      <TableCell><b>{r.doc_label}</b><br /><Typography variant="caption">{r.document_number}</Typography></TableCell>
                      <TableCell>{r.party || '—'}</TableCell>
                      <TableCell>{r.action}</TableCell>
                      <TableCell><Chip size="small" color={RESULT_COLORS[r.result] || 'default'} label={r.result} /></TableCell>
                      <TableCell>{r.classification}{r.previous_status ? ` · ${r.previous_status}` : ''}{r.new_status ? ` → ${r.new_status}` : ''}</TableCell>
                      <TableCell>{[r.reason_label, r.reason_text].filter(Boolean).join(': ') || '—'}</TableCell>
                      <TableCell>{r.requested_by_name}{r.confirmed_by_name && r.confirmed_by_name !== r.requested_by_name ? ` / ${r.confirmed_by_name}` : ''}</TableCell>
                    </TableRow>
                    {open === r.id && (
                      <TableRow>
                        <TableCell colSpan={9} sx={{ bgcolor: 'action.hover' }}>
                          <Typography variant="caption" display="block">Record ID: {r.record_id} · Type: {r.doc_type}{r.ip_address ? ` · IP ${r.ip_address}` : ''}{r.batch_id ? ` · Bulk batch ${r.batch_id}` : ''}</Typography>
                          {r.details?.error && <Typography variant="body2" color="error.main">Error: {r.details.error}</Typography>}
                          {(r.details?.effects || []).map((e, i) => <Typography key={i} variant="body2">• {e}</Typography>)}
                          {(r.details?.dependencies || []).map((d, i) => (
                            <Typography key={`d${i}`} variant="body2" color={d.blocking ? 'error.main' : 'text.secondary'}>
                              {d.blocking ? '⛔' : '↳'} {d.kind}: {d.detail}
                            </Typography>
                          ))}
                          {r.details?.reversal_entry_number && <Typography variant="body2">Reversal entry: {r.details.reversal_entry_number}</Typography>}
                        </TableCell>
                      </TableRow>
                    )}
                  </React.Fragment>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
          {data.count > data.page_size && (
            <Pagination sx={{ mt: 2 }} page={page} count={Math.ceil(data.count / data.page_size)} onChange={(_, p) => setPage(p)} />
          )}
          {data.count === 0 && <Alert severity="info" sx={{ mt: 2 }}>No delete history matches these filters.</Alert>}
        </>
      )}
    </Box>
  );
}

// ---- Permissions matrix -----------------------------------------------------------------------
function PermissionsTab() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState('');
  const load = () => deleteApi.permissions().then(setData).catch(e => setError(describeDeleteError(e)));
  useEffect(() => { load(); }, []);

  const change = async (user, key, raw) => {
    const value = raw === 'default' ? null : raw === 'allow';
    setSaving(`${user.id}:${key}`);
    try {
      const row = await deleteApi.setPermissions(user.id, { [key]: value });
      setData(d => ({ ...d, users: d.users.map(u => (u.id === row.id ? row : u)) }));
    } catch (e) {
      notify(describeDeleteError(e), 'error');
    } finally {
      setSaving('');
    }
  };

  if (error) return <Alert severity="error">{error}</Alert>;
  if (!data) return <CircularProgress size={24} />;
  return (
    <Box>
      <Alert severity="info" sx={{ mb: 2 }}>
        Each role has default delete powers. Override them per user here. <b>Delete Draft</b> / <b>Delete Unposted</b>
        remove documents that never reached the books; <b>Void Posted</b> / <b>Reverse Posted</b> cancel posted documents
        with correcting entries (never a hard delete); <b>Approve Deletion</b> lets the user carry out others’ requests.
      </Alert>
      <TableContainer component={Card} variant="outlined">
        <Table size="small">
          <TableHead><TableRow>
            <TableCell>User</TableCell><TableCell>Role</TableCell>
            {data.permissions.map(p => <TableCell key={p.key} align="center">{p.label}</TableCell>)}
          </TableRow></TableHead>
          <TableBody>
            {data.users.map(u => (
              <TableRow key={u.id} hover>
                <TableCell><b>{u.name}</b><br /><Typography variant="caption">{u.username}</Typography></TableCell>
                <TableCell>{u.role.replace(/_/g, ' ')}</TableCell>
                {data.permissions.map(p => {
                  const o = u.overrides[p.key];
                  const value = o === null || o === undefined ? 'default' : (o ? 'allow' : 'deny');
                  return (
                    <TableCell key={p.key} align="center">
                      <TextField select size="small" value={value} disabled={!u.can_manage || saving === `${u.id}:${p.key}`}
                        onChange={e => change(u, p.key, e.target.value)} sx={{ minWidth: 130 }}
                        helperText={u.effective[p.key] ? 'Allowed' : 'Not allowed'}
                        FormHelperTextProps={{ sx: { color: u.effective[p.key] ? 'success.main' : 'error.main', m: 0 } }}>
                        <MenuItem value="default">Role default ({u.role_defaults[p.key] ? 'yes' : 'no'})</MenuItem>
                        <MenuItem value="allow">Allow</MenuItem>
                        <MenuItem value="deny">Deny</MenuItem>
                      </TextField>
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
    </Box>
  );
}

// Administration → Delete Management.
export default function DeleteManagementAdmin() {
  const [tab, setTab] = useState('requests');
  return (
    <Card sx={{ p: 2, borderRadius: 3 }}>
      <Typography variant="h6" fontWeight={800}>Delete Management</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
        Deletion requests, the permanent delete / void / reversal history, and who may do what.
      </Typography>
      <Tabs value={tab} onChange={(_, v) => setTab(v)} sx={{ mb: 2 }}>
        <Tab value="requests" label="Deletion Requests" sx={{ fontWeight: 700 }} />
        <Tab value="audit" label="Delete Audit History" sx={{ fontWeight: 700 }} />
        <Tab value="permissions" label="Delete Permissions" sx={{ fontWeight: 700 }} />
      </Tabs>
      {tab === 'requests' && <RequestsTab />}
      {tab === 'audit' && <AuditTab />}
      {tab === 'permissions' && <PermissionsTab />}
    </Card>
  );
}
