// Financial / Accounts → Mini Chart of Accounts: create, view, edit and (de)activate accounts in a
// simple tree (type → category → parent → sub-account), e.g. Furniture → Office Furniture. It is a
// simplified screen over the existing Chart of Accounts (apps/financial/mini_coa.py) — the same
// accounts every voucher, Opening Entry and report uses. Balances come from posted ledger lines.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert, Autocomplete, Box, Button, Card, Chip, IconButton, InputAdornment, MenuItem, Stack, Table, TableBody,
  TableCell, TableContainer, TableHead, TableRow, TextField, Tooltip, Typography,
} from '@mui/material';
import {
  Add as AddIcon, Block as DeactivateIcon, CheckCircle as ActivateIcon, Edit as EditIcon, FolderOpen as GroupIcon,
  Refresh as RefreshIcon, Search as SearchIcon, Visibility as ViewIcon,
} from '@mui/icons-material';
import { useAuth } from '../../context/AuthContext';
import { apiError, finGet, finPost } from '../financial/financialApi';
import { notify } from '../../utils/notify';
import { ACCOUNT_TYPES, canManageAccounts, withSide } from '../../utils/miniChartOfAccounts';
import { downloadCsv, head, money } from './reportKit';
import MiniAccountDialog from './MiniAccountDialog';
import MiniAccountDetails from './MiniAccountDetails';

const COLOR = '#0f766e';
const TYPE_COLOR = { Asset: '#1d4ed8', Liability: '#b91c1c', Equity: '#7c3aed', Income: '#15803d', Expense: '#c2410c' };

export default function MiniChartOfAccounts() {
  const { user } = useAuth() || {};
  const canManage = canManageAccounts(user);
  const [rows, setRows] = useState([]);
  const [all, setAll] = useState([]);           // unfiltered rows: the Parent filter's options
  const [loading, setLoading] = useState(false);
  const [filters, setFilters] = useState({ search: '', account_type: '', parent: null, status: '' });
  const [dialog, setDialog] = useState(null);   // {account?}
  const [viewing, setViewing] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await finGet('accounts/mini/', {
        search: filters.search, account_type: filters.account_type, parent: filters.parent?.id, status: filters.status,
      });
      setRows(data.results || []);
    } catch (e) {
      notify(apiError(e, 'Could not load the accounts.'), 'error');
    } finally { setLoading(false); }
  }, [filters]);
  const loadAll = useCallback(() => finGet('accounts/mini/').then((d) => setAll(d.results || [])).catch(() => {}), []);

  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [load]);
  useEffect(() => { loadAll(); }, [loadAll]);
  const refresh = () => { load(); loadAll(); };

  const parentOptions = useMemo(() => all.filter((r) => r.children_count > 0 || r.is_group), [all]);
  const set = (patch) => setFilters((f) => ({ ...f, ...patch }));

  const toggle = async (r) => {
    const next = r.status === 'Active' ? 'Inactive' : 'Active';
    if (next === 'Inactive' && !window.confirm(`Deactivate ${r.code} - ${r.name}?\n\nIts history stays; it will no longer accept new postings or appear in account pickers.`)) return;
    try {
      await finPost(`accounts/${r.id}/set-status/`, { status: next });
      notify(`${r.name} is now ${next}.`, 'success');
      refresh();
    } catch (e) { notify(apiError(e, 'Could not change the status.'), 'error'); }
  };

  const exportCsv = () => downloadCsv('mini-chart-of-accounts.csv',
    ['Code', 'Account Name', 'Parent Account', 'Category', 'Account Type', 'Group Account', 'Opening Balance', 'Balance Type', 'Opening Posted', 'Current Balance', 'Dr/Cr', 'Status'],
    rows.map((r) => [r.code, r.name, r.parent_name, r.group_name, r.account_type, r.is_group ? 'Yes' : 'No', r.opening_balance, r.balance_type,
      r.opening_posted ? 'Yes' : 'No', r.current_balance, r.current_side, r.status]));

  const searching = !!(filters.search || filters.account_type || filters.status);

  return (
    <Box>
      <Card sx={{ p: 2, mb: 2 }}>
        <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5} alignItems={{ md: 'center' }}>
          <TextField size="small" placeholder="Search code, name, category…" value={filters.search} sx={{ minWidth: 240 }}
            onChange={(e) => set({ search: e.target.value })}
            InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }} />
          <TextField select size="small" label="Account Type" value={filters.account_type} sx={{ minWidth: 150 }} onChange={(e) => set({ account_type: e.target.value })}>
            <MenuItem value="">All types</MenuItem>
            {ACCOUNT_TYPES.map((t) => <MenuItem key={t} value={t}>{t}</MenuItem>)}
          </TextField>
          <Autocomplete size="small" sx={{ minWidth: 230 }} options={parentOptions} value={filters.parent}
            isOptionEqualToValue={(o, v) => o.id === v.id} getOptionLabel={(o) => `${o.code} - ${o.name}`}
            onChange={(e, v) => set({ parent: v })}
            renderInput={(p) => <TextField {...p} label="Parent Account" placeholder="All" />} />
          <TextField select size="small" label="Status" value={filters.status} sx={{ minWidth: 120 }} onChange={(e) => set({ status: e.target.value })}>
            <MenuItem value="">All</MenuItem>
            <MenuItem value="Active">Active</MenuItem>
            <MenuItem value="Inactive">Inactive</MenuItem>
          </TextField>
          <Box sx={{ flex: 1 }} />
          <Tooltip title="Refresh"><IconButton onClick={refresh}><RefreshIcon /></IconButton></Tooltip>
          <Button size="small" onClick={exportCsv}>CSV</Button>
          {canManage && <Button variant="contained" startIcon={<AddIcon />} sx={{ bgcolor: COLOR, '&:hover': { bgcolor: '#115e59' }, whiteSpace: 'nowrap' }}
            onClick={() => setDialog({})}>Create Account</Button>}
        </Stack>
      </Card>

      <Alert severity="info" sx={{ mb: 2 }}>
        Create accounts such as <b>Furniture → Office Furniture</b> here and use them straight away in Opening Entries and vouchers.
        A <b>group account</b> is a heading for its sub-accounts and shows their combined balance; post to the sub-accounts.
        Saving an account posts nothing — opening balances are posted from <b>Opening Entries</b>.
      </Alert>

      <TableContainer component={Card}>
        <Table size="small">
          <TableHead>
            <TableRow>
              {['Account Code', 'Account Name', 'Parent Account', 'Account Type', 'Opening Balance', 'Balance Type', 'Current Balance', 'Status', 'Actions']
                .map((h) => <TableCell key={h} sx={head} align={['Opening Balance', 'Current Balance'].includes(h) ? 'right' : h === 'Actions' ? 'center' : 'left'}>{h}</TableCell>)}
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.id} hover sx={r.status === 'Inactive' ? { '& td': { color: 'text.disabled' } } : undefined}>
                <TableCell sx={{ fontFamily: 'monospace', whiteSpace: 'nowrap' }}>{r.code}</TableCell>
                <TableCell sx={{ minWidth: 240 }}>
                  <Box sx={{ pl: searching ? 0 : r.level * 2.5, display: 'flex', alignItems: 'center', gap: 0.75 }}>
                    {!searching && r.level > 0 && <Typography component="span" color="text.disabled">└</Typography>}
                    {r.is_group && <GroupIcon fontSize="small" sx={{ color: '#a16207' }} />}
                    <Box>
                      <Typography variant="body2" sx={{ fontWeight: r.is_group || r.children_count ? 800 : 500, cursor: 'pointer' }} onClick={() => setViewing(r.id)}>{r.name}</Typography>
                      {searching && r.level > 0 && <Typography variant="caption" color="text.secondary">{r.path}</Typography>}
                    </Box>
                    {r.is_system && <Chip size="small" label="system" sx={{ height: 18, fontSize: 10 }} />}
                  </Box>
                </TableCell>
                <TableCell>{r.parent_id ? r.parent_name : <Typography variant="body2" color="text.secondary">{r.group_name}</Typography>}</TableCell>
                <TableCell><Chip size="small" label={r.account_type} sx={{ bgcolor: `${TYPE_COLOR[r.account_type]}14`, color: TYPE_COLOR[r.account_type], fontWeight: 700 }} /></TableCell>
                <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                  {Number(r.opening_balance) ? money(r.opening_balance) : '—'}
                  {Number(r.opening_balance) > 0 && !r.opening_posted && <Tooltip title="Typed on the account; post it from Opening Entries"><Chip size="small" label="not posted" color="warning" variant="outlined" sx={{ ml: 0.5, height: 18, fontSize: 10 }} /></Tooltip>}
                </TableCell>
                <TableCell>{r.balance_type}</TableCell>
                <TableCell align="right" sx={{ whiteSpace: 'nowrap', fontWeight: 700 }}>
                  {withSide(r.current_balance, r.current_side, money)}
                  {r.unusual_balance && <Tooltip title={`${r.account_type} accounts normally carry a ${r.normal_balance.toLowerCase()} balance`}><span> ⚠</span></Tooltip>}
                </TableCell>
                <TableCell><Chip size="small" label={r.status} color={r.status === 'Active' ? 'success' : 'default'} variant={r.status === 'Active' ? 'filled' : 'outlined'} /></TableCell>
                <TableCell align="center" sx={{ whiteSpace: 'nowrap' }}>
                  <Tooltip title="View details"><IconButton size="small" onClick={() => setViewing(r.id)}><ViewIcon fontSize="small" /></IconButton></Tooltip>
                  {canManage && <Tooltip title="Edit"><IconButton size="small" onClick={() => setDialog({ account: r })}><EditIcon fontSize="small" /></IconButton></Tooltip>}
                  {canManage && !r.is_system && (
                    <Tooltip title={r.status === 'Active' ? 'Deactivate' : 'Activate'}>
                      <IconButton size="small" color={r.status === 'Active' ? 'warning' : 'success'} onClick={() => toggle(r)}>
                        {r.status === 'Active' ? <DeactivateIcon fontSize="small" /> : <ActivateIcon fontSize="small" />}
                      </IconButton>
                    </Tooltip>
                  )}
                </TableCell>
              </TableRow>
            ))}
            {!loading && rows.length === 0 && <TableRow><TableCell colSpan={9} align="center" sx={{ py: 4, color: 'text.secondary' }}>No accounts match the filters.</TableCell></TableRow>}
          </TableBody>
        </Table>
      </TableContainer>

      <MiniAccountDialog open={!!dialog} account={dialog?.account || null} onClose={() => setDialog(null)} onSaved={refresh} />
      <MiniAccountDetails accountId={viewing} canManage={canManage} onClose={() => setViewing(null)}
        onEdit={(a) => { setViewing(null); setDialog({ account: a }); }} />
    </Box>
  );
}
