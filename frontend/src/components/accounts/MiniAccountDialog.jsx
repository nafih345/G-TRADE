// Create / Edit Account (Mini Chart of Accounts). Used by the Mini Chart screen and by Opening Entries'
// "+ Create New Account", so a new account can be made without leaving the entry. Saves through
// /api/financial/accounts/mini-create/ and accounts/<id>/mini/ (apps/financial/mini_coa.py): the
// account is an ordinary Chart of Accounts row. Saving never posts — a typed opening balance is
// booked later by Opening Entries.
import React, { useEffect, useMemo, useState } from 'react';
import {
  Alert, Autocomplete, Box, Button, Checkbox, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
  FormControlLabel, Grid, InputAdornment, MenuItem, TextField, Typography,
} from '@mui/material';
import { apiError, finGet, finPatch, finPost } from '../financial/financialApi';
import { notify } from '../../utils/notify';
import { ACCOUNT_TYPES, normalSide, subtreeIds } from '../../utils/miniChartOfAccounts';
import CurrencySymbol from '../common/CurrencySymbol.jsx';

let optionsCache = null;
export const loadMiniOptions = async (fresh = false) => {
  if (!optionsCache || fresh) optionsCache = await finGet('accounts/mini-options/');
  return optionsCache;
};

const blank = (defaults = {}) => ({
  name: '', code: '', account_type: defaults.account_type || 'Asset', group_name: defaults.group_name || '',
  parent: null, description: '', opening_balance: '', balance_type: normalSide(defaults.account_type || 'Asset'),
  status: 'Active', is_group: false, account_subtype: defaults.account_subtype || '',
});

const fromRow = (r) => ({
  name: r.name, code: r.code, account_type: r.account_type, group_name: r.group_name || '',
  parent: r.parent_id ? { id: r.parent_id, code: r.parent_code, name: r.parent_name } : null,
  description: r.description || '', opening_balance: Number(r.typed_opening?.amount) ? r.typed_opening.amount : '',
  balance_type: r.typed_opening?.side || normalSide(r.account_type), status: r.status, is_group: !!r.is_group,
  account_subtype: r.account_subtype || '',
});

/**
 * props: open, onClose, onSaved(row), account (Mini row → edit), defaults {account_type, account_subtype,
 * group_name, name}, allowedTypes (restrict the type list, e.g. from an Opening Entries category).
 */
export default function MiniAccountDialog({ open, onClose, onSaved, account = null, defaults = {}, allowedTypes = null }) {
  const editing = !!account;
  const [form, setForm] = useState(() => (account ? fromRow(account) : blank(defaults)));
  const [opts, setOpts] = useState(null);
  const [parents, setParents] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setForm(account ? fromRow(account) : { ...blank(defaults), name: defaults.name || '' });
    setError('');
    loadMiniOptions(true).then(setOpts).catch((e) => setError(apiError(e, 'Could not load account settings.')));
  }, [open, account]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    finGet('accounts/mini/', { account_type: form.account_type, status: 'Active' })
      .then((d) => setParents(d.results || [])).catch(() => setParents([]));
  }, [open, form.account_type]);

  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const typeInfo = (opts?.types || []).find((t) => t.value === form.account_type);
  const types = allowedTypes?.length ? ACCOUNT_TYPES.filter((t) => allowedTypes.includes(t)) : ACCOUNT_TYPES;
  const blocked = useMemo(() => (editing ? subtreeIds(parents, account.id) : new Set()), [editing, parents, account]);
  const parentOptions = parents.filter((p) => !blocked.has(p.id));
  const openingLocked = editing && account.opening_posted;
  const canCode = !!opts?.can_edit_code;

  const save = async () => {
    if (!form.name.trim()) { setError('Enter the account name.'); return; }
    setBusy(true); setError('');
    const body = {
      name: form.name.trim(), account_type: form.account_type, description: form.description,
      parent_account: form.parent?.id || null, status: form.status, is_group: form.is_group,
      ...(form.parent ? {} : { group_name: form.group_name }),
      ...(form.account_subtype ? { account_subtype: form.account_subtype } : {}),
      ...(form.is_group || openingLocked ? {} : { opening_balance: form.opening_balance || '0', balance_type: form.balance_type }),
      ...(canCode && form.code.trim() ? { code: form.code.trim() } : {}),
    };
    try {
      const row = editing ? await finPatch(`accounts/${account.id}/mini/`, body) : await finPost('accounts/mini-create/', body);
      notify(`${editing ? 'Updated' : 'Created'} ${row.code} - ${row.name}.${row.parent_became_group ? ` ${form.parent?.name} is now a group account.` : ''}`, 'success');
      onSaved?.(row);
      onClose?.();
    } catch (e) {
      setError(apiError(e, 'Could not save the account.'));
    } finally { setBusy(false); }
  };

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ fontWeight: 800 }}>{editing ? `Edit Account — ${account.code}` : 'Create Account'}</DialogTitle>
      <DialogContent dividers>
        {!opts && !error ? <Box sx={{ py: 4, textAlign: 'center' }}><CircularProgress size={28} /></Box> : (
          <Grid container spacing={2}>
            {error && <Grid item xs={12}><Alert severity="error">{error}</Alert></Grid>}
            <Grid item xs={12} sm={8}>
              <TextField autoFocus fullWidth size="small" label="Account Name *" value={form.name}
                onChange={(e) => set({ name: e.target.value })} placeholder="e.g. Office Furniture" />
            </Grid>
            <Grid item xs={12} sm={4}>
              <TextField fullWidth size="small" label="Account Code" value={canCode ? form.code : (editing ? form.code : '')}
                disabled={!canCode} onChange={(e) => set({ code: e.target.value })}
                placeholder={editing ? '' : `Auto: ${typeInfo?.next_code || ''}`}
                helperText={editing ? (canCode ? '' : 'Only an Administrator can change it') : canCode
                  ? `Leave blank for ${typeInfo?.next_code || 'the next automatic code'}` : `Auto: ${typeInfo?.next_code || '…'}`} />
            </Grid>
            <Grid item xs={12} sm={6}>
              <TextField select fullWidth size="small" label="Account Type *" value={form.account_type}
                disabled={editing && (account.has_postings || account.is_system)}
                onChange={(e) => set({ account_type: e.target.value, parent: null, group_name: '', account_subtype: '', balance_type: normalSide(e.target.value) })}>
                {types.map((t) => <MenuItem key={t} value={t}>{t} <Typography component="span" variant="caption" color="text.secondary" sx={{ ml: 1 }}>(normally {normalSide(t)})</Typography></MenuItem>)}
              </TextField>
            </Grid>
            <Grid item xs={12} sm={6}>
              <Autocomplete freeSolo size="small" disabled={!!form.parent}
                options={(typeInfo?.groups || []).map((g) => g.name)}
                value={form.parent ? (form.parent.group_name || parents.find((p) => p.id === form.parent.id)?.group_name || '') : form.group_name}
                onInputChange={(e, v) => set({ group_name: v })}
                renderInput={(p) => <TextField {...p} label="Main Category (Group)"
                  placeholder={typeInfo?.default_group} helperText={form.parent ? "Same as the parent account's" : 'Pick one or type a new name'} />} />
            </Grid>
            <Grid item xs={12}>
              <Autocomplete size="small" options={parentOptions} value={form.parent}
                isOptionEqualToValue={(o, v) => o.id === v.id}
                getOptionLabel={(p) => `${p.code} - ${p.name}`}
                renderOption={(props, p) => <li {...props} key={p.id}><Box sx={{ pl: (p.level || 0) * 2 }}>
                  {p.is_group ? <b>{p.name}</b> : p.name} <Typography component="span" variant="caption" color="text.secondary">{p.code}{p.is_group ? ' · group' : ''}</Typography></Box></li>}
                onChange={(e, v) => set({ parent: v })}
                renderInput={(p) => <TextField {...p} label="Parent Account (optional)" placeholder="None — a main account in its category"
                  helperText="Choose a parent to make this a sub-account, e.g. Furniture → Office Furniture" />} />
            </Grid>
            <Grid item xs={12}>
              <FormControlLabel control={<Checkbox checked={form.is_group} disabled={editing && account.has_postings}
                onChange={(e) => set({ is_group: e.target.checked, opening_balance: e.target.checked ? '' : form.opening_balance })} />}
                label={<span><b>Group account</b> — a heading that only holds sub-accounts (it takes no postings)</span>} />
            </Grid>
            {(typeInfo?.subtypes || []).length > 1 && (
              <Grid item xs={12} sm={6}>
                <TextField select fullWidth size="small" label="Classification" value={form.account_subtype}
                  onChange={(e) => set({ account_subtype: e.target.value })} helperText="Optional">
                  <MenuItem value="">Automatic</MenuItem>
                  {typeInfo.subtypes.map((s) => <MenuItem key={s.value} value={s.value}>{s.label}</MenuItem>)}
                </TextField>
              </Grid>
            )}
            <Grid item xs={12} sm={(typeInfo?.subtypes || []).length > 1 ? 6 : 12}>
              <TextField select fullWidth size="small" label="Status" value={form.status} onChange={(e) => set({ status: e.target.value })}>
                <MenuItem value="Active">Active</MenuItem>
                <MenuItem value="Inactive">Inactive</MenuItem>
              </TextField>
            </Grid>
            <Grid item xs={12}>
              <TextField fullWidth size="small" multiline minRows={2} label="Description" value={form.description}
                onChange={(e) => set({ description: e.target.value })} placeholder="e.g. Office furniture and fittings." />
            </Grid>
            {!form.is_group && <>
              <Grid item xs={7}>
                <TextField fullWidth size="small" type="number" label="Opening Balance (optional)" value={form.opening_balance}
                  disabled={openingLocked} onChange={(e) => set({ opening_balance: e.target.value })}
                  InputProps={{ startAdornment: <InputAdornment position="start"><CurrencySymbol /></InputAdornment> }}
                  inputProps={{ min: 0, step: '0.01' }} />
              </Grid>
              <Grid item xs={5}>
                <TextField select fullWidth size="small" label="Balance Type" value={form.balance_type} disabled={openingLocked}
                  onChange={(e) => set({ balance_type: e.target.value })}>
                  <MenuItem value="Debit">Debit</MenuItem>
                  <MenuItem value="Credit">Credit</MenuItem>
                </TextField>
              </Grid>
              <Grid item xs={12}>
                {openingLocked ? (
                  <Alert severity="info" sx={{ py: 0 }}>The opening balance is posted. Correct it with an Opening Adjustment in Opening Entries.</Alert>
                ) : (
                  <Typography variant="caption" color="text.secondary">
                    Saving the account does not post anything. The opening balance is posted from <b>Opening Entries</b>, where this amount is filled in for you.
                    {form.opening_balance && form.balance_type !== normalSide(form.account_type) && ` Note: ${form.account_type} accounts normally carry a ${normalSide(form.account_type).toLowerCase()} balance.`}
                  </Typography>
                )}
              </Grid>
            </>}
          </Grid>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="contained" onClick={save} disabled={busy || !opts} sx={{ bgcolor: '#0f766e', '&:hover': { bgcolor: '#115e59' } }}>
          {busy ? 'Saving…' : editing ? 'Save Changes' : 'Save Account'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
