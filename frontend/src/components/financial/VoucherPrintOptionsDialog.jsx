import React, { useEffect, useState } from 'react';
import axios from 'axios';
import {
  Alert, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Grid, Typography,
} from '@mui/material';
import { notify } from '../../utils/notify';
import { apiErrorMessage } from '../../utils/apiError';
import { VOUCHER_PRINT_FIELDS } from '../../utils/voucherPrint';

// Which fields the Payment / Receipt / Contra voucher print shows (per company; finance admins).
// The account number is always printed masked, whatever is ticked here.
const API = '/api/financial/voucher-print-settings/';

export default function VoucherPrintOptionsDialog({ open, onClose }) {
  const [values, setValues] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setError('');
    axios.get(API).then((res) => setValues(res.data)).catch((err) => setError(apiErrorMessage(err)));
  }, [open]);

  const save = async () => {
    setSaving(true);
    try {
      await axios.put(API, values);
      notify('Voucher print options saved.', 'success');
      onClose();
    } catch (err) {
      setError(apiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ fontWeight: 800 }}>Voucher Print Options</DialogTitle>
      <DialogContent dividers>
        {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
          Choose what Payment, Receipt and Contra voucher prints show. Bank account numbers are always printed masked (XXXX XXXX 1234).
        </Typography>
        <Grid container>
          {VOUCHER_PRINT_FIELDS.map(([key, label]) => (
            <Grid item xs={12} sm={6} key={key}>
              <FormControlLabel
                disabled={!values || saving}
                control={<Checkbox checked={values ? values[key] !== false : true} onChange={(e) => setValues((v) => ({ ...v, [key]: e.target.checked }))} />}
                label={label}
              />
            </Grid>
          ))}
        </Grid>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" onClick={save} disabled={!values || saving}>Save</Button>
      </DialogActions>
    </Dialog>
  );
}
