import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import axios from 'axios';
import {
  Alert, Box, Button, Chip, CircularProgress, Collapse, FormControlLabel, Grid, IconButton,
  InputAdornment, Link, MenuItem, Stack, Switch, TextField, Tooltip, Typography,
} from '@mui/material';
import {
  WhatsApp as WhatsAppIcon, Visibility, VisibilityOff, Send as SendIcon, HelpOutline as HelpIcon,
} from '@mui/icons-material';
import { apiErrorMessage } from '../../../utils/apiError';
import { notify } from '../../../utils/notify';
import { formatDate, formatTime } from '../../../utils/localeFormat';
import { SectionCard, greenButtonSx } from './storeUi';

const API = '/api/company/whatsapp-settings/';
const EMPTY = { enabled: false, provider: 'ultramsg', api_url: 'https://api.ultramsg.com', instance_id: '', api_token: '' };

const fromServer = (d) => ({
  enabled: Boolean(d.enabled),
  provider: d.provider && d.provider !== 'none' ? d.provider : 'ultramsg',
  api_url: d.api_url || '',
  instance_id: d.instance_id || '',
  api_token: '',                                   // write-only: never comes back from the server
});

function statusChip(saved) {
  const st = saved?.status || {};
  if (st.configured && st.source === 'tenant') return <Chip size="small" color="success" label="Active" sx={{ fontWeight: 700 }} />;
  if (st.configured && st.source === 'server') return <Chip size="small" color="info" label="Using server default" sx={{ fontWeight: 700 }} />;
  if (st.reason === 'disabled') return <Chip size="small" label="Off" sx={{ fontWeight: 700 }} />;
  if (st.reason === 'incomplete') return <Chip size="small" color="warning" label="Incomplete" sx={{ fontWeight: 700 }} />;
  return <Chip size="small" variant="outlined" label="Not set up" sx={{ fontWeight: 700 }} />;
}

/**
 * Settings → Store & Clinic Profile → WhatsApp Integration: this shop's own WhatsApp sender for
 * Eye Test → "Send to WhatsApp" (backend apps/company/whatsapp_settings.py). Saved on its own,
 * separate from the profile form above. The API token is write-only.
 */
export default function WhatsAppIntegrationCard() {
  const location = useLocation();
  const cardRef = useRef(null);
  const [saved, setSaved] = useState(null);
  const [form, setForm] = useState(EMPTY);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [testPhone, setTestPhone] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [helpOpen, setHelpOpen] = useState(false);

  const load = () => axios.get(API)
    .then(({ data }) => { setSaved(data); setForm(fromServer(data)); setLoadError(''); })
    .catch((e) => setLoadError(apiErrorMessage(e, 'Could not load the WhatsApp settings.')));
  useEffect(() => { load(); }, []);

  // ?tab=store&section=whatsapp (the Eye Test "configure UltraMsg" link) scrolls here.
  useEffect(() => {
    if (new URLSearchParams(location.search).get('section') !== 'whatsapp' || !saved) return;
    const t = setTimeout(() => cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 150);
    return () => clearTimeout(t);
  }, [location.search, saved]);

  const providers = saved?.providers || [];
  const provider = providers.find((p) => p.value === form.provider) || {};
  const canEdit = saved?.can_edit !== false;
  const base = saved ? fromServer(saved) : EMPTY;
  const dirty = useMemo(() => Boolean(saved) && (
    form.enabled !== base.enabled || form.provider !== base.provider || form.api_url !== base.api_url
    || form.instance_id !== base.instance_id || Boolean(form.api_token)
  ), [form, saved]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e?.target ? (e.target.type === 'checkbox' ? e.target.checked : e.target.value) : e }));
  const setProvider = (e) => {
    const next = providers.find((p) => p.value === e.target.value) || {};
    setForm((f) => {
      const knownDefault = !f.api_url || providers.some((p) => p.default_url && p.default_url === f.api_url);
      return { ...f, provider: e.target.value, api_url: knownDefault ? (next.default_url || '') : f.api_url };
    });
  };

  const save = async (overrides = {}) => {
    if (saving) return null;
    const body = { ...form, ...overrides };
    const payload = {
      enabled: body.enabled, provider: body.provider, api_url: body.api_url.trim(), instance_id: body.instance_id.trim(),
    };
    if (body.api_token.trim()) payload.api_token = body.api_token.trim();
    setSaving(true);
    try {
      const { data } = await axios.patch(API, payload, { __silentError: true });
      setSaved(data);
      setForm(fromServer(data));
      setShowToken(false);
      notify(data.enabled ? 'WhatsApp auto-send is on.' : 'WhatsApp settings saved.', 'success');
      return data;
    } catch (e) {
      notify(apiErrorMessage(e, 'Could not save the WhatsApp settings.'), 'error');
      return null;
    } finally {
      setSaving(false);
    }
  };

  const clearToken = async () => {
    setSaving(true);
    try {
      const { data } = await axios.patch(API, { clear_token: true, enabled: false }, { __silentError: true });
      setSaved(data);
      setForm(fromServer(data));
      notify('Saved API token removed. Auto-send is off.', 'success');
    } catch (e) {
      notify(apiErrorMessage(e, 'Could not remove the token.'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const sendTest = async () => {
    if (testing) return;
    if (!testPhone.trim()) { notify('Enter the mobile number to send the test message to.', 'warning'); return; }
    setTesting(true);
    setTestResult(null);
    try {
      const payload = { phone: testPhone, provider: form.provider, api_url: form.api_url, instance_id: form.instance_id };
      if (form.api_token.trim()) payload.api_token = form.api_token.trim();
      const { data } = await axios.post(`${API}test/`, payload, { __silentError: true, timeout: 60000 });
      setTestResult({ ok: true, detail: data.detail });
      notify(data.detail, 'success');
    } catch (e) {
      const detail = e?.response?.data?.detail || apiErrorMessage(e, 'The test message could not be sent.');
      setTestResult({ ok: false, detail });
      notify(detail, 'error');
    } finally {
      setTesting(false);
      axios.get(API).then(({ data }) => setSaved((s) => ({ ...s, ...data }))).catch(() => {});
    }
  };

  const lastTest = saved?.last_test_at
    ? `${saved.last_test_ok ? 'Last test passed' : 'Last test failed'} · ${formatDate(saved.last_test_at)} ${formatTime(saved.last_test_at)}`
    : '';

  return (
    <Box
      ref={cardRef}
      sx={{ scrollMarginTop: 16 }}
      // Ctrl+S inside this card saves the WhatsApp settings, not the profile form above.
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
          e.preventDefault();
          e.stopPropagation();
          if (canEdit && dirty) save();
        }
      }}
    >
      <SectionCard
        id="sp-whatsapp"
        icon={<WhatsAppIcon />}
        title="WhatsApp Integration"
        subtitle="Send Eye Test records & receipts (PDF + details) straight to patients from your own WhatsApp number"
        action={saved ? statusChip(saved) : null}
      >
        {loadError && <Alert severity="error" sx={{ mb: 2 }}>{loadError}</Alert>}
        {!saved && !loadError && <Box sx={{ py: 3, display: 'grid', placeItems: 'center' }}><CircularProgress size={26} /></Box>}

        {saved && (
          <Stack spacing={2}>
            {!canEdit && <Alert severity="info">Only a Super Admin or Administrator can change these settings.</Alert>}
            {saved.status?.source === 'server' && !saved.token_set && (
              <Alert severity="info">
                Auto-send currently uses the server's default WhatsApp number. Enter your own provider below to send from your shop's number.
              </Alert>
            )}

            <FormControlLabel
              control={<Switch checked={form.enabled} onChange={set('enabled')} color="success" disabled={!canEdit} inputProps={{ 'aria-label': 'WhatsApp auto-send' }} />}
              label={(
                <Box>
                  <Typography fontWeight={700}>WhatsApp Auto-Send</Typography>
                  <Typography variant="caption" color="text.secondary">
                    "Send to WhatsApp" on a saved eye test delivers the PDF and summary directly — no manual attaching.
                  </Typography>
                </Box>
              )}
              sx={{ alignItems: 'flex-start', m: 0, '& .MuiSwitch-root': { mt: -0.5 } }}
            />

            {/* Box wrapper: Stack resets child margins, which would cancel the Grid container's
                negative margin and push the fields past the card's right edge. */}
            <Box>
            <Grid container spacing={2}>
              <Grid item xs={12} sm={6}>
                <TextField
                  select fullWidth size="small" label="Provider" value={form.provider} onChange={setProvider} disabled={!canEdit}
                  helperText={provider.note || ' '}
                >
                  {providers.map((p) => (
                    <MenuItem key={p.value} value={p.value}>{p.label}{p.recommended ? ' (Recommended)' : ''}</MenuItem>
                  ))}
                </TextField>
              </Grid>
              <Grid item xs={12} sm={6}>
                <TextField
                  fullWidth size="small" label="API URL" value={form.api_url} onChange={set('api_url')} disabled={!canEdit}
                  placeholder={provider.default_url || 'https://…'}
                  helperText={form.provider === 'wati' ? 'Your Wati API endpoint (Wati → API Docs)' : `Default: ${provider.default_url || '—'}`}
                  inputProps={{ spellCheck: false, autoComplete: 'off' }}
                />
              </Grid>
              <Grid item xs={12} sm={6}>
                <TextField
                  fullWidth size="small" label={provider.instance_label || 'Instance ID'} value={form.instance_id}
                  onChange={set('instance_id')} disabled={!canEdit || provider.instance_required === false}
                  placeholder={form.provider === 'ultramsg' ? 'instance12345' : ''}
                  helperText={provider.instance_required === false ? 'Not needed for Wati' : ' '}
                  inputProps={{ spellCheck: false, autoComplete: 'off' }}
                />
              </Grid>
              <Grid item xs={12} sm={6}>
                <TextField
                  fullWidth size="small" label="API Token" value={form.api_token} onChange={set('api_token')} disabled={!canEdit}
                  type={showToken ? 'text' : 'password'}
                  placeholder={saved.token_set ? `Saved ${saved.token_hint} — leave blank to keep` : 'Paste your API token'}
                  helperText={saved.token_set
                    ? <>Token saved ({saved.token_hint}).{canEdit && <> <Link component="button" type="button" variant="caption" onClick={clearToken} disabled={saving}>Remove</Link></>}</>
                    : 'Stored securely; never shown again after saving.'}
                  inputProps={{ autoComplete: 'new-password', spellCheck: false }}
                  InputProps={{
                    endAdornment: (
                      <InputAdornment position="end">
                        <IconButton size="small" edge="end" onClick={() => setShowToken((v) => !v)} aria-label={showToken ? 'Hide token' : 'Show token'}>
                          {showToken ? <VisibilityOff fontSize="small" /> : <Visibility fontSize="small" />}
                        </IconButton>
                      </InputAdornment>
                    ),
                  }}
                />
              </Grid>
            </Grid>
            </Box>

            <Box>
              <Link component="button" type="button" variant="body2" onClick={() => setHelpOpen((v) => !v)}
                sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, fontWeight: 700 }}>
                <HelpIcon fontSize="small" /> How to connect UltraMsg (5 minutes)
              </Link>
              <Collapse in={helpOpen}>
                <Box component="ol" sx={{ mt: 1, mb: 0, pl: 3, color: 'text.secondary', typography: 'body2', '& li': { mb: 0.5 } }}>
                  <li>Create an account and an instance at <b>ultramsg.com</b>.</li>
                  <li>Scan the instance's QR code with the shop's WhatsApp (Linked devices) — patients will see messages from this number.</li>
                  <li>Copy the <b>Instance ID</b> and <b>Token</b> into the fields above, switch Auto-Send on and Save.</li>
                  <li>Send a test message below to confirm.</li>
                </Box>
              </Collapse>
            </Box>

            {canEdit && (
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} justifyContent="flex-end">
                <Button variant="text" disabled={!dirty || saving} onClick={() => { setForm(fromServer(saved)); setShowToken(false); }} sx={{ textTransform: 'none', fontWeight: 700 }}>
                  Reset
                </Button>
                <Button variant="contained" disabled={!dirty || saving} onClick={() => save()} sx={{ ...greenButtonSx, textTransform: 'none' }}
                  startIcon={saving ? <CircularProgress size={16} sx={{ color: '#fff' }} /> : null}>
                  Save WhatsApp Settings
                </Button>
              </Stack>
            )}

            {canEdit && (
              <Box sx={{ p: 2, borderRadius: 2, bgcolor: 'action.hover' }}>
                <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 1 }}>Test Connection</Typography>
                <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems={{ sm: 'flex-start' }}>
                  <TextField
                    size="small" label="Send a test message to" placeholder="Your mobile number" value={testPhone}
                    onChange={(e) => setTestPhone(e.target.value)} sx={{ flex: 1, minWidth: 0 }}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); sendTest(); } }}
                    inputProps={{ inputMode: 'tel', autoComplete: 'tel' }}
                    helperText="Uses the values above, including unsaved changes."
                  />
                  <Tooltip title="Sends a short WhatsApp message to check the provider details">
                    <span>
                      <Button variant="outlined" color="success" onClick={sendTest} disabled={testing}
                        startIcon={testing ? <CircularProgress size={16} /> : <SendIcon />}
                        sx={{ textTransform: 'none', fontWeight: 700, whiteSpace: 'nowrap', height: 40 }}>
                        {testing ? 'Sending…' : 'Send Test Message'}
                      </Button>
                    </span>
                  </Tooltip>
                </Stack>
                {testResult && <Alert severity={testResult.ok ? 'success' : 'error'} sx={{ mt: 1 }}>{testResult.detail}</Alert>}
                {!testResult && lastTest && (
                  <Typography variant="caption" color={saved.last_test_ok ? 'success.main' : 'error.main'} sx={{ display: 'block', mt: 1 }}>
                    {lastTest}{saved.last_test_detail && !saved.last_test_ok ? ` — ${saved.last_test_detail}` : ''}
                  </Typography>
                )}
              </Box>
            )}
          </Stack>
        )}
      </SectionCard>
    </Box>
  );
}
