import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Autocomplete, Box, Button, Card, Checkbox, Chip, Divider, FormControlLabel, Grid, IconButton, InputAdornment, LinearProgress,
  MenuItem, Paper, Stack, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField,
  Switch, ToggleButton, ToggleButtonGroup, Tooltip, Typography,
} from '@mui/material';
import {
  Add as AddIcon, CheckCircle as CheckIcon, Delete as DeleteIcon, Print as PrintIcon, Refresh as RefreshIcon,
  Search as SearchIcon, Warning as WarningIcon, PlaylistAdd as LoadIcon, ClearAll as ClearIcon, Edit as EditIcon,
  LowPriority as FifoIcon, ReceiptLong as BreakdownIcon,
} from '@mui/icons-material';
import { apiError, finGet, finPatch, finPost, newIdempotencyKey } from './financialApi';
import VoucherSearchDialog from './VoucherSearchDialog';
import PaymentModeDetails from '../common/PaymentModeDetails';
import ChequeDetailsDialog, { DaysLeftChip } from './ChequeDetailsDialog';
import SettlementBreakdownDialog from './SettlementBreakdownDialog';
import CreditAdjustDialog from './CreditAdjustDialog';
import { useAuth } from '../../context/AuthContext';
import { canUseFeature } from '../../utils/moduleAccess';
import { fifoAllocate } from '../../utils/billSettlement';
import {
  CHEQUE_MODE, blankCheque, chequeDaysLeft, chequeEditPayload, chequeFromRow, chequePayload, validateCheque,
} from '../../utils/cheques';
import useBankAccounts from '../../hooks/useBankAccounts';
import { formatMoney, formatDate } from '../../utils/localeFormat';
import BankAccountDetailsCard from '../common/BankAccountDetailsCard';
import { bankRoleLabel, canViewFullAccountNumber } from '../../utils/bankAccounts';
import VoucherPrintOptionsDialog from './VoucherPrintOptionsDialog';
import { printVoucher } from '../../utils/printVoucher';

const today = () => new Date().toISOString().split('T')[0];
const num = (v) => parseFloat(v) || 0;
const round2 = (v) => Math.round(v * 100) / 100;
const MAX_ACCOUNT_ROWS = 200;
// Pay-mode labels on screen -> the method names the posting engine maps to Cash / Bank / UPI.
const PAY_MODES = [
  { value: 'Cash', label: 'Cash', method: 'Cash' },
  { value: 'Bank', label: 'Bank Transfer', method: 'Bank Transfer' },
  { value: 'Cheque', label: 'Cheque', method: 'Cheque' },
  { value: 'UPI', label: 'UPI / Digital', method: 'UPI' },
  { value: 'Card', label: 'Card', method: 'Card' },
];
// Placeholder of the Ref column per pay mode (all optional).
const REF_HINT = { Bank: 'UTR No', UPI: 'UPI Ref / UTR No', Card: 'Card Approval / Ref No', Cheque: 'Cheque No' };
const methodOf = (payMode) => (PAY_MODES.find(m => m.value === payMode) || PAY_MODES[0]).method;
const PARTY_KIND_LABEL = { customer: 'Customer', dealer: 'Dealer', supplier: 'Supplier' };

// `selected` is the row's tick: only ticked rows are totalled and posted. Typing an amount ticks it.
const blankAccountLine = () => ({ id: Date.now() + Math.random(), account: null, accountCode: '', accountName: '', mainAccount: '', narration: '', refNo: '', amount: '', selected: false });
// `cheque`: the Cheque pay mode's details (Receipt / Payment Vouchers), entered inline under the row.
const blankPaymentLine = () => ({ id: Date.now() + Math.random(), amount: '', payMode: 'Cash', refNo: '', refDate: today(), bankAccount: '', cheque: null });

const focusSoon = (selector) => setTimeout(() => {
  const el = document.querySelector(selector);
  if (el) { el.focus(); if (typeof el.select === 'function') el.select(); }
}, 30);

/**
 * Receipt / Payment / Contra voucher form.
 *
 * Normal mode: account grid (Dr for Payment, Cr for Receipt) against the Cash / Bank lines below,
 * posted as one manual voucher through /financial/journals/ (onSaveVoucher).
 * Bill to Bill (Receipt / Payment only): tick one or more customers / dealers / suppliers (optionally
 * within a bill-date range), load their open bills from /financial/settlements/due-bills/, allocate
 * against them and post through /financial/settlements/receipt|payment/ (one party) or
 * /settlements/batch/ (several: one number per party, all saved or none). The server re-validates
 * the dues and books the settlement the same way the source documents' own receipts are booked.
 * Total Receiving / Paying Amount (under the Amount column, or typed in the payment lines) spreads
 * the money oldest-bill-first (Auto FIFO); ticking / typing a row switches to Manual allocation. The
 * Unallocated counter must reach 0 unless the excess is kept On Account (single party only).
 *
 * F1 opens the selector for the focused field: the account popup on a grid row's Account Code /
 * Name, the party popup on the party field (anywhere else it opens the one for the current mode).
 */
export default function StandardVoucherForm({ voucherType, accounts, cashOrBankAccounts, partiesList, showToast, onSaveVoucher, onPosted }) {
  const isReceipt = voucherType === 'RECEIPT';
  const isPayment = voucherType === 'PAYMENT';
  const isContra = voucherType === 'CONTRA';

  const voucherTitle = isReceipt ? 'Receipt Voucher' : isPayment ? 'Payment Voucher' : 'Contra Entry';
  const voucherPrefix = isReceipt ? 'RV' : isPayment ? 'PV' : 'CV';
  const voucherColorHex = isReceipt ? '#10b981' : isPayment ? '#ef4444' : '#2563eb';
  const partyLabel = isPayment ? 'Payee / Supplier / Party' : isContra ? 'Transfer Description / Party' : 'Customer / Received From';
  const billPartyLabel = isReceipt ? 'Customer / Dealer' : 'Supplier';
  const money = (v) => formatMoney(v || 0);

  const { banks } = useBankAccounts();
  const defaultBankId = useMemo(() => (banks.find(b => b.is_default_bank) || banks[0])?.id || '', [banks]);

  const accountsById = useMemo(() => new Map((accounts || []).map(a => [a.id, a])), [accounts]);
  const mainAccountOf = useCallback(
    (a) => (a.parent_account_id && accountsById.get(a.parent_account_id)?.name) || a.account_group || a.account_type || '',
    [accountsById],
  );

  // Contra moves money between cash / bank only. Receipt / Payment grids take the other side of
  // the cash or bank movement, so the cash / bank ledgers themselves go in the payment lines.
  const accountOptions = useMemo(() => {
    const active = (accounts || []).filter(a => a && a.status !== 'Inactive');
    if (isContra) return (cashOrBankAccounts || []).filter(a => a.status !== 'Inactive');
    return active.filter(a => !['CASH', 'BANK'].includes(a.account_subtype));
  }, [isContra, cashOrBankAccounts, accounts]);

  const cashAccount = useMemo(() => {
    const all = accounts || [];
    return all.find(a => a.account_subtype === 'CASH' && a.code === '1001')
      || all.find(a => a.account_subtype === 'CASH' && a.status !== 'Inactive')
      || (cashOrBankAccounts || []).find(a => a.name.toLowerCase().includes('cash'))
      || null;
  }, [accounts, cashOrBankAccounts]);

  const createBlankVoucherState = () => ({
    voucherNo: '',
    idempotencyKey: newIdempotencyKey(),
    date: today(),
    party: null,
    // Receipt / Payment Vouchers open in Bill-to-Bill (built into Accounts and Financial); the
    // inline switch turns it off for one voucher (an on-account / non bill-wise entry).
    mode: isContra ? 'Normal' : 'Bill to Bill',
    reference: '',
    narration: '',
    isSaved: false,
  });

  const [voucherState, setVoucherState] = useState(createBlankVoucherState);
  const [accountLines, setAccountLines] = useState(() => [blankAccountLine()]);
  const [paymentLines, setPaymentLines] = useState(() => [blankPaymentLine()]);
  const [billParties, setBillParties] = useState([]);
  const [billDates, setBillDates] = useState({ from: '', to: '' });
  const [billRows, setBillRows] = useState([]);
  const [billsLoading, setBillsLoading] = useState(false);
  const [billsError, setBillsError] = useState('');
  // Supplier credits / customer advances that can go on the loaded bills: [{party, available, count}].
  const [partyCredits, setPartyCredits] = useState([]);
  const [adjustFor, setAdjustFor] = useState(null);   // the party whose Adjust Credit / Apply Advance dialog is open
  const [search, setSearch] = useState(null);   // { type: 'account', lineId } | { type: 'party' }
  const [saving, setSaving] = useState(false);
  const [chequeEdit, setChequeEdit] = useState(null);   // { lineId, row }: a posted voucher's cheque being corrected
  const [chequeEditSaving, setChequeEditSaving] = useState(false);
  // Total Receiving / Paying Amount (bill-to-bill). Source 'total' = typed in the summary field;
  // 'payments' = followed from the payment lines. allocMode 'auto' = FIFO, 'manual' = rows edited.
  const [receiving, setReceiving] = useState('');
  const [receivingSource, setReceivingSource] = useState('');
  const [allocMode, setAllocMode] = useState('auto');
  const [onAccount, setOnAccount] = useState(false);
  const [savedNumbers, setSavedNumbers] = useState([]);
  // The posted journal(s) the Print button prints: [{ id } | { number }].
  const [printRefs, setPrintRefs] = useState([]);
  const [printOptions, setPrintOptions] = useState(false);
  const [breakdown, setBreakdown] = useState(null);
  const { user } = useAuth();
  const billSettlementOn = canUseFeature(user, 'bill_settlement');
  const rootRef = useRef(null);
  const returnFocusRef = useRef(null);

  const isBill = !isContra && billSettlementOn && voucherState.mode === 'Bill to Bill';
  const locked = voucherState.isSaved;
  // Receipt / Payment Vouchers record each Cheque line's details in the Cheque Register.
  const tracksCheques = isReceipt || isPayment;
  const isChequeLine = (p) => tracksCheques && p.payMode === CHEQUE_MODE;

  // ---------------------------------------------------------------------------------------
  // Totals and validation
  // ---------------------------------------------------------------------------------------
  const tickedLines = useMemo(() => accountLines.filter(l => l.selected), [accountLines]);
  const totalAccountAmount = useMemo(() => round2(tickedLines.reduce((s, l) => s + num(l.amount), 0)), [tickedLines]);
  const selectedBills = useMemo(() => billRows.filter(r => r.selected && num(r.amount) > 0), [billRows]);
  const totalAllocated = useMemo(() => round2(selectedBills.reduce((s, r) => s + num(r.amount), 0)), [selectedBills]);
  const receivingNum = round2(num(receiving));
  const hasReceiving = isBill && receiving !== '' && receivingNum > 0;
  // Money received / paid that is not on any bill yet.
  const unallocated = hasReceiving ? round2(receivingNum - totalAllocated) : 0;
  const onAccountAmount = onAccount && unallocated > 0 ? unallocated : 0;
  const voucherTotal = isBill ? (hasReceiving ? receivingNum : totalAllocated) : totalAccountAmount;
  const cashAmount = useMemo(() => round2(paymentLines.filter(p => p.payMode === 'Cash').reduce((s, p) => s + num(p.amount), 0)), [paymentLines]);
  const totalPaidAmount = useMemo(() => round2(paymentLines.reduce((s, p) => s + num(p.amount), 0)), [paymentLines]);
  const bankAmount = round2(totalPaidAmount - cashAmount);
  const difference = round2(voucherTotal - totalPaidAmount);
  const isBalanced = Math.abs(difference) < 0.005 && voucherTotal > 0;
  const bankFor = (line) => line.bankAccount || defaultBankId;

  const problems = useMemo(() => {
    const out = [];
    if (!voucherState.date) out.push('Enter the voucher date.');
    if (isBill) {
      if (!billParties.length) out.push(`Select the ${billPartyLabel.toLowerCase()} (F1).`);
      else if (!selectedBills.length && !(onAccountAmount > 0)) out.push('Tick at least one bill and enter the amount against it.');
      if (hasReceiving && unallocated < -0.004) {
        out.push(`The bills take ${money(totalAllocated)}, more than the ${isReceipt ? 'Total Receiving' : 'Total Paying'} Amount ${money(receivingNum)}.`);
      }
      if (hasReceiving && unallocated > 0.004 && !onAccount) {
        out.push(`Unallocated ${money(unallocated)}: allocate it to bills or tick "Keep as Advance / On Account".`);
      }
      if (onAccountAmount > 0 && billParties.length > 1) out.push('An On Account advance can be kept for one party at a time.');
      billRows.forEach(r => {
        if (num(r.amount) < 0) out.push(`${r.number}: amount cannot be negative.`);
        if (num(r.amount) - num(r.due) > 0.005) out.push(`${r.number}: ${money(r.amount)} is more than its due ${money(r.due)}.`);
      });
    } else {
      if (!tickedLines.some(l => l.account && num(l.amount) > 0)) out.push('Tick at least one account line and enter its amount.');
      accountLines.forEach((l, i) => {
        if (!l.selected) return;
        if (!l.account) out.push(`Row ${i + 1}: ${l.accountCode ? `no account with code "${l.accountCode}"` : 'select an account (F1)'}.`);
        else if (num(l.amount) <= 0) out.push(`Row ${i + 1}: enter the amount for ${l.account.name}.`);
      });
      const seen = new Set();
      tickedLines.forEach(l => {
        if (!l.account) return;
        const key = `${l.account.id}|${(l.refNo || '').trim().toLowerCase()}`;
        if (seen.has(key)) out.push(`${l.account.name} is entered twice with the same Ref No — combine the rows.`);
        seen.add(key);
      });
    }
    paymentLines.forEach((p, i) => {
      if (num(p.amount) < 0) out.push(`Payment ${i + 1}: amount cannot be negative.`);
      if (num(p.amount) > 0 && p.payMode !== 'Cash' && !bankFor(p)) {
        out.push(`Payment ${i + 1} (${(PAY_MODES.find(m => m.value === p.payMode) || {}).label}): select the bank account it was ${isReceipt ? 'received in' : 'paid from'}.`);
      }
      if (num(p.amount) > 0 && isChequeLine(p)) {
        const issues = validateCheque(p.cheque, p.amount);
        if (issues.length) out.push(`Payment ${i + 1} (Cheque): ${issues[0]}.`);
      }
    });
    const chequeNos = new Set();
    paymentLines.filter(p => isChequeLine(p) && p.cheque && num(p.amount) > 0).forEach(p => {
      const key = `${String(p.cheque.chequeNumber).trim().toLowerCase()}|${String(p.cheque.bankName || '').trim().toLowerCase()}`;
      if (chequeNos.has(key)) out.push(`Cheque ${p.cheque.chequeNumber} is entered on two payment lines.`);
      chequeNos.add(key);
    });
    if (!paymentLines.some(p => num(p.amount) > 0)) out.push('Enter the Cash / Bank amount.');
    if (voucherTotal > 0 && !isBalanced) out.push(`Payment modes total ${money(totalPaidAmount)} but the voucher totals ${money(voucherTotal)}.`);
    if (!isContra && !isBill && !cashAccount && paymentLines.some(p => p.payMode === 'Cash' && num(p.amount) > 0)) {
      out.push('No Cash account found in the Chart of Accounts.');
    }
    if (isContra) {
      // A transfer needs two different accounts: money leaves the source and lands in the destination.
      const sources = new Set(paymentLines.filter(p => num(p.amount) > 0)
        .map(p => (p.payMode === 'Cash' ? cashAccount?.id : bankFor(p))).filter(Boolean));
      const same = tickedLines.find(l => l.account && sources.has(l.account.id));
      if (same) out.push(`${same.account.name} is both the source and the destination — pick a different Transfer To account.`);
    }
    return out;
  }, [voucherState.date, isBill, billParties, selectedBills, billRows, accountLines, tickedLines, paymentLines, voucherTotal, isBalanced,
      totalPaidAmount, cashAccount, defaultBankId, hasReceiving, unallocated, onAccount, onAccountAmount, receivingNum, totalAllocated]); // eslint-disable-line react-hooks/exhaustive-deps

  const isValid = problems.length === 0;

  // The Bank Master accounts this voucher moves money through, shown in full (masked number)
  // under the payment lines: source for payments / transfers, destination for receipts / transfers.
  const bankCards = useMemo(() => {
    const byId = new Map(banks.map(b => [b.id, b]));
    const out = [];
    paymentLines.forEach((p, i) => {
      if (p.payMode === 'Cash' || num(p.amount) <= 0) return;
      const bank = byId.get(bankFor(p));
      if (bank) out.push({ key: `pay-${p.id}`, bank, amount: num(p.amount), reference: p.payMode === CHEQUE_MODE ? p.cheque?.chequeNumber : p.refNo,
        title: `${bankRoleLabel(voucherType, 'source')}${paymentLines.length > 1 ? ` · line ${i + 1}` : ''}` });
    });
    if (isContra) {
      tickedLines.forEach((l) => {
        const bank = l.account && byId.get(l.account.id);
        if (bank && num(l.amount) > 0) out.push({ key: `dest-${l.id}`, bank, amount: num(l.amount), title: bankRoleLabel('CONTRA', 'destination') });
      });
    }
    return out;
  }, [banks, paymentLines, tickedLines, isContra, voucherType, defaultBankId]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------------------------------
  // Account grid
  // ---------------------------------------------------------------------------------------
  const setLine = (id, patch) => setAccountLines(prev => prev.map(l => (l.id === id ? { ...l, ...patch } : l)));

  const applyAccount = (id, acc) => {
    setLine(id, acc
      ? { account: acc, accountCode: acc.code, accountName: acc.name, mainAccount: mainAccountOf(acc) }
      : { account: null, accountName: '', mainAccount: '' });
  };

  // Typing a code and leaving the cell picks that exact account (the ERP's code-entry habit).
  const resolveTypedCode = (line) => {
    const code = (line.accountCode || '').trim().toLowerCase();
    if (!code) { if (line.account) applyAccount(line.id, null); return; }
    if (line.account && line.account.code.toLowerCase() === code) return;
    applyAccount(line.id, accountOptions.find(a => (a.code || '').toLowerCase() === code) || null);
  };

  const handleAddAccountLine = () => {
    const line = blankAccountLine();
    setAccountLines(prev => [...prev, line]);
    focusSoon(`[data-vf="code-${line.id}"]`);
  };

  const toggleAllLines = (checked) => setAccountLines(prev => prev.map(l => ({ ...l, selected: checked && !!(l.account || l.accountCode || num(l.amount)) })));

  const handleRemoveAccountLine = (id) => setAccountLines(prev => (prev.length <= 1 ? prev : prev.filter(l => l.id !== id)));

  const fetchAccounts = useCallback((text) => {
    const q = (text || '').trim().toLowerCase();
    const matches = accountOptions.filter(a => !q || [a.code, a.name, mainAccountOf(a), a.account_group, a.account_type, a.description]
      .some(v => String(v || '').toLowerCase().includes(q)));
    return {
      rows: matches.slice(0, MAX_ACCOUNT_ROWS).map(a => ({ ...a, main_account: mainAccountOf(a) })),
      hasMore: matches.length > MAX_ACCOUNT_ROWS,
      note: isContra ? 'Cash & bank accounts only' : 'Cash & bank ledgers go in the payment lines',
    };
  }, [accountOptions, mainAccountOf, isContra]);

  // ---------------------------------------------------------------------------------------
  // Bill to Bill
  // ---------------------------------------------------------------------------------------
  const fetchParties = useCallback(async (text, onlyDue, dates = {}) => {
    const data = await finGet('settlements/parties/', {
      voucher: voucherPrefix, search: text, only_due: onlyDue ? 1 : '', limit: 50,
      date_from: dates.from || '', date_to: dates.to || '',
    }).catch(e => { throw new Error(apiError(e, 'Could not search parties.')); });
    return { rows: data.results || [], hasMore: data.has_more };
  }, [voucherPrefix]);

  const loadDueBills = useCallback(async (parties = billParties, { focusFirst = false, dates = billDates } = {}) => {
    if (!parties.length) { showToast(`Select the ${billPartyLabel.toLowerCase()} first (F1).`, 'warning'); return; }
    if (dates.from && dates.to && dates.from > dates.to) { showToast('The bill From date is after the To date.', 'warning'); return; }
    setBillsLoading(true);
    setBillsError('');
    try {
      const answers = await Promise.all(parties.map(p => finGet('settlements/due-bills/', {
        party_kind: p.kind, party: p.id, date_from: dates.from || '', date_to: dates.to || '',
      })));
      const bills = answers.flatMap((data, i) => (data.bills || []).map(b => ({
        ...b, partyKey: `${parties[i].kind}:${parties[i].id}`, partyName: parties[i].name,
      })));
      // Reloading replaces the list (never appends), keeping what was already ticked / typed for
      // bills that are still open — capped at their fresh due amount.
      setBillRows(prev => {
        const before = new Map(prev.map(r => [r.id, r]));
        return bills.map(b => {
          const old = before.get(b.id);
          const due = num(b.due);
          const amount = old && old.amount !== '' ? String(Math.min(num(old.amount), due)) : '';
          return { ...b, narration: old?.narration || '', selected: !!old?.selected && num(amount) > 0, amount };
        });
      });
      setPartyCredits(answers.map((d, i) => ({ party: parties[i], available: num(d.available_credit), count: (d.credits || []).length }))
        .filter(c => c.available > 0));
      const totals = new Map(answers.map((d, i) => [`${parties[i].kind}:${parties[i].id}`, d.total_due]));
      setBillParties(ps => ps.map(p => (totals.has(`${p.kind}:${p.id}`) ? { ...p, outstanding: totals.get(`${p.kind}:${p.id}`) } : p)));
      const inRange = dates.from || dates.to ? ' in that date range' : '';
      if (!bills.length) showToast(parties.length === 1 ? `${parties[0].name} has no outstanding bills${inRange}.` : `No outstanding bills${inRange} for the selected parties.`, 'info');
      else if (focusFirst) focusSoon(`[data-vf="bill-amount-${bills[0].id}"]`);
    } catch (e) {
      setBillsError(apiError(e, 'Could not load the due bills.'));
    } finally {
      setBillsLoading(false);
    }
  }, [billParties, billDates, billPartyLabel, showToast]);

  const selectParties = (parties, dates) => {
    setBillParties(parties);
    setBillDates(dates);
    setBillRows([]);
    setPartyCredits([]);
    setReceiving('');
    setReceivingSource('');
    setAllocMode('auto');
    setOnAccount(false);
    loadDueBills(parties, { focusFirst: true, dates });
  };

  // Any hand edit of a row = Manual allocation (the total no longer re-spreads over the bills).
  const setBill = (id, patch) => { setAllocMode('manual'); setBillRows(prev => prev.map(r => (r.id === id ? { ...r, ...patch } : r))); };
  // Ticking a bill gives it its due, capped by what is still unallocated when a total was entered.
  const toggleBill = (row, checked) => {
    if (!checked) { setBill(row.id, { selected: false, amount: '' }); return; }
    const room = hasReceiving ? round2(unallocated + num(row.amount)) : num(row.due);
    const amount = num(row.amount) > 0 ? num(row.amount) : Math.min(num(row.due), Math.max(room, 0) || num(row.due));
    setBill(row.id, { selected: true, amount: String(round2(amount)) });
  };
  const toggleAllBills = (checked) => {
    setAllocMode('manual');
    setBillRows(prev => prev.map(r => (checked
      ? { ...r, selected: true, amount: num(r.amount) > 0 ? r.amount : String(num(r.due)) }
      : { ...r, selected: false, amount: '' })));
  };
  const applyFifo = (amount = receivingNum) => {
    setAllocMode('auto');
    setBillRows(prev => fifoAllocate(prev, amount));
  };
  // Typed in the Total Receiving / Paying field: FIFO over the bills, and a single payment line follows it.
  const changeReceiving = (value) => {
    setReceiving(value);
    setReceivingSource(value === '' ? '' : 'total');
    if (value !== '') applyFifo(num(value));
    setPaymentLines(prev => (prev.length === 1 ? [{ ...prev[0], amount: value }] : prev));
  };

  // ---------------------------------------------------------------------------------------
  // Payment lines
  // ---------------------------------------------------------------------------------------
  const setPayment = (id, patch) => setPaymentLines(prev => prev.map(p => (p.id === id ? { ...p, ...patch } : p)));
  const currentPartyName = isBill
    ? (billParties.length === 1 ? billParties[0].name : '')
    : (typeof voucherState.party === 'object' && voucherState.party ? voucherState.party.name : (voucherState.party || ''));
  // A cheque we issue is drawn on our own bank: default its name from the bank ledger picked.
  const newCheque = (line) => {
    const bank = isPayment ? banks.find(b => b.id === bankFor(line)) : null;
    return blankCheque({ partyName: currentPartyName, bankName: bank ? (bank.bank_name || bank.name) : '' });
  };
  const changePayMode = (line, payMode) => {
    const toCheque = tracksCheques && payMode === CHEQUE_MODE;
    setPayment(line.id, {
      payMode, bankAccount: '',
      ...(toCheque && !line.cheque ? { cheque: newCheque(line) } : {}),
      ...(toCheque && !num(line.amount) && paymentLines.length === 1 && voucherTotal > 0 ? { amount: String(voucherTotal) } : {}),
    });
    if (toCheque) focusSoon(`[data-vf="cheque-no-${line.id}"]`);
  };
  // The cheque number / date double as the line's Ref No / Ref Date (printed in the memo).
  const setCheque = (line, patch) => {
    const cheque = { ...(line.cheque || newCheque(line)), ...patch };
    setPayment(line.id, { cheque, refNo: cheque.chequeNumber.trim(), refDate: cheque.chequeDate });
  };
  const clearCheque = (line) => {
    setPayment(line.id, { cheque: blankCheque(), refNo: '', refDate: today() });
    focusSoon(`[data-vf="cheque-no-${line.id}"]`);
  };
  // Once posted, a cheque is corrected through the Cheque Register API: same rules as the register,
  // and the server carries a new number / date into this voucher's memo / receipt notes.
  const editSavedCheque = async (line) => {
    try {
      const { rows = [] } = await finGet('cheques/', { voucher: voucherState.voucherNo, export: 1 });
      const no = String(line.cheque?.chequeNumber || '').trim().toLowerCase();
      const bank = String(line.cheque?.bankName || '').trim().toLowerCase();
      const same = rows.filter(r => r.cheque_number.toLowerCase() === no);
      const row = same.find(r => (r.bank_name || '').toLowerCase() === bank) || same[0];
      if (!row) {
        showToast(`Cheque ${line.cheque?.chequeNumber || ''} was not found in the Cheque Register for ${voucherState.voucherNo}.`, 'warning');
      } else if (row.status === 'CANCELLED') {
        showToast(`Cheque ${row.cheque_number} is cancelled and can no longer be edited.`, 'warning');
      } else {
        setChequeEdit({ lineId: line.id, row });
      }
    } catch (e) {
      showToast(apiError(e, 'Could not load the cheque.'), 'error');
    }
  };
  const saveSavedCheque = async ({ cheque }) => {
    setChequeEditSaving(true);
    try {
      const updated = await finPatch(`cheques/${chequeEdit.row.id}/`, chequeEditPayload(cheque, chequeEdit.row));
      const fresh = chequeFromRow(updated);
      setPayment(chequeEdit.lineId, { cheque: fresh, refNo: fresh.chequeNumber, refDate: fresh.chequeDate });
      setChequeEdit(null);
      showToast(`Cheque ${updated.cheque_number} updated on ${voucherState.voucherNo} and in the Cheque Register.`, 'success');
    } catch (e) {
      showToast(apiError(e, 'Could not update the cheque.'), 'error');
    }
    setChequeEditSaving(false);
  };
  // The payment lines drive the Total Receiving / Paying Amount until it is typed directly.
  useEffect(() => {
    if (!isBill || locked || receivingSource === 'total') return;
    if (totalPaidAmount <= 0) {
      if (receivingSource === 'payments') { setReceiving(''); setReceivingSource(''); }
      return;
    }
    if (round2(num(receiving)) === totalPaidAmount && receivingSource === 'payments') return;
    setReceiving(String(totalPaidAmount));
    setReceivingSource('payments');
    if (allocMode === 'auto') setBillRows(prev => fifoAllocate(prev, totalPaidAmount));
  }, [totalPaidAmount, isBill]); // eslint-disable-line react-hooks/exhaustive-deps

  // Delete a payment row; the last row is reset to a blank Cash line instead of removed.
  const removePaymentLine = (id) => setPaymentLines(prev => (prev.length <= 1 ? [blankPaymentLine()] : prev.filter(p => p.id !== id)));
  const fillBalance = () => {
    // Puts the unpaid remainder on the last payment line.
    setPaymentLines(prev => {
      const last = prev[prev.length - 1];
      const others = prev.slice(0, -1).reduce((s, p) => s + num(p.amount), 0);
      const rest = round2(voucherTotal - others);
      return rest > 0 ? prev.map(p => (p.id === last.id ? { ...p, amount: String(rest) } : p)) : prev;
    });
  };

  // ---------------------------------------------------------------------------------------
  // F1 search
  // ---------------------------------------------------------------------------------------
  const openSearch = (spec, origin) => {
    if (locked) return;
    returnFocusRef.current = origin || document.activeElement;
    setSearch(spec);
  };
  const closeSearch = (focusSelector) => {
    setSearch(null);
    if (focusSelector) focusSoon(focusSelector);
    else {
      const el = returnFocusRef.current;
      setTimeout(() => { if (el && document.contains(el)) el.focus(); }, 30);
    }
  };

  const openSearchRef = useRef(openSearch);
  openSearchRef.current = openSearch;
  const stateRef = useRef({});
  stateRef.current = { isBill, accountLines, searchOpen: !!search };

  // One capture listener so F1 works from any field in the voucher (and the browser's own F1
  // help never opens here). Other screens' F1 shortcuts are not affected: this form is only
  // mounted on the voucher tabs, and it stands aside while any other dialog is open.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'F1') return;
      const { isBill: bill, accountLines: lines, searchOpen } = stateRef.current;
      if (searchOpen) return;   // the popup handles F1 itself
      if (document.querySelector('.MuiDialog-root')) return;
      const root = rootRef.current;
      const t = e.target;
      if (!root || (t !== document.body && !root.contains(t))) return;
      e.preventDefault();
      e.stopPropagation();
      const hint = t.closest?.('[data-vf-f1]')?.getAttribute('data-vf-f1') || '';
      if (hint === 'party' || (!hint.startsWith('account:') && bill)) {
        openSearchRef.current({ type: 'party' }, t);
        return;
      }
      const lineId = hint.startsWith('account:') ? Number(hint.slice(8)) : (lines.find(l => !l.account) || lines[lines.length - 1]).id;
      openSearchRef.current({ type: 'account', lineId }, t);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // ---------------------------------------------------------------------------------------
  // New / save
  // ---------------------------------------------------------------------------------------
  const handleNew = () => {
    setVoucherState(createBlankVoucherState());   // every new voucher starts in Bill-to-Bill again
    setAccountLines([blankAccountLine()]);
    setPaymentLines([blankPaymentLine()]);
    setBillParties([]);
    setBillDates({ from: '', to: '' });
    setBillRows([]);
    setPartyCredits([]);
    setBillsError('');
    setReceiving('');
    setReceivingSource('');
    setAllocMode('auto');
    setOnAccount(false);
    setSavedNumbers([]);
    setPrintRefs([]);
  };

  const handleReset = () => {
    handleNew();
    showToast('Form reset to fresh draft.', 'info');
  };

  const saveNormal = async () => {
    const partyName = typeof voucherState.party === 'object' && voucherState.party ? voucherState.party.name : (voucherState.party || 'General Party');
    const lines = [];
    // Receipt: Dr cash/bank (payment lines) / Cr accounts. Payment and Contra: Dr accounts /
    // Cr cash/bank — for a contra the account line is the cash/bank account receiving the transfer.
    tickedLines.forEach(l => {
      const amt = num(l.amount);
      if (l.account && amt > 0) {
        lines.push({
          account: l.account.id,
          debit: isReceipt ? 0 : amt,
          credit: isReceipt ? amt : 0,
          memo: [l.narration, l.refNo && `Ref ${l.refNo}`].filter(Boolean).join(' · '),
        });
      }
    });
    paymentLines.forEach(p => {
      const amt = num(p.amount);
      if (amt > 0) {
        lines.push({
          account: p.payMode === 'Cash' ? (cashAccount?.id || '1001') : bankFor(p),
          debit: isReceipt ? amt : 0,
          credit: isReceipt ? 0 : amt,
          memo: `${methodOf(p.payMode)}${p.refNo ? ` ${p.refNo}` : ''}${p.payMode !== 'Cash' && p.refDate ? ` (${p.refDate})` : ''}`,
          ...(isChequeLine(p) ? { cheque: chequePayload(p.cheque) } : {}),
        });
      }
    });
    const saved = await onSaveVoucher({
      voucher_type_code: voucherPrefix,
      date: voucherState.date,
      narration: voucherState.narration || `${voucherTitle} — ${partyName}`,
      reference_no: partyName,
      reference: voucherState.reference.trim(),
      idempotency_key: voucherState.idempotencyKey,
      lines,
    });
    if (saved) {
      setVoucherState(prev => ({ ...prev, isSaved: true, voucherNo: saved.entry_number }));
      setPrintRefs([saved.id ? { id: saved.id } : { number: saved.entry_number }]);
    }
  };

  const toPayment = (p, amount) => ({
    method: methodOf(p.payMode),
    amount: round2(amount).toFixed(2),
    bank_account: p.payMode === 'Cash' ? null : (bankFor(p) || null),
    ref_no: p.refNo || '',
    ref_date: p.payMode === 'Cash' ? null : (p.refDate || null),
    // Same ref on every piece: a cheque spread over several parties is saved as one cheque.
    ...(isChequeLine(p) ? { cheque: chequePayload(p.cheque, p.id) } : {}),
  });

  // One settlement per party, in the order the parties were picked. The pay-mode lines are spread
  // over them in order (Cash first, then Bank, ...), so every party's own total still reconciles.
  const buildSettlements = () => {
    const single = billParties.length === 1;
    const groups = billParties
      .map(party => ({ party, bills: selectedBills.filter(r => r.partyKey === `${party.kind}:${party.id}`) }))
      .filter(g => g.bills.length || (single && onAccountAmount > 0));
    const pays = paymentLines.filter(p => num(p.amount) > 0).map(p => ({ line: p, left: round2(num(p.amount)) }));
    let i = 0;
    return groups.map(({ party, bills }) => {
      const extra = single ? onAccountAmount : 0;
      let left = round2(bills.reduce((t, r) => t + num(r.amount), 0) + extra);
      const payments = [];
      while (left > 0.004 && i < pays.length) {
        const take = round2(Math.min(left, pays[i].left));
        if (take > 0) payments.push(toPayment(pays[i].line, take));
        left = round2(left - take);
        pays[i].left = round2(pays[i].left - take);
        if (pays[i].left <= 0.004) i += 1;
      }
      return {
        party_kind: party.kind,
        party: party.id,
        date: voucherState.date,
        // Bill-to-bill receipts are booked as receipt rows with no reference column: the Reference No rides in the narration.
        narration: [voucherState.reference.trim() && `Ref ${voucherState.reference.trim()}`, voucherState.narration].filter(Boolean).join(' · '),
        idempotency_key: groups.length > 1 ? `${voucherState.idempotencyKey}:${party.id}` : voucherState.idempotencyKey,
        allocations: bills.map(r => ({ bill: r.id, amount: round2(num(r.amount)).toFixed(2), narration: r.narration || '' })),
        on_account: round2(extra).toFixed(2),
        payments,
      };
    });
  };

  const saveBills = async () => {
    const items = buildSettlements();
    try {
      let numbers, duplicate, failed = [], journals = [];
      if (items.length === 1) {
        const res = await finPost(isReceipt ? 'settlements/receipt/' : 'settlements/payment/', items[0]);
        numbers = [isReceipt ? res.number : res.entry_number];
        duplicate = res.duplicate;
        failed = res.failed || [];
        journals = res.journals || [];
      } else {
        const res = await finPost(`settlements/batch/${voucherPrefix.toLowerCase()}/`, { settlements: items });
        const results = res.results || [];
        numbers = results.map(r => (isReceipt ? r.number : r.entry_number));
        duplicate = res.duplicate;
        failed = results.flatMap(r => r.failed || []);
        journals = results.flatMap(r => r.journals || []);
      }
      const number = numbers.join(', ');
      setVoucherState(prev => ({ ...prev, isSaved: true, voucherNo: number }));
      setSavedNumbers(numbers.filter(Boolean));
      // Receipts are booked as receipt rows whose journals carry their own numbers.
      setPrintRefs((isReceipt ? journals : numbers).filter(Boolean).map(n => ({ number: n })));
      if (duplicate) showToast(`${number} was already saved — nothing was posted twice.`, 'info');
      else if (isReceipt && failed.length) {
        showToast(`${number} saved, but ${failed.length} receipt(s) could not be booked yet: ${failed[0].error} (see Accounting Integration).`, 'warning');
      } else {
        const who = items.length > 1 ? ` for ${items.length} parties` : '';
        const detail = isReceipt && journals.length && journals.length <= 4 ? ` (${journals.join(', ')})` : '';
        const advance = onAccountAmount > 0 ? ` + ${money(onAccountAmount)} on account` : '';
        showToast(`${voucherTitle} ${number} posted against ${selectedBills.length} bill(s)${advance}${who}${detail}.`, 'success');
      }
      onPosted?.();
      loadDueBills(billParties);
    } catch (e) {
      showToast(apiError(e, 'The voucher could not be posted.'), 'error');
    }
  };

  const handleSave = async () => {
    if (saving || locked) return;
    if (!isValid) { showToast(problems[0], 'error'); return; }
    setSaving(true);
    try {
      await (isBill ? saveBills() : saveNormal());
    } finally {
      setSaving(false);
    }
  };

  // ---------------------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------------------
  const accountColumns = [
    { key: 'code', label: 'Account Code', mono: true, width: 130 },
    { key: 'name', label: 'Account Name' },
    { key: 'main_account', label: 'Main Account' },
    { key: 'account_type', label: 'Type', width: 100 },
    { key: 'description', label: 'Narration', render: (a) => <Typography variant="body2" noWrap sx={{ maxWidth: 220 }} title={a.description}>{a.description || '—'}</Typography> },
    { key: 'current_balance', label: 'Balance', align: 'right', render: (a) => money(a.current_balance) },
  ];
  const partyColumns = [
    ...(isReceipt ? [{ key: 'kind', label: 'Type', width: 90, render: (p) => PARTY_KIND_LABEL[p.kind] }] : []),
    { key: 'code', label: `${isReceipt ? 'Customer' : 'Supplier'} Code`, mono: true, width: 130 },
    { key: 'name', label: `${isReceipt ? 'Customer' : 'Supplier'} Name` },
    { key: 'mobile', label: 'Mobile' },
    { key: 'area', label: 'Area' },
    { key: 'open_bills', label: 'Bills', align: 'right', width: 60 },
    { key: 'outstanding', label: 'Outstanding Balance', align: 'right', render: (p) => <b>{money(p.outstanding)}</b> },
  ];

  const allBillsTicked = billRows.length > 0 && billRows.every(r => r.selected);
  const totalDue = round2(billRows.reduce((t, r) => t + num(r.due), 0));
  const allLinesTicked = accountLines.length > 0 && accountLines.every(l => l.selected);
  const multiParty = billParties.length > 1;
  const partyFieldText = !billParties.length ? ''
    : billParties.length === 1 ? `${billParties[0].name}${billParties[0].code ? ` (${billParties[0].code})` : ''}`
      : `${billParties.length} parties: ${billParties.slice(0, 3).map(p => p.name).join(', ')}${billParties.length > 3 ? '…' : ''}`;
  const partiesOutstanding = billParties.reduce((t, p) => t + num(p.outstanding), 0);
  const partyHelperText = !billParties.length ? ' '
    : billParties.length === 1 ? `${PARTY_KIND_LABEL[billParties[0].kind]} · Outstanding ${money(billParties[0].outstanding)}`
      : `Outstanding ${money(partiesOutstanding)}`;
  const datesText = billDates.from || billDates.to
    ? `Bills ${billDates.from ? `from ${formatDate(billDates.from)}` : ''}${billDates.to ? ` to ${formatDate(billDates.to)}` : ''}` : '';
  const cellInput = { '& .MuiInputBase-input': { py: 0.75 } };
  // Cheque lines take a Cheque Number / Cheque Date in the Ref columns; Bank / UPI lines keep a Ref No.
  const hasChequeLine = paymentLines.some(isChequeLine);
  const hasRefLine = paymentLines.some(p => p.payMode !== 'Cash' && !isChequeLine(p));
  const refHeader = hasChequeLine ? (hasRefLine ? 'Cheque Number / Ref No' : 'Cheque Number') : 'Ref / Instrument No';
  const refDateHeader = hasChequeLine ? (hasRefLine ? 'Cheque / Ref Date' : 'Cheque Date') : 'Ref Date';

  return (
    <Box ref={rootRef}>
      {/* 1. STICKY TOP ACTION TOOLBAR */}
      <Paper elevation={0} variant="outlined" sx={{ position: 'sticky', top: 0, zIndex: 100, p: 1.5, mb: 3, borderRadius: 3, bgcolor: '#ffffff', borderColor: '#e2e8f0', boxShadow: '0 2px 8px rgba(0, 0, 0, 0.04)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 1.5 }}>
        <Stack direction="row" spacing={1.5} alignItems="center">
          <Chip label={`${voucherTitle} (${voucherPrefix})`} sx={{ backgroundColor: voucherColorHex, color: '#ffffff', fontWeight: 850, fontSize: '0.875rem' }} />
          <Typography variant="subtitle2" color="text.secondary" fontWeight={700}>
            {locked ? `✅ Posted ${voucherState.voucherNo}` : '📝 Unsaved Draft'}
          </Typography>
          <Tooltip title={isBill ? `F1: search ${billPartyLabel.toLowerCase()}` : 'F1 on Account Code / Name: search accounts'}>
            <Chip size="small" variant="outlined" label="F1 Search" sx={{ fontWeight: 700 }} />
          </Tooltip>
        </Stack>
        <Stack direction="row" spacing={1} flexWrap="wrap" gap={1}>
          <Button variant="outlined" size="small" startIcon={<AddIcon />} onClick={handleNew}>New</Button>
          <Button variant="contained" size="small" startIcon={<CheckIcon />} disabled={!isValid || saving || locked} onClick={handleSave}
            sx={{ backgroundColor: voucherColorHex, fontWeight: 800, '&:hover': { backgroundColor: voucherColorHex } }}>
            Save
          </Button>
          {locked && isBill && savedNumbers.length > 0 && (
            <Button variant="outlined" size="small" startIcon={<BreakdownIcon />} onClick={() => setBreakdown({ number: savedNumbers[0] })}
              sx={{ fontWeight: 700 }}>
              {savedNumbers.length > 1 ? `Settlement Breakdown (${savedNumbers.length})` : 'Settlement Breakdown'}
            </Button>
          )}
          <Tooltip title={locked ? 'Print the voucher with the bank account details (masked)' : 'Save the voucher first'}>
            <span>
              <Button variant="outlined" size="small" startIcon={<PrintIcon />} disabled={!locked} data-vf-action="print"
                onClick={() => (printRefs.length ? printVoucher(printRefs) : window.print())}>Print</Button>
            </span>
          </Tooltip>
          {canViewFullAccountNumber(user) && (
            <Button variant="text" size="small" onClick={() => setPrintOptions(true)} sx={{ fontWeight: 700, textTransform: 'none' }}>Print Options</Button>
          )}
          <Button variant="outlined" size="small" startIcon={<RefreshIcon />} onClick={handleReset}>Refresh</Button>
        </Stack>
      </Paper>

      {/* 2. HEADER SECTION */}
      <Card variant="outlined" sx={{ p: 3, mb: 3, borderRadius: 4, bgcolor: '#ffffff' }}>
        <Typography variant="subtitle1" fontWeight={850} sx={{ mb: 2 }}>Voucher Header Information</Typography>
        <Grid container spacing={2} alignItems="center">
          <Grid item xs={12} sm={6} md={3}>
            <TextField fullWidth size="small" label="Voucher No (Auto)" value={voucherState.voucherNo || 'Assigned when posted'} InputProps={{ readOnly: true }} sx={{ bgcolor: '#f8fafc' }} />
          </Grid>
          <Grid item xs={12} sm={6} md={3}>
            <TextField type="date" fullWidth size="small" label="Date *" value={voucherState.date} disabled={locked}
              onChange={(e) => setVoucherState(prev => ({ ...prev, date: e.target.value }))} InputLabelProps={{ shrink: true }} />
          </Grid>
          <Grid item xs={12} sm={6} md={3}>
            {isBill ? (
              <TextField
                fullWidth size="small" label={`${billPartyLabel} *`} placeholder="Press F1 to search"
                value={partyFieldText}
                data-vf-f1="party"
                inputProps={{ readOnly: true, 'data-vf': 'party' }}
                onKeyDown={(e) => { if (e.key === 'Enter' && !billParties.length) { e.preventDefault(); openSearch({ type: 'party' }, e.target); } }}
                onDoubleClick={(e) => openSearch({ type: 'party' }, e.target)}
                helperText={partyHelperText}
                InputProps={{
                  endAdornment: (
                    <InputAdornment position="end">
                      <Tooltip title="Search (F1)">
                        <span><IconButton size="small" edge="end" disabled={locked} onClick={(e) => openSearch({ type: 'party' }, e.currentTarget)} aria-label={`Search ${billPartyLabel}`}><SearchIcon fontSize="small" /></IconButton></span>
                      </Tooltip>
                    </InputAdornment>
                  ),
                }}
              />
            ) : (
              <Autocomplete
                options={partiesList}
                disabled={locked}
                getOptionLabel={(option) => (typeof option === 'string' ? option : `${option.name || ''} ${option.code ? `(${option.code})` : ''}`)}
                value={voucherState.party}
                onChange={(e, newVal) => setVoucherState(prev => ({ ...prev, party: newVal }))}
                renderInput={(params) => <TextField {...params} label={partyLabel} placeholder="Search party..." size="small" />}
              />
            )}
          </Grid>
          <Grid item xs={12} sm={6} md={3}>
            {!isContra && billSettlementOn && (
              <Box>
                <Typography variant="caption" fontWeight={700} color="text.secondary" sx={{ display: 'block', mb: 0.5 }}>
                  {voucherPrefix} Mode
                </Typography>
                <ToggleButtonGroup
                  exclusive fullWidth size="small" disabled={locked}
                  value={voucherState.mode === 'Bill to Bill' ? 'Bill to Bill' : 'Normal'}
                  onChange={(e, val) => { if (val) setVoucherState(prev => ({ ...prev, mode: val })); }}
                  aria-label={`${voucherPrefix} mode`}
                  sx={{
                    '& .MuiToggleButton-root': { textTransform: 'none', fontWeight: 600, fontSize: '0.75rem', py: 0.5, color: 'text.secondary' },
                    '& .MuiToggleButton-root.Mui-selected': { fontWeight: 800, color: 'text.primary', bgcolor: '#e2e8f0' },
                    '& .MuiToggleButton-root.Mui-selected:hover': { bgcolor: '#cbd5e1' },
                  }}
                >
                  <ToggleButton value="Normal">
                    <Tooltip title="Plain account entry (on-account / non bill-wise)"><span>Normal</span></Tooltip>
                  </ToggleButton>
                  <ToggleButton value="Bill to Bill">
                    <Tooltip title="Settle the party's pending bills"><span>Bill to Bill</span></Tooltip>
                  </ToggleButton>
                </ToggleButtonGroup>
              </Box>
            )}
          </Grid>
          <Grid item xs={12} sm={6} md={3}>
            <TextField fullWidth size="small" label="Reference No" value={voucherState.reference} disabled={locked}
              placeholder="Bill / document / instrument no" inputProps={{ maxLength: 80 }}
              onChange={(e) => setVoucherState(prev => ({ ...prev, reference: e.target.value }))} />
          </Grid>
          <Grid item xs={12} sm={6} md={9}>
            <TextField fullWidth size="small" label="Narration" value={voucherState.narration} disabled={locked}
              placeholder={`${voucherTitle} narration (optional)`}
              onChange={(e) => setVoucherState(prev => ({ ...prev, narration: e.target.value }))} />
          </Grid>
        </Grid>
      </Card>

      {/* 3A. NORMAL MODE: ACCOUNT GRID */}
      {!isBill && (
        <Card variant="outlined" sx={{ borderRadius: 4, overflow: 'hidden', mb: 3 }}>
          <Box sx={{ p: 2, px: 3, bgcolor: '#f8fafc', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
            <Typography variant="subtitle1" fontWeight={850}>
              Account Lines ({isReceipt ? 'Credit Accounts' : isPayment ? 'Debit Accounts' : 'Transfer To — Destination Cash/Bank Account'})
            </Typography>
            <Button size="small" variant="contained" startIcon={<AddIcon />} onClick={handleAddAccountLine} disabled={locked} sx={{ backgroundColor: '#2563eb', fontWeight: 700 }}>
              Add Line
            </Button>
          </Box>
          <TableContainer component={Paper} elevation={0} sx={{ overflowX: 'auto' }}>
            <Table sx={{ minWidth: 900 }} size="small">
              <TableHead sx={{ bgcolor: '#f1f5f9' }}>
                <TableRow>
                  <TableCell sx={{ fontWeight: 700, width: 150 }}>Account Code</TableCell>
                  <TableCell sx={{ fontWeight: 700, minWidth: 220 }}>Account Name *</TableCell>
                  <TableCell sx={{ fontWeight: 700, minWidth: 150 }}>Main Account</TableCell>
                  <TableCell sx={{ fontWeight: 700, minWidth: 180 }}>Narration</TableCell>
                  <TableCell padding="checkbox">
                    <Tooltip title="Only ticked lines are posted">
                      <Checkbox size="small" checked={allLinesTicked} indeterminate={!allLinesTicked && accountLines.some(l => l.selected)}
                        disabled={locked} onChange={(e) => toggleAllLines(e.target.checked)} inputProps={{ 'aria-label': 'Select all account lines' }} />
                    </Tooltip>
                  </TableCell>
                  <TableCell sx={{ fontWeight: 700, minWidth: 120 }}>Ref No</TableCell>
                  <TableCell sx={{ fontWeight: 700, width: 150 }} align="right">Amount *</TableCell>
                  <TableCell sx={{ fontWeight: 700, width: 50 }} align="center">Act</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {accountLines.map((line) => {
                  const badCode = !!line.accountCode && !line.account;
                  return (
                    <TableRow key={line.id} selected={line.selected}>
                      <TableCell data-vf-f1={`account:${line.id}`}>
                        <TextField size="small" fullWidth value={line.accountCode} placeholder="Code / F1" disabled={locked} error={badCode}
                          inputProps={{ 'data-vf': `code-${line.id}`, style: { fontFamily: 'monospace', fontWeight: 700 } }}
                          onChange={(e) => setLine(line.id, { accountCode: e.target.value })}
                          onBlur={() => resolveTypedCode(line)}
                          sx={cellInput} />
                      </TableCell>
                      <TableCell data-vf-f1={`account:${line.id}`}>
                        <TextField size="small" fullWidth value={line.accountName} placeholder="Press F1 to search accounts" disabled={locked}
                          inputProps={{ readOnly: true, 'data-vf': `name-${line.id}` }}
                          onDoubleClick={(e) => openSearch({ type: 'account', lineId: line.id }, e.target)}
                          onKeyDown={(e) => { if (e.key === 'Enter' && !line.account) { e.preventDefault(); openSearch({ type: 'account', lineId: line.id }, e.target); } }}
                          sx={cellInput}
                          InputProps={{
                            endAdornment: (
                              <InputAdornment position="end">
                                <IconButton size="small" edge="end" tabIndex={-1} disabled={locked} aria-label="Search accounts"
                                  onClick={(e) => openSearch({ type: 'account', lineId: line.id }, e.currentTarget)}>
                                  <SearchIcon fontSize="small" />
                                </IconButton>
                              </InputAdornment>
                            ),
                          }} />
                      </TableCell>
                      <TableCell>
                        {line.mainAccount ? <Chip label={line.mainAccount} size="small" variant="outlined" sx={{ fontWeight: 600 }} /> : <Typography variant="body2" color="text.disabled">—</Typography>}
                      </TableCell>
                      <TableCell>
                        <TextField size="small" fullWidth placeholder="Line narration..." value={line.narration} disabled={locked}
                          inputProps={{ 'data-vf': `narration-${line.id}` }} sx={cellInput}
                          onChange={(e) => setLine(line.id, { narration: e.target.value })} />
                      </TableCell>
                      <TableCell padding="checkbox">
                        <Checkbox size="small" checked={line.selected} disabled={locked} onChange={(e) => setLine(line.id, { selected: e.target.checked })}
                          inputProps={{ 'aria-label': `Select ${line.accountName || 'line'}` }} />
                      </TableCell>
                      <TableCell>
                        <TextField size="small" fullWidth placeholder="Bill/Ref #" value={line.refNo} disabled={locked} sx={cellInput}
                          onChange={(e) => setLine(line.id, { refNo: e.target.value })} />
                      </TableCell>
                      <TableCell align="right">
                        <TextField type="number" size="small" value={line.amount} disabled={locked}
                          inputProps={{ min: 0, step: '0.01', 'data-vf': `amount-${line.id}` }}
                          onChange={(e) => setLine(line.id, { amount: e.target.value, selected: num(e.target.value) > 0 })}
                          sx={{ width: 140, ...cellInput, '& .MuiInputBase-input': { textAlign: 'right', fontWeight: 700, py: 0.75 } }} />
                      </TableCell>
                      <TableCell align="center">
                        <IconButton size="small" color="error" disabled={locked || accountLines.length <= 1} onClick={() => handleRemoveAccountLine(line.id)} aria-label="Remove line">
                          <DeleteIcon fontSize="small" />
                        </IconButton>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </TableContainer>
        </Card>
      )}

      {/* 3B. BILL TO BILL MODE: DUE BILLS GRID */}
      {isBill && (
        <Card variant="outlined" sx={{ borderRadius: 4, overflow: 'hidden', mb: 3 }}>
          <Box sx={{ p: 2, px: 3, bgcolor: '#f8fafc', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
            <Typography variant="subtitle1" fontWeight={850}>
              {isReceipt ? 'Outstanding Sales Bills' : 'Outstanding Purchase Bills'}
              {billParties.length === 1 ? ` — ${billParties[0].name}` : multiParty ? ` — ${billParties.length} parties` : ''}
            </Typography>
            <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
              <TextField type="date" size="small" label="Bill From" value={billDates.from} disabled={locked} InputLabelProps={{ shrink: true }}
                inputProps={{ 'data-vf': 'bill-from', max: billDates.to || undefined }} sx={{ width: 160, bgcolor: '#fff' }}
                onChange={(e) => setBillDates(d => ({ ...d, from: e.target.value }))} />
              <TextField type="date" size="small" label="Bill To" value={billDates.to} disabled={locked} InputLabelProps={{ shrink: true }}
                inputProps={{ 'data-vf': 'bill-to', min: billDates.from || undefined }} sx={{ width: 160, bgcolor: '#fff' }}
                onChange={(e) => setBillDates(d => ({ ...d, to: e.target.value }))} />
              <Button size="small" variant="contained" startIcon={<LoadIcon />} onClick={() => loadDueBills()} disabled={locked || !billParties.length || billsLoading}
                sx={{ backgroundColor: '#2563eb', fontWeight: 700 }}>
                Load Due Bills
              </Button>
            </Stack>
          </Box>
          <Box sx={{ height: 4 }}>{billsLoading && <LinearProgress />}</Box>
          {billsError && <Alert severity="error" sx={{ m: 2 }}>{billsError}</Alert>}
          {partyCredits.map(c => (c.party.kind !== 'supplier' ? (
            <Alert key={c.party.id} severity="info" sx={{ mx: 2, mt: 1 }}
              action={<Button size="small" variant="outlined" disabled={locked} onClick={() => setAdjustFor(c.party)}>{c.party.kind === 'dealer' ? 'Apply Advance / Credit' : 'Apply Advance'}</Button>}>
              <b>{c.party.name}</b> {c.party.kind === 'dealer'
                ? <>has <b>{money(c.available)}</b> unused from advances / credit notes.</>
                : <>has paid <b>{money(c.available)}</b> in advance.</>} Apply it to these bills before taking more money.
            </Alert>
          ) : (
            <Alert key={c.party.id} severity="info" sx={{ mx: 2, mt: 1 }}
              action={<Button size="small" variant="outlined" disabled={locked} onClick={() => setAdjustFor(c.party)}>Adjust Credit</Button>}>
              <b>{c.party.name}</b> has <b>{money(c.available)}</b> unapplied credit ({c.count} return / advance / payment entr{c.count === 1 ? 'y' : 'ies'}).
              Adjust it against these bills before paying, so the same amount is not paid twice.
            </Alert>
          )))}
          <CreditAdjustDialog open={!!adjustFor} party={adjustFor} onClose={() => setAdjustFor(null)}
            onDone={() => loadDueBills()} />
          <TableContainer component={Paper} elevation={0} sx={{ maxHeight: 460 }}>
            {/* Fits one screen: account details ride in the bill number's tooltip, so no sideways scroll. */}
            <Table size="small" stickyHeader sx={{ '& .MuiTableCell-root': { px: 1 } }}>
              <TableHead>
                <TableRow>
                  <TableCell padding="checkbox" sx={{ bgcolor: '#f1f5f9' }}>
                    <Checkbox size="small" checked={allBillsTicked} indeterminate={!allBillsTicked && billRows.some(r => r.selected)}
                      disabled={locked || !billRows.length} onChange={(e) => toggleAllBills(e.target.checked)} inputProps={{ 'aria-label': 'Select all bills' }} />
                  </TableCell>
                  {multiParty && <TableCell sx={{ fontWeight: 700, bgcolor: '#f1f5f9' }}>Party</TableCell>}
                  <TableCell sx={{ fontWeight: 700, bgcolor: '#f1f5f9' }}>Bill No &amp; Date</TableCell>
                  <TableCell sx={{ fontWeight: 700, bgcolor: '#f1f5f9' }} align="right">Net Bill Amount</TableCell>
                  <TableCell sx={{ fontWeight: 700, bgcolor: '#f1f5f9' }} align="right">Previously Paid</TableCell>
                  <TableCell sx={{ fontWeight: 700, bgcolor: '#f1f5f9' }} align="right">Balance Due</TableCell>
                  <TableCell sx={{ fontWeight: 700, bgcolor: '#f1f5f9', width: 150 }} align="right">{isReceipt ? 'Amount to Receive' : 'Amount to Pay'}</TableCell>
                  <TableCell sx={{ fontWeight: 700, bgcolor: '#f1f5f9' }} align="right">Balance After</TableCell>
                  <TableCell sx={{ fontWeight: 700, bgcolor: '#f1f5f9' }}>Status</TableCell>
                  <TableCell sx={{ fontWeight: 700, bgcolor: '#f1f5f9', minWidth: 120 }}>Narration</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {billRows.map((r) => {
                  const over = num(r.amount) - num(r.due) > 0.005;
                  const after = round2(num(r.due) - num(r.amount));
                  const status = num(r.amount) <= 0 ? null : after <= 0.004 ? 'Closed' : 'Partial';
                  return (
                    <TableRow key={r.id} selected={r.selected}>
                      <TableCell padding="checkbox">
                        <Checkbox size="small" checked={r.selected} disabled={locked} onChange={(e) => toggleBill(r, e.target.checked)}
                          inputProps={{ 'aria-label': `Select ${r.number}` }} />
                      </TableCell>
                      {multiParty && <TableCell sx={{ fontWeight: 700, whiteSpace: 'nowrap', maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis' }} title={r.partyName}>{r.partyName}</TableCell>}
                      <TableCell sx={{ whiteSpace: 'nowrap' }}>
                        <Tooltip title={`${r.account_code} · ${r.account_name}${r.main_account ? ` (${r.main_account})` : ''}`}>
                          <Typography variant="body2" fontWeight={800} component="span">{r.number}</Typography>
                        </Tooltip>
                        {r.ref ? <Typography component="span" variant="caption" color="text.secondary"> · {r.ref}</Typography> : null}
                        <Typography variant="caption" color="text.secondary" display="block">{formatDate(r.date)}{r.due_date ? ` · due ${formatDate(r.due_date)}` : ''}</Typography>
                      </TableCell>
                      <TableCell align="right">{money(r.total)}</TableCell>
                      <TableCell align="right" sx={{ color: 'text.secondary' }}>{money(r.paid)}</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 800 }}>{money(r.due)}</TableCell>
                      <TableCell align="right">
                        <TextField type="number" size="small" value={r.amount} disabled={locked} error={over}
                          inputProps={{ min: 0, max: num(r.due), step: '0.01', 'data-vf': `bill-amount-${r.id}` }}
                          onChange={(e) => setBill(r.id, { amount: e.target.value, selected: num(e.target.value) > 0 })}
                          sx={{ width: 140, '& .MuiInputBase-input': { textAlign: 'right', fontWeight: 700, py: 0.75 } }} />
                      </TableCell>
                      <TableCell align="right" sx={{ fontWeight: 700, color: after > 0.004 ? 'warning.dark' : 'success.main' }}>{money(Math.max(after, 0))}</TableCell>
                      <TableCell>
                        {status
                          ? <Chip size="small" label={status} color={status === 'Closed' ? 'success' : 'warning'} sx={{ height: 20, fontWeight: 700 }} />
                          : <Typography variant="caption" color="text.secondary">Open</Typography>}
                      </TableCell>
                      <TableCell>
                        <TextField size="small" fullWidth value={r.narration} disabled={locked} placeholder="Narration..." sx={cellInput}
                          onChange={(e) => setBillRows(prev => prev.map(x => (x.id === r.id ? { ...x, narration: e.target.value } : x)))} />
                      </TableCell>
                    </TableRow>
                  );
                })}
                {!billRows.length && !billsLoading && (
                  <TableRow>
                    <TableCell colSpan={multiParty ? 10 : 9} align="center" sx={{ py: 4, color: 'text.secondary' }}>
                      {billParties.length ? `No outstanding bills loaded${datesText ? ` (${datesText.toLowerCase()})` : ''}. Press "Load Due Bills".` : `Select the ${billPartyLabel.toLowerCase()} (F1) to load their outstanding bills.`}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
              {billParties.length > 0 && (
                <TableBody sx={{ position: 'sticky', bottom: 0, zIndex: 2, bgcolor: '#f8fafc', '& .MuiTableCell-root': { borderTop: '2px solid #cbd5e1', fontWeight: 800 } }}>
                  <TableRow>
                    <TableCell />
                    {multiParty && <TableCell />}
                    <TableCell>Total · {billRows.length} bill(s)</TableCell>
                    <TableCell align="right">{money(billRows.reduce((t, r) => t + num(r.total), 0))}</TableCell>
                    <TableCell align="right">{money(billRows.reduce((t, r) => t + num(r.paid), 0))}</TableCell>
                    <TableCell align="right">{money(totalDue)}</TableCell>
                    <TableCell align="right">
                      <Tooltip title="Type the amount received / paid: it is spread over the bills oldest first (FIFO). Edit any row to allocate by hand.">
                        <TextField type="number" size="small" value={receiving} disabled={locked}
                          label={isReceipt ? 'Total Receiving Amount' : 'Total Paying Amount'} InputLabelProps={{ shrink: true }}
                          inputProps={{ min: 0, step: '0.01', 'data-vf': 'bill-total-receiving' }}
                          onChange={(e) => changeReceiving(e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); applyFifo(); focusSoon('[data-vf="pay-amount-0"]'); } }}
                          sx={{ width: 150, bgcolor: '#fff', '& .MuiInputBase-input': { textAlign: 'right', fontWeight: 800, py: 0.75 } }} />
                      </Tooltip>
                    </TableCell>
                    <TableCell align="right">{money(Math.max(round2(totalDue - totalAllocated), 0))}</TableCell>
                    <TableCell colSpan={2}>
                      {hasReceiving && (
                        <Chip size="small" label={`Unallocated: ${money(unallocated)}`}
                          color={Math.abs(unallocated) < 0.005 ? 'success' : unallocated > 0 && onAccount ? 'warning' : 'error'} sx={{ fontWeight: 800 }} />
                      )}
                    </TableCell>
                  </TableRow>
                </TableBody>
              )}
            </Table>
          </TableContainer>
          {billParties.length > 0 && (
            <Stack direction="row" spacing={2} alignItems="center" flexWrap="wrap" useFlexGap sx={{ px: 2, py: 1, borderTop: '1px solid #e2e8f0', bgcolor: '#f8fafc' }}>
              {multiParty && <Typography variant="body2" fontWeight={700}>Parties: {billParties.length}</Typography>}
              {datesText && <Typography variant="body2" fontWeight={700} color="text.secondary">{datesText}</Typography>}
              <Typography variant="body2" fontWeight={800} color="primary.main">Allocated: {selectedBills.length} bill(s) · {money(totalAllocated)}</Typography>
              <Chip size="small" variant="outlined" label={allocMode === 'auto' ? 'Auto FIFO (oldest first)' : 'Manual allocation'} sx={{ fontWeight: 700 }} />
              <Button size="small" variant="outlined" startIcon={<FifoIcon />} disabled={locked || !hasReceiving || !billRows.length}
                onClick={() => applyFifo()} sx={{ fontWeight: 700 }}>
                Auto-allocate FIFO
              </Button>
              <Tooltip title={multiParty ? 'Available with one party selected' : `${isReceipt ? 'Received' : 'Paid'} beyond the ticked bills stays on the party's account as an advance.`}>
                <span>
                  <FormControlLabel sx={{ m: 0 }} disabled={locked || multiParty}
                    control={<Checkbox size="small" checked={onAccount} onChange={(e) => setOnAccount(e.target.checked)} />}
                    label={<Typography variant="body2" fontWeight={700}>Keep as Advance / On Account{onAccountAmount > 0 ? ` (${money(onAccountAmount)})` : ''}</Typography>} />
                </span>
              </Tooltip>
            </Stack>
          )}
        </Card>
      )}

      {/* 4. PAYMENT MODE SECTION */}
      <Card variant="outlined" sx={{ borderRadius: 4, overflow: 'hidden', mb: 4 }}>
        <Box sx={{ p: 2, px: 3, bgcolor: '#f8fafc', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
          <Typography variant="subtitle1" fontWeight={850}>
            Payment Mode & Split Payments ({isReceipt ? 'Inflow Settlement' : isPayment ? 'Outflow Settlement' : 'Transfer Details'})
          </Typography>
          <Stack direction="row" spacing={1}>
            <Button size="small" variant="outlined" onClick={fillBalance} disabled={locked || voucherTotal <= 0 || isBalanced} sx={{ fontWeight: 700 }}>
              Fill Balance
            </Button>
            <Button size="small" variant="outlined" startIcon={<AddIcon />} disabled={locked} onClick={() => setPaymentLines(prev => [...prev, blankPaymentLine()])} sx={{ fontWeight: 700 }}>
              Add Payment
            </Button>
          </Stack>
        </Box>
        <TableContainer component={Paper} elevation={0} sx={{ overflowX: 'auto' }}>
          <Table sx={{ minWidth: 850 }} size="small">
            <TableHead sx={{ bgcolor: '#f1f5f9' }}>
              <TableRow>
                <TableCell sx={{ fontWeight: 700, minWidth: 140 }} align="right">Amount *</TableCell>
                <TableCell sx={{ fontWeight: 700, minWidth: 150 }}>Pay Mode *</TableCell>
                <TableCell sx={{ fontWeight: 700, minWidth: 160 }}>{refHeader}</TableCell>
                <TableCell sx={{ fontWeight: 700, minWidth: 140 }}>{refDateHeader}</TableCell>
                <TableCell sx={{ fontWeight: 700, minWidth: 220 }}>
                  {isReceipt ? 'Received In (Bank Account)' : isPayment ? 'Paid From (Bank Account)' : 'Transfer From (Source Bank)'} * <Typography component="span" variant="caption" color="text.secondary">(non-cash)</Typography>
                </TableCell>
                <TableCell sx={{ fontWeight: 700, width: 50 }} align="center">Act</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {paymentLines.map((line, lineIndex) => (
                <React.Fragment key={line.id}>
                <TableRow sx={isChequeLine(line) ? { '& > td': { borderBottom: 'none' } } : undefined}>
                  <TableCell align="right">
                    <TextField type="number" size="small" value={line.amount} disabled={locked} inputProps={{ min: 0, step: '0.01', 'data-vf': `pay-amount-${lineIndex}` }}
                      onChange={(e) => setPayment(line.id, { amount: e.target.value })}
                      sx={{ width: 140, '& .MuiInputBase-input': { textAlign: 'right', fontWeight: 700, py: 0.75 } }} />
                  </TableCell>
                  <TableCell>
                    <TextField select size="small" fullWidth value={line.payMode} disabled={locked}
                      sx={{ '& .MuiSelect-select': { py: 0.75 } }}
                      onChange={(e) => changePayMode(line, e.target.value)}>
                      {PAY_MODES.map(m => <MenuItem key={m.value} value={m.value}>{m.label}</MenuItem>)}
                    </TextField>
                  </TableCell>
                  <TableCell>
                    {isChequeLine(line) ? (
                      <TextField size="small" fullWidth required disabled={locked} placeholder="Cheque Number *" value={line.cheque?.chequeNumber || ''}
                        error={!locked && num(line.amount) > 0 && !String(line.cheque?.chequeNumber || '').trim()} sx={cellInput}
                        inputProps={{ maxLength: 40, 'data-vf': `cheque-no-${line.id}`, style: { fontFamily: 'monospace', fontWeight: 700 } }}
                        onChange={(e) => setCheque(line, { chequeNumber: e.target.value })} />
                    ) : (
                      <TextField size="small" fullWidth disabled={locked} value={line.refNo} sx={cellInput}
                        placeholder={line.payMode === 'Cash' ? 'Ref No' : `${REF_HINT[line.payMode] || 'Ref No'} (optional)`}
                        onChange={(e) => setPayment(line.id, { refNo: e.target.value })} />
                    )}
                  </TableCell>
                  <TableCell>
                    {isChequeLine(line) ? (
                      <TextField type="date" size="small" fullWidth required disabled={locked} title="Cheque Date (Issue Date)"
                        value={line.cheque?.chequeDate || ''} sx={cellInput} inputProps={{ 'aria-label': 'Cheque Date (Issue Date)' }}
                        error={!locked && num(line.amount) > 0 && !line.cheque?.chequeDate}
                        onChange={(e) => setCheque(line, { chequeDate: e.target.value })} />
                    ) : (
                      <TextField type="date" size="small" fullWidth value={line.refDate} disabled={locked || line.payMode === 'Cash' || isChequeLine(line)} sx={cellInput}
                        onChange={(e) => setPayment(line.id, { refDate: e.target.value })} />
                    )}
                  </TableCell>
                  <TableCell>
                    {line.payMode === 'Cash' ? (
                      <Typography variant="body2" color="text.secondary">{cashAccount ? `${cashAccount.code} - ${cashAccount.name}` : 'N/A (Cash)'}</Typography>
                    ) : (
                      <PaymentModeDetails compact required={num(line.amount) > 0} method={methodOf(line.payMode)} bankAccount={line.bankAccount} disabled={locked}
                        onBankAccountChange={(id) => setPayment(line.id, { bankAccount: id })} />
                    )}
                  </TableCell>
                  <TableCell align="center">
                    {/* The only row can't be deleted, except a Cheque row: that resets it to a blank Cash line. */}
                    <Tooltip title={paymentLines.length > 1 ? 'Delete this payment row' : isChequeLine(line) ? 'Remove the cheque and clear this row' : ''}>
                      <span>
                        <IconButton size="small" color="error" disabled={locked || (paymentLines.length <= 1 && !isChequeLine(line))} aria-label="Delete payment row"
                          onClick={() => removePaymentLine(line.id)}>
                          <DeleteIcon fontSize="small" />
                        </IconButton>
                      </span>
                    </Tooltip>
                  </TableCell>
                </TableRow>
                {isChequeLine(line) && (
                  <TableRow>
                    <TableCell colSpan={6} sx={{ pt: 1, pb: 1.5, bgcolor: '#f8fafc', borderTop: '1px dashed #e2e8f0' }}>
                      <Typography variant="caption" fontWeight={800} color="text.secondary" sx={{ display: 'block', mb: 1.5 }}>
                        CHEQUE DETAILS — {isReceipt ? 'received from the party' : 'issued to the party'}
                      </Typography>
                      {/* One fixed grid: every field the same height with its label on the border. */}
                      <Box sx={{
                        display: 'grid', gap: 1.5, alignItems: 'center',
                        gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))', lg: '1.2fr 1fr 0.9fr 1fr 1.2fr 1.4fr auto' },
                        '& .MuiTextField-root': { bgcolor: '#fff' }, '& .MuiInputBase-input': { py: 0.75 },
                      }}>
                        <TextField size="small" fullWidth disabled={locked} label="Bank Name" value={line.cheque?.bankName || ''}
                          InputLabelProps={{ shrink: true }} placeholder={isReceipt ? "Party's bank (drawn on)" : 'Your bank'} inputProps={{ maxLength: 150 }}
                          onChange={(e) => setCheque(line, { bankName: e.target.value })} />
                        <TextField size="small" fullWidth disabled={locked} label="Bank Branch" value={line.cheque?.bankBranch || ''}
                          InputLabelProps={{ shrink: true }} placeholder="Branch (optional)" inputProps={{ maxLength: 120 }}
                          onChange={(e) => setCheque(line, { bankBranch: e.target.value })} />
                        <TextField type="number" size="small" fullWidth required disabled={locked} label="Amount" value={line.amount}
                          InputLabelProps={{ shrink: true }} inputProps={{ min: 0, step: '0.01', style: { textAlign: 'right', fontWeight: 700 } }}
                          onChange={(e) => setPayment(line.id, { amount: e.target.value })} />
                        <TextField type="date" size="small" fullWidth disabled={locked} label="Deposited Date" value={line.cheque?.depositedDate || ''}
                          InputLabelProps={{ shrink: true }} inputProps={{ min: line.cheque?.chequeDate || undefined }}
                          error={!!line.cheque?.depositedDate && !!line.cheque?.chequeDate && line.cheque.depositedDate < line.cheque.chequeDate}
                          onChange={(e) => setCheque(line, { depositedDate: e.target.value })} />
                        <TextField size="small" fullWidth disabled={locked} label={isReceipt ? 'Drawer Name' : 'Payee Name'} value={line.cheque?.partyName || ''}
                          InputLabelProps={{ shrink: true }} placeholder={currentPartyName || 'Defaults to the voucher party'} inputProps={{ maxLength: 200 }}
                          onChange={(e) => setCheque(line, { partyName: e.target.value })} />
                        <TextField size="small" fullWidth disabled={locked} label="Remarks" value={line.cheque?.remarks || ''}
                          InputLabelProps={{ shrink: true }} placeholder="Notes (optional)" inputProps={{ maxLength: 500 }}
                          onChange={(e) => setCheque(line, { remarks: e.target.value })} />
                        <Stack direction="row" spacing={0.75} alignItems="center" justifyContent="flex-end" sx={{ minWidth: 150 }}>
                          <Tooltip title={line.cheque?.chequeDate ? `Days left to the ${line.cheque.depositedDate ? 'deposit' : 'cheque'} date` : ''}>
                            <span><DaysLeftChip days={chequeDaysLeft(line.cheque)} /></span>
                          </Tooltip>
                          {locked ? (
                            <Tooltip title="Edit this cheque's details (also updates the Cheque Register)">
                              <Button size="small" variant="outlined" startIcon={<EditIcon fontSize="small" />} sx={{ fontWeight: 700, whiteSpace: 'nowrap' }}
                                aria-label="Edit cheque details" onClick={() => editSavedCheque(line)}>
                                Edit
                              </Button>
                            </Tooltip>
                          ) : (
                            <Tooltip title="Clear the cheque details">
                              <span>
                                <IconButton size="small" color="warning" aria-label="Clear cheque details" onClick={() => clearCheque(line)}>
                                  <ClearIcon fontSize="small" />
                                </IconButton>
                              </span>
                            </Tooltip>
                          )}
                        </Stack>
                      </Box>
                    </TableCell>
                  </TableRow>
                )}
                </React.Fragment>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
        {bankCards.length > 0 && (
          <Box sx={{ p: 2, px: 3, borderTop: '1px solid #e2e8f0', bgcolor: '#f8fafc' }} data-vf-bank-details>
            <Stack direction="row" spacing={1} alignItems="baseline" flexWrap="wrap" sx={{ mb: 1.25 }}>
              <Typography variant="subtitle2" fontWeight={850}>Bank Account Details — verify before saving</Typography>
              {!isContra && currentPartyName && (
                <Typography variant="caption" color="text.secondary">
                  {isReceipt ? 'Received from' : 'Payee'}: <b>{currentPartyName}</b> (the party — not necessarily the account holder)
                </Typography>
              )}
            </Stack>
            <Box sx={{ display: 'grid', gap: 1.5, gridTemplateColumns: { xs: '1fr', md: 'repeat(auto-fill, minmax(300px, 1fr))' } }}>
              {bankCards.map((c) => (
                <BankAccountDetailsCard key={c.key} bank={c.bank} title={c.title} reference={c.reference} amount={c.amount ? money(c.amount) : ''} />
              ))}
            </Box>
          </Box>
        )}
      </Card>

      {/* 5. STICKY FOOTER WITH RUNNING TOTALS & INLINE VALIDATION */}
      <Paper elevation={0} variant="outlined" sx={{ position: 'sticky', bottom: 16, zIndex: 100, p: 2, px: 3, borderRadius: 3, bgcolor: '#ffffff', boxShadow: '0 4px 16px rgba(0,0,0,0.1)', border: isBalanced ? '1px solid #10b981' : '1px solid #ef4444', transition: 'all 0.2s ease' }}>
        <Grid container spacing={2} alignItems="center" justifyContent="space-between">
          <Grid item xs={12} md={8}>
            <Stack direction="row" spacing={2.5} alignItems="center" flexWrap="wrap" gap={1}>
              <Box>
                <Typography variant="caption" color="text.secondary" fontWeight={700}>{isBill ? (hasReceiving ? (isReceipt ? 'TOTAL RECEIVING' : 'TOTAL PAYING') : 'TOTAL ALLOCATED') : 'VOUCHER TOTAL'}</Typography>
                <Typography variant="h6" fontWeight={850} color="primary.main">{money(voucherTotal)}</Typography>
              </Box>
              {hasReceiving && (
                <Box>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>{onAccountAmount > 0 ? 'ON ACCOUNT' : 'UNALLOCATED'}</Typography>
                  <Typography variant="subtitle1" fontWeight={800} color={Math.abs(unallocated) < 0.005 ? 'success.main' : onAccountAmount > 0 ? 'warning.dark' : 'error.main'}>
                    {money(onAccountAmount > 0 ? onAccountAmount : unallocated)}
                  </Typography>
                </Box>
              )}
              <Divider orientation="vertical" flexItem />
              <Box>
                <Typography variant="caption" color="text.secondary" fontWeight={700}>CASH</Typography>
                <Typography variant="subtitle1" fontWeight={800}>{money(cashAmount)}</Typography>
              </Box>
              <Box>
                <Typography variant="caption" color="text.secondary" fontWeight={700}>BANK</Typography>
                <Typography variant="subtitle1" fontWeight={800}>{money(bankAmount)}</Typography>
              </Box>
              <Divider orientation="vertical" flexItem />
              <Box>
                <Typography variant="caption" color="text.secondary" fontWeight={700}>TOTAL PAID</Typography>
                <Typography variant="h6" fontWeight={850} color={isBalanced ? 'success.main' : 'error.main'}>{money(totalPaidAmount)}</Typography>
              </Box>
              <Box>
                {isBalanced
                  ? <Chip icon={<CheckIcon />} label="Balanced Entry" color="success" sx={{ fontWeight: 700 }} />
                  : <Chip icon={<WarningIcon />} label={`Difference: ${money(Math.abs(difference))}`} color="error" sx={{ fontWeight: 700 }} />}
              </Box>
            </Stack>
            {!locked && problems.length > 0 && (voucherTotal > 0 || totalPaidAmount > 0 || billParties.length > 0 || accountLines.some(l => l.account || l.accountCode)) && (
              <Typography variant="caption" color="error.main" fontWeight={700} sx={{ display: 'block', mt: 0.75 }}>
                {problems[0]}{problems.length > 1 ? ` (+${problems.length - 1} more)` : ''}
              </Typography>
            )}
          </Grid>
          <Grid item xs={12} md={4} sx={{ textAlign: { xs: 'left', md: 'right' } }}>
            <Button variant="contained" size="large" disabled={!isValid || saving || locked} onClick={handleSave}
              sx={{ backgroundColor: voucherColorHex, fontWeight: 850, px: 4, py: 1.2, '&:hover': { backgroundColor: voucherColorHex } }}>
              {saving ? 'Posting…' : `Save ${voucherTitle}`}
            </Button>
          </Grid>
        </Grid>
      </Paper>

      <VoucherSearchDialog
        open={search?.type === 'account'}
        title={isContra ? 'Select Cash / Bank Account' : 'Select Account'}
        placeholder="Search by account code, name, main account or narration…"
        columns={accountColumns}
        fetchRows={fetchAccounts}
        onClose={() => closeSearch()}
        onSelect={(acc) => {
          const lineId = search.lineId;
          applyAccount(lineId, acc);
          closeSearch(`[data-vf="narration-${lineId}"]`);
        }}
      />
      <VoucherSearchDialog
        open={search?.type === 'party'}
        title={isReceipt ? 'Select Customer / Dealer' : 'Select Supplier'}
        multiSelect
        dateRange
        initialDates={billDates}
        placeholder={`Search by ${isReceipt ? 'customer' : 'supplier'} code, name, mobile or area…`}
        columns={partyColumns}
        rowKey={(p) => `${p.kind}:${p.id}`}
        fetchRows={fetchParties}
        toggle={{ label: 'Only with dues', default: false }}
        emptyText={`No matching ${isReceipt ? 'customers or dealers' : 'suppliers'}.`}
        onClose={() => closeSearch()}
        onSelect={(parties, { dates }) => { closeSearch('[data-vf="party"]'); selectParties(parties, dates); }}
      />
      <SettlementBreakdownDialog open={!!breakdown} query={breakdown} onClose={() => setBreakdown(null)} />
      <VoucherPrintOptionsDialog open={printOptions} onClose={() => setPrintOptions(false)} />
      <ChequeDetailsDialog
        open={!!chequeEdit}
        row={chequeEdit?.row}
        saving={chequeEditSaving}
        onSave={saveSavedCheque}
        onClose={() => setChequeEdit(null)}
      />
    </Box>
  );
}
