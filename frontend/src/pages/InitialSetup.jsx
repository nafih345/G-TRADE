// Windows Local edition, first run: the installation has no account yet (/api/local/setup/ says so).
// On the main PC (server computer) this creates the company and its Owner/Admin; on any other PC it
// only explains where to do that, because the server accepts the request from the main PC alone.
import React, { useState } from 'react';
import axios from 'axios';
import {
  Alert, Box, Button, Card, CardContent, CircularProgress, Grid, IconButton, InputAdornment, TextField, Typography,
} from '@mui/material';
import { Visibility, VisibilityOff } from '@mui/icons-material';
import BRAND from '../utils/brand';

const EMPTY = { company_name: '', branch_name: '', admin_full_name: '', admin_username: '', admin_email: '', admin_phone: '',
  admin_password: '', confirm_password: '' };

export default function InitialSetup({ mainPc, onDone, onRetry }) {
  const [form, setForm] = useState(EMPTY);
  const [errors, setErrors] = useState({});
  const [general, setGeneral] = useState('');
  const [saving, setSaving] = useState(false);
  const [show, setShow] = useState(false);
  const set = (key) => (e) => { setForm((f) => ({ ...f, [key]: e.target.value })); setErrors((x) => ({ ...x, [key]: undefined })); };

  const submit = async (e) => {
    e.preventDefault();
    if (saving) return;
    if (form.admin_password !== form.confirm_password) {
      setErrors({ confirm_password: 'The two passwords are different.' });
      return;
    }
    setSaving(true); setGeneral('');
    try {
      const { data } = await axios.post('/api/local/setup/', form, { __silentError: true });
      onDone(data.username);
    } catch (err) {
      const d = err?.response?.data;
      if (d?.code === 'already_set_up') { onDone(''); return; }
      setErrors(d?.errors || {});
      setGeneral(d?.errors ? '' : (d?.detail || 'The account could not be created. Check that the server is running and try again.'));
    } finally {
      setSaving(false);
    }
  };

  const field = (key, label, props = {}) => (
    <TextField fullWidth size="small" label={label} value={form[key]} onChange={set(key)} disabled={saving}
      error={Boolean(errors[key])} helperText={errors[key] || ' '} {...props} />
  );
  const password = (key, label) => field(key, label, {
    required: true, type: show ? 'text' : 'password', autoComplete: 'new-password',
    InputProps: { endAdornment: (
      <InputAdornment position="end">
        <IconButton size="small" edge="end" aria-label={show ? 'Hide passwords' : 'Show passwords'} onClick={() => setShow((v) => !v)}>
          {show ? <VisibilityOff fontSize="small" /> : <Visibility fontSize="small" />}
        </IconButton>
      </InputAdornment>
    ) },
  });

  return (
    <Box sx={{ minHeight: '100vh', display: 'grid', placeItems: 'center', p: 2, bgcolor: 'background.default' }}>
      <Card sx={{ width: '100%', maxWidth: 640 }}>
        <CardContent sx={{ p: { xs: 2, sm: 4 } }}>
          <Typography variant="overline" color="text.secondary">{BRAND.wordmarkCaps}</Typography>
          {!mainPc ? (
            <>
              <Typography variant="h5" fontWeight={800} gutterBottom>Finish the setup on the main PC</Typography>
              <Typography color="text.secondary" sx={{ mb: 2 }}>
                This G OPTICALS server has no Owner/Admin account yet. Open G OPTICALS on the main PC (where the server is
                installed), create the account there, then sign in here with it.
              </Typography>
              <Button variant="contained" onClick={onRetry}>Check again</Button>
            </>
          ) : (
            <Box component="form" noValidate onSubmit={submit}>
              <Typography variant="h5" fontWeight={800} gutterBottom>Create the Owner/Admin account</Typography>
              <Typography color="text.secondary" sx={{ mb: 2.5 }}>
                This account manages the company, users, clients and the subscription of this installation. The same
                account signs in on every PC connected to this server.
              </Typography>
              {general && <Alert severity="error" sx={{ mb: 2 }}>{general}</Alert>}
              <Grid container columnSpacing={2}>
                <Grid item xs={12} sm={6}>{field('company_name', 'Company name', { required: true, autoFocus: true, inputProps: { maxLength: 150 } })}</Grid>
                <Grid item xs={12} sm={6}>{field('branch_name', 'Main branch name', { inputProps: { maxLength: 100 } })}</Grid>
                <Grid item xs={12} sm={6}>{field('admin_full_name', 'Full name', { required: true, inputProps: { maxLength: 150 } })}</Grid>
                <Grid item xs={12} sm={6}>{field('admin_username', 'Username', { required: true, autoComplete: 'off', inputProps: { maxLength: 150, spellCheck: false } })}</Grid>
                <Grid item xs={12} sm={6}>{field('admin_email', 'Email (optional)', { type: 'email' })}</Grid>
                <Grid item xs={12} sm={6}>{field('admin_phone', 'Phone (optional)', { type: 'tel', inputProps: { maxLength: 20 } })}</Grid>
                <Grid item xs={12} sm={6}>{password('admin_password', 'Password')}</Grid>
                <Grid item xs={12} sm={6}>{password('confirm_password', 'Confirm password')}</Grid>
              </Grid>
              <Button type="submit" variant="contained" fullWidth size="large" disabled={saving}
                startIcon={saving ? <CircularProgress size={18} color="inherit" /> : null}>
                {saving ? 'Creating…' : 'Create account'}
              </Button>
            </Box>
          )}
        </CardContent>
      </Card>
    </Box>
  );
}
