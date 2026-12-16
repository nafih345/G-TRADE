import React, { useEffect, useState } from 'react';
import axios from 'axios';
import { Box, Chip, IconButton, Stack, Tooltip, Typography } from '@mui/material';
import { AccountBalance as BankIcon, Visibility, VisibilityOff, WarningAmber as WarnIcon } from '@mui/icons-material';
import { useAuth } from '../../context/AuthContext';
import { notify } from '../../utils/notify';
import { apiErrorMessage } from '../../utils/apiError';
import { bankDisplayName, canViewFullAccountNumber, maskAccountNumber } from '../../utils/bankAccounts';

/**
 * The details of one Bank Master account, as a voucher shows them before saving: bank, account
 * holder, account number (masked; finance admins may show the full number — each view is logged),
 * IFSC, branch, type, plus the transaction reference / UTR when given.
 */
export default function BankAccountDetailsCard({ bank, title, reference, amount, sx }) {
  const { user } = useAuth();
  const [full, setFull] = useState('');
  const canReveal = canViewFullAccountNumber(user) && !!bank?.has_account_number;

  useEffect(() => { setFull(''); }, [bank?.id]);
  if (!bank) return null;

  const toggle = async () => {
    if (full) { setFull(''); return; }
    try {
      const res = await axios.get(`/api/financial/banks/${bank.id}/reveal/`, { params: { purpose: 'voucher' } });
      setFull(res.data.account_number || '');
    } catch (err) {
      notify(apiErrorMessage(err), 'error');
    }
  };

  const masked = maskAccountNumber(bank.account_number_masked || bank.account_number);
  const rows = [
    ['Bank', bankDisplayName(bank)],
    ['Account Holder', bank.account_holder || '—'],
    ['Account No', full || masked || '—'],
    ['IFSC', bank.ifsc_code || '—'],
    ['Branch', bank.branch_name || '—'],
    ...(bank.account_type_label ? [['Type', bank.account_type_label]] : []),
    ...(reference ? [['Ref / UTR', reference]] : []),
  ];

  return (
    <Box data-bank-card={bank.id} sx={{ border: '1px solid', borderColor: bank.needs_review ? 'warning.main' : 'divider', borderRadius: 2, p: 1.5, bgcolor: '#fff', minWidth: 240, ...sx }}>
      <Stack direction="row" alignItems="center" spacing={0.75} sx={{ mb: 0.75 }}>
        <BankIcon fontSize="small" color="primary" />
        <Typography variant="caption" fontWeight={800} color="text.secondary" sx={{ textTransform: 'uppercase', flex: 1 }}>{title}</Typography>
        {amount ? <Chip size="small" label={amount} sx={{ fontWeight: 800, height: 20 }} /> : null}
      </Stack>
      {rows.map(([label, value]) => (
        <Stack key={label} direction="row" spacing={1} alignItems="center" sx={{ py: 0.15 }}>
          <Typography variant="caption" color="text.secondary" sx={{ width: 104, flexShrink: 0 }}>{label}</Typography>
          <Typography variant="body2" fontWeight={label === 'Bank' || label === 'Account Holder' ? 800 : 600}
            sx={{ fontFamily: label === 'Account No' || label === 'IFSC' ? 'monospace' : undefined, wordBreak: 'break-all' }}
            data-bank-value={label}>
            {value}
          </Typography>
          {label === 'Account No' && canReveal && (
            <Tooltip title={full ? 'Hide' : 'Show the full number (logged)'}>
              <IconButton size="small" onClick={toggle} aria-label={full ? 'Hide account number' : 'Show full account number'} sx={{ p: 0.25 }}>
                {full ? <VisibilityOff sx={{ fontSize: 16 }} /> : <Visibility sx={{ fontSize: 16 }} />}
              </IconButton>
            </Tooltip>
          )}
        </Stack>
      ))}
      {bank.needs_review && (
        <Stack direction="row" spacing={0.5} alignItems="center" sx={{ mt: 0.75 }}>
          <WarnIcon sx={{ fontSize: 16 }} color="warning" />
          <Typography variant="caption" color="warning.dark" fontWeight={700}>
            Bank details incomplete in Bank Master ({(bank.missing_fields || []).map((m) => m.replace(/_/g, ' ')).join(', ')})
          </Typography>
        </Stack>
      )}
    </Box>
  );
}
