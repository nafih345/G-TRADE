import React, { useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import {
  Alert, Box, Button, Checkbox, Collapse, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Grid,
  IconButton, InputAdornment, MenuItem, TextField, Tooltip, Typography,
} from '@mui/material';
import { ExpandLess, ExpandMore, Visibility, VisibilityOff } from '@mui/icons-material';
import { useAuth } from '../../context/AuthContext';
import { apiErrorMessage } from '../../utils/apiError';
import {
  ACCOUNT_TYPES, bankPayload, canViewFullAccountNumber, isIndia, isMaskedNumber, validateBankForm,
} from '../../utils/bankAccounts';

// Add / Edit Bank Account — the one form for the Bank Account Master, used by Settings › Bank Master
// and by "+ Add bank account" on every payment screen (vouchers, sales, purchases...). It saves to
// /api/financial/banks/, so Finance and Accounts always share the same bank records.
const API = '/api/financial/banks/';
const today = () => new Date().toISOString().slice(0, 10);
const BLANK = {
  bank_name: '', account_holder: '', account_number: '', ifsc_code: '', branch_name: '', account_type: '',
  notes: '', is_default_bank: false, is_default_card: false, opening_balance: '', opening_balance_date: today(),
  account_name: '', sl_no: '', address: '', iban_number: '', vat_reg_number: '', country_code: '95', country: 'INDIA',
};

export default function BankAccountFormDialog({ open, bank = null, existing = [], defaultCountry, onClose, onSaved }) {
  const { user } = useAuth();
  const editing = !!bank?.id;
  const [form, setForm] = useState(BLANK);
  const [confirmNumber, setConfirmNumber] = useState('');
  const [changingNumber, setChangingNumber] = useState(false);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [more, setMore] = useState(false);
  const [showNumber, setShowNumber] = useState(false);
  const canReveal = canViewFullAccountNumber(user);

  useEffect(() => {
    if (!open) return;
    const base = editing
      ? { ...BLANK, ...bank, account_number: bank.account_number_masked || bank.account_number || '',
        opening_balance: Number(bank.opening_balance || 0) ? bank.opening_balance : '',
        opening_balance_date: bank.opening_balance_date || today() }
      : { ...BLANK, country: defaultCountry || 'INDIA' };
    setForm(base);
    setConfirmNumber('');
    setChangingNumber(!editing || !bank.has_account_number);
    setErrors({});
    setShowNumber(false);
    setMore(false);
  }, [open, bank, editing, defaultCountry]);

  const india = isIndia(form.country);
  const numberIsNew = !editing || changingNumber;
  const set = (patch) => { setForm((f) => ({ ...f, ...patch })); setErrors((e) => ({ ...e, ...Object.fromEntries(Object.keys(patch).map((k) => [k, undefined])) })); };
  const missing = editing ? (bank.missing_fields || []) : [];

  const revealNumber = async () => {
    if (showNumber) { setShowNumber(false); if (!changingNumber) set({ account_number: bank.account_number_masked }); return; }
    try {
      const res = await axios.get(`${API}${bank.id}/reveal/`, { params: { purpose: 'edit' } });
      set({ account_number: res.data.account_number || '' });
      setShowNumber(true);
    } catch (err) {
      setErrors((e) => ({ ...e, account_number: apiErrorMessage(err) }));
    }
  };

  const others = useMemo(() => existing.filter((b) => b.id !== bank?.id), [existing, bank]);

  const save = async () => {
    if (saving) return;
    const number = numberIsNew || showNumber ? form.account_number : (bank.account_number_masked || form.account_number);
    const draft = { ...form, account_number: number };
    const found = validateBankForm(draft, {
      existing: others, original: editing && !numberIsNew && !showNumber ? bank : null,
      confirmNumber: numberIsNew && !isMaskedNumber(number) ? confirmNumber : undefined,
    });
    if (Object.keys(found).filter((k) => found[k]).length) { setErrors(found); return; }
    setSaving(true);
    try {
      const body = bankPayload({ ...draft, sl_no: draft.sl_no === '' ? undefined : parseInt(draft.sl_no, 10) || 0 });
      const res = editing ? await axios.put(`${API}${bank.id}/`, body) : await axios.post(API, body);
      onSaved?.(res.data);
    } catch (err) {
      const data = err?.response?.data;
      if (data && typeof data === 'object' && !data.detail) {
        setErrors(Object.fromEntries(Object.entries(data).map(([k, v]) => [k, Array.isArray(v) ? v.join(' ') : String(v)])));
      } else {
        setErrors({ _form: apiErrorMessage(err) });
      }
    } finally {
      setSaving(false);
    }
  };

  const field = (name, label, { inputProps, helperText, ...props } = {}) => (
    <TextField
      fullWidth size="small" label={label} value={form[name] ?? ''} disabled={saving}
      onChange={(e) => set({ [name]: e.target.value })}
      {...props}
      error={!!errors[name]} helperText={errors[name] || helperText}
      inputProps={{ 'aria-label': label, 'data-bank-field': name, ...(inputProps || {}) }}
    />
  );

  return (
    <Dialog open={open} onClose={saving ? undefined : onClose} maxWidth="sm" fullWidth onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); } }}>
      <DialogTitle sx={{ fontWeight: 800 }}>{editing ? `Edit Bank Account — ${bank.name}` : 'Add Bank Account'}</DialogTitle>
      <DialogContent dividers>
        {missing.length > 0 && (
          <Alert severity="warning" sx={{ mb: 2 }}>
            This bank was saved before these details were required. Please complete: {missing.map((m) => m.replace(/_/g, ' ')).join(', ')}.
          </Alert>
        )}
        {errors._form && <Alert severity="error" sx={{ mb: 2 }}>{errors._form}</Alert>}
        <Grid container spacing={2}>
          <Grid item xs={12} sm={6}>{field('bank_name', 'Bank Name *', { autoFocus: !editing, placeholder: 'e.g. State Bank of India' })}</Grid>
          <Grid item xs={12} sm={6}>{field('account_holder', 'Account Holder Name *', { placeholder: 'Name on the account', helperText: 'Exactly as the bank records it' })}</Grid>
          <Grid item xs={12} sm={numberIsNew ? 6 : 12}>
            {field('account_number', 'Account Number *', {
              disabled: saving || (!numberIsNew && !showNumber),
              placeholder: india ? '9–18 digits' : 'Account number',
              onChange: (e) => set({ account_number: e.target.value.replace(/[^0-9A-Za-z\s-]/g, '') }),
              inputProps: { autoComplete: 'off', style: { fontFamily: 'monospace', letterSpacing: 1 } },
              InputProps: editing ? {
                endAdornment: (
                  <InputAdornment position="end">
                    {canReveal && bank.has_account_number && (
                      <Tooltip title={showNumber ? 'Hide the full number' : 'Show the full number (logged)'}>
                        <IconButton size="small" onClick={revealNumber} aria-label="Show full account number">
                          {showNumber ? <VisibilityOff fontSize="small" /> : <Visibility fontSize="small" />}
                        </IconButton>
                      </Tooltip>
                    )}
                    {!numberIsNew && (
                      <Button size="small" onClick={() => { setChangingNumber(true); setShowNumber(false); set({ account_number: '' }); }}
                        sx={{ textTransform: 'none', fontWeight: 700 }}>
                        Change
                      </Button>
                    )}
                  </InputAdornment>
                ),
              } : undefined,
            })}
          </Grid>
          {numberIsNew && (
            <Grid item xs={12} sm={6}>
              <TextField fullWidth size="small" label="Re-enter Account Number *" value={confirmNumber} disabled={saving}
                onChange={(e) => { setConfirmNumber(e.target.value); setErrors((er) => ({ ...er, confirm_account_number: undefined })); }}
                onPaste={(e) => e.preventDefault()}
                error={!!errors.confirm_account_number} helperText={errors.confirm_account_number || 'Typed again to catch typos'}
                inputProps={{ 'aria-label': 'Re-enter account number', autoComplete: 'off', style: { fontFamily: 'monospace', letterSpacing: 1 } }} />
            </Grid>
          )}
          <Grid item xs={12} sm={6}>
            {field('ifsc_code', india ? 'IFSC Code *' : 'IFSC / Routing Code', {
              placeholder: 'SBIN0001234', onChange: (e) => set({ ifsc_code: e.target.value.toUpperCase().replace(/\s/g, '') }),
              inputProps: { maxLength: 11, style: { fontFamily: 'monospace' } },
            })}
          </Grid>
          <Grid item xs={12} sm={6}>{field('branch_name', 'Branch Name', { placeholder: 'e.g. Manjeri' })}</Grid>
          <Grid item xs={12} sm={6}>
            {field('account_type', 'Account Type', {
              select: true,
              children: [<MenuItem key="" value=""><em>Not specified</em></MenuItem>,
                ...ACCOUNT_TYPES.map((t) => <MenuItem key={t.value} value={t.value}>{t.label}</MenuItem>)],
            })}
          </Grid>
          <Grid item xs={12} sm={6}>{field('country', 'Country', { onChange: (e) => set({ country: e.target.value.toUpperCase() }) })}</Grid>
          <Grid item xs={7} sm={6}>
            {field('opening_balance', 'Opening Balance', {
              type: 'number', helperText: errors.opening_balance || 'Posted as an opening balance entry (optional)',
              inputProps: { step: '0.01' },
            })}
          </Grid>
          <Grid item xs={5} sm={6}>
            {field('opening_balance_date', 'As of', { type: 'date', InputLabelProps: { shrink: true } })}
          </Grid>
          <Grid item xs={12}>{field('notes', 'Description / Notes', { multiline: true, minRows: 2 })}</Grid>
          <Grid item xs={12}>
            <FormControlLabel
              disabled={saving || (editing && !!bank.is_default_bank)}
              control={<Checkbox checked={!!form.is_default_bank} onChange={(e) => set({ is_default_bank: e.target.checked })} />}
              label={<Typography variant="body2" fontWeight={700}>Default bank account (pre-selected whenever Bank is the pay mode)</Typography>}
            />
            <FormControlLabel
              disabled={saving}
              control={<Checkbox checked={!!form.is_default_card} onChange={(e) => set({ is_default_card: e.target.checked })} />}
              label={<Typography variant="body2" fontWeight={700}>Default account for card transactions</Typography>}
            />
          </Grid>
        </Grid>
        <Button size="small" onClick={() => setMore((m) => !m)} endIcon={more ? <ExpandLess /> : <ExpandMore />}
          sx={{ mt: 1, textTransform: 'none', fontWeight: 700 }}>
          More details (ledger name, address, IBAN, tax reg.)
        </Button>
        <Collapse in={more}>
          <Grid container spacing={2} sx={{ mt: 0 }}>
            <Grid item xs={12} sm={8}>{field('account_name', 'Ledger Account Name', { placeholder: 'Defaults to the bank name', helperText: errors.account_name || 'Name in Chart of Accounts › Bank Accounts' })}</Grid>
            <Grid item xs={12} sm={4}>{field('sl_no', 'Sl.No', { type: 'number' })}</Grid>
            <Grid item xs={12}>{field('address', 'Branch Address', { multiline: true, minRows: 2 })}</Grid>
            <Grid item xs={12} sm={6}>{field('iban_number', 'IBAN Number', { helperText: editing && bank.iban_number ? 'Shown masked; type a new IBAN to replace it' : undefined })}</Grid>
            <Grid item xs={12} sm={6}>{field('vat_reg_number', 'VAT / GST Reg Number')}</Grid>
            <Grid item xs={4}>{field('country_code', 'Country Code')}</Grid>
          </Grid>
        </Collapse>
        <Box sx={{ mt: 1.5 }}>
          <Typography variant="caption" color="text.secondary">
            Saved once in the Bank Account Master and used by Finance and Accounts alike. Each bank is a ledger under Chart of Accounts › Bank Accounts; account numbers are shown masked.
          </Typography>
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>Cancel</Button>
        <Button variant="contained" onClick={save} disabled={saving} sx={{ fontWeight: 800 }}>
          {saving ? 'Saving…' : editing ? 'Save Changes' : 'Add Bank Account'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
