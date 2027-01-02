// Accounts → Opening Entries: the business's starting position (capital, opening stock, fixed
// assets, cash / bank, customer / supplier balances, prepaid and setup expenses).
//
// Everything is decided by the server (/api/financial/opening-entries/, opening_entries.py): the
// grid only collects rows. A draft is saved as typed; /check/ re-validates the rows live; Post
// books ONE balanced OB journal through the normal engine, moves the opening stock and opens the
// party bills. A posted entry is never edited here — it is reversed, or corrected with an
// Opening Adjustment that references it.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import {
  Alert, Autocomplete, Box, Button, Card, Chip, CircularProgress, Collapse, Dialog, DialogActions, DialogContent,
  DialogTitle, Grid, IconButton, MenuItem, Paper, Stack, Tab, Table, TableBody, TableCell, TableContainer,
  TableFooter, TableHead, TableRow, Tabs, TextField, Tooltip, Typography, createFilterOptions,
} from '@mui/material';
import {
  Add as AddIcon, CheckCircle as CheckIcon, Delete as DeleteIcon, Download as DownloadIcon,
  ExpandLess, ExpandMore, Print as PrintIcon, Save as SaveIcon, Undo as UndoIcon, UploadFile as UploadIcon,
  Visibility as ViewIcon, Edit as EditIcon, PlaylistAdd as AdjustIcon,
} from '@mui/icons-material';
import PartyOpeningAudit from './PartyOpeningAudit';
import { apiError, FIN_API, finGet, finPost, newIdempotencyKey } from '../financial/financialApi';
import { formatMoney } from '../../utils/localeFormat';
import { notify } from '../../utils/notify';
import { useStoreProfile, companyFromProfile } from '../../utils/storeProfile';
import { downloadCsv, esc, head, money, printReport, printShell, todayYmd } from './reportKit';
import { PARTY_KINDS as PARTY, entryTotals, round2, rowAmounts } from '../../utils/openingEntries';
import { canManageAccounts, openingPrefill, postableAccounts } from '../../utils/miniChartOfAccounts';
import { useAuth } from '../../context/AuthContext';
import MiniAccountDialog from './MiniAccountDialog';

const API = 'opening-entries/';
const COLOR = '#0f766e';
const num = (v) => parseFloat(v) || 0;
const STATUS_COLOR = { DRAFT: 'default', POSTED: 'success', REVERSED: 'error' };
const TEMPLATE_HEADER = ['category', 'sub_type', 'account_code', 'party_type', 'party_code', 'bill_reference', 'bill_date',
  'due_date', 'bill_amount', 'paid_amount', 'sku_or_barcode', 'quantity', 'unit_cost', 'batch_serial', 'stock_mode',
  'accumulated_depreciation', 'debit', 'credit', 'memo'];

// "+ Create New Account" (Mini Chart of Accounts) from a row's account picker: what the new account
// starts as for each category. The server decides the code and validates everything.
const CREATE_ID = '__create_account__';
const CREATE_OPTION = { id: CREATE_ID, code: '', name: '+ Create New Account' };
const baseFilter = createFilterOptions({ stringify: (a) => `${a.code} ${a.name}` });
const filterAccounts = (opts, state) => {
  const create = opts.find(o => o.id === CREATE_ID);
  const rest = baseFilter(opts.filter(o => o.id !== CREATE_ID), state);
  return create ? [create, ...rest] : rest;
};
const NEW_ACCOUNT_DEFAULTS = {
  CAPITAL: { account_type: 'Equity', group_name: 'Capital Account' },
  FIXED_ASSET: { account_type: 'Asset', group_name: 'Fixed Assets', account_subtype: 'FIXED_ASSET' },
  CASH: { account_type: 'Asset', group_name: 'Cash Accounts', account_subtype: 'CASH' },
  PREPAID: { account_type: 'Asset', group_name: 'Prepaid Expenses', account_subtype: 'OTHER_ASSET' },
  ADVANCE: { account_type: 'Asset', group_name: 'Advances & Deposits', account_subtype: 'OTHER_ASSET' },
  LIABILITY: { account_type: 'Liability', group_name: 'Loans (Liability)' },
  EXPENSE: { account_type: 'Expense', group_name: 'Indirect Expenses' },
  OTHER: { account_type: 'Asset' },
};
// A plain COA row (accounts/) or a Mini Chart row (mini-create) → the picker's account object.
const pickerAccount = (a) => ({
  id: a.id, code: a.code, name: a.name, account_type: a.account_type, account_subtype: a.account_subtype || '',
  status: a.status, is_group: !!a.is_group, is_system: !!a.is_system, parent_account: a.parent_account ?? a.parent_id ?? null,
  opening_balance: a.opening_balance, ...(a.typed_opening ? { typed_opening: a.typed_opening, opening_posted: a.opening_posted } : {}),
});

let rowSeq = 0;
const blankRow = (category = 'CAPITAL', sub_type = '') => ({
  key: ++rowSeq, category, sub_type, account: null, party_kind: (PARTY[category] || [''])[0], party: null,
  bill_reference: '', bill_date: '', due_date: '', bill_amount: '', paid_amount: '', product: null, quantity: '',
  unit_cost: '', batch_serial: '', stock_mode: 'ADD', stock_branch: '', accumulated_depreciation: '', debit: '',
  credit: '', memo: '', open: false,
});

const fromServer = (l) => ({
  ...blankRow(l.category, l.sub_type),
  account: l.account ? { id: l.account, code: l.account_code, name: l.account_name } : null,
  party_kind: l.party_kind || (PARTY[l.category] || [''])[0],
  party: l.party ? { id: l.party, name: l.party_name, code: l.party_code } : null,
  bill_reference: l.bill_reference || '', bill_date: l.bill_date || '', due_date: l.due_date || '',
  bill_amount: l.bill_amount ?? '', paid_amount: l.paid_amount ?? '',
  product: l.product ? { id: l.product, name: l.product_name, sku: l.product_sku } : null,
  quantity: l.quantity ?? '', unit_cost: l.unit_cost ?? '', batch_serial: l.batch_serial || '',
  stock_mode: l.stock_mode || 'ADD', stock_branch: l.stock_branch || '',
  accumulated_depreciation: l.accumulated_depreciation ?? '',
  debit: num(l.debit) ? l.debit : '', credit: num(l.credit) ? l.credit : '', memo: l.memo || '',
  settled: l.settled_amount,
});

const fromImport = (l) => ({
  ...blankRow(l.category, l.sub_type || ''),
  ...Object.fromEntries(['bill_reference', 'bill_date', 'due_date', 'bill_amount', 'paid_amount', 'quantity', 'unit_cost',
    'batch_serial', 'accumulated_depreciation', 'debit', 'credit', 'memo'].map(k => [k, l[k] || ''])),
  stock_mode: (l.stock_mode || 'ADD').toUpperCase() === 'EXISTING' ? 'EXISTING' : 'ADD',
  account: l.account ? { id: l.account, code: (l.account_label || '').split(' - ')[0], name: (l.account_label || '').split(' - ').slice(1).join(' - ') } : null,
  party_kind: l.party_kind || (PARTY[l.category] || [''])[0],
  party: l.party ? { id: l.party, name: l.party_name || '', code: l.party_code || '' } : null,
  product: l.product ? { id: l.product, name: l.product_name || '' } : null,
});

const toPayload = (r) => ({
  category: r.category, sub_type: r.sub_type, account: r.account?.id || null, memo: r.memo,
  debit: r.debit, credit: r.credit,
  ...(PARTY[r.category] ? { party_kind: r.party_kind, party: r.party?.id || null, bill_reference: r.bill_reference,
    bill_date: r.bill_date || null, due_date: r.due_date || null, bill_amount: r.bill_amount, paid_amount: r.paid_amount } : {}),
  ...(r.category === 'INVENTORY' ? { product: r.product?.id || null, quantity: r.quantity, unit_cost: r.unit_cost,
    batch_serial: r.batch_serial, stock_mode: r.stock_mode, stock_branch: r.stock_branch || null } : {}),
  ...(r.category === 'FIXED_ASSET' ? { accumulated_depreciation: r.accumulated_depreciation } : {}),
});

// ---------------------------------------------------------------------------
// Async pickers (products / parties) — searched on the server as the user types
// ---------------------------------------------------------------------------
function AsyncPicker({ value, onChange, fetcher, label, disabled, getLabel, renderOption }) {
  const [options, setOptions] = useState([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let live = true;
    const t = setTimeout(async () => {
      setLoading(true);
      try { const rows = await fetcher(input); if (live) setOptions(rows); } catch { if (live) setOptions([]); }
      if (live) setLoading(false);
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [input, fetcher]);
  return (
    <Autocomplete size="small" value={value} options={options} disabled={disabled} loading={loading}
      filterOptions={(x) => x} isOptionEqualToValue={(o, v) => o.id === v.id} getOptionLabel={getLabel}
      onInputChange={(e, v, reason) => { if (reason === 'input') setInput(v); }}
      onChange={(e, v) => onChange(v)} renderOption={renderOption}
      renderInput={(p) => <TextField {...p} placeholder={label} sx={{ '& .MuiInputBase-input': { py: 0.5 } }} />} />
  );
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------
function Editor({ options, accounts, entryId, adjusts, onSaved, onClose, onAccountCreated }) {
  const [entry, setEntry] = useState(null);
  const [header, setHeader] = useState({ opening_date: todayYmd(), financial_year: options?.financial_year || '', reference: '', narration: '', branch: '' });
  const [rows, setRows] = useState(() => [blankRow('CAPITAL', 'Owner Capital'), blankRow('CASH', 'Cash in Hand')]);
  const [problems, setProblems] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState('');
  const [reverseOpen, setReverseOpen] = useState(false);
  const [reason, setReason] = useState('');
  const tokenRef = useRef(newIdempotencyKey());
  const fileRef = useRef(null);
  const storeProfile = useStoreProfile();
  const { user } = useAuth() || {};
  const canCreateAccount = canManageAccounts(user);
  const [newAccount, setNewAccount] = useState(null);   // {category, rowKey?}: the Create Account dialog

  const isDraft = !entry || entry.status === 'DRAFT';
  const kind = entry?.kind || (adjusts ? 'ADJUSTMENT' : 'OPENING');
  const cats = options?.categories || [];
  const catOf = (k) => cats.find(c => c.key === k) || { subtypes: [], account_types: [] };

  const load = useCallback(async (id) => {
    const data = await finGet(`${API}${id}/`);
    setEntry(data);
    setHeader({ opening_date: data.opening_date, financial_year: data.financial_year, reference: data.reference,
      narration: data.narration, branch: data.branch || '' });
    setRows(data.lines.length ? data.lines.map(fromServer) : [blankRow()]);
    setProblems(data.problems);
    setDirty(false);
  }, []);

  useEffect(() => {
    if (entryId) load(entryId).catch(e => notify(apiError(e, 'Could not open the entry.'), 'error'));
    else if (adjusts) {
      setHeader(h => ({ ...h, opening_date: adjusts.opening_date, narration: `Adjustment to ${adjusts.number}`, branch: adjusts.branch || '' }));
      setRows([blankRow('OTHER', 'Other'), blankRow('CAPITAL', 'Additional Capital')]);
    }
  }, [entryId, adjusts, load]);

  // Live validation by the server (same rules as Post), debounced.
  useEffect(() => {
    if (!isDraft) return undefined;
    const t = setTimeout(async () => {
      try {
        setProblems(await finPost(`${API}check/`, { ...header, kind, adjusts: entry?.adjusts || adjusts?.id, lines: rows.map(toPayload) }));
      } catch { /* the save reports it */ }
    }, 700);
    return () => clearTimeout(t);
  }, [rows, header, isDraft, kind, entry, adjusts]);

  const totals = useMemo(() => entryTotals(rows), [rows]);
  const diff = totals.diff;

  const setRow = (key, patch) => { setRows(rs => rs.map(r => (r.key === key ? { ...r, ...patch } : r))); setDirty(true); };
  const setAmount = (key, side, v) => setRow(key, side === 'debit' ? { debit: v, ...(v ? { credit: '' } : {}) } : { credit: v, ...(v ? { debit: '' } : {}) });
  const addRow = (cat = 'OTHER') => { const c = catOf(cat); setRows(rs => [...rs, blankRow(cat, c.subtypes?.[0]?.label || '')]); setDirty(true); };
  const removeRow = (key) => { setRows(rs => (rs.length > 1 ? rs.filter(r => r.key !== key) : [blankRow()])); setDirty(true); };
  const setHead = (patch) => { setHeader(h => ({ ...h, ...patch })); setDirty(true); };

  const balanceRow = () => {
    if (!diff) return;
    const amt = Math.abs(diff).toFixed(2);
    setRows(rs => [...rs, { ...blankRow(diff > 0 ? 'CAPITAL' : 'OTHER', diff > 0 ? 'Owner Capital' : 'Other'), ...(diff > 0 ? { credit: amt } : { debit: amt }) }]);
    setDirty(true);
  };

  const save = async () => {
    setBusy('save');
    try {
      const body = { ...header, branch: header.branch || null, kind, adjusts: entry?.adjusts || adjusts?.id, lines: rows.map(toPayload) };
      const data = entry
        ? (await axios.put(`${FIN_API}/${API}${entry.id}/`, body)).data
        : await finPost(API, { ...body, client_token: tokenRef.current });
      setEntry(data);
      setRows(data.lines.map(fromServer));
      setProblems(data.problems);
      setDirty(false);
      notify(`Draft ${data.number} saved.`, 'success');
      onSaved?.();
      return data;
    } catch (e) {
      notify(apiError(e, 'Could not save the draft.'), 'error');
      return null;
    } finally { setBusy(''); }
  };

  // Balanced entries post straight away. Unbalanced ones are allowed (Tally-style
  // opening) but only after the explicit Confirm & Post dialog; the server
  // refuses them with 409 until confirm_unbalanced is sent, and keeps the
  // amounts exactly as entered (no Capital / Suspense plug).
  const [unbalancedConfirm, setUnbalancedConfirm] = useState(null);
  const sendPost = async (current, confirmUnbalanced = false) => {
    setBusy('post');
    try {
      const data = await finPost(`${API}${current.id}/post/`, confirmUnbalanced ? { confirm_unbalanced: true } : {});
      setEntry(data); setRows(data.lines.map(fromServer)); setProblems(null); setDirty(false); setUnbalancedConfirm(null);
      notify(`${data.number} posted as ${data.journal_number}${data.balance_status === 'UNBALANCED' ? ' (UNBALANCED — confirmed)' : ''}.`, data.balance_status === 'UNBALANCED' ? 'warning' : 'success');
      onSaved?.();
    } catch (e) {
      const body = e?.response?.data;
      if (e?.response?.status === 409 && body?.code === 'unbalanced_confirmation_required') {
        setUnbalancedConfirm({ entry: current, dr: num(body.total_debit), cr: num(body.total_credit), diff: num(body.difference) });
      } else {
        notify(apiError(e, 'Could not post the entry.'), 'error');
        load(current.id).catch(() => {});
      }
    } finally { setBusy(''); }
  };
  const post = async () => {
    let current = entry;
    if (!current || dirty) current = await save();
    if (!current) return;
    const dr = num(current.total_debit ?? totals.dr), cr = num(current.total_credit ?? totals.cr);
    if (round2(dr - cr) !== 0) {
      setUnbalancedConfirm({ entry: current, dr, cr, diff: round2(Math.abs(dr - cr)) });
      return;
    }
    await sendPost(current);
  };

  const reverse = async () => {
    setBusy('reverse');
    try {
      const data = await finPost(`${API}${entry.id}/reverse/`, { reason });
      setEntry(data); setReverseOpen(false); setReason('');
      notify(`${data.number} reversed (${data.reversal_number}).`, 'success');
      onSaved?.();
    } catch (e) {
      notify(apiError(e, 'Could not reverse the entry.'), 'error');
    } finally { setBusy(''); }
  };

  const importFile = async (file) => {
    if (!file) return;
    const form = new FormData();
    form.append('file', file);
    setBusy('import');
    try {
      const data = (await axios.post(`${FIN_API}/${API}import/`, form)).data;
      const added = data.lines.map(fromImport);
      setRows(rs => [...rs.filter(r => r.account || r.party || r.product || num(r.debit) || num(r.credit)), ...added]);
      setDirty(true);
      notify(`${added.length} row(s) loaded${data.errors.length ? `, ${data.errors.length} skipped` : ''}.`, data.errors.length ? 'warning' : 'success');
      if (data.errors.length) window.alert(`Rows not loaded:\n${data.errors.slice(0, 30).join('\n')}`);
    } catch (e) {
      notify(apiError(e, 'Could not read the file.'), 'error');
    } finally { setBusy(''); if (fileRef.current) fileRef.current.value = ''; }
  };

  const fetchProducts = useCallback(async (q) => (await finGet(`${API}products/`, { search: q })).results, []);
  const partyFetcher = useMemo(() => {
    const cache = {};
    return (kindName) => (cache[kindName] = cache[kindName] || (async (q) => (await finGet(`${API}parties/`, { kind: kindName, search: q })).results));
  }, []);

  // Active posting accounts of the row's types: group headings (and user accounts that hold
  // sub-accounts) are left out — post to their sub-accounts. Same rule as the server's mini_coa.
  const accountOptions = (r) => {
    const c = catOf(r.category);
    const opts = postableAccounts(accounts, { types: c.account_types,
      subtype: r.category === 'CASH' ? 'CASH' : r.category === 'BANK' ? 'BANK' : null });
    // Bank ledgers come from the Bank Master (holder / A/c no. are mandatory there).
    return isDraft && canCreateAccount && r.category !== 'BANK' ? [CREATE_OPTION, ...opts] : opts;
  };
  const pickAccount = (r, v) => {
    if (v?.id === CREATE_ID) { setNewAccount({ category: r.category, rowKey: r.key }); return; }
    setRow(r.key, { account: v, ...((v && openingPrefill(v, r)) || {}) });
  };
  const accountCreated = (row) => {
    const acc = onAccountCreated ? onAccountCreated(row) : pickerAccount(row);
    const target = newAccount?.rowKey && rows.find(x => x.key === newAccount.rowKey);
    if (!target) return;
    if (row.postable) setRow(target.key, { account: acc, ...(openingPrefill(acc, target) || {}) });
    else notify(`${row.name} is a group account. Create a sub-account under it to use in this row.`, 'info');
  };
  const suggested = (r) => (catOf(r.category).subtypes.find(s => s.label === r.sub_type) || {}).suggested;
  const rowErrors = (i) => problems?.row_errors?.[String(i + 1)] || [];

  const print = () => printReport(() => printShell({
    title: kind === 'ADJUSTMENT' ? 'Opening Adjustment' : 'Opening Entry', company: companyFromProfile(storeProfile),
    logo: storeProfile.logo_data_url, landscape: false,
    meta: [['Entry No', entry?.number || 'Draft'], ['Financial Year', header.financial_year], ['Opening Date', header.opening_date],
      ['Reference', header.reference], ['Status', entry?.status || 'DRAFT'], ['Journal', entry?.journal_number],
      ['Prepared By', entry?.prepared_by], ['Approved By', entry?.approved_by]].filter(([, v]) => v),
    body: `<table><thead><tr><th>#</th><th>Category</th><th>Account / Party / Item</th><th class="r">Debit</th><th class="r">Credit</th></tr></thead><tbody>${
      rows.map((r, i) => { const a = rowAmounts(r); return `<tr><td>${i + 1}</td><td>${esc(catOf(r.category).label)}${r.sub_type ? ` · ${esc(r.sub_type)}` : ''}</td><td>${esc(
        r.party?.name || (r.product ? `${r.product.name} — ${r.quantity} × ${r.unit_cost}` : r.account ? `${r.account.code} ${r.account.name}` : (suggested(r)?.name || '')))}${r.bill_reference ? ` (${esc(r.bill_reference)})` : ''}${r.memo ? `<br><small>${esc(r.memo)}</small>` : ''}</td><td class="r">${a.debit ? money(a.debit) : ''}</td><td class="r">${a.credit ? money(a.credit) : ''}${a.dep ? `<br><small>Acc. dep ${money(a.dep)}</small>` : ''}</td></tr>`; }).join('')
    }<tr class="tot"><td colspan="3" class="r">Total</td><td class="r">${money(totals.dr)}</td><td class="r">${money(totals.cr)}</td></tr></tbody></table>
    <p>${esc(header.narration || '')}</p><br><br><table><tr><td>Prepared by</td><td>Checked by</td><td>Approved by</td></tr></table>`,
  }), (e) => notify(apiError(e, 'Could not print.'), 'error'));

  const canPost = isDraft && problems?.can_post && !busy;
  const cell = { '& .MuiInputBase-input': { py: 0.5, fontSize: 13 } };
  const amountInput = (r, side, readOnly) => (
    <TextField size="small" type="number" fullWidth disabled={!isDraft || readOnly} value={readOnly ? (rowAmounts(r)[side] || '') : r[side]}
      inputProps={{ min: 0, step: '0.01', style: { textAlign: 'right' } }} placeholder="0.00"
      onChange={(e) => setAmount(r.key, side, e.target.value)} sx={cell} />
  );

  const newCat = newAccount ? catOf(newAccount.category) : null;
  return (
    <Box>
      {newAccount && (
        <MiniAccountDialog open onClose={() => setNewAccount(null)} onSaved={accountCreated}
          allowedTypes={(newCat.account_types || []).filter(t => t !== 'Income')}
          defaults={{ account_type: (newCat.account_types || ['Asset'])[0], ...(NEW_ACCOUNT_DEFAULTS[newAccount.category] || {}) }} />
      )}
      <Paper variant="outlined" sx={{ p: 1.5, mb: 2, borderRadius: 3, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 1, position: 'sticky', top: 0, zIndex: 5, bgcolor: '#fff' }}>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
          <Chip label={kind === 'ADJUSTMENT' ? 'Opening Adjustment' : 'Opening Entry'} sx={{ bgcolor: COLOR, color: '#fff', fontWeight: 800 }} />
          <Typography fontWeight={800}>{entry?.number || 'New (unsaved)'}</Typography>
          <Chip size="small" label={entry?.status || 'DRAFT'} color={STATUS_COLOR[entry?.status || 'DRAFT']} />
          {entry?.journal_number && <Chip size="small" variant="outlined" label={`Journal ${entry.journal_number}`} />}
          {(entry?.adjusts_number || adjusts?.number) && <Chip size="small" variant="outlined" label={`Adjusts ${entry?.adjusts_number || adjusts.number}`} />}
          {dirty && isDraft && <Chip size="small" color="warning" label="Unsaved changes" />}
        </Stack>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          {isDraft && <>
            <input ref={fileRef} type="file" accept=".csv,.xlsx" hidden onChange={(e) => importFile(e.target.files?.[0])} />
            <Button size="small" variant="outlined" startIcon={<UploadIcon />} disabled={!!busy} onClick={() => fileRef.current?.click()}>Import</Button>
            <Button size="small" variant="outlined" startIcon={<DownloadIcon />} onClick={() => downloadCsv('opening-entry-template.csv', TEMPLATE_HEADER, [
              ['Capital', 'Owner Capital', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '300000', ''],
              ['Stock', 'Frames', '', '', '', '', '', '', '', '', 'SKU-OR-BARCODE', '10', '1500', 'LOT-1', 'ADD', '', '', '', ''],
              ['Customer', '', '', 'customer', 'P-1001', 'OLD-INV-1', '2026-03-01', '2026-04-15', '10000', '0', '', '', '', '', '', '', '', '', ''],
              ['Supplier', '', '', 'supplier', 'SUP-001', 'BILL-55', '2026-03-10', '', '8000', '0', '', '', '', '', '', '', '', '', ''],
              ['Fixed Asset', 'Furniture', '', '', '', '', '', '', '', '', '', '', '', '', '', '5000', '50000', '', ''],
              ['Cash', 'Cash in Hand', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '20000', '', ''],
            ])}>Template</Button>
            {canCreateAccount && <Tooltip title="Mini Chart of Accounts: add an account (e.g. Furniture → Office Furniture) and use it in this entry">
              <Button size="small" variant="outlined" startIcon={<AddIcon />} onClick={() => setNewAccount({ category: 'OTHER' })}>Create New Account</Button>
            </Tooltip>}
            <Button size="small" variant="outlined" startIcon={busy === 'save' ? <CircularProgress size={14} /> : <SaveIcon />} disabled={!!busy} onClick={save}>Save Draft</Button>
            <Tooltip title={canPost ? 'Post the entry' : 'Balance the entry and clear every problem to post'}>
              <span><Button size="small" variant="contained" startIcon={busy === 'post' ? <CircularProgress size={14} color="inherit" /> : <CheckIcon />}
                disabled={!canPost} onClick={post} sx={{ bgcolor: COLOR, '&:hover': { bgcolor: COLOR } }}>Post</Button></span>
            </Tooltip>
          </>}
          {entry?.status === 'POSTED' && <Button size="small" color="error" variant="outlined" startIcon={<UndoIcon />} onClick={() => setReverseOpen(true)}>Reverse</Button>}
          {entry && <Button size="small" variant="outlined" startIcon={<DownloadIcon />} onClick={async () => {
            const res = await axios.get(`${FIN_API}/${API}${entry.id}/`, { params: { export: 'xlsx' }, responseType: 'blob' });
            const url = URL.createObjectURL(res.data); Object.assign(document.createElement('a'), { href: url, download: `${entry.number}.xlsx` }).click(); URL.revokeObjectURL(url);
          }}>Excel</Button>}
          <Button size="small" variant="outlined" startIcon={<PrintIcon />} onClick={print}>Print</Button>
          <Button size="small" onClick={onClose}>Close</Button>
        </Stack>
      </Paper>

      <Card variant="outlined" sx={{ p: 2, mb: 2, borderRadius: 3 }}>
        <Grid container spacing={2}>
          <Grid item xs={6} md={2}><TextField fullWidth size="small" label="Opening Entry No" value={entry?.number || 'Assigned on save'} InputProps={{ readOnly: true }} /></Grid>
          <Grid item xs={6} md={2}><TextField fullWidth size="small" label="Financial Year" value={header.financial_year} disabled={!isDraft} onChange={(e) => setHead({ financial_year: e.target.value })} /></Grid>
          <Grid item xs={6} md={2}><TextField fullWidth size="small" type="date" label="Opening Date *" InputLabelProps={{ shrink: true }} value={header.opening_date} disabled={!isDraft} onChange={(e) => setHead({ opening_date: e.target.value })} /></Grid>
          <Grid item xs={6} md={2}><TextField fullWidth size="small" label="Reference" value={header.reference} disabled={!isDraft} inputProps={{ maxLength: 80 }} onChange={(e) => setHead({ reference: e.target.value })} /></Grid>
          {(options?.branches || []).length > 1 && (
            <Grid item xs={6} md={2}><TextField select fullWidth size="small" label="Branch" value={header.branch} disabled={!isDraft || kind === 'ADJUSTMENT'} onChange={(e) => setHead({ branch: e.target.value })}>
              <MenuItem value="">Default branch</MenuItem>
              {options.branches.map(b => <MenuItem key={b.id} value={b.id}>{b.name}</MenuItem>)}
            </TextField></Grid>
          )}
          <Grid item xs={12} md={2}><TextField fullWidth size="small" label="Prepared / Approved" value={[entry?.prepared_by, entry?.approved_by].filter(Boolean).join(' / ') || '—'} InputProps={{ readOnly: true }} /></Grid>
          <Grid item xs={12}><TextField fullWidth size="small" label="Narration / Description" value={header.narration} disabled={!isDraft} onChange={(e) => setHead({ narration: e.target.value })} /></Grid>
        </Grid>
      </Card>

      <Card variant="outlined" sx={{ borderRadius: 3, mb: 2 }}>
        <Box sx={{ p: 1.5, display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1, bgcolor: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
          <Typography fontWeight={800}>Opening balances</Typography>
          {isDraft && <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
            {cats.map(c => <Button key={c.key} size="small" variant="outlined" startIcon={<AddIcon />} onClick={() => addRow(c.key)}>{c.label}</Button>)}
            <Button size="small" variant="contained" disabled={!diff} onClick={balanceRow}>Balance {diff ? formatMoney(Math.abs(diff)) : ''}</Button>
          </Stack>}
        </Box>
        <TableContainer>
          <Table size="small" sx={{ minWidth: 1100 }}>
            <TableHead><TableRow>
              <TableCell sx={{ ...head, width: 30 }}>#</TableCell>
              <TableCell sx={{ ...head, width: 170 }}>Category</TableCell>
              <TableCell sx={{ ...head, width: 190 }}>Type</TableCell>
              <TableCell sx={head}>Account / Party / Item</TableCell>
              <TableCell sx={{ ...head, width: 140 }} align="right">Debit</TableCell>
              <TableCell sx={{ ...head, width: 140 }} align="right">Credit</TableCell>
              <TableCell sx={{ ...head, width: 80 }} />
            </TableRow></TableHead>
            <TableBody>
              {rows.map((r, i) => {
                const c = catOf(r.category);
                const errs = rowErrors(i);
                const computed = r.category === 'INVENTORY' || (PARTY[r.category] && r.bill_amount !== '' && r.bill_amount != null);
                const sug = suggested(r);
                return (
                  <React.Fragment key={r.key}>
                    <TableRow sx={errs.length ? { bgcolor: '#fef2f2' } : undefined}>
                      <TableCell>{i + 1}</TableCell>
                      <TableCell>
                        <TextField select size="small" fullWidth value={r.category} disabled={!isDraft} sx={cell}
                          onChange={(e) => { const nc = catOf(e.target.value); setRow(r.key, { ...blankRow(e.target.value, nc.subtypes?.[0]?.label || ''), key: r.key }); }}>
                          {cats.map(x => <MenuItem key={x.key} value={x.key}>{x.label}</MenuItem>)}
                        </TextField>
                      </TableCell>
                      <TableCell>
                        <TextField select size="small" fullWidth value={c.subtypes.some(s => s.label === r.sub_type) ? r.sub_type : ''} disabled={!isDraft} sx={cell}
                          onChange={(e) => setRow(r.key, { sub_type: e.target.value, account: null })}>
                          {c.subtypes.map(s => <MenuItem key={s.label} value={s.label}>{s.label}</MenuItem>)}
                        </TextField>
                      </TableCell>
                      <TableCell>
                        {PARTY[r.category] ? (
                          <Stack direction="row" spacing={1}>
                            {PARTY[r.category].length > 1 && (
                              <TextField select size="small" value={r.party_kind} disabled={!isDraft} sx={{ ...cell, width: 120 }}
                                onChange={(e) => setRow(r.key, { party_kind: e.target.value, party: null })}>
                                {PARTY[r.category].map(k => <MenuItem key={k} value={k}>{k === 'customer' ? 'Customer' : 'Dealer'}</MenuItem>)}
                              </TextField>
                            )}
                            <Box sx={{ flex: 1 }}>
                              <AsyncPicker value={r.party} disabled={!isDraft} fetcher={partyFetcher(r.party_kind)}
                                label={`Search ${r.party_kind} (name, code, mobile)…`}
                                getLabel={(p) => `${p.name || ''}${p.code ? ` (${p.code})` : ''}`}
                                onChange={(v) => setRow(r.key, { party: v })} />
                            </Box>
                          </Stack>
                        ) : r.category === 'INVENTORY' ? (
                          <Stack direction="row" spacing={1}>
                            <Box sx={{ flex: 1 }}>
                              <AsyncPicker value={r.product} disabled={!isDraft} fetcher={fetchProducts} label="Search product / SKU / barcode…"
                                getLabel={(p) => `${p.name || ''}${p.sku ? ` · ${p.sku}` : ''}`}
                                renderOption={(props, p) => <li {...props} key={p.id}><Box><b>{p.name}</b><Typography variant="caption" display="block" color="text.secondary">
                                  {[p.sku, p.barcode, p.category, `stock ${p.stock}`, `cost ${formatMoney(p.cost_price)}`].filter(Boolean).join(' · ')}{p.stock_source === 'OPENING_STOCK' ? ' · already loaded by Opening Stock' : ''}</Typography></Box></li>}
                                onChange={(v) => setRow(r.key, { product: v, unit_cost: r.unit_cost || (v && num(v.cost_price) ? v.cost_price : '') })} />
                            </Box>
                            <TextField size="small" type="number" label="Qty" value={r.quantity} disabled={!isDraft} sx={{ ...cell, width: 80 }} onChange={(e) => setRow(r.key, { quantity: e.target.value })} />
                            <TextField size="small" type="number" label="Unit cost" value={r.unit_cost} disabled={!isDraft} sx={{ ...cell, width: 110 }} onChange={(e) => setRow(r.key, { unit_cost: e.target.value })} />
                          </Stack>
                        ) : (
                          <Autocomplete size="small" options={accountOptions(r)} value={r.account} disabled={!isDraft}
                            filterOptions={filterAccounts}
                            isOptionEqualToValue={(o, v) => o.id === v.id}
                            getOptionLabel={(a) => (a.id === CREATE_ID ? a.name : `${a.code} - ${a.name}`)}
                            renderOption={(props, a) => (a.id === CREATE_ID
                              ? <li {...props} key={CREATE_ID} style={{ color: COLOR, fontWeight: 700, borderBottom: '1px solid #e2e8f0' }}>+ Create New Account</li>
                              : <li {...props} key={a.id}>{a.code} - {a.name}</li>)}
                            onChange={(e, v) => pickAccount(r, v)}
                            renderInput={(p) => <TextField {...p} sx={cell}
                              placeholder={sug ? `Default: ${sug.code} ${sug.name}${sug.will_create ? ' (created on save)' : ''}` : 'Select account…'} />} />
                        )}
                        {errs.map(e => <Typography key={e} variant="caption" color="error" display="block">{e}</Typography>)}
                        {(problems?.row_messages?.[String(i + 1)] || []).map(e => <Typography key={e} variant="caption" color="warning.main" display="block">{e}</Typography>)}
                        {r.settled && num(r.settled) > 0 && <Typography variant="caption" color="success.main" display="block">Settled so far: {formatMoney(r.settled)}</Typography>}
                      </TableCell>
                      <TableCell>{amountInput(r, 'debit', computed || r.category === 'PAYABLE')}</TableCell>
                      <TableCell>
                        {amountInput(r, 'credit', computed || r.category === 'RECEIVABLE')}
                        {r.category === 'FIXED_ASSET' && num(r.accumulated_depreciation) > 0 && <Typography variant="caption" color="text.secondary">+ acc. dep {formatMoney(r.accumulated_depreciation)}</Typography>}
                      </TableCell>
                      <TableCell sx={{ whiteSpace: 'nowrap' }}>
                        <Tooltip title="More details"><IconButton size="small" onClick={() => setRows(rs => rs.map(x => (x.key === r.key ? { ...x, open: !x.open } : x)))}>{r.open ? <ExpandLess fontSize="small" /> : <ExpandMore fontSize="small" />}</IconButton></Tooltip>
                        {isDraft && <Tooltip title="Remove row"><IconButton size="small" color="error" onClick={() => removeRow(r.key)}><DeleteIcon fontSize="small" /></IconButton></Tooltip>}
                      </TableCell>
                    </TableRow>
                    <TableRow>
                      <TableCell colSpan={7} sx={{ py: 0, borderBottom: r.open ? undefined : 'none' }}>
                        <Collapse in={r.open} unmountOnExit>
                          <Grid container spacing={1.5} sx={{ py: 1.5 }}>
                            {PARTY[r.category] && <>
                              <Grid item xs={6} md={2}><TextField fullWidth size="small" label={r.category === 'RECEIVABLE' ? 'Outstanding invoice ref' : 'Outstanding purchase ref'} value={r.bill_reference} disabled={!isDraft} onChange={(e) => setRow(r.key, { bill_reference: e.target.value })} /></Grid>
                              <Grid item xs={6} md={2}><TextField fullWidth size="small" type="date" label="Invoice date" InputLabelProps={{ shrink: true }} value={r.bill_date} disabled={!isDraft} onChange={(e) => setRow(r.key, { bill_date: e.target.value })} /></Grid>
                              <Grid item xs={6} md={2}><TextField fullWidth size="small" type="date" label="Due date" InputLabelProps={{ shrink: true }} value={r.due_date} disabled={!isDraft} onChange={(e) => setRow(r.key, { due_date: e.target.value })} /></Grid>
                              <Grid item xs={6} md={2}><TextField fullWidth size="small" type="number" label="Invoice amount" value={r.bill_amount} disabled={!isDraft} onChange={(e) => setRow(r.key, { bill_amount: e.target.value })} /></Grid>
                              <Grid item xs={6} md={2}><TextField fullWidth size="small" type="number" label="Paid amount" value={r.paid_amount} disabled={!isDraft} onChange={(e) => setRow(r.key, { paid_amount: e.target.value })} /></Grid>
                              <Grid item xs={6} md={2}><TextField fullWidth size="small" label="Balance due" value={formatMoney(rowAmounts(r)[r.category === 'RECEIVABLE' ? 'debit' : 'credit'])} InputProps={{ readOnly: true }} /></Grid>
                            </>}
                            {r.category === 'INVENTORY' && <>
                              <Grid item xs={6} md={3}><TextField fullWidth select size="small" label="Stock" value={r.stock_mode} disabled={!isDraft} onChange={(e) => setRow(r.key, { stock_mode: e.target.value })}>
                                <MenuItem value="ADD">Add quantity to stock</MenuItem>
                                <MenuItem value="EXISTING">Value stock already on hand (no quantity added)</MenuItem>
                              </TextField></Grid>
                              <Grid item xs={6} md={2}><TextField fullWidth size="small" label="Batch / Serial" value={r.batch_serial} disabled={!isDraft} onChange={(e) => setRow(r.key, { batch_serial: e.target.value })} /></Grid>
                              {(options?.branches || []).length > 1 && <Grid item xs={6} md={2}><TextField fullWidth select size="small" label="Warehouse branch" value={r.stock_branch} disabled={!isDraft} onChange={(e) => setRow(r.key, { stock_branch: e.target.value })}>
                                <MenuItem value="">Entry branch</MenuItem>{options.branches.map(b => <MenuItem key={b.id} value={b.id}>{b.name}</MenuItem>)}</TextField></Grid>}
                              <Grid item xs={6} md={2}><TextField fullWidth size="small" label="Total cost" value={formatMoney(rowAmounts(r).debit || rowAmounts(r).credit)} InputProps={{ readOnly: true }} /></Grid>
                            </>}
                            {r.category === 'FIXED_ASSET' && <Grid item xs={6} md={3}><TextField fullWidth size="small" type="number" label="Accumulated depreciation" value={r.accumulated_depreciation} disabled={!isDraft} onChange={(e) => setRow(r.key, { accumulated_depreciation: e.target.value })} helperText="Credited to Accumulated Depreciation" /></Grid>}
                            <Grid item xs={12} md={PARTY[r.category] ? 12 : 5}><TextField fullWidth size="small" label="Narration / memo" value={r.memo} disabled={!isDraft} onChange={(e) => setRow(r.key, { memo: e.target.value })} /></Grid>
                          </Grid>
                        </Collapse>
                      </TableCell>
                    </TableRow>
                  </React.Fragment>
                );
              })}
            </TableBody>
            <TableFooter><TableRow sx={{ '& td': { fontWeight: 850, fontSize: 14, color: '#0f172a', borderTop: '2px solid #cbd5e1' } }}>
              <TableCell colSpan={4} align="right">Total Debit / Total Credit</TableCell>
              <TableCell align="right">{formatMoney(totals.dr)}</TableCell>
              <TableCell align="right">{formatMoney(totals.cr)}</TableCell>
              <TableCell>{diff ? <Chip size="small" color="error" label={`Unbalanced · Diff ${formatMoney(Math.abs(diff))}`} /> : totals.dr > 0 ? <Chip size="small" color="success" label="Balanced" /> : null}</TableCell>
            </TableRow></TableFooter>
          </Table>
        </TableContainer>
      </Card>

      {isDraft && problems && (problems.errors?.length > 0 || Object.keys(problems.row_errors || {}).length > 0) && (
        <Alert severity="warning" sx={{ mb: 1 }}>
          <b>Cannot post yet.</b> {[...(problems.errors || []), ...Object.entries(problems.row_errors || {}).map(([k, v]) => `Row ${k}: ${v.join(' ')}`)].slice(0, 6).join(' • ')}
        </Alert>
      )}
      {(totals.dr > 0 || totals.cr > 0) && (
        diff ? (
          <Alert severity="error" variant="filled" sx={{ mb: 1 }}>
            <b>Status: Unbalanced.</b> Debit and Credit amounts are not equal. Difference: {formatMoney(Math.abs(diff))}.
            {isDraft ? ' You can still post this entry after confirmation.' : ''}
            <Box component="span" sx={{ display: 'block', mt: 0.5 }}>
              Total Debit {formatMoney(totals.dr)} · Total Credit {formatMoney(totals.cr)} · Difference {formatMoney(Math.abs(diff))}
            </Box>
          </Alert>
        ) : <Alert severity="success" sx={{ mb: 1 }}><b>Status: Balanced.</b> Total Debit {formatMoney(totals.dr)} = Total Credit {formatMoney(totals.cr)}.</Alert>
      )}
      {entry?.unbalanced_confirmation && (
        <Alert severity="warning" sx={{ mb: 1 }}>
          Posted UNBALANCED after confirmation by <b>{entry.unbalanced_confirmation.confirmed_by || 'unknown user'}</b>
          {entry.unbalanced_confirmation.confirmed_at ? ` on ${String(entry.unbalanced_confirmation.confirmed_at).slice(0, 16).replace('T', ' ')}` : ''} —
          Dr {formatMoney(entry.unbalanced_confirmation.total_debit)}, Cr {formatMoney(entry.unbalanced_confirmation.total_credit)}, difference {formatMoney(entry.unbalanced_confirmation.difference)}.
          The difference is not booked to any account; the Trial Balance and Balance Sheet show it as an opening difference.
        </Alert>
      )}
      {(problems?.warnings || []).map(w => <Alert key={w} severity="info" sx={{ mb: 1 }}>{w}</Alert>)}
      {entry?.status === 'REVERSED' && <Alert severity="error" sx={{ mb: 1 }}>Reversed {entry.reversed_at?.slice(0, 10)} by {entry.reversed_by} ({entry.reversal_number}): {entry.reverse_reason}</Alert>}

      {entry?.journal_lines?.length > 0 && (
        <Card variant="outlined" sx={{ borderRadius: 3, mb: 2 }}>
          <Typography fontWeight={800} sx={{ p: 1.5 }}>Journal {entry.journal_number} (as booked)</Typography>
          <Table size="small"><TableHead><TableRow>
            <TableCell sx={head}>Account</TableCell><TableCell sx={head}>Type</TableCell><TableCell sx={head}>Memo</TableCell>
            <TableCell sx={head} align="right">Debit</TableCell><TableCell sx={head} align="right">Credit</TableCell></TableRow></TableHead>
            <TableBody>{entry.journal_lines.map((l, i) => <TableRow key={i}>
              <TableCell>{l.account_code} {l.account_name}</TableCell><TableCell>{l.account_type}</TableCell><TableCell>{l.memo}</TableCell>
              <TableCell align="right">{num(l.debit) ? money(l.debit) : ''}</TableCell><TableCell align="right">{num(l.credit) ? money(l.credit) : ''}</TableCell></TableRow>)}</TableBody></Table>
        </Card>
      )}
      {entry?.adjustments?.length > 0 && (
        <Alert severity="info">Adjustments: {entry.adjustments.map(a => `${a.number} (${a.status})`).join(', ')}</Alert>
      )}

      <Dialog open={!!unbalancedConfirm} onClose={() => busy !== 'post' && setUnbalancedConfirm(null)} maxWidth="sm" fullWidth>
        <DialogTitle sx={{ color: 'error.main', fontWeight: 800 }}>WARNING: This Opening Entry is not balanced.</DialogTitle>
        <DialogContent>
          {unbalancedConfirm && (
            <Table size="small" sx={{ mb: 2 }}><TableBody>
              <TableRow><TableCell>Total Debit</TableCell><TableCell align="right"><b>{formatMoney(unbalancedConfirm.dr)}</b></TableCell></TableRow>
              <TableRow><TableCell>Total Credit</TableCell><TableCell align="right"><b>{formatMoney(unbalancedConfirm.cr)}</b></TableCell></TableRow>
              <TableRow><TableCell sx={{ color: 'error.main' }}>Difference</TableCell><TableCell align="right" sx={{ color: 'error.main' }}><b>{formatMoney(unbalancedConfirm.diff)}</b></TableCell></TableRow>
            </TableBody></Table>
          )}
          <Typography variant="body2" sx={{ mb: 1 }}>
            The amounts are posted exactly as entered. The difference is <b>not</b> added to Owner&apos;s Capital or a Suspense account;
            the entry is marked Unbalanced, your confirmation is recorded in the audit history, and the Trial Balance / Balance Sheet will show the opening difference.
          </Typography>
          <Typography fontWeight={800}>Do you want to post this unbalanced entry?</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setUnbalancedConfirm(null)} disabled={busy === 'post'}>Cancel</Button>
          <Button color="error" variant="contained" disabled={busy === 'post'} onClick={() => sendPost(unbalancedConfirm.entry, true)}>
            {busy === 'post' ? 'Posting…' : 'Confirm & Post'}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={reverseOpen} onClose={() => setReverseOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle>Reverse {entry?.number}?</DialogTitle>
        <DialogContent>
          <Typography variant="body2" sx={{ mb: 2 }}>
            The opening journal is reversed, the opening stock is taken back out of inventory and the party opening balances are closed.
            Refused while receipts / payments have settled its opening bills or an adjustment still stands. The entry and its history are kept.
          </Typography>
          <TextField autoFocus fullWidth label="Reason *" value={reason} onChange={(e) => setReason(e.target.value)} />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setReverseOpen(false)}>Cancel</Button>
          <Button color="error" variant="contained" disabled={!reason.trim() || busy === 'reverse'} onClick={reverse}>Reverse</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// History, summary, opening trial balance
// ---------------------------------------------------------------------------
function History({ rows, onOpen, onAdjust, onReload, filters, setFilters }) {
  const exportXlsx = async () => {
    const res = await axios.get(`${FIN_API}/${API}`, { params: { export: 'xlsx', status: filters.status || undefined }, responseType: 'blob' });
    const url = URL.createObjectURL(res.data); Object.assign(document.createElement('a'), { href: url, download: 'opening-entries.xlsx' }).click(); URL.revokeObjectURL(url);
  };
  const [historyOf, setHistoryOf] = useState(null);
  const [audit, setAudit] = useState([]);
  const showHistory = async (e) => {
    setHistoryOf(e);
    try { setAudit((await finGet(`${API}${e.id}/history/`)).results); } catch (err) { notify(apiError(err), 'error'); }
  };
  return (
    <Card variant="outlined" sx={{ borderRadius: 3 }}>
      <Stack direction="row" spacing={1} sx={{ p: 1.5 }} flexWrap="wrap" useFlexGap>
        <TextField size="small" label="Search" value={filters.search} onChange={(e) => setFilters(f => ({ ...f, search: e.target.value }))} />
        <TextField select size="small" label="Status" value={filters.status} sx={{ width: 140 }} onChange={(e) => setFilters(f => ({ ...f, status: e.target.value }))}>
          <MenuItem value="">All</MenuItem><MenuItem value="DRAFT">Draft</MenuItem><MenuItem value="POSTED">Posted</MenuItem><MenuItem value="REVERSED">Reversed</MenuItem>
        </TextField>
        <Button size="small" onClick={onReload}>Refresh</Button>
        <Button size="small" startIcon={<DownloadIcon />} onClick={exportXlsx}>Export Excel</Button>
      </Stack>
      <TableContainer><Table size="small"><TableHead><TableRow>
        {['Entry No', 'Type', 'FY', 'Opening Date', 'Reference', 'Status', 'Total Debit', 'Total Credit', 'Difference', 'Balance', 'Prepared / Approved', 'Journal', ''].map(h => <TableCell key={h} sx={head}>{h}</TableCell>)}
      </TableRow></TableHead><TableBody>
        {rows.length === 0 && <TableRow><TableCell colSpan={13} align="center" sx={{ py: 4, color: 'text.secondary' }}>No opening entries yet.</TableCell></TableRow>}
        {rows.map(e => <TableRow key={e.id} hover>
          <TableCell sx={{ fontWeight: 700 }}>{e.number}</TableCell>
          <TableCell>{e.kind_label}{e.adjusts_number ? ` → ${e.adjusts_number}` : ''}</TableCell>
          <TableCell>{e.financial_year}</TableCell><TableCell>{e.opening_date}</TableCell><TableCell>{e.reference}</TableCell>
          <TableCell><Chip size="small" label={e.status} color={STATUS_COLOR[e.status]} /></TableCell>
          <TableCell align="right">{money(e.total_debit)}</TableCell><TableCell align="right">{money(e.total_credit)}</TableCell>
          <TableCell align="right" sx={{ color: num(e.difference) ? 'error.main' : undefined }}>{money(e.difference)}</TableCell>
          <TableCell>{e.balance_status === 'UNBALANCED'
            ? <Tooltip title={e.unbalanced_confirmation ? `Posted unbalanced, confirmed by ${e.unbalanced_confirmation.confirmed_by || '—'}` : 'Debit and Credit are not equal'}><Chip size="small" color="error" label="Unbalanced" /></Tooltip>
            : <Chip size="small" color="success" variant="outlined" label="Balanced" />}</TableCell>
          <TableCell>{[e.prepared_by, e.approved_by].filter(Boolean).join(' / ')}</TableCell>
          <TableCell>{e.journal_number}{e.reversal_number ? ` (rev ${e.reversal_number})` : ''}</TableCell>
          <TableCell sx={{ whiteSpace: 'nowrap' }}>
            <Tooltip title={e.status === 'DRAFT' ? 'Edit draft' : 'View'}><IconButton size="small" onClick={() => onOpen(e.id)}>{e.status === 'DRAFT' ? <EditIcon fontSize="small" /> : <ViewIcon fontSize="small" />}</IconButton></Tooltip>
            {e.status === 'POSTED' && e.kind === 'OPENING' && <Tooltip title="New Opening Adjustment"><IconButton size="small" onClick={() => onAdjust(e)}><AdjustIcon fontSize="small" /></IconButton></Tooltip>}
            <Button size="small" onClick={() => showHistory(e)}>History</Button>
          </TableCell>
        </TableRow>)}
      </TableBody></Table></TableContainer>
      <Dialog open={!!historyOf} onClose={() => setHistoryOf(null)} maxWidth="md" fullWidth>
        <DialogTitle>History — {historyOf?.number}</DialogTitle>
        <DialogContent>
          {audit.map((a, i) => <Box key={i} sx={{ mb: 1.5, borderLeft: `3px solid ${COLOR}`, pl: 1.5 }}>
            <Typography fontWeight={700}>{a.action.replace('OPENING_ENTRY_', '').replace('_', ' ')}</Typography>
            <Typography variant="body2">{a.summary}</Typography>
            <Typography variant="caption" color="text.secondary">{a.actor} · {new Date(a.at).toLocaleString()}</Typography>
          </Box>)}
        </DialogContent>
        <DialogActions><Button onClick={() => setHistoryOf(null)}>Close</Button></DialogActions>
      </Dialog>
    </Card>
  );
}

// Posted-unbalanced Opening Entries: the difference stays unbooked, so every
// opening report states it instead of presenting the books as balanced.
function UnbalancedOpenings({ info }) {
  if (!info?.warning && !(info?.entries || []).length) return null;
  return (
    <Alert severity="error" sx={{ mb: 2 }}>
      {info.warning && <Typography variant="body2" fontWeight={700}>{info.warning}</Typography>}
      {(info.entries || []).map(u => (
        <Typography key={u.journal_id || u.entry_number} variant="body2">
          {u.entry_number} ({u.journal_number}, {u.date}): Dr {formatMoney(u.total_debit)} / Cr {formatMoney(u.total_credit)} — difference {formatMoney(u.difference)}
          {u.confirmed_by ? `, confirmed by ${u.confirmed_by}` : ''}
        </Typography>
      ))}
    </Alert>
  );
}

function Summary() {
  const [data, setData] = useState(null);
  useEffect(() => { finGet(`${API}summary/`).then(setData).catch(e => notify(apiError(e), 'error')); }, []);
  if (!data) return <CircularProgress />;
  const inv = data.inventory;
  const card = (label, value, color) => <Grid item xs={6} md={3}><Paper variant="outlined" sx={{ p: 1.5, borderRadius: 2 }}>
    <Typography variant="caption" color="text.secondary" fontWeight={700}>{label}</Typography>
    <Typography variant="h6" fontWeight={800} color={color}>{value}</Typography></Paper></Grid>;
  return (
    <Box>
      <Grid container spacing={1.5} sx={{ mb: 2 }}>
        {card('Posted entries', `${data.entries}${data.drafts ? ` (+${data.drafts} draft)` : ''}`)}
        {card('Opening date', data.opening_date || '—')}
        {card("Owner's capital", formatMoney(data.capital))}
        {card('Total Dr = Cr', data.balanced ? `${formatMoney(data.total_debit)} ✓` : `Off by ${formatMoney(num(data.total_debit) - num(data.total_credit))}`, data.balanced ? 'success.main' : 'error.main')}
      </Grid>
      <UnbalancedOpenings info={data.unbalanced} />
      <Card variant="outlined" sx={{ borderRadius: 3, mb: 2 }}>
        <Table size="small"><TableHead><TableRow>{['Category', 'Rows', 'Debit', 'Credit', 'Net (Dr+ / Cr−)', 'Break-up'].map(h => <TableCell key={h} sx={head}>{h}</TableCell>)}</TableRow></TableHead>
          <TableBody>{data.categories.map(c => <TableRow key={c.category}>
            <TableCell sx={{ fontWeight: 700 }}>{c.label}</TableCell><TableCell>{c.rows}</TableCell>
            <TableCell align="right">{money(c.debit)}</TableCell><TableCell align="right">{money(c.credit)}</TableCell><TableCell align="right">{money(c.net)}</TableCell>
            <TableCell>{c.sub_types.map(s => `${s.label}: ${formatMoney(s.net)}`).join(' · ')}</TableCell></TableRow>)}</TableBody></Table>
      </Card>
      <Grid container spacing={2}>
        <Grid item xs={12} md={6}><Card variant="outlined" sx={{ p: 2, borderRadius: 3 }}>
          <Typography fontWeight={800} sx={{ mb: 1 }}>Opening inventory reconciliation</Typography>
          <Typography variant="body2">Value booked: <b>{formatMoney(inv.opening_value_booked)}</b> · Qty × unit cost: <b>{formatMoney(inv.opening_qty_value)}</b> {inv.reconciled ? <Chip size="small" color="success" label="Reconciled" /> : <Chip size="small" color="error" label="Mismatch" />}</Typography>
          <Typography variant="body2">{inv.products} products · {inv.units} units</Typography>
          <Typography variant="body2" sx={{ mt: 1 }}>Inventory ledger today: <b>{inv.inventory_ledger_now != null ? formatMoney(inv.inventory_ledger_now) : '—'}</b> · Stock valuation today (on hand × cost): <b>{formatMoney(inv.stock_valuation_now)}</b></Typography>
          <Typography variant="caption" color="text.secondary">Today's figures include every purchase and sale since the opening; they differ when products' cost prices change or stock moved outside the books.</Typography>
        </Card></Grid>
        <Grid item xs={12} md={6}><Card variant="outlined" sx={{ p: 2, borderRadius: 3 }}>
          <Typography fontWeight={800} sx={{ mb: 1 }}>Opening party balances</Typography>
          {[['Customer / dealer receivables', data.parties.receivable], ['Supplier payables', data.parties.payable]].map(([l, p]) => (
            <Typography key={l} variant="body2" sx={{ mb: 0.5 }}>{l}: opened <b>{formatMoney(p.opened)}</b> ({p.parties} parties) · settled {formatMoney(p.settled)} · still outstanding <b>{formatMoney(p.outstanding)}</b></Typography>
          ))}
          {data.trial_balance_at_opening && <Typography variant="body2" sx={{ mt: 1 }}>Trial balance on {data.trial_balance_at_opening.as_of}: Dr {formatMoney(data.trial_balance_at_opening.total_debit)} / Cr {formatMoney(data.trial_balance_at_opening.total_credit)} {data.trial_balance_at_opening.balanced ? <Chip size="small" color="success" label="Balanced" /> : <Chip size="small" color="error" label="Not balanced" />}</Typography>}
        </Card></Grid>
      </Grid>
    </Box>
  );
}

function OpeningTrialBalance() {
  const [data, setData] = useState(null);
  useEffect(() => { finGet(`${API}trial-balance/`).then(setData).catch(e => notify(apiError(e), 'error')); }, []);
  if (!data) return <CircularProgress />;
  return (
    <Card variant="outlined" sx={{ borderRadius: 3 }}>
      <Stack direction="row" justifyContent="space-between" sx={{ p: 1.5 }}>
        <Stack direction="row" spacing={1} alignItems="center">
          <Typography fontWeight={800}>Opening Trial Balance (posted opening entries and adjustments)</Typography>
          <Chip size="small" color={data.balance_status === 'UNBALANCED' ? 'error' : 'success'} label={data.balance_status === 'UNBALANCED' ? 'Unbalanced' : 'Balanced'} />
        </Stack>
        <Button size="small" startIcon={<DownloadIcon />} onClick={() => downloadCsv('opening-trial-balance.csv', ['Code', 'Account', 'Type', 'Group', 'Debit', 'Credit'],
          [...data.rows.map(r => [r.code, r.name, r.account_type, r.group, r.debit, r.credit]), ['', 'Total', '', '', data.total_debit, data.total_credit]])}>CSV</Button>
      </Stack>
      <Box sx={{ px: 1.5 }}><UnbalancedOpenings info={{ warning: data.warning, entries: data.unbalanced_entries }} /></Box>
      <Table size="small"><TableHead><TableRow>{['Code', 'Account', 'Type', 'Group', 'Debit', 'Credit'].map(h => <TableCell key={h} sx={head} align={['Debit', 'Credit'].includes(h) ? 'right' : 'left'}>{h}</TableCell>)}</TableRow></TableHead>
        <TableBody>{data.rows.map(r => <TableRow key={r.account_id}><TableCell>{r.code}</TableCell><TableCell>{r.name}</TableCell><TableCell>{r.account_type}</TableCell><TableCell>{r.group}</TableCell>
          <TableCell align="right">{num(r.debit) ? money(r.debit) : ''}</TableCell><TableCell align="right">{num(r.credit) ? money(r.credit) : ''}</TableCell></TableRow>)}</TableBody>
        <TableFooter><TableRow sx={{ '& td': { fontWeight: 850, color: '#0f172a' } }}><TableCell colSpan={4} align="right">Total {data.balanced ? '✓ balanced' : `(difference ${formatMoney(data.difference)})`}</TableCell>
          <TableCell align="right">{money(data.total_debit)}</TableCell><TableCell align="right">{money(data.total_credit)}</TableCell></TableRow></TableFooter></Table>
    </Card>
  );
}

export default function OpeningEntries() {
  const [tab, setTab] = useState('entries');
  const [options, setOptions] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [rows, setRows] = useState([]);
  const [filters, setFilters] = useState({ search: '', status: '' });
  const [editing, setEditing] = useState(null);   // {id} | {adjusts} | {}

  const reload = useCallback(async () => {
    try { setRows((await finGet(API, { status: filters.status, search: filters.search })).results); } catch (e) { notify(apiError(e, 'Could not load opening entries.'), 'error'); }
  }, [filters]);

  useEffect(() => { const t = setTimeout(reload, 250); return () => clearTimeout(t); }, [reload]);
  const loadAccounts = useCallback(() => finGet('accounts/').then(r => setAccounts(
    (Array.isArray(r) ? r : r.results || []).map(pickerAccount))).catch(() => {}), []);
  // "+ Create New Account": the new account is offered at once (and the list is re-read, so a parent
  // that just became a group account drops out of the pickers).
  const accountCreated = useCallback((row) => {
    const acc = pickerAccount(row);
    setAccounts(list => [...list.filter(a => a.id !== acc.id), acc]);
    loadAccounts();
    return acc;
  }, [loadAccounts]);
  useEffect(() => {
    finGet(`${API}options/`).then(setOptions).catch(e => notify(apiError(e, 'Could not load the opening entry setup.'), 'error'));
    loadAccounts();
  }, [loadAccounts]);

  const open = (patch) => { setEditing(patch); setTab('editor'); };

  return (
    <Box>
      <Tabs value={tab} onChange={(e, v) => setTab(v)} sx={{ mb: 2 }} className="no-print">
        <Tab value="entries" label="Opening Entries" />
        <Tab value="editor" label={editing?.id ? 'Entry' : editing?.adjusts ? 'New Adjustment' : 'New Opening Entry'} onClick={() => { if (!editing) setEditing({}); }} />
        <Tab value="summary" label="Opening Balance Summary" />
        <Tab value="tb" label="Opening Trial Balance" />
        <Tab value="parties" label="Customer & Supplier Openings" />
      </Tabs>
      {tab === 'entries' && <>
        <Stack direction="row" spacing={1} sx={{ mb: 2 }}>
          <Button variant="contained" startIcon={<AddIcon />} sx={{ bgcolor: COLOR, '&:hover': { bgcolor: COLOR } }} onClick={() => open({ key: Date.now() })}>Create Opening Entry</Button>
        </Stack>
        <Alert severity="info" sx={{ mb: 2 }}>
          Enter the shop's starting position once: owner's capital, opening stock (linked to products), furniture &amp; equipment, cash and bank,
          customer and supplier balances, deposits and setup expenses. Posting books one balanced journal that every ledger, the Trial Balance,
          Profit &amp; Loss and Balance Sheet start from. Customer and supplier balances become bills that Receipt / Payment Vouchers settle.
        </Alert>
        <History rows={rows} filters={filters} setFilters={setFilters} onReload={reload}
          onOpen={(id) => open({ id, key: id })} onAdjust={(e) => open({ adjusts: e, key: `adj-${e.id}-${Date.now()}` })} />
      </>}
      {tab === 'editor' && options && editing && (
        <Editor key={editing.key || 'new'} options={options} accounts={accounts} entryId={editing.id} adjusts={editing.adjusts}
          onAccountCreated={accountCreated}
          onSaved={reload} onClose={() => { setTab('entries'); setEditing(null); reload(); }} />
      )}
      {tab === 'summary' && <Summary key={rows.length} />}
      {tab === 'tb' && <OpeningTrialBalance key={rows.length} />}
      {tab === 'parties' && <PartyOpeningAudit />}
    </Box>
  );
}
