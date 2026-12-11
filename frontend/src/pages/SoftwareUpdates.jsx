// Software Updates (/software-updates).
//
// Cloud (platform owner): the central release console — latest / cloud version, installations,
//   success / failure counts, release history; publish a vendor-signed release (GTR1… from
//   windows/tooling/sign_release.py — the server verifies it, it never signs), pause / resume /
//   withdraw a release, and each installation's update log.
// Windows edition (administrators, in the desktop app): this installation's version, the latest
//   compatible release and its notes, Check / Download / Install / restart. The desktop shell
//   verifies the vendor signature and the SHA-256 before anything is downloaded or installed, and
//   the installer takes a verified backup, migrates, health-checks and restores the previous
//   version by itself if anything fails.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import {
  Alert, Box, Button, Card, CardContent, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Grid,
  LinearProgress, Stack, Tab, Table, TableBody, TableCell, TableHead, TableRow, Tabs, TextField, ToggleButton,
  ToggleButtonGroup, Typography,
} from '@mui/material';
import { IS_LOCAL_EDITION, desktopBridge } from '../utils/edition';
import { apiErrorMessage } from '../utils/apiError';
import { useAuth } from '../context/AuthContext';

const API = '/api/superadmin/releases/';
const fmtDate = (v) => (v ? new Date(v).toLocaleString() : '—');
const fmtSize = (b) => (b ? `${(b / 1048576).toFixed(1)} MB` : '—');

function Stat({ label, value, tone }) {
  return (
    <Card variant="outlined" sx={{ height: '100%' }}>
      <CardContent sx={{ py: 1.5 }}>
        <Typography variant="caption" color="text.secondary" fontWeight={700}>{label}</Typography>
        <Typography variant="h6" fontWeight={850} color={tone || 'text.primary'}>{value ?? '—'}</Typography>
      </CardContent>
    </Card>
  );
}

const STATUS_COLOR = { PUBLISHED: 'success', PAUSED: 'warning', WITHDRAWN: 'default', SUCCEEDED: 'success', FAILED: 'error', ROLLED_BACK: 'error', VERIFY_FAILED: 'error' };

// ---------------------------------------------------------------- cloud: central release console
function ReleaseConsole() {
  const [tab, setTab] = useState(0);
  const [dash, setDash] = useState(null);
  const [releases, setReleases] = useState([]);
  const [installs, setInstalls] = useState([]);
  const [error, setError] = useState('');
  const [publishOpen, setPublishOpen] = useState(false);
  const [blob, setBlob] = useState('');
  const [busy, setBusy] = useState(false);
  const [stateDlg, setStateDlg] = useState(null); // {release, action}
  const [reason, setReason] = useState('');
  const [events, setEvents] = useState(null);

  const load = useCallback(async () => {
    setError('');
    try {
      const [d, r, i] = await Promise.all([axios.get(`${API}dashboard/`), axios.get(`${API}releases/`), axios.get(`${API}installations/`)]);
      setDash(d.data); setReleases(r.data.results || []); setInstalls(i.data.results || []);
    } catch (e) { setError(apiErrorMessage(e, 'Could not load the release service.')); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const publish = async () => {
    setBusy(true); setError('');
    try { await axios.post(`${API}releases/`, { signed_manifest: blob.trim() }); setPublishOpen(false); setBlob(''); await load(); }
    catch (e) { setError(apiErrorMessage(e, 'The release was not accepted.')); }
    finally { setBusy(false); }
  };
  const changeState = async () => {
    setBusy(true); setError('');
    try { await axios.post(`${API}releases/${stateDlg.release.id}/${stateDlg.action}/`, { reason }); setStateDlg(null); setReason(''); await load(); }
    catch (e) { setError(apiErrorMessage(e)); }
    finally { setBusy(false); }
  };
  const openEvents = async (inst) => {
    try { setEvents((await axios.get(`${API}installations/${inst.id}/events/`)).data); }
    catch (e) { setError(apiErrorMessage(e)); }
  };

  return (
    <Box>
      {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}
      {dash && !dash.trusted_key_ids?.length && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          No release-signing public key is configured yet, so no release can be published. Run
          <b> windows/tooling/sign_release.py generate-key</b> on the release PC, add the public key to both trusted-key files and redeploy.
        </Alert>
      )}
      <Grid container spacing={1.5} sx={{ mb: 2 }}>
        <Grid item xs={6} md={2}><Stat label="Latest stable" value={dash?.latest_stable} /></Grid>
        <Grid item xs={6} md={2}><Stat label="Cloud version" value={`${dash?.cloud_version || '—'}${dash?.cloud_commit ? ` · ${dash.cloud_commit}` : ''}`} /></Grid>
        <Grid item xs={6} md={2}><Stat label={`Active installations (${dash?.active_days || 30} d)`} value={dash?.active_installations} /></Grid>
        <Grid item xs={6} md={2}><Stat label="Need an update" value={dash?.installations_needing_update} tone={dash?.installations_needing_update ? 'warning.main' : undefined} /></Grid>
        <Grid item xs={6} md={2}><Stat label="Updates OK / failed" value={dash ? `${dash.update_success_count} / ${dash.update_failure_count}` : '—'} tone={dash?.update_failure_count ? 'error.main' : undefined} /></Grid>
        <Grid item xs={6} md={2}><Stat label="Last update" value={fmtDate(dash?.last_update_at)} /></Grid>
      </Grid>
      <Stack direction="row" alignItems="center" sx={{ mb: 1 }}>
        <Tabs value={tab} onChange={(_e, v) => setTab(v)} sx={{ flex: 1 }}>
          <Tab label="Release history" /><Tab label="Installations" />
        </Tabs>
        <Button onClick={load} sx={{ mr: 1 }}>Refresh</Button>
        <Button variant="contained" onClick={() => setPublishOpen(true)}>Publish release</Button>
      </Stack>
      {tab === 0 && (
        <Table size="small">
          <TableHead><TableRow>
            <TableCell>Version</TableCell><TableCell>Channel</TableCell><TableCell>Title / notes</TableCell><TableCell>Min. from</TableCell>
            <TableCell>Migrations</TableCell><TableCell>Package</TableCell><TableCell>Status</TableCell><TableCell align="right">Actions</TableCell>
          </TableRow></TableHead>
          <TableBody>
            {releases.map((r) => (
              <TableRow key={r.id}>
                <TableCell><b>{r.version}</b><Typography variant="caption" display="block" color="text.secondary">{r.build_id}</Typography></TableCell>
                <TableCell><Chip size="small" label={r.channel} color={r.channel === 'beta' ? 'secondary' : 'default'} /></TableCell>
                <TableCell sx={{ maxWidth: 360 }}><b>{r.title}</b><Typography variant="caption" display="block" sx={{ whiteSpace: 'pre-wrap' }}>{r.notes}</Typography></TableCell>
                <TableCell>{r.min_supported_version}</TableCell>
                <TableCell>{r.requires_migrations ? `Yes (${r.migration_count} total)` : 'No'}</TableCell>
                <TableCell>{fmtSize(r.package_size)}<Typography variant="caption" display="block" sx={{ fontFamily: 'monospace' }}>{r.package_sha256.slice(0, 16)}…</Typography></TableCell>
                <TableCell><Chip size="small" label={r.status} color={STATUS_COLOR[r.status]} />{r.status_reason && <Typography variant="caption" display="block">{r.status_reason}</Typography>}</TableCell>
                <TableCell align="right">
                  {r.status === 'PUBLISHED' && <Button size="small" color="warning" onClick={() => setStateDlg({ release: r, action: 'pause' })}>Pause</Button>}
                  {r.status === 'PAUSED' && <Button size="small" onClick={() => setStateDlg({ release: r, action: 'resume' })}>Resume</Button>}
                  {r.status !== 'WITHDRAWN' && <Button size="small" color="error" onClick={() => setStateDlg({ release: r, action: 'withdraw' })}>Withdraw</Button>}
                </TableCell>
              </TableRow>
            ))}
            {!releases.length && <TableRow><TableCell colSpan={8}><Typography color="text.secondary">No release published yet.</Typography></TableCell></TableRow>}
          </TableBody>
        </Table>
      )}
      {tab === 1 && (
        <Table size="small">
          <TableHead><TableRow>
            <TableCell>Installation</TableCell><TableCell>Version</TableCell><TableCell>Channel</TableCell><TableCell>Last check</TableCell>
            <TableCell>Last update</TableCell><TableCell>OK / failed</TableCell><TableCell />
          </TableRow></TableHead>
          <TableBody>
            {installs.map((i) => (
              <TableRow key={i.id}>
                <TableCell>{i.label || i.id.slice(0, 8)}</TableCell>
                <TableCell>{i.installed_version || '—'}{dash?.latest_stable && i.installed_version && i.installed_version !== dash.latest_stable && <Chip size="small" sx={{ ml: 1 }} color="warning" label="update due" />}</TableCell>
                <TableCell>{i.channel}</TableCell>
                <TableCell>{fmtDate(i.last_check_at)}</TableCell>
                <TableCell>{i.last_status ? <Chip size="small" label={`${i.last_status} ${i.last_status_version}`} color={STATUS_COLOR[i.last_status]} /> : '—'}
                  {i.last_error && <Typography variant="caption" color="error" display="block">{i.last_error}</Typography>}</TableCell>
                <TableCell>{i.success_count} / {i.failure_count}</TableCell>
                <TableCell><Button size="small" onClick={() => openEvents(i)}>Log</Button></TableCell>
              </TableRow>
            ))}
            {!installs.length && <TableRow><TableCell colSpan={7}><Typography color="text.secondary">No installation has checked in yet.</Typography></TableCell></TableRow>}
          </TableBody>
        </Table>
      )}

      <Dialog open={publishOpen} onClose={() => setPublishOpen(false)} maxWidth="md" fullWidth>
        <DialogTitle>Publish a signed release</DialogTitle>
        <DialogContent>
          <Typography variant="body2" sx={{ mb: 1 }}>
            Paste the manifest written by <b>sign_release.py sign</b> (starts with GTR1.). It is verified against the trusted release keys;
            installations download only the installer it names, and only if its SHA-256 matches. Publish to <b>beta</b> first and pilot it on one PC.
          </Typography>
          <TextField value={blob} onChange={(e) => setBlob(e.target.value)} multiline minRows={6} fullWidth placeholder="GTR1.…" inputProps={{ style: { fontFamily: 'monospace', fontSize: 12 } }} />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setPublishOpen(false)}>Cancel</Button>
          <Button variant="contained" disabled={busy || !blob.trim().startsWith('GTR1.')} onClick={publish}>Verify &amp; publish</Button>
        </DialogActions>
      </Dialog>
      <Dialog open={!!stateDlg} onClose={() => setStateDlg(null)} maxWidth="sm" fullWidth>
        <DialogTitle>{stateDlg?.action === 'pause' ? 'Pause' : stateDlg?.action === 'resume' ? 'Resume' : 'Withdraw'} release {stateDlg?.release.version}</DialogTitle>
        <DialogContent>
          <Typography variant="body2" sx={{ mb: 1 }}>
            {stateDlg?.action === 'resume' ? 'Installations will be offered this release again.'
              : 'Installations stop being offered this release immediately (ones already updated keep it). Withdrawn releases cannot be resumed.'}
          </Typography>
          {stateDlg?.action !== 'resume' && <TextField label="Reason (shown in the history)" value={reason} onChange={(e) => setReason(e.target.value)} fullWidth />}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setStateDlg(null)}>Cancel</Button>
          <Button variant="contained" color={stateDlg?.action === 'resume' ? 'primary' : 'warning'} disabled={busy} onClick={changeState}>Confirm</Button>
        </DialogActions>
      </Dialog>
      <Dialog open={!!events} onClose={() => setEvents(null)} maxWidth="md" fullWidth>
        <DialogTitle>Update log — {events?.installation?.label || events?.installation?.id?.slice(0, 8)}</DialogTitle>
        <DialogContent>
          <Table size="small"><TableBody>
            {(events?.results || []).map((e, n) => (
              <TableRow key={n}><TableCell>{fmtDate(e.at)}</TableCell><TableCell><Chip size="small" label={e.kind} color={STATUS_COLOR[e.kind]} /></TableCell>
                <TableCell>{e.from_version} → {e.to_version}</TableCell><TableCell>{e.message}</TableCell></TableRow>
            ))}
            {!events?.results?.length && <TableRow><TableCell>No update attempts reported yet.</TableCell></TableRow>}
          </TableBody></Table>
        </DialogContent>
        <DialogActions><Button onClick={() => setEvents(null)}>Close</Button></DialogActions>
      </Dialog>
    </Box>
  );
}

// ------------------------------------------------------- Windows edition: this installation
function InstallationUpdates() {
  const bridge = desktopBridge();
  const updates = bridge?.updates;
  const [info, setInfo] = useState(null);
  const [busy, setBusy] = useState('');
  const [readiness, setReadiness] = useState(null);
  const [confirm, setConfirm] = useState(false);

  useEffect(() => {
    if (!updates) return undefined;
    updates.status().then(setInfo).catch(() => {});
    return updates.onChange(setInfo);
  }, [updates]);

  const run = async (name, fn) => {
    setBusy(name);
    try { setInfo(await fn()); } catch (e) { setInfo((i) => ({ ...(i || {}), error: e.message })); }
    finally { setBusy(''); }
  };
  const startInstall = async () => {
    let r = null;
    try { r = (await axios.get('/api/security/update-readiness/')).data; } catch { r = null; }
    setReadiness(r); setConfirm(true);
  };

  if (!updates) {
    return (
      <Alert severity="info">
        Updates are installed from the <b>G OPTICALS desktop app on the server PC</b> (signed in as an administrator).
        A browser or LAN workstation cannot install them.
      </Alert>
    );
  }
  const a = info?.available;
  const phase = info?.phase || 'idle';
  return (
    <Box>
      {info?.lastOutcome && (
        <Alert severity={info.lastOutcome.kind === 'SUCCEEDED' ? 'success' : 'error'} sx={{ mb: 2 }}>
          {info.lastOutcome.kind === 'SUCCEEDED'
            ? `Updated from ${info.lastOutcome.from} to ${info.lastOutcome.to}.`
            : `The update to ${info.lastOutcome.to} did not complete; the previous version ${info.lastOutcome.from} was restored automatically. ${info.lastOutcome.message || ''}`}
        </Alert>
      )}
      {info?.error && <Alert severity="error" sx={{ mb: 2 }}>{info.error}</Alert>}
      {info && !info.keysConfigured && <Alert severity="warning" sx={{ mb: 2 }}>This build carries no release-signing key, so it cannot verify online updates. Install new versions with the setup file.</Alert>}
      <Grid container spacing={1.5} sx={{ mb: 2 }}>
        <Grid item xs={6} md={3}><Stat label="Installed version" value={info?.installedVersion} /></Grid>
        <Grid item xs={6} md={3}><Stat label="Available version" value={a?.version || (phase === 'up-to-date' ? info?.installedVersion : '—')} /></Grid>
        <Grid item xs={6} md={3}><Stat label="Status" value={{ idle: 'Not checked', checking: 'Checking…', available: 'Update available', downloading: 'Downloading…', downloaded: 'Ready to install', installing: 'Installing…', 'up-to-date': 'Up to date', error: 'Needs attention' }[phase] || phase} tone={phase === 'available' || phase === 'downloaded' ? 'primary.main' : undefined} /></Grid>
        <Grid item xs={6} md={3}><Stat label="Last checked" value={fmtDate(info?.checkedAt)} /></Grid>
      </Grid>
      <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 2, flexWrap: 'wrap', gap: 1 }}>
        <Button variant="outlined" disabled={!!busy} onClick={() => run('check', updates.check)}>Check for updates</Button>
        <Button variant="outlined" disabled={!!busy || phase !== 'available'} onClick={() => run('download', updates.download)}>Download update{a ? ` (${fmtSize(a.size)})` : ''}</Button>
        <Button variant="contained" disabled={!!busy || phase !== 'downloaded'} onClick={startInstall}>Install update &amp; restart</Button>
        <Box sx={{ flex: 1 }} />
        <Typography variant="body2" color="text.secondary">Channel</Typography>
        <ToggleButtonGroup size="small" exclusive value={info?.channel || 'stable'} onChange={(_e, v) => v && run('channel', () => updates.setChannel(v))}>
          <ToggleButton value="stable">Stable</ToggleButton><ToggleButton value="beta">Beta</ToggleButton>
        </ToggleButtonGroup>
      </Stack>
      {(busy === 'download' || phase === 'downloading') && <LinearProgress variant={info?.progress != null ? 'determinate' : 'indeterminate'} value={(info?.progress || 0) * 100} sx={{ mb: 2 }} />}
      {info?.message && <Typography variant="body2" sx={{ mb: 2 }}>{info.message}</Typography>}
      {a && (
        <Card variant="outlined" sx={{ mb: 2 }}><CardContent>
          <Typography fontWeight={850}>{a.version} — {a.title}</Typography>
          <Typography variant="caption" color="text.secondary">Released {fmtDate(a.releasedAt)} · build {a.buildId} · updates from {a.minSupportedVersion} or newer · {a.requiresMigrations ? 'includes database changes (a verified backup is taken first)' : 'no database changes'}</Typography>
          <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', mt: 1 }}>{a.notes}</Typography>
          {info?.compatibility?.reasons?.length > 0 && <Alert severity="info" sx={{ mt: 1 }}>{info.compatibility.reasons.join('; ')}</Alert>}
        </CardContent></Card>
      )}
      {!!info?.history?.length && (
        <>
          <Typography variant="subtitle2" fontWeight={800}>Update history on this PC</Typography>
          <Table size="small"><TableBody>
            {info.history.map((h, n) => (
              <TableRow key={n}><TableCell>{fmtDate(h.at)}</TableCell><TableCell><Chip size="small" label={h.kind} color={STATUS_COLOR[h.kind]} /></TableCell>
                <TableCell>{h.from ? `${h.from} → ${h.to}` : h.version || h.to || ''}</TableCell><TableCell>{h.message || ''}</TableCell></TableRow>
            ))}
          </TableBody></Table>
        </>
      )}
      <Dialog open={confirm} onClose={() => setConfirm(false)} maxWidth="sm" fullWidth>
        <DialogTitle>Install {a?.version}?</DialogTitle>
        <DialogContent>
          <Typography variant="body2" sx={{ mb: 1 }}>
            The server stops for a few minutes. The installer first takes and verifies a full backup, then updates the program
            {a?.requiresMigrations ? ' and the database' : ''}, checks that everything is healthy and restarts the app. If any step fails it restores
            the previous version and the backup automatically. Windows asks an administrator to approve the installer.
          </Typography>
          {readiness?.active_other_sessions > 0 && (
            <Alert severity="warning" sx={{ mb: 1 }}>{readiness.active_other_sessions} other user(s) were active in the last {readiness.active_window_minutes} minutes. Ask them to finish and save open bills first.</Alert>
          )}
          {readiness && <Typography variant="caption" color="text.secondary">Last successful backup: {fmtDate(readiness.last_verified_backup_at)}</Typography>}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirm(false)}>Not now</Button>
          <Button variant="contained" color={readiness?.active_other_sessions ? 'warning' : 'primary'} onClick={() => { setConfirm(false); run('install', () => updates.install({ confirmBusy: true, activeUsers: readiness?.active_other_sessions || 0 })); }}>
            {readiness?.active_other_sessions ? 'Install anyway' : 'Install now'}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}

export default function SoftwareUpdates() {
  const { user } = useAuth();
  const showConsole = useMemo(() => !IS_LOCAL_EDITION && user?.is_platform_admin, [user]);
  return (
    <Box sx={{ p: { xs: 1.5, md: 3 } }}>
      <Typography variant="h5" fontWeight={850} sx={{ mb: 0.5 }}>Software Updates</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        {showConsole ? 'Signed releases for Windows installations and their update status. The cloud is updated by its own deployment; Windows PCs install a release only after an administrator approves it.'
          : 'Signed updates for this installation. Nothing is installed without your approval.'}
      </Typography>
      {showConsole ? <ReleaseConsole /> : IS_LOCAL_EDITION ? <InstallationUpdates /> : <Alert severity="info">Only the platform owner manages releases.</Alert>}
    </Box>
  );
}
