// Account Details (Mini Chart of Accounts): the account's particulars, balances and where it was used —
// posted transactions (with date filters), the Opening Entries that name it, its sub-accounts and the
// change history. Everything comes from GET /api/financial/accounts/<id>/mini/ (mini_coa.account_detail),
// which reads posted ledger lines only: drafts never move a balance.
import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert, Box, Button, Card, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Divider,
  Grid, Stack, Tab, Table, TableBody, TableCell, TableContainer, TableFooter, TableHead, TableRow, Tabs, TextField,
  Typography,
} from '@mui/material';
import { Edit as EditIcon } from '@mui/icons-material';
import { apiError, finGet } from '../financial/financialApi';
import { getBusinessPrefs } from '../../utils/localeFormat';
import { drcr, PERIODS, periodRange, withSide } from '../../utils/miniChartOfAccounts';
import { head, money } from './reportKit';

const fmtDate = (v) => (v ? new Date(v).toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
const fmtTime = (v) => (v ? new Date(v).toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const sideMoney = (amount, side) => withSide(amount, side, money);
const signedMoney = (v) => { const d = drcr(v); return sideMoney(d.amount, d.side); };
const STATUS_COLOR = { DRAFT: 'default', POSTED: 'success', REVERSED: 'error' };

function Info({ label, children }) {
  return (
    <Box>
      <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.4 }}>{label}</Typography>
      <Typography variant="body2" component="div" sx={{ fontWeight: 600 }}>{children || '—'}</Typography>
    </Box>
  );
}

function cellText(col, value) {
  if (value === null || value === undefined || value === '') return '';
  if (col.format === 'money') return money(value);
  if (col.format === 'drcr') return signedMoney(value);
  if (col.format === 'date') return fmtDate(value);
  return value;
}

export default function MiniAccountDetails({ accountId, onClose, onEdit, canManage }) {
  const [period, setPeriod] = useState('all');
  const [custom, setCustom] = useState({ from: '', to: '' });
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('txns');

  const load = useCallback(async () => {
    if (!accountId) return;
    const [from, to] = periodRange(period, { fyStartMonth: getBusinessPrefs()?.fiscal_year_start_month, custom });
    if (period === 'custom' && (!from || !to)) return;
    setLoading(true); setError('');
    try {
      setData(await finGet(`accounts/${accountId}/mini/`, { date_from: from, date_to: to }));
    } catch (e) {
      setError(apiError(e, 'Could not load the account.'));
    } finally { setLoading(false); }
  }, [accountId, period, custom]);

  useEffect(() => { load(); }, [load]);

  const a = data?.account;
  const cards = data?.summary || [];
  const txns = data?.transactions;

  return (
    <Dialog open={!!accountId} onClose={onClose} maxWidth="lg" fullWidth>
      <DialogTitle sx={{ fontWeight: 800 }}>
        {a ? <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
          <span>{a.code} — {a.name}</span>
          {a.is_group && <Chip size="small" label="Group account" color="primary" variant="outlined" />}
          <Chip size="small" label={a.status} color={a.status === 'Active' ? 'success' : 'default'} />
        </Stack> : 'Account Details'}
        {a?.ancestors?.length > 0 && <Typography variant="caption" color="text.secondary" display="block">
          {a.account_type} › {a.group_name} › {a.ancestors.map((x) => x.name).join(' › ')} › {a.name}</Typography>}
      </DialogTitle>
      <DialogContent dividers>
        {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
        {!a ? <Box sx={{ py: 6, textAlign: 'center' }}><CircularProgress /></Box> : <>
          <Grid container spacing={2} sx={{ mb: 2 }}>
            <Grid item xs={6} md={3}><Info label="Account Name">{a.name}</Info></Grid>
            <Grid item xs={6} md={3}><Info label="Account Code">{a.code}</Info></Grid>
            <Grid item xs={6} md={3}><Info label="Account Type">{a.account_type} (normally {a.normal_balance})</Info></Grid>
            <Grid item xs={6} md={3}><Info label="Parent Account">{a.parent_id ? `${a.parent_code} ${a.parent_name}` : `— (main account in ${a.group_name})`}</Info></Grid>
            <Grid item xs={12} md={6}><Info label="Description">{a.description}</Info></Grid>
            <Grid item xs={6} md={3}><Info label="Created">{fmtTime(a.created_at)}{a.created_by ? ` · ${a.created_by}` : ''}</Info></Grid>
            <Grid item xs={6} md={3}><Info label="Last Updated">{fmtTime(a.updated_at)}{a.updated_by ? ` · ${a.updated_by}` : ''}</Info></Grid>
            <Grid item xs={6} md={3}>
              <Info label="Opening Balance">
                {sideMoney(a.opening_balance, a.balance_type)}{' '}
                {Number(a.opening_balance) > 0 && <Chip size="small" sx={{ height: 18, fontSize: 10.5 }} label={a.opening_posted ? 'posted' : 'not posted yet'} color={a.opening_posted ? 'success' : 'warning'} variant="outlined" />}
              </Info>
            </Grid>
            <Grid item xs={6} md={3}><Info label="Current Balance">{sideMoney(a.current_balance, a.current_side)}{a.unusual_balance ? ' ⚠' : ''}</Info></Grid>
            <Grid item xs={6} md={3}><Info label="Debit Total">{money(a.total_debit)}</Info></Grid>
            <Grid item xs={6} md={3}><Info label="Credit Total">{money(a.total_credit)}</Info></Grid>
          </Grid>
          {a.unusual_balance && <Alert severity="warning" sx={{ mb: 2 }}>
            This {a.account_type} account has a {a.current_side.toLowerCase()} balance; {a.account_type} accounts normally carry a {a.normal_balance.toLowerCase()} balance. Check its postings.</Alert>}
          {a.children_count > 0 && <Alert severity="info" sx={{ mb: 2 }}>Balances include its {a.children_count} sub-account(s); each posting is counted once.</Alert>}
          <Divider sx={{ mb: 1.5 }} />

          <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap sx={{ mb: 1.5 }}>
            {PERIODS.map(([k, label]) => <Chip key={k} label={label} clickable color={period === k ? 'primary' : 'default'}
              variant={period === k ? 'filled' : 'outlined'} onClick={() => setPeriod(k)} />)}
            {period === 'custom' && <>
              <TextField size="small" type="date" label="From" InputLabelProps={{ shrink: true }} value={custom.from} onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))} />
              <TextField size="small" type="date" label="To" InputLabelProps={{ shrink: true }} value={custom.to} onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))} />
            </>}
            {loading && <CircularProgress size={18} />}
          </Stack>
          <Grid container spacing={1.5} sx={{ mb: 2 }}>
            {cards.map((c) => (
              <Grid item xs={6} md key={c.label}>
                <Card variant="outlined" sx={{ p: 1.25 }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>{c.label}</Typography>
                  <Typography fontWeight={800}>{c.format === 'count' ? c.value : c.format === 'drcr' ? signedMoney(c.value) : money(c.value)}</Typography>
                </Card>
              </Grid>
            ))}
          </Grid>

          <Tabs value={tab} onChange={(e, v) => setTab(v)} sx={{ mb: 1 }}>
            <Tab value="txns" label={`Transactions (${txns?.count ?? 0})`} />
            <Tab value="opening" label={`Opening Entries (${data.related_opening_entries.length})`} />
            {a.sub_accounts.length > 0 && <Tab value="subs" label={`Sub-Accounts (${a.sub_accounts.length})`} />}
            <Tab value="history" label="Change History" />
          </Tabs>

          {tab === 'txns' && txns && (
            <TableContainer sx={{ maxHeight: 420, border: '1px solid #e2e8f0', borderRadius: 1 }}>
              <Table size="small" stickyHeader>
                <TableHead><TableRow>{txns.columns.map((c) => <TableCell key={c.key} sx={head} align={['money', 'drcr'].includes(c.format) ? 'right' : 'left'}>{c.label}</TableCell>)}</TableRow></TableHead>
                <TableBody>
                  {txns.rows.map((r, i) => (
                    <TableRow key={i} sx={r.style === 'opening' || r.style === 'closing' ? { bgcolor: '#f8fafc', '& td': { fontWeight: 700 } } : r.style === 'muted' ? { '& td': { color: 'text.secondary' } } : undefined}>
                      {txns.columns.map((c) => <TableCell key={c.key} align={['money', 'drcr'].includes(c.format) ? 'right' : 'left'} sx={{ whiteSpace: c.key === 'particulars' ? 'normal' : 'nowrap', minWidth: c.key === 'particulars' ? 280 : undefined }}>{cellText(c, r.cells[c.key])}</TableCell>)}
                    </TableRow>
                  ))}
                  {txns.count === 0 && <TableRow><TableCell colSpan={txns.columns.length} align="center" sx={{ py: 3, color: 'text.secondary' }}>No posted transactions in this period.</TableCell></TableRow>}
                </TableBody>
                <TableFooter>{txns.footer.map((r, i) => <TableRow key={i} sx={{ '& td': { fontWeight: 800, color: '#0f172a' } }}>
                  {txns.columns.map((c) => <TableCell key={c.key} sx={{ whiteSpace: 'nowrap' }} align={['money', 'drcr'].includes(c.format) ? 'right' : 'left'}>{cellText(c, r.cells[c.key])}</TableCell>)}</TableRow>)}</TableFooter>
              </Table>
              {txns.truncated && <Alert severity="info" sx={{ m: 1 }}>Showing the first rows only; narrow the dates to see the rest. Totals cover the whole period.</Alert>}
            </TableContainer>
          )}

          {tab === 'opening' && (
            data.related_opening_entries.length === 0 ? <Typography color="text.secondary" sx={{ py: 2 }}>Not used in any opening entry yet. Post its opening balance from Opening Entries.</Typography> : (
              <Table size="small">
                <TableHead><TableRow>{['Entry', 'Date', 'Kind', 'Status', 'Journal', 'Account', 'Debit', 'Credit'].map((h) => <TableCell key={h} sx={head} align={['Debit', 'Credit'].includes(h) ? 'right' : 'left'}>{h}</TableCell>)}</TableRow></TableHead>
                <TableBody>{data.related_opening_entries.map((o, i) => (
                  <TableRow key={i} sx={o.affects_balance ? undefined : { '& td': { color: 'text.secondary' } }}>
                    <TableCell>{o.number}</TableCell><TableCell>{fmtDate(o.opening_date)}</TableCell>
                    <TableCell>{o.kind === 'ADJUSTMENT' ? 'Adjustment' : 'Opening'}</TableCell>
                    <TableCell><Chip size="small" label={o.status} color={STATUS_COLOR[o.status] || 'default'} /></TableCell>
                    <TableCell>{o.journal_number || '—'}</TableCell><TableCell>{o.account}</TableCell>
                    <TableCell align="right">{Number(o.debit) ? money(o.debit) : ''}</TableCell>
                    <TableCell align="right">{Number(o.credit) ? money(o.credit) : ''}</TableCell>
                  </TableRow>))}</TableBody>
              </Table>
            )
          )}
          {tab === 'opening' && data.related_opening_entries.some((o) => !o.affects_balance) && (
            <Typography variant="caption" color="text.secondary">Draft and reversed entries are listed for reference; they do not affect the balance.</Typography>
          )}

          {tab === 'subs' && (
            <Table size="small"><TableHead><TableRow>{['Code', 'Name', 'Kind', 'Status'].map((h) => <TableCell key={h} sx={head}>{h}</TableCell>)}</TableRow></TableHead>
              <TableBody>{a.sub_accounts.map((s) => <TableRow key={s.id}><TableCell>{s.code}</TableCell><TableCell>{s.name}</TableCell>
                <TableCell>{s.is_group ? 'Group' : 'Ledger'}</TableCell><TableCell>{s.status}</TableCell></TableRow>)}</TableBody></Table>
          )}

          {tab === 'history' && (
            data.history.length === 0 ? <Typography color="text.secondary" sx={{ py: 2 }}>No recorded changes.</Typography> : (
              <Table size="small"><TableHead><TableRow>{['When', 'Who', 'Action', 'Change'].map((h) => <TableCell key={h} sx={head}>{h}</TableCell>)}</TableRow></TableHead>
                <TableBody>{data.history.map((h, i) => (
                  <TableRow key={i}>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmtTime(h.at)}</TableCell><TableCell>{h.by}</TableCell>
                    <TableCell>{h.action.replace('ACCOUNT_', '').toLowerCase()}</TableCell>
                    <TableCell sx={{ fontSize: 12 }}>
                      {h.action === 'ACCOUNT_CHANGED' && h.before && h.after
                        ? Object.keys(h.after).filter((k) => !['updated_at', 'updated_by'].includes(k) && String(h.before[k] ?? '') !== String(h.after[k] ?? '')).map((k) => <div key={k}><b>{k}</b>: {String(h.before[k] ?? '—')} → {String(h.after[k] ?? '—')}</div>)
                        : h.summary}
                    </TableCell>
                  </TableRow>))}</TableBody></Table>
            )
          )}
        </>}
      </DialogContent>
      <DialogActions>
        {canManage && a && <Button startIcon={<EditIcon />} onClick={() => onEdit?.(a)}>Edit</Button>}
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
    </Dialog>
  );
}
