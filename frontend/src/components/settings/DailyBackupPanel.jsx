import { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import {
  Alert, Box, Button, Card, CardContent, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Divider,
  FormControlLabel, Grid, LinearProgress, Switch, Table, TableBody, TableCell, TableHead, TableRow, TextField, Typography,
} from '@mui/material';
import { formatBytes } from '../../utils/securityFormat';

// Windows local edition: the automatic daily backup (gtrade_ctl/daily_backup.py). One file per day,
// G-OPTICALS-DAILY-BACKUP-YYYY-MM-DD.gbackup, created at the backup time (default 2 PM) and refreshed
// in place - only after the new copy is verified - when data changes, when the app closes and after a
// missed schedule. Restoring needs Administrator rights on the server, so it is a guided command.

const API = '/api/local/daily-backup/';
const fmt = (s) => (s ? new Date(s).toLocaleString() : '—');
const errText = (e) => {
  const d = e?.response?.data;
  if (d?.errors) return Object.entries(d.errors).map(([k, v]) => `${k}: ${v}`).join(' · ');
  return d?.error || d?.detail || e?.message || 'Failed';
};
const time12 = (hhmm) => {
  if (!hhmm) return '—';
  const [h, m] = hhmm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};
const STATUS = {
  created: ['success', 'Backup created'], updated: ['success', 'Backup updated'], up_to_date: ['success', 'Up to date'],
  failed: ['error', 'Failed'],
};
const REASONS = {
  scheduled: 'Scheduled', missed: 'Missed schedule (caught up)', 'data-changed': 'New data', refresh: 'New data', 'app-close': 'App closed',
  'windows-shutdown': 'Windows shutdown', shutdown: 'Service stop', manual: 'Backup now', 'manual-flush': 'Manual',
};

export default function DailyBackupPanel() {
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState('');
  const [history, setHistory] = useState(null);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const poll = useRef(null);

  const load = useCallback(() => axios.get(API).then((r) => {
    setData(r.data);
    setForm((f) => f || { enabled: r.data.enabled, time: r.data.time, location: r.data.location_is_default ? '' : r.data.location,
      retention_days: r.data.retention_days });
    return r.data;
  }).catch((e) => setMsg({ type: 'error', text: errText(e) })), []);
  useEffect(() => { load(); return () => clearInterval(poll.current); }, [load]);

  const save = async () => {
    setBusy('save'); setMsg(null);
    try {
      const r = await axios.patch(`${API}settings/`, form);
      setData(r.data);
      setMsg({ type: 'success', text: 'Automatic backup settings saved.' });
    } catch (e) { setMsg({ type: 'error', text: errText(e) }); }
    setBusy('');
  };

  const backupNow = async () => {
    setBusy('run'); setMsg(null);
    try {
      const { data: start } = await axios.post(`${API}run/`, {});
      clearInterval(poll.current);
      poll.current = setInterval(async () => {
        try {
          const { data: job } = await axios.get(`${API}run/`, { params: { job: start.job } });
          if (job.status !== 'done') return;
          clearInterval(poll.current);
          const r = job.result || {};
          setMsg(r.status === 'failed' || r.status === 'busy'
            ? { type: 'error', text: `Backup failed: ${r.error || r.message}. The previous backup file was kept.` }
            : { type: 'success', text: `${r.file} ${r.status === 'created' ? 'created' : 'updated'} and verified (${formatBytes(r.bytes)}).` });
          setBusy('');
          load();
          if (history) loadHistory();
        } catch (e) { clearInterval(poll.current); setBusy(''); setMsg({ type: 'error', text: errText(e) }); }
      }, 1500);
    } catch (e) { setBusy(''); setMsg({ type: 'error', text: errText(e) }); }
  };

  const verify = async (date) => {
    setBusy(`verify:${date || ''}`); setMsg(null);
    try {
      const { data: rep } = await axios.post(`${API}verify/`, date ? { date } : {}, { timeout: 30 * 60 * 1000 });
      setMsg(rep.ok
        ? { type: 'success', text: `${rep.file}: verified. Checksums match, database archive readable (${rep.objects} objects), ${rep.media_files} documents.` }
        : { type: 'error', text: `${rep.file}: verification FAILED: ${(rep.errors || []).join('; ')}` });
    } catch (e) { setMsg({ type: 'error', text: errText(e) }); }
    setBusy('');
  };

  const loadHistory = () => axios.get(`${API}history/`).then((r) => setHistory(r.data.history)).catch((e) => setMsg({ type: 'error', text: errText(e) }));

  if (!data) return <Card sx={{ mb: 2 }}><CardContent><Typography variant="h6">Automatic Daily Backup</Typography>{msg ? <Alert severity="error">{msg.text}</Alert> : <LinearProgress />}</CardContent></Card>;

  const today = data.today_file;
  const [tone, label] = data.running ? ['info', 'Running…'] : (STATUS[data.last_status] || ['default', data.files.length ? 'Ready' : 'No backup yet']);
  const dirty = form && (form.enabled !== data.enabled || form.time !== data.time || Number(form.retention_days) !== Number(data.retention_days)
    || (form.location || '') !== (data.location_is_default ? '' : data.location));
  const row = (k, v) => (
    <Grid item xs={12} sm={6} key={k}>
      <Typography variant="caption" color="text.secondary">{k}</Typography>
      <Typography variant="body2" sx={{ fontWeight: 600, wordBreak: 'break-all' }}>{v}</Typography>
    </Grid>
  );

  return (
    <Card sx={{ mb: 2 }}>
      <CardContent>
        <Box display="flex" alignItems="center" gap={1} mb={1}>
          <Typography variant="h6" sx={{ flexGrow: 1 }}>Automatic Daily Backup</Typography>
          <Chip size="small" color={data.enabled ? 'success' : 'default'} label={data.enabled ? 'Enabled' : 'Disabled'} />
          <Chip size="small" color={tone} label={label} />
        </Box>
        {msg && <Alert severity={msg.type} sx={{ mb: 1 }} onClose={() => setMsg(null)}>{msg.text}</Alert>}
        {data.enabled && data.last_status === 'failed' && (
          <Alert severity="error" sx={{ mb: 1 }}>
            The last backup attempt failed ({fmt(data.last_error_at)}): {data.last_error}. The previous backup file was kept and the backup will be retried automatically.
          </Alert>
        )}
        {!data.enabled && <Alert severity="warning" sx={{ mb: 1 }}>Automatic backup is switched off. Turn it on to protect today's data.</Alert>}
        {data.enabled && !data.files.length && <Alert severity="warning" sx={{ mb: 1 }}>No daily backup file exists yet. Use “Backup Now”.</Alert>}
        {data.pending && data.files.length > 0 && <Alert severity="info" sx={{ mb: 1 }}>Changes are waiting to be backed up ({data.pending}). They are added automatically, and when the app closes.</Alert>}
        {(busy === 'run' || data.running) && <LinearProgress sx={{ mb: 1 }} />}

        <Grid container spacing={1.5} sx={{ mb: 1 }}>
          {row('Scheduled time', `${time12(data.time)} every day (Windows time)`)}
          {row('Next scheduled backup', fmt(data.next_run_at))}
          {row('Last successful backup', fmt(data.last_success_at))}
          {row('Last backup updated', today ? fmt(today.updated_at) : '—')}
          {row('Backup file name', today ? today.name : (data.files[0]?.name || data.file_pattern))}
          {row('Backup size', today ? formatBytes(today.bytes) : (data.files[0] ? formatBytes(data.files[0].bytes) : '—'))}
          {row('Backup location', data.location)}
          {row('Verification', today?.verification === 'test-restore' ? 'Checksums + full test restore' : (today?.verification === 'quick' ? 'Checksums + archive check' : '—'))}
          {row('Last error', data.last_error ? `${data.last_error} (${fmt(data.last_error_at)})` : 'None')}
          {row('Wake-up timer', data.task?.registered ? `Windows task at ${time12(data.task.time)} (wakes a sleeping PC only if Windows allows wake timers)` : 'Not registered — the backup service still runs the schedule while the PC is on')}
        </Grid>

        <Box display="flex" gap={1} flexWrap="wrap" mb={2}>
          <Button variant="contained" disabled={!!busy || !!data.running} onClick={backupNow}>{busy === 'run' ? 'Backing up…' : 'Backup Now'}</Button>
          <Button variant="outlined" disabled={!!busy || !today} onClick={() => verify(today?.date)}>{busy.startsWith('verify') ? 'Verifying…' : 'Verify Backup'}</Button>
          <Button variant="outlined" onClick={() => setRestoreOpen(true)}>Restore Backup</Button>
          <Button variant="text" onClick={() => (history ? setHistory(null) : loadHistory())}>{history ? 'Hide Backup History' : 'View Backup History'}</Button>
        </Box>

        <Divider sx={{ mb: 2 }} />
        <Typography variant="subtitle2" gutterBottom>Settings</Typography>
        <Grid container spacing={2} alignItems="center">
          <Grid item xs={12} sm={3}>
            <FormControlLabel control={<Switch checked={!!form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />} label="Automatic backup" />
          </Grid>
          <Grid item xs={6} sm={2}>
            <TextField size="small" type="time" label="Backup time" value={form.time} InputLabelProps={{ shrink: true }}
              onChange={(e) => setForm({ ...form, time: e.target.value })} helperText="Default 2:00 PM" />
          </Grid>
          <Grid item xs={6} sm={2}>
            <TextField size="small" type="number" label="Keep (days)" value={form.retention_days} inputProps={{ min: 7, max: 3650 }}
              onChange={(e) => setForm({ ...form, retention_days: e.target.value })} />
          </Grid>
          <Grid item xs={12} sm={5}>
            <TextField size="small" fullWidth label="Backup location (blank = default)" value={form.location}
              placeholder="D:\G-OPTICALS-Backups" onChange={(e) => setForm({ ...form, location: e.target.value })}
              helperText="A local or USB drive folder. Cloud-sync folders (OneDrive, Dropbox, Google Drive) are not allowed." />
          </Grid>
        </Grid>
        <Box mt={1}>
          <Button variant="contained" color="primary" disabled={!dirty || !!busy} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save settings'}</Button>
        </Box>

        {data.files.length > 0 && (
          <>
            <Typography variant="subtitle2" sx={{ mt: 3, mb: 1 }}>Daily backup files</Typography>
            <Table size="small">
              <TableHead><TableRow><TableCell>File</TableCell><TableCell>First created</TableCell><TableCell>Last updated</TableCell><TableCell>Size</TableCell><TableCell /></TableRow></TableHead>
              <TableBody>
                {data.files.slice(0, 14).map((f) => (
                  <TableRow key={f.name}>
                    <TableCell>{f.name}</TableCell><TableCell>{fmt(f.created_at)}</TableCell><TableCell>{fmt(f.updated_at)}</TableCell>
                    <TableCell>{formatBytes(f.bytes)}</TableCell>
                    <TableCell><Button size="small" disabled={!!busy} onClick={() => verify(f.date)}>Verify</Button></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </>
        )}

        {history && (
          <>
            <Typography variant="subtitle2" sx={{ mt: 3, mb: 1 }}>Backup history</Typography>
            <Table size="small">
              <TableHead><TableRow>
                <TableCell>Date</TableCell><TableCell>Scheduled</TableCell><TableCell>Executed</TableCell><TableCell>Event</TableCell>
                <TableCell>File</TableCell><TableCell>Size</TableCell><TableCell>Previous → new checksum</TableCell><TableCell>Status</TableCell>
              </TableRow></TableHead>
              <TableBody>
                {history.map((h, i) => (
                  // eslint-disable-next-line react/no-array-index-key
                  <TableRow key={`${h.at}-${i}`}>
                    <TableCell>{h.date || (h.at || '').slice(0, 10)}</TableCell>
                    <TableCell>{h.scheduled_time ? time12(h.scheduled_time) : '—'}</TableCell>
                    <TableCell>{fmt(h.executed_at || h.at)}</TableCell>
                    <TableCell>{h.event === 'backup' ? (REASONS[h.reason] || h.reason) : h.event}</TableCell>
                    <TableCell>{h.file || '—'}</TableCell>
                    <TableCell>{h.bytes ? formatBytes(h.bytes) : '—'}</TableCell>
                    <TableCell sx={{ fontFamily: 'monospace', fontSize: 11 }}>
                      {h.previous_sha256 || h.new_sha256 ? `${(h.previous_sha256 || '—').slice(0, 10)} → ${(h.new_sha256 || '—').slice(0, 10)}` : '—'}
                    </TableCell>
                    <TableCell>
                      <Chip size="small" color={h.status === 'failed' ? 'error' : 'default'} label={h.status} />
                      {h.error && <Typography variant="caption" color="error" display="block">{h.error}</Typography>}
                    </TableCell>
                  </TableRow>
                ))}
                {!history.length && <TableRow><TableCell colSpan={8}>No backup activity yet.</TableCell></TableRow>}
              </TableBody>
            </Table>
          </>
        )}
      </CardContent>

      <Dialog open={restoreOpen} onClose={() => setRestoreOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle>Restore a daily backup</DialogTitle>
        <DialogContent>
          <Typography variant="body2" paragraph>
            Restoring replaces ALL current data with the backup. For safety it needs Administrator rights on the server computer and is not started from the browser.
            The current database is kept under another name and a safety backup is taken first, so a restore can be undone.
          </Typography>
          <Typography variant="body2" paragraph>On the server computer, open <b>Command Prompt as Administrator</b> and run:</Typography>
          <Box component="pre" sx={{ p: 1.5, bgcolor: 'grey.100', borderRadius: 1, fontSize: 12, whiteSpace: 'pre-wrap' }}>
            {`"C:\\Program Files\\G OPTICALS\\resources\\server\\gtrade-ctl.cmd" daily-backup restore --date ${today?.date || 'YYYY-MM-DD'} --confirm`}
          </Box>
          <Typography variant="caption" color="text.secondary">
            Use the program folder of this installation (older installations: C:\Program Files\G-TRADE). For a file on a USB disk use --file "E:\path\G-OPTICALS-DAILY-BACKUP-YYYY-MM-DD.gbackup".
            Everyone should sign out first; the app is unavailable for a few minutes while the restore runs.
          </Typography>
        </DialogContent>
        <DialogActions><Button onClick={() => setRestoreOpen(false)}>Close</Button></DialogActions>
      </Dialog>
    </Card>
  );
}
