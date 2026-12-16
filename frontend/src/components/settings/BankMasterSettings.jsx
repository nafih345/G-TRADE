import React, { useCallback, useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import { useNavigate } from 'react-router-dom';
import {
  Alert, Box, Button, Card, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Divider, FormControlLabel, IconButton,
  InputAdornment, Menu, MenuItem, Stack, Switch, Table, TableBody, TableCell, TableContainer, TableHead, TableRow,
  TextField, Tooltip, Typography,
} from '@mui/material';
import {
  Add as NewIcon, Edit as EditIcon, Refresh as RefreshIcon, AccountBalance as BankIcon, Star as DefaultIcon,
  MoreVert as MoreIcon, Visibility as ViewIcon, Search as SearchIcon, WarningAmber as WarnIcon,
} from '@mui/icons-material';
import useBankAccounts from '../../hooks/useBankAccounts';
import { useAuth } from '../../context/AuthContext';
import { notify } from '../../utils/notify';
import { apiErrorMessage } from '../../utils/apiError';
import { canOpenModule } from '../../utils/moduleAccess';
import { bankDisplayName, bankLabel, canViewFullAccountNumber, maskAccountNumber } from '../../utils/bankAccounts';
import { formatMoney } from '../../utils/localeFormat';
import BankAccountFormDialog from '../common/BankAccountFormDialog';
import BankAccountDetailsCard from '../common/BankAccountDetailsCard';

// Settings › Bank Master — the one Bank Account Master. Every bank here is a ledger under Chart of
// Accounts › Bank Accounts and is what the bank pickers on every payment screen offer (Finance and
// Accounts vouchers, sales, purchases...). Banks are deactivated, never deleted: old vouchers keep
// pointing at them. Account numbers are always shown masked.
const API = '/api/financial/banks/';

const ACTION_LABELS = {
  BANK_ACCOUNT_CREATED: 'Created', BANK_ACCOUNT_UPDATED: 'Edited', BANK_ACCOUNT_ACTIVATED: 'Activated',
  BANK_ACCOUNT_DEACTIVATED: 'Deactivated', BANK_ACCOUNT_DEFAULT_SET: 'Set as default', BANK_ACCOUNT_REVEALED: 'Full number viewed',
};

export default function BankMasterSettings() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const canEdit = canViewFullAccountNumber(user);
  const [banks, setBanks] = useState([]);
  const [meta, setMeta] = useState({ default_country: 'INDIA' });
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [showInactive, setShowInactive] = useState(true);
  const [formBank, setFormBank] = useState(undefined); // undefined = closed, null = new, row = edit
  const [viewBank, setViewBank] = useState(null);
  const [menu, setMenu] = useState(null); // { anchor, bank }
  const { reload: reloadPickers, upsert } = useBankAccounts();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await axios.get(API, { params: { meta: 1 } });
      const data = res.data || {};
      setBanks(Array.isArray(data) ? data : (data.results || []));
      if (!Array.isArray(data)) setMeta(data);
    } catch (err) {
      notify(`Could not load banks — ${apiErrorMessage(err)}`, 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return banks.filter((b) => (showInactive || b.status === 'Active')
      && (!q || [b.name, b.bank_name, b.account_holder, b.ifsc_code, b.branch_name, b.account_number, b.code]
        .some((v) => String(v || '').toLowerCase().includes(q))));
  }, [banks, search, showInactive]);
  const reviewCount = banks.filter((b) => b.needs_review && b.status === 'Active').length;

  const afterChange = async (row, message) => {
    if (message) notify(message, 'success');
    if (row) upsert(row);
    await load();
    reloadPickers();
  };

  const toggleActive = async (bank) => {
    const activating = bank.status !== 'Active';
    if (!activating && !window.confirm(`Deactivate "${bankLabel(bank)}"?\n\nIt stays in the books and in old vouchers, but won't be offered on payment screens.`)) return;
    try {
      const res = activating ? await axios.patch(`${API}${bank.id}/`, { status: 'Active' }) : await axios.delete(`${API}${bank.id}/`);
      afterChange(res.data, `"${bank.name}" ${activating ? 'reactivated' : 'deactivated'}.`);
    } catch (err) {
      notify(apiErrorMessage(err), 'error');
    }
  };

  const makeDefault = async (bank) => {
    try {
      const res = await axios.patch(`${API}${bank.id}/`, { is_default_bank: true });
      afterChange(res.data, `"${bank.name}" is now the default bank account.`);
    } catch (err) {
      notify(apiErrorMessage(err), 'error');
    }
  };

  // Bank ledger: Financial tier = Bank Book, Accounts tier = Transaction Report, both on this bank.
  const hasFinancial = canOpenModule(user, 'financial');
  const hasAccounts = canOpenModule(user, 'accounts');
  const openLedger = (bank) => navigate(hasFinancial ? `/financial/bankbook?account=${bank.id}` : `/accounts/transactions?account=${bank.id}`);
  const openTransactions = (bank) => navigate(hasAccounts ? `/accounts/transactions?account=${bank.id}` : `/financial/bankbook?account=${bank.id}`);

  const headCell = { fontWeight: 800, whiteSpace: 'nowrap' };

  return (
    <Card sx={{ p: 3, borderRadius: 3 }}>
      <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 0.5 }}>
        <BankIcon color="primary" />
        <Typography variant="h6" fontWeight={800}>Bank Account Master</Typography>
      </Stack>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        One list of bank accounts for the whole system — Finance and Accounts vouchers, receipts, transfers, sales and purchases all pick from here.
        Each account is a ledger under Chart of Accounts › Bank Accounts. Account numbers are shown masked.
      </Typography>

      {reviewCount > 0 && (
        <Alert severity="warning" icon={<WarnIcon />} sx={{ mb: 2 }}>
          {reviewCount} bank account{reviewCount > 1 ? 's were' : ' was'} saved before the account holder / account number were required.
          Open {reviewCount > 1 ? 'them' : 'it'} with Edit and complete the details (nothing was filled in automatically).
        </Alert>
      )}

      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} alignItems={{ sm: 'center' }} sx={{ mb: 2 }}>
        <Button variant="contained" startIcon={<NewIcon />} onClick={() => setFormBank(null)} disabled={!canEdit}
          sx={{ fontWeight: 800, textTransform: 'none' }} data-bank-action="add">
          Add Bank Account
        </Button>
        <TextField size="small" placeholder="Search bank, holder, IFSC, last 4 digits…" value={search} onChange={(e) => setSearch(e.target.value)}
          sx={{ minWidth: 280, flex: 1, maxWidth: 420 }}
          InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }} />
        <FormControlLabel control={<Switch checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />} label="Show inactive" />
        <Box sx={{ flex: 1 }} />
        <Button variant="outlined" startIcon={<RefreshIcon />} onClick={load} sx={{ fontWeight: 700, textTransform: 'none' }}>Refresh</Button>
      </Stack>
      {!canEdit && (
        <Alert severity="info" sx={{ mb: 2, py: 0 }}>Only Super Admin, Administrator or Accountant can add or change bank accounts.</Alert>
      )}

      <TableContainer sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 2, maxHeight: 640 }}>
        <Table size="small" stickyHeader>
          <TableHead>
            <TableRow>
              <TableCell sx={{ ...headCell, width: 50 }}>Sl</TableCell>
              <TableCell sx={headCell}>Bank Name</TableCell>
              <TableCell sx={headCell}>Account Holder</TableCell>
              <TableCell sx={headCell}>Account No</TableCell>
              <TableCell sx={headCell}>IFSC</TableCell>
              <TableCell sx={headCell}>Branch</TableCell>
              <TableCell sx={headCell}>Type</TableCell>
              <TableCell sx={headCell} align="right">Balance</TableCell>
              <TableCell sx={headCell}>Status</TableCell>
              <TableCell sx={{ ...headCell, width: 120 }} align="right">Actions</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.map((b) => (
              <TableRow key={b.id} hover data-bank-row={b.id} sx={{ opacity: b.status === 'Active' ? 1 : 0.55 }}>
                <TableCell>{b.sl_no || '—'}</TableCell>
                <TableCell>
                  <Typography variant="body2" fontWeight={800}>{bankDisplayName(b)}</Typography>
                  <Typography variant="caption" color="text.secondary">{b.code}{bankDisplayName(b) !== b.name ? ` · ${b.name}` : ''}</Typography>
                </TableCell>
                <TableCell>
                  {b.account_holder
                    ? <Typography variant="body2" fontWeight={700}>{b.account_holder}</Typography>
                    : <Typography variant="body2" color="warning.dark" fontStyle="italic">Not recorded</Typography>}
                </TableCell>
                <TableCell sx={{ fontFamily: 'monospace', whiteSpace: 'nowrap' }}>{maskAccountNumber(b.account_number_masked) || '—'}</TableCell>
                <TableCell sx={{ fontFamily: 'monospace' }}>{b.ifsc_code || '—'}</TableCell>
                <TableCell>{b.branch_name || '—'}</TableCell>
                <TableCell>{b.account_type_label || '—'}</TableCell>
                <TableCell align="right" sx={{ whiteSpace: 'nowrap', fontWeight: 700 }}>{formatMoney(Number(b.balance || 0))}</TableCell>
                <TableCell>
                  <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap>
                    <Chip size="small" label={b.status === 'Active' ? 'Active' : 'Inactive'} color={b.status === 'Active' ? 'success' : 'default'} variant="outlined" sx={{ fontWeight: 700 }} />
                    {b.is_default_bank && <Chip size="small" color="warning" icon={<DefaultIcon />} label="Default" sx={{ fontWeight: 700 }} />}
                    {b.is_default_card && <Chip size="small" color="primary" label="Card" sx={{ fontWeight: 700 }} />}
                    {b.needs_review && (
                      <Tooltip title={`Missing: ${(b.missing_fields || []).map((m) => m.replace(/_/g, ' ')).join(', ')}`}>
                        <Chip size="small" color="warning" variant="outlined" icon={<WarnIcon />} label="Review" sx={{ fontWeight: 700 }} />
                      </Tooltip>
                    )}
                  </Stack>
                </TableCell>
                <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                  <Tooltip title="View account details"><IconButton size="small" onClick={() => setViewBank(b)} aria-label={`View ${b.name}`}><ViewIcon fontSize="small" /></IconButton></Tooltip>
                  <Tooltip title={canEdit ? 'Edit bank account' : 'Only finance admins can edit'}>
                    <span><IconButton size="small" disabled={!canEdit} onClick={() => setFormBank(b)} aria-label={`Edit ${b.name}`}><EditIcon fontSize="small" /></IconButton></span>
                  </Tooltip>
                  <IconButton size="small" onClick={(e) => setMenu({ anchor: e.currentTarget, bank: b })} aria-label={`More actions for ${b.name}`}><MoreIcon fontSize="small" /></IconButton>
                </TableCell>
              </TableRow>
            ))}
            {!loading && rows.length === 0 && (
              <TableRow><TableCell colSpan={10} align="center" sx={{ py: 4, color: 'text.secondary' }}>
                {banks.length ? 'No bank account matches the search.' : 'No bank accounts yet — click Add Bank Account.'}
              </TableCell></TableRow>
            )}
          </TableBody>
        </Table>
      </TableContainer>

      <Menu anchorEl={menu?.anchor} open={!!menu} onClose={() => setMenu(null)}>
        {menu && [
          <MenuItem key="view" onClick={() => { setViewBank(menu.bank); setMenu(null); }}>View account details</MenuItem>,
          <MenuItem key="default" disabled={!canEdit || menu.bank.is_default_bank || menu.bank.status !== 'Active'}
            onClick={() => { makeDefault(menu.bank); setMenu(null); }}>Set as default account</MenuItem>,
          <MenuItem key="active" disabled={!canEdit || menu.bank.is_system || (menu.bank.status === 'Active' && (menu.bank.is_default_bank || menu.bank.is_default_card))}
            onClick={() => { toggleActive(menu.bank); setMenu(null); }}>
            {menu.bank.status === 'Active' ? 'Deactivate' : 'Activate'}
            {menu.bank.status === 'Active' && (menu.bank.is_default_bank || menu.bank.is_default_card) ? ' (make another bank the default first)' : ''}
          </MenuItem>,
          <Divider key="d" />,
          <MenuItem key="ledger" onClick={() => { openLedger(menu.bank); setMenu(null); }}>View bank ledger</MenuItem>,
          <MenuItem key="txn" onClick={() => { openTransactions(menu.bank); setMenu(null); }}>View transactions</MenuItem>,
        ]}
      </Menu>

      <BankAccountFormDialog
        open={formBank !== undefined}
        bank={formBank}
        existing={banks}
        defaultCountry={meta.default_country}
        onClose={() => setFormBank(undefined)}
        onSaved={(row) => {
          const isNew = !formBank;
          setFormBank(undefined);
          afterChange(row, `Bank account "${bankLabel(row)}" ${isNew ? 'added' : 'updated'}.`);
        }}
      />
      <BankDetailsDialog bank={viewBank} onClose={() => setViewBank(null)} onEdit={canEdit ? (b) => { setViewBank(null); setFormBank(b); } : null}
        onLedger={openLedger} onTransactions={openTransactions} />
    </Card>
  );
}

function BankDetailsDialog({ bank, onClose, onEdit, onLedger, onTransactions }) {
  const [history, setHistory] = useState(null);
  useEffect(() => {
    if (!bank) return;
    setHistory(null);
    axios.get(`${API}${bank.id}/history/`).then((res) => setHistory(res.data || [])).catch(() => setHistory([]));
  }, [bank]);
  if (!bank) return null;
  const info = [
    ['Ledger', `${bank.code} · ${bank.name}`],
    ['Current balance', formatMoney(Number(bank.balance || 0))],
    ['Opening balance', Number(bank.opening_balance || 0) ? `${formatMoney(Number(bank.opening_balance))}${bank.opening_balance_date ? ` (as of ${bank.opening_balance_date})` : ''}` : '—'],
    ['Status', `${bank.status}${bank.is_default_bank ? ' · Default bank' : ''}${bank.is_default_card ? ' · Card settlements' : ''}`],
    ['Notes', bank.notes || '—'],
    ['Created', `${bank.created_at ? new Date(bank.created_at).toLocaleString() : '—'}${bank.created_by ? ` by ${bank.created_by}` : ''}`],
    ['Last changed', `${bank.updated_at ? new Date(bank.updated_at).toLocaleString() : '—'}${bank.updated_by ? ` by ${bank.updated_by}` : ''}`],
  ];
  return (
    <Dialog open={!!bank} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ fontWeight: 800 }}>{bankLabel(bank)}</DialogTitle>
      <DialogContent dividers>
        <BankAccountDetailsCard bank={bank} title="Bank account" />
        <Box sx={{ mt: 2 }}>
          {info.map(([k, v]) => (
            <Stack key={k} direction="row" spacing={1} sx={{ py: 0.25 }}>
              <Typography variant="body2" color="text.secondary" sx={{ width: 130, flexShrink: 0 }}>{k}</Typography>
              <Typography variant="body2" fontWeight={600}>{v}</Typography>
            </Stack>
          ))}
        </Box>
        <Typography variant="subtitle2" fontWeight={800} sx={{ mt: 2, mb: 0.5 }}>Change history</Typography>
        {history === null ? <Typography variant="body2" color="text.secondary">Loading…</Typography> : history.length === 0 ? (
          <Typography variant="body2" color="text.secondary">No recorded changes (saved before change tracking).</Typography>
        ) : (
          <Box sx={{ maxHeight: 220, overflow: 'auto', border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
            {history.map((h) => (
              <Box key={h.id} sx={{ px: 1.25, py: 0.75, borderBottom: '1px solid', borderColor: 'divider' }}>
                <Typography variant="body2" fontWeight={700}>
                  {ACTION_LABELS[h.action] || h.action} · {h.user || 'system'} · {new Date(h.at).toLocaleString()}
                </Typography>
                {h.after && h.before && Object.keys(h.after).length > 0 && (
                  <Typography variant="caption" color="text.secondary">
                    {Object.keys(h.after).map((k) => `${k.replace(/_/g, ' ')}: ${h.before[k] || '—'} → ${h.after[k] || '—'}`).join(' · ')}
                  </Typography>
                )}
              </Box>
            ))}
          </Box>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={() => { onClose(); onLedger(bank); }}>Bank Ledger</Button>
        <Button onClick={() => { onClose(); onTransactions(bank); }}>Transactions</Button>
        <Box sx={{ flex: 1 }} />
        {onEdit && <Button variant="outlined" onClick={() => onEdit(bank)}>Edit</Button>}
        <Button variant="contained" onClick={onClose}>Close</Button>
      </DialogActions>
    </Dialog>
  );
}
