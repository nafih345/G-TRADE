// A customer's Prescription History: every prescription on record (orders / bills, manual entries,
// the customer-record Rx and eye tests), newest first, the latest flagged. Each can be viewed and
// printed again; `mode="pick"` (New Sale) adds "Use this Rx" to fill the sale's grid; `mode="profile"`
// (Customer profile) adds "New Prescription". Nothing here edits or deletes an existing record.
import React, { useCallback, useEffect, useState } from 'react';
import {
  Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Grid, IconButton, Stack,
  Table, TableBody, TableCell, TableHead, TableRow, TextField, Tooltip, Typography,
} from '@mui/material';
import { Print as PrintIcon, Visibility as ViewIcon, Add as AddIcon, Refresh as RefreshIcon, Input as UseIcon } from '@mui/icons-material';
import { fetchPrescriptionHistory, printPrescriptionRecord, createPrescription } from '../../utils/orderPrints';
import PrescriptionDetails from './PrescriptionDetails';
import { notify } from '../../utils/notify';

const day = (v) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ''));
  return m ? `${m[3]}-${m[2]}-${m[1]}` : (v || '—');
};
const eyeText = (e = {}) => [e.sph && `SPH ${e.sph}`, e.cyl && `CYL ${e.cyl}`, e.axis && `AX ${e.axis}`, e.add && `ADD ${e.add}`]
  .filter(Boolean).join(' ') || '—';
const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));

export default function PrescriptionHistoryPanel({ customerId, mode = 'profile', onUse, compact = false }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [viewing, setViewing] = useState(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(() => {
    if (!isUuid(customerId)) { setData(null); return; }
    setLoading(true);
    fetchPrescriptionHistory(customerId)
      .then((d) => { setData(d); setError(''); })
      .catch((e) => setError(e?.response?.data?.detail || 'Could not load the prescription history.'))
      .finally(() => setLoading(false));
  }, [customerId]);
  useEffect(() => { load(); }, [load]);

  if (!isUuid(customerId)) {
    return <Typography variant="body2" color="text.secondary" sx={{ p: 1 }}>Select a saved customer to see their prescription history.</Typography>;
  }
  const rows = data?.results || [];
  const withCustomer = (r) => ({
    ...r,
    customer_name: r.customer_name || data?.customer?.name || '',
    customer_code: r.customer_code || data?.customer?.patient_code || '',
    customer_phone: r.customer_phone || data?.customer?.phone || '',
    customer_address: data?.customer?.address || '',
    customer_email: data?.customer?.email || '',
  });

  return (
    <Box data-rx-history={customerId}>
      <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 1 }}>
        <Typography variant="subtitle2" fontWeight={800} sx={{ flex: 1 }}>
          Prescription History {rows.length ? `(${rows.length})` : ''}
        </Typography>
        <IconButton size="small" onClick={load} title="Refresh"><RefreshIcon fontSize="small" /></IconButton>
        {mode === 'profile' && (
          <Button size="small" variant="contained" startIcon={<AddIcon />} onClick={() => setAdding(true)} data-action="new-rx">
            New Prescription
          </Button>
        )}
      </Stack>
      {loading && !data && <CircularProgress size={22} />}
      {error && <Typography color="error" variant="body2">{error}</Typography>}
      {data && rows.length === 0 && (
        <Typography variant="body2" color="text.secondary">No prescriptions on record for this customer yet.</Typography>
      )}
      {rows.length > 0 && (
        <Box sx={{ overflowX: 'auto', maxHeight: compact ? 260 : 420 }}>
          <Table size="small" stickyHeader>
            <TableHead>
              <TableRow>
                {['Date', 'Source', 'Order / Invoice', 'Doctor / Optometrist', 'Right (OD)', 'Left (OS)', ''].map((h) => (
                  <TableCell key={h} sx={{ fontWeight: 800, whiteSpace: 'nowrap' }}>{h}</TableCell>
                ))}
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.id} hover data-rx-row={r.id} selected={r.is_latest}>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    {day(r.prescription_date)}
                    {r.is_latest && <Chip size="small" color="success" label="Latest" sx={{ ml: 0.75, height: 18, fontWeight: 800 }} data-rx-latest="1" />}
                  </TableCell>
                  <TableCell>{r.source_label || r.source}{r.test_no ? ` · Test ${r.test_no}` : ''}</TableCell>
                  <TableCell>
                    {r.invoice_number || '—'}
                    {r.order_status_label ? <Typography variant="caption" display="block" color="text.secondary">{r.order_status_label}</Typography> : null}
                  </TableCell>
                  <TableCell>{r.doctor_name || '—'}</TableCell>
                  <TableCell sx={{ fontSize: 12 }}>{eyeText(r.re)}</TableCell>
                  <TableCell sx={{ fontSize: 12 }}>{eyeText(r.le)}</TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    <Tooltip title="View"><IconButton size="small" onClick={() => setViewing(withCustomer(r))}><ViewIcon fontSize="small" /></IconButton></Tooltip>
                    <Tooltip title="Print"><IconButton size="small" onClick={() => printPrescriptionRecord(withCustomer(r))} data-rx-print={r.id}><PrintIcon fontSize="small" /></IconButton></Tooltip>
                    {mode === 'pick' && (
                      <Button size="small" variant="outlined" startIcon={<UseIcon />} onClick={() => onUse?.(r)} data-rx-use={r.id}
                        sx={{ ml: 0.5, textTransform: 'none', fontWeight: 700 }}>Use this Rx</Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Box>
      )}

      {viewing && (
        <Dialog open onClose={() => setViewing(null)} maxWidth="md" fullWidth>
          <DialogTitle sx={{ fontWeight: 700 }}>
            Prescription — {viewing.customer_name} · {day(viewing.prescription_date)}
            {viewing.invoice_number ? ` · ${viewing.invoice_number}` : ''}
          </DialogTitle>
          <DialogContent dividers><PrescriptionDetails doc={viewing} /></DialogContent>
          <DialogActions>
            <Button onClick={() => setViewing(null)}>Close</Button>
            {mode === 'pick' && <Button onClick={() => { onUse?.(viewing); setViewing(null); }}>Use this Rx</Button>}
            <Button variant="contained" startIcon={<PrintIcon />} onClick={() => printPrescriptionRecord(viewing)}>Print</Button>
          </DialogActions>
        </Dialog>
      )}
      {adding && (
        <NewPrescriptionDialog customerId={customerId} onClose={() => setAdding(false)}
          onSaved={() => { setAdding(false); load(); }} />
      )}
    </Box>
  );
}

const EYE_FIELDS = [['sph', 'SPH'], ['cyl', 'CYL'], ['axis', 'AXIS'], ['add', 'ADD'], ['prism', 'PRISM'], ['base', 'BASE'], ['va', 'VA'], ['pd', 'PD']];
const todayISO = () => new Date().toISOString().slice(0, 10);

function NewPrescriptionDialog({ customerId, onClose, onSaved }) {
  const [form, setForm] = useState({
    prescription_date: todayISO(), doctor_name: '', distance_pd: '', near_pd: '', next_review_date: '', notes: '', lens_type: '',
  });
  const [re, setRe] = useState({});
  const [le, setLe] = useState({});
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await createPrescription({ customer: customerId, ...form, next_review_date: form.next_review_date || null, re, le });
      notify('Prescription saved to the customer’s history.', 'success');
      onSaved?.();
    } catch (e) {
      const d = e?.response?.data;
      notify((d && (d.detail || Object.values(d).flat().join(' '))) || 'Could not save the prescription.', 'error');
    } finally {
      setBusy(false);
    }
  };
  const field = (k, label, props = {}) => (
    <TextField size="small" fullWidth label={label} value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })}
      InputLabelProps={{ shrink: true }} {...props} />
  );
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle sx={{ fontWeight: 700 }}>New Prescription</DialogTitle>
      <DialogContent dividers>
        <Table size="small" sx={{ mb: 2 }}>
          <TableHead>
            <TableRow>
              <TableCell sx={{ fontWeight: 800 }}>Eye</TableCell>
              {EYE_FIELDS.map(([k, h]) => <TableCell key={k} sx={{ fontWeight: 800 }}>{h}</TableCell>)}
            </TableRow>
          </TableHead>
          <TableBody>
            {[['RE (OD)', re, setRe, 'od'], ['LE (OS)', le, setLe, 'os']].map(([name, val, set, tag]) => (
              <TableRow key={name}>
                <TableCell sx={{ fontWeight: 800, whiteSpace: 'nowrap' }}>{name}</TableCell>
                {EYE_FIELDS.map(([k]) => (
                  <TableCell key={k} sx={{ p: 0.5 }}>
                    <TextField size="small" value={val[k] || ''} onChange={(e) => set({ ...val, [k]: e.target.value })}
                      inputProps={{ 'data-rx-new': `${tag}-${k}`, style: { textAlign: 'center', padding: '5px' } }} />
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <Grid container spacing={1.5}>
          <Grid item xs={6} md={3}>{field('prescription_date', 'Prescription Date', { type: 'date' })}</Grid>
          <Grid item xs={6} md={3}>{field('distance_pd', 'Distance PD')}</Grid>
          <Grid item xs={6} md={3}>{field('near_pd', 'Near PD')}</Grid>
          <Grid item xs={6} md={3}>{field('next_review_date', 'Next Review Date', { type: 'date' })}</Grid>
          <Grid item xs={12} md={6}>{field('doctor_name', 'Doctor / Optometrist')}</Grid>
          <Grid item xs={12} md={6}>{field('lens_type', 'Lens Type')}</Grid>
          <Grid item xs={12}>{field('notes', 'Prescription Notes', { multiline: true, minRows: 2 })}</Grid>
        </Grid>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" onClick={save} disabled={busy} data-action="save-new-rx">Save Prescription</Button>
      </DialogActions>
    </Dialog>
  );
}
