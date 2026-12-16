import React, { useEffect, useState } from 'react';
import axios from 'axios';
import {
  Dialog, DialogTitle, DialogContent, DialogActions, Grid, TextField, Button, Typography,
  FormControlLabel, Switch, Chip, InputAdornment, Alert,
} from '@mui/material';
import { Visibility as EyeIcon } from '@mui/icons-material';
import CurrencySymbol from '../common/CurrencySymbol.jsx';
import { notify } from '../../utils/notify';
import {
  EYE_TEST_TYPES_URL, apiErrorText, eyeTestTypePayload, validateEyeTestTypeForm,
} from '../../utils/eyeTestTypes';

const blank = () => ({ id: null, code: '', name: '', price: '', description: '', is_active: true });

/**
 * Add / Edit Eye Test Master popup — opened by the "+" beside the Eye Test screen's Test Type,
 * and by the Eye Test Master list. Saves to /api/sales/eye-test-types/ and hands the saved row
 * back through onSaved (the Eye Test screen then selects it).
 * `existing` = the master rows already loaded, for the instant duplicate check.
 */
export default function EyeTestMasterDialog({ open, onClose, test = null, existing = [], onSaved }) {
  const [form, setForm] = useState(blank());
  const [errors, setErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [saving, setSaving] = useState(false);
  const isEdit = Boolean(form.id);

  useEffect(() => {
    if (!open) return;
    setErrors({});
    setServerError('');
    setForm(test ? {
      id: test.id, code: test.code || '', name: test.name || '', price: String(test.price ?? ''),
      description: test.description || '', is_active: test.is_active !== false,
    } : blank());
  }, [open, test]);

  const set = (patch) => {
    setForm((prev) => ({ ...prev, ...patch }));
    setErrors((prev) => {
      const next = { ...prev };
      Object.keys(patch).forEach((k) => delete next[k]);
      return next;
    });
    setServerError('');
  };

  const handleSave = async () => {
    if (saving) return;
    const found = validateEyeTestTypeForm(form, existing, form.id);
    setErrors(found);
    if (Object.keys(found).length) return;
    setSaving(true);
    try {
      const body = eyeTestTypePayload(form);
      const res = form.id
        ? await axios.patch(`${EYE_TEST_TYPES_URL}${form.id}/`, body)
        : await axios.post(EYE_TEST_TYPES_URL, body);
      notify(`${isEdit ? 'Updated' : 'Added'} eye test "${res.data.name}".`, 'success');
      onSaved?.(res.data);
      onClose?.();
    } catch (err) {
      const data = err?.response?.data;
      if (data && typeof data === 'object' && !data.detail) {
        const fieldErrors = {};
        ['name', 'price', 'code', 'description'].forEach((k) => {
          if (data[k]) fieldErrors[k] = [].concat(data[k]).join(' ');
        });
        setErrors(fieldErrors);
      }
      setServerError(apiErrorText(data, err?.message || 'Could not save the eye test.'));
    } finally {
      setSaving(false);
    }
  };

  const onEnter = (e) => {
    if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') {
      e.preventDefault();
      e.stopPropagation(); // keep the Eye Test screen's Enter-to-next-field handler out of it
      handleSave();
    }
  };

  return (
    <Dialog open={open} onClose={() => !saving && onClose?.()} maxWidth="sm" fullWidth
      PaperProps={{ sx: { borderRadius: 3 } }} onKeyDown={(e) => e.stopPropagation()}>
      <DialogTitle sx={{ fontWeight: 850, display: 'flex', alignItems: 'center', gap: 1 }}>
        <EyeIcon color="primary" /> {isEdit ? 'Edit Eye Test' : 'Add Eye Test Master'}
        {isEdit && form.code && <Chip size="small" color="primary" label={form.code} sx={{ ml: 'auto', fontWeight: 800 }} />}
      </DialogTitle>
      <DialogContent dividers>
        <Grid container spacing={2} onKeyDown={onEnter}>
          <Grid item xs={12} sm={8}>
            <TextField
              fullWidth size="small" label="Test Name *" autoFocus
              value={form.name}
              onChange={(e) => set({ name: e.target.value })}
              error={Boolean(errors.name)} helperText={errors.name || 'e.g. Comprehensive Eye Test'}
              inputProps={{ maxLength: 120, style: { fontWeight: 700 }, 'data-testid': 'eye-test-master-name' }}
            />
          </Grid>
          <Grid item xs={12} sm={4}>
            <TextField
              fullWidth size="small" label="Test Code"
              value={form.code}
              onChange={(e) => set({ code: e.target.value })}
              error={Boolean(errors.code)} helperText={errors.code || (isEdit ? ' ' : 'Blank = auto (ET006…)')}
              inputProps={{ maxLength: 20 }}
            />
          </Grid>
          <Grid item xs={12} sm={6}>
            <TextField
              fullWidth size="small" label="Test Price *" type="number"
              value={form.price}
              onChange={(e) => set({ price: e.target.value })}
              onFocus={(e) => e.target.select()}
              error={Boolean(errors.price)} helperText={errors.price || '0 for a free test'}
              InputProps={{ startAdornment: <InputAdornment position="start"><CurrencySymbol /></InputAdornment> }}
              inputProps={{ min: 0, step: '0.01', style: { fontWeight: 800 }, 'data-testid': 'eye-test-master-price' }}
            />
          </Grid>
          <Grid item xs={12} sm={6}>
            <FormControlLabel
              control={<Switch checked={form.is_active} onChange={(e) => set({ is_active: e.target.checked })} color="success" />}
              label={<Typography variant="body2" fontWeight={700}>{form.is_active ? 'Active' : 'Inactive'}</Typography>}
            />
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: -0.5 }}>
              {form.is_active ? 'Offered on new eye tests' : 'Hidden from new eye tests (old visits keep it)'}
            </Typography>
          </Grid>
          <Grid item xs={12}>
            <TextField
              fullWidth size="small" label="Description" multiline minRows={2}
              value={form.description}
              onChange={(e) => set({ description: e.target.value })}
            />
          </Grid>
        </Grid>
        {isEdit && (
          <Alert severity="info" sx={{ mt: 2 }}>
            A new price applies to future eye tests only — saved visits and bills keep the price they were charged.
          </Alert>
        )}
        {serverError && <Alert severity="error" sx={{ mt: 2 }}>{serverError}</Alert>}
      </DialogContent>
      <DialogActions sx={{ px: 2.5, py: 1.5 }}>
        <Button onClick={onClose} disabled={saving} sx={{ textTransform: 'none', fontWeight: 700 }}>Cancel</Button>
        <Button variant="contained" onClick={handleSave} disabled={saving} sx={{ textTransform: 'none', fontWeight: 800, px: 3 }}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
