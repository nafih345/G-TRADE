// Public "Request installation" page (/#/installation-request, cloud only): a Windows Local
// customer sends the installation request code from G OPTICALS → Licence Details, with their
// business details. The vendor approves it in Windows Local Subscriptions → Installation requests
// and sends the signed key. Nothing is issued here and nothing about any client is shown.
import React, { useState } from 'react';
import axios from 'axios';
import { Alert, Box, Button, Card, CircularProgress, Grid, TextField, Typography } from '@mui/material';

const EMPTY = { request_code: '', business_name: '', email: '', phone: '', reference: '', installation_name: '', device_name: '', message: '' };

export default function InstallationRequest() {
  const [form, setForm] = useState(EMPTY);
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState('');
  const [error, setError] = useState('');
  const set = (k) => (e) => { setForm((f) => ({ ...f, [k]: e.target.value })); setErrors((x) => ({ ...x, [k]: undefined })); };

  const submit = async (e) => {
    e.preventDefault();
    const errs = {};
    if (!form.request_code.trim()) errs.request_code = 'Paste the installation request code.';
    if (!form.business_name.trim()) errs.business_name = 'Enter your business name.';
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(form.email.trim())) errs.email = 'Enter a valid e-mail address.';
    if (Object.keys(errs).length) { setErrors(errs); return; }
    setBusy(true); setError('');
    try {
      const { data } = await axios.post('/api/licence-authority/v1/installation-request', form);
      setDone(data.message || 'Your installation request was received.');
    } catch (err) {
      const d = err?.response?.data || {};
      if (err?.response?.status === 429) setError('Too many requests from this network. Try again later.');
      else if (d.field) setErrors({ [d.field]: d.error });
      else setError(d.error || 'The request could not be sent. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const tf = (k, label, props = {}) => (
    <TextField fullWidth size="small" label={label} value={form[k]} onChange={set(k)} disabled={busy}
      error={Boolean(errors[k])} helperText={errors[k] || props.helperText || ' '} {...props} />
  );
  return (
    <Box sx={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', p: 2, bgcolor: 'background.default' }}>
      <Card sx={{ p: { xs: 2, sm: 4 }, maxWidth: 680, width: '100%' }} component="form" onSubmit={submit} noValidate>
        <Typography variant="h5" fontWeight={800} gutterBottom>Request installation</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 3 }}>
          For G OPTICALS installed on your own computer. Open <b>Licence Details</b> on that computer, copy the
          <b> installation request code</b> and paste it below. Your vendor approves the request and sends your licence key.
        </Typography>
        {done ? (
          <Alert severity="success">{done}</Alert>
        ) : (
          <>
            {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
            <Grid container columnSpacing={2}>
              <Grid item xs={12}>{tf('request_code', 'Installation request code (GTR1…)', { required: true, multiline: true, minRows: 2, maxRows: 5, autoFocus: true })}</Grid>
              <Grid item xs={12} sm={6}>{tf('business_name', 'Business name', { required: true, inputProps: { maxLength: 150 } })}</Grid>
              <Grid item xs={12} sm={6}>{tf('email', 'E-mail', { required: true, type: 'email', inputProps: { maxLength: 254 } })}</Grid>
              <Grid item xs={12} sm={6}>{tf('phone', 'Mobile', { inputProps: { maxLength: 20 } })}</Grid>
              <Grid item xs={12} sm={6}>{tf('reference', 'Client ID or licence ID (if you have one)', { inputProps: { maxLength: 40 } })}</Grid>
              <Grid item xs={12} sm={6}>{tf('installation_name', 'Installation name', { placeholder: 'e.g. Main counter', inputProps: { maxLength: 120 } })}</Grid>
              <Grid item xs={12} sm={6}>{tf('device_name', 'Computer name', { inputProps: { maxLength: 120 } })}</Grid>
              <Grid item xs={12}>{tf('message', 'Message (optional)', { multiline: true, minRows: 2, inputProps: { maxLength: 2000 } })}</Grid>
            </Grid>
            <Button type="submit" variant="contained" fullWidth disabled={busy} startIcon={busy ? <CircularProgress size={16} color="inherit" /> : null}>
              Send request
            </Button>
          </>
        )}
      </Card>
    </Box>
  );
}
