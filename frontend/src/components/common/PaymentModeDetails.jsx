import React, { useEffect, useState } from 'react';
import {
  Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, List, ListItemButton,
  ListItemText, Stack, TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography,
} from '@mui/material';
import { AccountBalance as BankIcon, Check as CheckIcon, Edit as EditIcon } from '@mui/icons-material';
import useBankAccounts from '../../hooks/useBankAccounts';
import { notify } from '../../utils/notify';
import { bankDisplayName, bankLabel, maskAccountNumber } from '../../utils/bankAccounts';
import BankAccountFormDialog from './BankAccountFormDialog';
import { CASH_PAID, CASH_UNPAID, isCashMode, needsBank, paymentKind } from '../../utils/paymentModes';

/**
 * The extra details a pay mode needs, the same on every screen:
 *   CASH -> Paid / Unpaid toggle (only when the screen passes onCashStatusChange)
 *   BANK -> which bank the money went to / came from
 *   UPI  -> the bank linked to the UPI ID
 *   CARD -> the bank the card machine settles into
 * Renders nothing for Credit / anything else. Card / Bank / UPI show the chosen bank (the
 * Bank Master default unless changed) with an "Add / Change Bank Account" button.
 * Passing onReferenceChange adds an optional "Ref / UTR No." box under the bank; `label` renames
 * the bank field (e.g. "Paid From (Bank Account)" on expenses).
 *
 * `compact` drops the field labels for tight table rows (New Sale / POS pay-mode tables).
 */
export default function PaymentModeDetails({
  method,
  bankAccount = '',
  onBankAccountChange,
  cashStatus = CASH_PAID,
  onCashStatusChange,
  reference = '',
  onReferenceChange,
  required = false,
  label: labelOverride,
  size = 'small',
  compact = false,
  disabled = false,
  sx,
}) {
  const kind = paymentKind(method);
  const { banks, loading, upsert } = useBankAccounts();
  const [picking, setPicking] = useState(false);
  const [adding, setAdding] = useState(false);
  const wantsBank = needsBank(method) && !!onBankAccountChange;
  const defaultBank = defaultBankFor(banks, kind);

  // Choosing Bank (or UPI) pre-selects the default bank from Settings > Bank Master; the full
  // list only opens from "Add / Change Bank Account". A blank bank posts to this same ledger.
  useEffect(() => {
    if (wantsBank && !disabled && !bankAccount && defaultBank) onBankAccountChange(defaultBank.id);
  }, [wantsBank, disabled, bankAccount, defaultBank, onBankAccountChange]);

  if (isCashMode(method) && onCashStatusChange) {
    return (
      <Box sx={sx}>
        {!compact && <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 0.25 }}>Cash status</Typography>}
        <ToggleButtonGroup
          exclusive size="small" value={cashStatus || CASH_PAID} disabled={disabled}
          onChange={(_, v) => { if (v) onCashStatusChange(v); }}
          sx={{ '& .MuiToggleButton-root': { py: compact ? 0 : 0.25, px: compact ? 0.75 : 1.5, fontWeight: 800, fontSize: compact ? '0.62rem' : '0.75rem' } }}
        >
          <ToggleButton value={CASH_PAID} color="success" aria-label="Cash paid">Paid</ToggleButton>
          <ToggleButton value={CASH_UNPAID} color="error" aria-label="Cash unpaid">Unpaid</ToggleButton>
        </ToggleButtonGroup>
      </Box>
    );
  }

  if (!wantsBank) return null;

  const label = labelOverride || (kind === 'upi' ? 'Linked Bank (UPI)' : kind === 'card' ? 'Card Settlement Bank' : 'Bank');
  const current = banks.find((b) => b.id === bankAccount) || (!bankAccount ? defaultBank : null);
  const missing = required && !current && !disabled;
  const isDefault = !!current && current.id === defaultBank?.id;
  const emptyText = loading ? 'Loading banks…' : (bankAccount ? 'Bank no longer active' : 'No bank in Bank Master');
  const openPicker = () => { if (!disabled) setPicking(true); };

  return (
    <Box sx={sx}>
      {compact ? (
        <Stack direction="row" alignItems="center" spacing={0.25}>
          <Typography noWrap title={current ? `${bankLabel(current)}${isDefault ? ' (default)' : ''}` : emptyText}
            data-bank-selected={current?.id || ''}
            sx={{ flex: 1, minWidth: 0, fontSize: '0.68rem', fontWeight: 700, opacity: current ? 1 : 0.6, color: missing ? 'error.main' : undefined }}>
            {current ? compactLabel(current) : (missing ? `Select bank account *` : emptyText)}
          </Typography>
          <Tooltip title="Add / Change Bank Account">
            <span>
              <IconButton size="small" onClick={openPicker} disabled={disabled} aria-label={`Change ${label}`} sx={{ p: 0.25 }}>
                <EditIcon sx={{ fontSize: 14 }} />
              </IconButton>
            </span>
          </Tooltip>
        </Stack>
      ) : (
        <Box>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 0.25 }}>{label}</Typography>
          <Stack direction="row" alignItems="center" spacing={1}
            sx={{ border: '1px solid', borderColor: missing ? 'error.main' : 'divider', borderRadius: 1, px: 1.25, py: size === 'small' ? 0.5 : 1, opacity: disabled ? 0.6 : 1 }}>
            <BankIcon fontSize="small" color={current ? 'primary' : 'disabled'} />
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Stack direction="row" alignItems="center" spacing={0.75}>
                <Typography variant="body2" fontWeight={700} noWrap sx={{ opacity: current ? 1 : 0.6 }} data-bank-selected={current?.id || ''}>
                  {current ? bankDisplayName(current) : (missing ? 'Select bank account *' : emptyText)}
                </Typography>
                {isDefault && <Chip size="small" label="Default" color="warning" sx={{ height: 18, fontSize: '0.62rem', fontWeight: 800 }} />}
              </Stack>
              {current?.description && <Typography variant="caption" color="text.secondary" noWrap component="div">{current.description}</Typography>}
            </Box>
            <Button size="small" onClick={openPicker} disabled={disabled} sx={{ textTransform: 'none', fontWeight: 800, whiteSpace: 'nowrap' }}>
              Add / Change Bank Account
            </Button>
          </Stack>
        </Box>
      )}
      {onReferenceChange && (
        <TextField
          size="small" fullWidth placeholder="Ref / UTR No. (optional)" value={reference || ''} disabled={disabled}
          label={compact ? undefined : 'Reference / UTR No.'}
          onChange={(e) => onReferenceChange(e.target.value.slice(0, 80))}
          inputProps={{ 'aria-label': `${label} reference / UTR number`, maxLength: 80,
            style: compact ? { padding: '2px 4px', fontSize: '0.66rem' } : undefined }}
          sx={{ mt: compact ? 0.25 : 1 }}
        />
      )}
      <BankPickerDialog
        open={picking}
        title={labelOverride ? `Select ${labelOverride}` : kind === 'upi' ? 'Select Linked Bank (UPI)' : kind === 'card' ? 'Select Card Settlement Bank' : 'Select Bank Account'}
        banks={banks}
        selectedId={current?.id || ''}
        defaultId={defaultBank?.id || ''}
        onClose={() => setPicking(false)}
        onPick={(id) => { onBankAccountChange(id); setPicking(false); }}
        onAdd={() => setAdding(true)}
      />
      <BankAccountFormDialog
        open={adding}
        existing={banks}
        onClose={() => setAdding(false)}
        onSaved={(bank) => {
          upsert(bank);
          onBankAccountChange(bank.id);
          setAdding(false);
          setPicking(false);
          notify(`Bank account "${bankLabel(bank)}" added.`, 'success');
        }}
      />
    </Box>
  );
}

// UPI prefers the bank mapped for UPI settlements and Card the one mapped for card settlements,
// then the default bank; Bank uses the default. With a single bank that one is the default.
export function defaultBankFor(banks, kind) {
  return (kind === 'upi' && banks.find((b) => b.is_default_upi))
    || (kind === 'card' && banks.find((b) => b.is_default_card))
    || banks.find((b) => b.is_default_bank)
    || (banks.length === 1 ? banks[0] : null);
}

function BankPickerDialog({ open, title, banks, selectedId, defaultId, onClose, onPick, onAdd }) {
  return (
    <Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth onClick={(e) => e.stopPropagation()}>
      <DialogTitle sx={{ fontWeight: 800 }}>{title}</DialogTitle>
      <DialogContent dividers sx={{ p: 0 }}>
        <List dense disablePadding>
          {banks.map((b, i) => (
            <ListItemButton key={b.id} selected={b.id === selectedId} autoFocus={b.id === selectedId || (!selectedId && i === 0)}
              onClick={() => onPick(b.id)}>
              <ListItemText
                data-bank-option={b.id}
                primary={(
                  <Stack direction="row" alignItems="center" spacing={0.75} component="span">
                    <Typography variant="body2" fontWeight={800} component="span">{bankDisplayName(b)}</Typography>
                    {b.id === defaultId && <Chip size="small" label="Default" color="warning" sx={{ height: 18, fontSize: '0.62rem', fontWeight: 800 }} />}
                    {b.needs_review && <Chip size="small" label="Details incomplete" color="default" variant="outlined" sx={{ height: 18, fontSize: '0.6rem' }} />}
                  </Stack>
                )}
                secondary={(
                  <Box component="span" sx={{ display: 'block' }}>
                    <Typography variant="caption" component="span" sx={{ display: 'block', fontWeight: 700, color: 'text.primary' }}>
                      {b.account_holder || 'Account holder not recorded'}
                    </Typography>
                    <Typography variant="caption" component="span" sx={{ display: 'block', fontFamily: 'monospace' }}>
                      {[maskAccountNumber(b.account_number_masked || b.account_number) || 'A/c no. not recorded', b.ifsc_code, b.branch_name].filter(Boolean).join(' · ')}
                    </Typography>
                    {bankDisplayName(b) !== b.name && (
                      <Typography variant="caption" component="span" sx={{ display: 'block' }} color="text.secondary">Ledger: {b.name}</Typography>
                    )}
                  </Box>
                )}
              />
              {b.id === selectedId && <CheckIcon fontSize="small" color="primary" />}
            </ListItemButton>
          ))}
          {banks.length === 0 && (
            <Typography variant="body2" color="text.secondary" sx={{ p: 2 }}>No banks yet — add one below.</Typography>
          )}
        </List>
      </DialogContent>
      <DialogActions sx={{ justifyContent: 'space-between' }}>
        <Button onClick={onAdd} sx={{ fontWeight: 800 }}>+ Add bank account…</Button>
        <Button onClick={onClose}>Cancel</Button>
      </DialogActions>
    </Dialog>
  );
}

// 'SBI · XXXX 1234' — short enough for the pay-mode table cells; the tooltip has the full label.
function compactLabel(bank) {
  const masked = maskAccountNumber(bank.account_number_masked || bank.account_number);
  return [bankDisplayName(bank), masked && masked.replace('XXXX XXXX ', '••')].filter(Boolean).join(' · ');
}
