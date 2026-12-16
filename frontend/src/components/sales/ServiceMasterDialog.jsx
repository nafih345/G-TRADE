import React, { useState, useEffect } from 'react';
import axios from 'axios';
import {
  Dialog, DialogTitle, DialogContent, DialogActions, Grid, TextField,
  MenuItem, Button, Stack, Typography, FormControlLabel, Switch, Chip
} from '@mui/material';
import { Build as ServiceIcon } from '@mui/icons-material';
import { getCurrencySymbol } from '../../utils/localeFormat.js';
import { mapServiceRecord } from '../../utils/billMath.js';
import { taxRateList } from '../../utils/taxRates.js';

// Tax is OFF / 0% for every service until the administrator switches it on for that service —
// no rate is ever assumed (the server enforces the same: OFF always bills at 0%).
const blankService = () => ({
  id: null,
  service_code: '',
  name: '',
  category: '',
  description: '',
  default_price: '',
  tax_applicable: false,
  tax_percentage: '',
  tax_type: 'EXCLUSIVE',
  is_active: true,
});

// Reusable "Service Master" dialog — the same Add / Edit Service form used on
// Administration → Service Master, surfaced inline on the New Sale page so the
// front desk can register a service without leaving the bill. Saves to
// /api/sales/services/ and reports the saved service back via onSaved(), shaped
// exactly like the `services` list NewSaleWizard already consumes.
export default function ServiceMasterDialog({ open, onClose, service = null, onSaved }) {
  const [s, setS] = useState(blankService());
  const [saving, setSaving] = useState(false);
  const isEdit = !!s.id;

  const set = (patch) => setS(prev => ({ ...prev, ...patch }));

  useEffect(() => {
    if (!open) return;
    if (service) {
      const applicable = Boolean(service.taxApplicable);
      setS({
        id: service.id,
        service_code: service.code && service.code !== '—' ? service.code : '',
        name: service.name && service.name !== '—' ? service.name : '',
        category: service.category || '',
        description: service.description || '',
        default_price: service.price ?? service.defaultPrice ?? '',
        tax_applicable: applicable,
        tax_percentage: applicable ? String(service.taxRate ?? '') : '',
        tax_type: service.taxType || 'EXCLUSIVE',
        is_active: service.isActive !== false,
      });
    } else {
      setS(blankService());
    }
  }, [open, service]);

  const handleSave = async () => {
    if (!s.name.trim()) {
      alert('Please enter the Service Name.');
      return;
    }
    const rate = parseFloat(s.tax_percentage);
    if (s.tax_applicable && !(rate > 0 && rate <= 100)) {
      alert('Enter the tax rate for this service, or switch Tax Applicable OFF.');
      return;
    }
    if ((parseFloat(s.default_price) || 0) < 0) {
      alert('Service price cannot be negative.');
      return;
    }
    setSaving(true);

    const payload = {
      name: s.name.trim(),
      category: (s.category || '').trim(),
      description: s.description || '',
      default_price: parseFloat(s.default_price) || 0,
      tax_applicable: !!s.tax_applicable,
      tax_percentage: s.tax_applicable ? rate : 0,
      tax_type: s.tax_applicable ? s.tax_type : 'EXCLUSIVE',
      is_active: !!s.is_active,
    };
    if (s.service_code.trim()) payload.service_code = s.service_code.trim();

    let saved = null;
    try {
      const res = s.id
        ? await axios.put(`/api/sales/services/${s.id}/`, payload)
        : await axios.post('/api/sales/services/', payload);
      saved = res.data;
    } catch (err) {
      setSaving(false);
      const d = err?.response?.data;
      const fieldMsg = d && typeof d === 'object' ? Object.values(d).flat().filter(v => typeof v === 'string')[0] : '';
      alert(`Could not save service: ${d?.detail || fieldMsg || err.message}`);
      return;
    }

    setSaving(false);

    const record = mapServiceRecord({ ...saved, name: saved.name || payload.name });
    onSaved?.(record);
    onClose?.();
  };

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth PaperProps={{ sx: { borderRadius: 4 } }}>
      <DialogTitle sx={{ fontWeight: 850, bgcolor: '#0f172a', color: '#fff', display: 'flex', alignItems: 'center', gap: 1 }}>
        <ServiceIcon sx={{ color: '#a78bfa' }} /> {isEdit ? 'Edit Service' : 'Add New Service'}
        {isEdit && <Chip size="small" label={s.service_code || '—'} sx={{ ml: 'auto', bgcolor: '#7c3aed', color: '#fff', fontWeight: 800 }} />}
      </DialogTitle>
      <DialogContent dividers sx={{ p: 3 }}>
        <Grid container spacing={2.5}>
          <Grid item xs={12} sm={5}>
            <TextField
              fullWidth size="small" label="Service Code"
              value={s.service_code}
              onChange={(e) => set({ service_code: e.target.value })}
              placeholder="Auto (SRV006)"
              helperText="Leave blank to auto-generate"
            />
          </Grid>
          <Grid item xs={12} sm={7}>
            <TextField
              fullWidth size="small" label="Service Name *"
              value={s.name}
              onChange={(e) => set({ name: e.target.value })}
              placeholder="e.g. Frame Repair"
              inputProps={{ style: { fontWeight: 700 } }}
            />
          </Grid>
          <Grid item xs={12} sm={5}>
            <TextField
              fullWidth size="small" label="Service Category"
              value={s.category}
              onChange={(e) => set({ category: e.target.value })}
              placeholder="e.g. Repair, Fitting"
            />
          </Grid>
          <Grid item xs={12} sm={7}>
            <TextField
              fullWidth size="small" label="Description" multiline rows={2}
              value={s.description}
              onChange={(e) => set({ description: e.target.value })}
              placeholder="Short description of what this service covers"
            />
          </Grid>
          <Grid item xs={12} sm={4}>
            <TextField
              fullWidth size="small" label={`Service Price (${getCurrencySymbol()})`} type="number"
              value={s.default_price}
              onChange={(e) => set({ default_price: e.target.value })}
              placeholder="0.00"
              helperText="0 for custom-priced"
              inputProps={{ style: { fontWeight: 800 } }}
            />
          </Grid>
          <Grid item xs={12} sm={8}>
            <FormControlLabel
              control={(
                <Switch
                  checked={!!s.tax_applicable}
                  inputProps={{ 'data-field': 'tax_applicable' }}
                  onChange={(e) => set(e.target.checked
                    ? { tax_applicable: true }
                    : { tax_applicable: false, tax_percentage: '', tax_type: 'EXCLUSIVE' })}
                  color="warning"
                />
              )}
              label={<Typography variant="body2" fontWeight={800}>Tax Applicable: {s.tax_applicable ? 'ON' : 'OFF'}</Typography>}
            />
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: -0.5 }}>
              {s.tax_applicable ? 'Tax is charged on this service at the rate below.' : 'No tax is charged on this service (0%).'}
            </Typography>
          </Grid>
          <Grid item xs={6} sm={4}>
            <TextField
              select fullWidth size="small" label="Tax Rate"
              value={s.tax_applicable ? String(s.tax_percentage) : '0'}
              disabled={!s.tax_applicable}
              onChange={(e) => set({ tax_percentage: e.target.value })}
              SelectProps={{ inputProps: { 'data-field': 'tax_percentage' } }}
            >
              {!s.tax_applicable && <MenuItem value="0">0%</MenuItem>}
              {s.tax_applicable && <MenuItem value="" disabled>Select rate</MenuItem>}
              {s.tax_applicable && [...new Set([...taxRateList().map(Number).filter(r => r > 0),
                ...(parseFloat(s.tax_percentage) > 0 ? [parseFloat(s.tax_percentage)] : [])])]
                .sort((a, b) => a - b)
                .map(t => <MenuItem key={t} value={String(t)}>{t}%</MenuItem>)}
            </TextField>
          </Grid>
          <Grid item xs={6} sm={4}>
            <TextField
              select fullWidth size="small" label="Tax Type"
              value={s.tax_type}
              disabled={!s.tax_applicable}
              onChange={(e) => set({ tax_type: e.target.value })}
            >
              <MenuItem value="EXCLUSIVE">Exclusive (added to price)</MenuItem>
              <MenuItem value="INCLUSIVE">Inclusive (price includes tax)</MenuItem>
            </TextField>
          </Grid>
          <Grid item xs={12} sm={4}>
            <FormControlLabel
              control={<Switch checked={!!s.is_active} onChange={(e) => set({ is_active: e.target.checked })} color="success" />}
              label={<Typography variant="body2" fontWeight={700}>{s.is_active ? 'ON' : 'OFF'}</Typography>}
            />
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: -0.5 }}>
              {s.is_active ? 'Shown in New Sale → Services' : 'Hidden from New Sale'}
            </Typography>
          </Grid>
        </Grid>
      </DialogContent>
      <DialogActions sx={{ p: 2.5, justifyContent: 'space-between' }}>
        <Button onClick={onClose} disabled={saving}>Cancel</Button>
        <Button
          variant="contained" onClick={handleSave} disabled={saving}
          sx={{ bgcolor: '#7c3aed', '&:hover': { bgcolor: '#6d28d9' }, fontWeight: 800, px: 4 }}
        >
          {saving ? 'Saving…' : (isEdit ? 'Save Changes' : 'Save Service')}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
