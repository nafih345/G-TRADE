// Administration → Doctors & Optometrists Master.
//
// Backed by /api/sales/professionals/ (apps/sales/professionals.py): the professional type is
// chosen explicitly, the id (DOC-0001 / OPT-0001) comes from the server's per-type series, and the
// title (Dr. / Opt.) is generated from the type — never typed. The id shown while registering is a
// preview; the server finalises it on Register and the confirmation shows the id actually issued.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import {
  Alert, Box, Button, Card, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Divider,
  FormControlLabel, Grid, IconButton, MenuItem, Paper, Stack, Switch, Table, TableBody, TableCell,
  TableContainer, TableHead, TableRow, TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography,
} from '@mui/material';
import {
  Edit as EditIcon, Visibility as ViewIcon, Search as SearchIcon, ToggleOn as ToggleOnIcon,
  ToggleOff as ToggleOffIcon, SwapHoriz as ReclassifyIcon, CheckCircle as SuccessIcon,
  MedicalServices as DoctorIcon, RemoveRedEye as OptometristIcon,
} from '@mui/icons-material';
import { notify } from '../../utils/notify';
import { getCurrencySymbol, formatCurrency } from '../../utils/localeFormat.js';
import {
  DOCTOR, OPTOMETRIST, TITLES, TYPE_LABELS, displayName, matchesProfessional, stripTitle,
} from '../../utils/professionalNames.js';
import {
  API, loadProfessionals, notifyProfessionalsChanged, professionalErrorText, readCachedProfessionals,
} from '../../utils/professionals.js';

const TYPE_STYLE = {
  [DOCTOR]: { color: '#0369a1', bg: '#e0f2fe', icon: <DoctorIcon fontSize="small" /> },
  [OPTOMETRIST]: { color: '#047857', bg: '#d1fae5', icon: <OptometristIcon fontSize="small" /> },
};

const emptyForm = (branchId = '') => ({
  id: null, professional_type: '', full_name: '', qualification: '', registration_number: '',
  phone: '', email: '', branch: branchId, consultation_fee: '', is_active: true,
});

export function TypeChip({ type, size = 'small' }) {
  const s = TYPE_STYLE[type];
  if (!s) return <Chip size={size} label="—" />;
  return (
    <Chip size={size} icon={s.icon} label={TYPE_LABELS[type]}
      sx={{ fontWeight: 800, color: s.color, bgcolor: s.bg, '& .MuiChip-icon': { color: s.color } }} />
  );
}

export default function ProfessionalMaster({ branches = [], registerRequest = 0 }) {
  const [rows, setRows] = useState(() => readCachedProfessionals());
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [typeFilter, setTypeFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [branchFilter, setBranchFilter] = useState('ALL');
  const [query, setQuery] = useState('');
  const [rules, setRules] = useState({ registration_number_required: true, email_required: false });

  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState(emptyForm());
  const [errors, setErrors] = useState({});
  const [previewId, setPreviewId] = useState('');
  const [saving, setSaving] = useState(false);
  const [viewRow, setViewRow] = useState(null);
  const [confirmation, setConfirmation] = useState(null);
  const [reclassifyRow, setReclassifyRow] = useState(null);

  const defaultBranchId = (branches.find((b) => b.isDefault) || branches.find((b) => b.isActive) || branches[0] || {}).id || '';
  const activeBranches = branches.filter((b) => b.isActive !== false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setRows(await loadProfessionals({ allBranches: true }));
      setLoadError('');
    } catch (e) {
      setLoadError(professionalErrorText(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    axios.get(`${API}rules/`).then((r) => setRules(r.data)).catch(() => {});
  }, [refresh]);

  const openRegister = useCallback(() => {
    setForm(emptyForm(defaultBranchId));
    setErrors({});
    setPreviewId('');
    setFormOpen(true);
  }, [defaultBranchId]);

  // The header button ("+ Register New Doctor / Optometrist") lives on the Administration page.
  useEffect(() => { if (registerRequest > 0) openRegister(); }, [registerRequest]); // eslint-disable-line react-hooks/exhaustive-deps

  const pickType = async (type) => {
    if (!type || form.id) return;
    setForm((f) => ({ ...f, professional_type: type }));
    setErrors((e) => ({ ...e, professional_type: undefined }));
    setPreviewId('…');
    try {
      const res = await axios.get(`${API}next-id/`, { params: { type } });
      setPreviewId(res.data?.professional_id || '');
    } catch {
      setPreviewId('');
    }
  };

  const openEdit = (row) => {
    setForm({
      id: row.id, professional_type: row.professional_type, full_name: row.full_name || '',
      qualification: row.qualification || '', registration_number: row.registration_number || '',
      phone: row.phone || '', email: row.email || '', branch: row.branch || '',
      consultation_fee: row.consultation_fee ?? '', is_active: row.is_active !== false,
    });
    setPreviewId(row.professional_id);
    setErrors({});
    setFormOpen(true);
  };

  const validate = () => {
    const e = {};
    if (!form.professional_type) e.professional_type = 'Select Doctor or Optometrist.';
    if (!stripTitle(form.full_name).trim()) e.full_name = 'Full Name is required.';
    if (!form.qualification.trim()) e.qualification = 'Qualification is required.';
    if (!form.phone.trim()) e.phone = 'Phone Number is required.';
    else if (form.phone.replace(/\D/g, '').length < 6) e.phone = 'Enter a valid phone number.';
    if (rules.registration_number_required && !form.registration_number.trim()) e.registration_number = 'Registration Number is required.';
    if (rules.email_required && !form.email.trim()) e.email = 'Email Address is required.';
    else if (form.email.trim() && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(form.email.trim())) e.email = 'Enter a valid email address.';
    if (!form.branch) e.branch = 'Select the branch.';
    setErrors(e);
    return Object.keys(e).length === 0;
  };

  const save = async () => {
    if (!validate() || saving) return;
    const payload = {
      professional_type: form.professional_type, full_name: stripTitle(form.full_name),
      qualification: form.qualification.trim(), registration_number: form.registration_number.trim(),
      phone: form.phone.trim(), email: form.email.trim(), branch: form.branch || null,
      consultation_fee: form.consultation_fee === '' ? 0 : form.consultation_fee, is_active: form.is_active,
    };
    setSaving(true);
    try {
      const res = form.id
        ? await axios.patch(`${API}${form.id}/`, payload)
        : await axios.post(API, payload);
      setFormOpen(false);
      notifyProfessionalsChanged();
      await refresh();
      if (form.id) {
        notify(`${res.data.display_name} (${res.data.professional_id}) updated.`, 'success');
      } else {
        setConfirmation(res.data);
        notify(`${TYPE_LABELS[res.data.professional_type]} ${res.data.display_name} registered as ${res.data.professional_id}.`, 'success');
      }
    } catch (e) {
      const data = e?.response?.data;
      if (data && typeof data === 'object' && !data.duplicate && !data.detail) {
        setErrors(Object.fromEntries(Object.entries(data).map(([k, v]) => [k, [].concat(v)[0]])));
      }
      notify(professionalErrorText(e), 'error');
    } finally {
      setSaving(false);
    }
  };

  const toggleActive = async (row) => {
    try {
      await axios.post(`${API}${row.id}/${row.is_active ? 'deactivate' : 'activate'}/`);
      notify(`${row.display_name} ${row.is_active ? 'deactivated' : 'activated'}.`, 'success');
      notifyProfessionalsChanged();
      refresh();
    } catch (e) {
      notify(professionalErrorText(e), 'error');
    }
  };

  const reclassify = async () => {
    const row = reclassifyRow;
    const target = row.professional_type === DOCTOR ? OPTOMETRIST : DOCTOR;
    try {
      const res = await axios.post(`${API}${row.id}/reclassify/`, { professional_type: target });
      setReclassifyRow(null);
      notify(`${res.data.display_name} is now ${TYPE_LABELS[target]} ${res.data.professional_id} (was ${row.professional_id}).`, 'success');
      notifyProfessionalsChanged();
      refresh();
    } catch (e) {
      notify(professionalErrorText(e), 'error');
    }
  };

  const saveRule = async (key, value) => {
    const prev = rules;
    setRules({ ...rules, [key]: value });
    try {
      const res = await axios.post(`${API}set-rules/`, { [key]: value });
      setRules(res.data);
    } catch (e) {
      setRules(prev);
      notify(professionalErrorText(e), 'error');
    }
  };

  const filtered = useMemo(() => rows.filter((r) =>
    (typeFilter === 'ALL' || r.professional_type === typeFilter)
    && (statusFilter === 'ALL' || (statusFilter === 'ACTIVE') === (r.is_active !== false))
    && (branchFilter === 'ALL' || (branchFilter === 'NONE' ? !r.branch : String(r.branch) === String(branchFilter)))
    && matchesProfessional(r, query)
  ), [rows, typeFilter, statusFilter, branchFilter, query]);

  const counts = useMemo(() => ({
    doctors: rows.filter((r) => r.professional_type === DOCTOR).length,
    optometrists: rows.filter((r) => r.professional_type === OPTOMETRIST).length,
    active: rows.filter((r) => r.is_active !== false).length,
    inactive: rows.filter((r) => r.is_active === false).length,
  }), [rows]);

  const nameLive = form.professional_type ? displayName(form.professional_type, form.full_name) : '';
  const field = (key) => ({
    value: form[key] ?? '',
    error: !!errors[key],
    helperText: errors[key] || undefined,
    onChange: (e) => { const v = e.target.value; setForm((f) => ({ ...f, [key]: v })); setErrors((x) => ({ ...x, [key]: undefined })); },
  });

  const statCard = (label, value, color) => (
    <Grid item xs={6} md={3}>
      <Paper variant="outlined" sx={{ p: 2, borderRadius: 3, borderLeft: `4px solid ${color}` }}>
        <Typography variant="caption" color="text.secondary" fontWeight={800}>{label}</Typography>
        <Typography variant="h4" fontWeight={850} sx={{ color }}>{value}</Typography>
      </Paper>
    </Grid>
  );

  return (
    <Stack spacing={3}>
      <Grid container spacing={2}>
        {statCard('REGISTERED DOCTORS', counts.doctors, '#0369a1')}
        {statCard('REGISTERED OPTOMETRISTS', counts.optometrists, '#047857')}
        {statCard('ACTIVE', counts.active, '#16a34a')}
        {statCard('INACTIVE', counts.inactive, '#d97706')}
      </Grid>

      {loadError && <Alert severity="warning">Could not load the master from the server ({loadError}). Showing the last saved copy.</Alert>}

      <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5} alignItems={{ md: 'center' }} flexWrap="wrap" useFlexGap>
        <TextField
          placeholder="Search by name, ID, registration no or phone…"
          value={query} onChange={(e) => setQuery(e.target.value)} size="small"
          sx={{ minWidth: 320, bgcolor: '#fff', borderRadius: 2 }}
          InputProps={{ startAdornment: <SearchIcon sx={{ color: 'text.secondary', mr: 1 }} /> }}
          inputProps={{ 'data-testid': 'professional-search' }}
        />
        <ToggleButtonGroup size="small" exclusive value={typeFilter} onChange={(e, v) => v && setTypeFilter(v)}>
          <ToggleButton value="ALL" sx={{ fontWeight: 700 }}>All Professionals</ToggleButton>
          <ToggleButton value={DOCTOR} sx={{ fontWeight: 700 }}>Doctors</ToggleButton>
          <ToggleButton value={OPTOMETRIST} sx={{ fontWeight: 700 }}>Optometrists</ToggleButton>
        </ToggleButtonGroup>
        <ToggleButtonGroup size="small" exclusive value={statusFilter} onChange={(e, v) => v && setStatusFilter(v)}>
          <ToggleButton value="ALL" sx={{ fontWeight: 700 }}>All</ToggleButton>
          <ToggleButton value="ACTIVE" sx={{ fontWeight: 700 }}>Active</ToggleButton>
          <ToggleButton value="INACTIVE" sx={{ fontWeight: 700 }}>Inactive</ToggleButton>
        </ToggleButtonGroup>
        <TextField select size="small" label="Branch" value={branchFilter} onChange={(e) => setBranchFilter(e.target.value)} sx={{ minWidth: 180 }}>
          <MenuItem value="ALL">All Branches</MenuItem>
          {branches.map((b) => <MenuItem key={b.id} value={b.id}>{b.name}</MenuItem>)}
          {rows.some((r) => !r.branch) && <MenuItem value="NONE">Unassigned</MenuItem>}
        </TextField>
        <Box sx={{ flexGrow: 1 }} />
        <FormControlLabel control={<Switch size="small" checked={!!rules.registration_number_required}
          onChange={(e) => saveRule('registration_number_required', e.target.checked)} />}
          label={<Typography variant="caption" fontWeight={700}>Registration No required</Typography>} />
        <FormControlLabel control={<Switch size="small" checked={!!rules.email_required}
          onChange={(e) => saveRule('email_required', e.target.checked)} />}
          label={<Typography variant="caption" fontWeight={700}>Email required</Typography>} />
      </Stack>

      <Card sx={{ borderRadius: 3 }}>
        <TableContainer>
          <Table size="small">
            <TableHead sx={{ backgroundColor: '#0f172a' }}>
              <TableRow>
                {['Professional ID', 'Professional Name', 'Type', 'Qualification', 'Registration No', 'Phone', 'Email', 'Branch', 'Status', 'Actions']
                  .map((h) => <TableCell key={h} sx={{ color: '#fff', fontWeight: 800, whiteSpace: 'nowrap' }}>{h}</TableCell>)}
              </TableRow>
            </TableHead>
            <TableBody>
              {filtered.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={10} align="center" sx={{ py: 6 }}>
                    <Typography variant="body2" color="text.secondary" fontWeight={600}>
                      {loading ? 'Loading…' : rows.length
                        ? 'No professional matches these filters.'
                        : "No doctors or optometrists registered yet. Click '+ Register New Doctor / Optometrist' above."}
                    </Typography>
                  </TableCell>
                </TableRow>
              ) : filtered.map((r) => (
                <TableRow key={r.id} hover sx={{ opacity: r.is_active === false ? 0.6 : 1, borderLeft: `4px solid ${TYPE_STYLE[r.professional_type]?.color || '#cbd5e1'}` }}>
                  <TableCell sx={{ fontWeight: 800, color: TYPE_STYLE[r.professional_type]?.color, whiteSpace: 'nowrap' }}>
                    {r.professional_id}
                    {r.former_professional_id && <Typography variant="caption" display="block" color="text.secondary">was {r.former_professional_id}</Typography>}
                  </TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>{r.display_name}</TableCell>
                  <TableCell><TypeChip type={r.professional_type} /></TableCell>
                  <TableCell>{r.qualification || '—'}</TableCell>
                  <TableCell>{r.registration_number || '—'}</TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>{r.phone || '—'}</TableCell>
                  <TableCell>{r.email || '—'}</TableCell>
                  <TableCell>{r.branch_label || '—'}</TableCell>
                  <TableCell>
                    <Chip label={r.is_active === false ? 'Inactive' : 'Active'} color={r.is_active === false ? 'default' : 'success'} size="small" sx={{ fontWeight: 700 }} />
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    <Tooltip title="View"><IconButton size="small" onClick={() => setViewRow(r)}><ViewIcon fontSize="small" /></IconButton></Tooltip>
                    <Tooltip title="Edit"><IconButton size="small" onClick={() => openEdit(r)}><EditIcon fontSize="small" /></IconButton></Tooltip>
                    <Tooltip title={r.is_active === false ? 'Activate' : 'Deactivate'}>
                      <IconButton size="small" onClick={() => toggleActive(r)} color={r.is_active === false ? 'default' : 'success'}>
                        {r.is_active === false ? <ToggleOffIcon fontSize="small" /> : <ToggleOnIcon fontSize="small" />}
                      </IconButton>
                    </Tooltip>
                    <Tooltip title={`Change type to ${r.professional_type === DOCTOR ? 'Optometrist' : 'Doctor'}`}>
                      <IconButton size="small" onClick={() => setReclassifyRow(r)}><ReclassifyIcon fontSize="small" /></IconButton>
                    </Tooltip>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      </Card>

      {/* Register / Edit */}
      <Dialog open={formOpen} onClose={() => !saving && setFormOpen(false)} maxWidth="sm" fullWidth PaperProps={{ sx: { borderRadius: 4 } }}>
        <DialogTitle sx={{ fontWeight: 800, bgcolor: '#0f172a', color: '#fff' }}>
          {form.id ? `Edit ${TYPE_LABELS[form.professional_type]} — ${previewId}` : 'Register New Doctor / Optometrist'}
        </DialogTitle>
        <DialogContent dividers>
          <Stack spacing={2} sx={{ pt: 1 }}>
            <Box>
              <Typography variant="caption" fontWeight={800} color={errors.professional_type ? 'error' : 'text.secondary'}>
                PROFESSIONAL TYPE *
              </Typography>
              <ToggleButtonGroup exclusive fullWidth value={form.professional_type || null} disabled={!!form.id}
                onChange={(e, v) => pickType(v)} sx={{ mt: 0.5 }}>
                {[DOCTOR, OPTOMETRIST].map((t) => (
                  <ToggleButton key={t} value={t} data-testid={`ptype-${t}`}
                    sx={{ fontWeight: 800, gap: 1, '&.Mui-selected': { color: TYPE_STYLE[t].color, bgcolor: TYPE_STYLE[t].bg } }}>
                    {TYPE_STYLE[t].icon}{TYPE_LABELS[t]}
                  </ToggleButton>
                ))}
              </ToggleButtonGroup>
              {errors.professional_type && <Typography variant="caption" color="error">{errors.professional_type}</Typography>}
              {form.id && <Typography variant="caption" color="text.secondary" display="block">To change the type use the ⇄ button in the list — it issues the matching new ID.</Typography>}
            </Box>

            {!form.professional_type ? (
              <Alert severity="info">Select Doctor or Optometrist to continue — the ID and title follow from it.</Alert>
            ) : (
              <>
                <Grid container spacing={2}>
                  <Grid item xs={6}>
                    <TextField fullWidth size="small" label={form.id ? 'Professional ID' : 'Professional ID (auto)'} value={previewId}
                      InputProps={{ readOnly: true }} inputProps={{ 'data-testid': 'professional-id-preview' }}
                      helperText={form.id ? 'Assigned by the system' : 'Final ID is confirmed on Register'} />
                  </Grid>
                  <Grid item xs={6}>
                    <TextField fullWidth size="small" label="Display Name" value={nameLive || `${TITLES[form.professional_type]} …`}
                      InputProps={{ readOnly: true }} helperText={`Title "${TITLES[form.professional_type]}" is added automatically`} />
                  </Grid>
                </Grid>
                <TextField fullWidth size="small" label="Full Name *" placeholder="e.g. Muhammed Nafih (without Dr. / Opt.)"
                  autoFocus={!form.id} {...field('full_name')} inputProps={{ 'data-testid': 'professional-name' }} />
                <Grid container spacing={2}>
                  <Grid item xs={6}>
                    <TextField fullWidth size="small" label="Qualification *"
                      placeholder={form.professional_type === DOCTOR ? 'e.g. MBBS, MS (Ophth)' : 'e.g. B.Optom, M.Optom'}
                      {...field('qualification')} inputProps={{ 'data-testid': 'professional-qualification' }} />
                  </Grid>
                  <Grid item xs={6}>
                    <TextField fullWidth size="small" label={`Registration Number${rules.registration_number_required ? ' *' : ''}`}
                      {...field('registration_number')} inputProps={{ 'data-testid': 'professional-regno' }} />
                  </Grid>
                </Grid>
                <Grid container spacing={2}>
                  <Grid item xs={6}>
                    <TextField fullWidth size="small" label="Phone Number *" {...field('phone')} inputProps={{ 'data-testid': 'professional-phone' }} />
                  </Grid>
                  <Grid item xs={6}>
                    <TextField fullWidth size="small" label={`Email Address${rules.email_required ? ' *' : ''}`} {...field('email')} inputProps={{ 'data-testid': 'professional-email' }} />
                  </Grid>
                </Grid>
                <Grid container spacing={2}>
                  <Grid item xs={6}>
                    <TextField select fullWidth size="small" label="Branch *" {...field('branch')} SelectProps={{ 'data-testid': 'professional-branch' }}>
                      {activeBranches.map((b) => <MenuItem key={b.id} value={b.id}>{b.name}</MenuItem>)}
                    </TextField>
                  </Grid>
                  <Grid item xs={6}>
                    <TextField fullWidth size="small" type="number" label={`Consultation Fee (${getCurrencySymbol()})`} {...field('consultation_fee')} />
                  </Grid>
                </Grid>
                <TextField select fullWidth size="small" label="Status" value={form.is_active ? 'Active' : 'Inactive'}
                  onChange={(e) => setForm((f) => ({ ...f, is_active: e.target.value === 'Active' }))}>
                  <MenuItem value="Active">Active</MenuItem>
                  <MenuItem value="Inactive">Inactive</MenuItem>
                </TextField>
              </>
            )}
          </Stack>
        </DialogContent>
        <DialogActions sx={{ p: 2, justifyContent: 'space-between' }}>
          <Button onClick={() => setFormOpen(false)} disabled={saving}>Cancel</Button>
          <Button variant="contained" color="success" onClick={save} disabled={saving || !form.professional_type}
            data-testid="professional-save" sx={{ fontWeight: 700, px: 3 }}>
            {saving ? 'Saving…' : form.id ? 'Save Changes' : `Register ${TYPE_LABELS[form.professional_type] || ''}`.trim()}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Registration confirmation */}
      <Dialog open={!!confirmation} onClose={() => setConfirmation(null)} maxWidth="xs" fullWidth PaperProps={{ sx: { borderRadius: 4 } }}>
        <DialogContent sx={{ textAlign: 'center', pt: 4 }}>
          <SuccessIcon sx={{ fontSize: 56, color: 'success.main' }} />
          <Typography variant="h6" fontWeight={800} sx={{ mt: 1 }}>Registration Successful</Typography>
          {confirmation && (
            <Stack spacing={1} sx={{ mt: 2, textAlign: 'left' }} data-testid="professional-confirmation">
              {[
                ['Professional ID', confirmation.professional_id],
                ['Professional Type', TYPE_LABELS[confirmation.professional_type]],
                ['Professional Name', confirmation.display_name],
                ['Branch', confirmation.branch_label || '—'],
              ].map(([k, v]) => (
                <Box key={k} sx={{ display: 'flex', justifyContent: 'space-between', gap: 2 }}>
                  <Typography variant="body2" color="text.secondary">{k}</Typography>
                  <Typography variant="body2" fontWeight={800}>{v}</Typography>
                </Box>
              ))}
            </Stack>
          )}
        </DialogContent>
        <DialogActions sx={{ justifyContent: 'center', pb: 3 }}>
          <Button variant="contained" onClick={() => setConfirmation(null)} sx={{ fontWeight: 700, px: 4 }}>Done</Button>
        </DialogActions>
      </Dialog>

      {/* View */}
      <Dialog open={!!viewRow} onClose={() => setViewRow(null)} maxWidth="xs" fullWidth PaperProps={{ sx: { borderRadius: 4 } }}>
        {viewRow && (
          <>
            <DialogTitle sx={{ fontWeight: 800 }}>{viewRow.display_name}</DialogTitle>
            <DialogContent dividers>
              <Stack spacing={1}>
                <Box><TypeChip type={viewRow.professional_type} /></Box>
                <Divider />
                {[
                  ['Professional ID', viewRow.professional_id],
                  ['Former ID', viewRow.former_professional_id],
                  ['Full Name', viewRow.full_name],
                  ['Qualification', viewRow.qualification],
                  ['Registration Number', viewRow.registration_number],
                  ['Phone Number', viewRow.phone],
                  ['Email Address', viewRow.email],
                  ['Branch', viewRow.branch_label],
                  ['Consultation Fee', Number(viewRow.consultation_fee) ? formatCurrency(viewRow.consultation_fee) : ''],
                  ['Status', viewRow.is_active === false ? 'Inactive' : 'Active'],
                ].filter(([, v]) => v).map(([k, v]) => (
                  <Box key={k} sx={{ display: 'flex', justifyContent: 'space-between', gap: 2 }}>
                    <Typography variant="body2" color="text.secondary">{k}</Typography>
                    <Typography variant="body2" fontWeight={700} sx={{ textAlign: 'right' }}>{v}</Typography>
                  </Box>
                ))}
              </Stack>
            </DialogContent>
            <DialogActions>
              <Button onClick={() => { const r = viewRow; setViewRow(null); openEdit(r); }}>Edit</Button>
              <Button variant="contained" onClick={() => setViewRow(null)}>Close</Button>
            </DialogActions>
          </>
        )}
      </Dialog>

      {/* Re-classify */}
      <Dialog open={!!reclassifyRow} onClose={() => setReclassifyRow(null)} maxWidth="xs" fullWidth>
        {reclassifyRow && (() => {
          const target = reclassifyRow.professional_type === DOCTOR ? OPTOMETRIST : DOCTOR;
          return (
            <>
              <DialogTitle sx={{ fontWeight: 800 }}>Change to {TYPE_LABELS[target]}?</DialogTitle>
              <DialogContent dividers>
                <Typography variant="body2">
                  <b>{reclassifyRow.display_name}</b> ({reclassifyRow.professional_id}) will become
                  {' '}<b>{displayName(target, reclassifyRow.full_name)}</b> with a new {target === DOCTOR ? 'DOC' : 'OPT'}- ID.
                </Typography>
                <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>
                  The old ID is kept for reference and is never reused. Appointments and eye tests already saved keep the name they were saved with.
                </Typography>
              </DialogContent>
              <DialogActions>
                <Button onClick={() => setReclassifyRow(null)}>Cancel</Button>
                <Button variant="contained" onClick={reclassify}>Change type</Button>
              </DialogActions>
            </>
          );
        })()}
      </Dialog>
    </Stack>
  );
}
