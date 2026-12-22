// Financial / Accounts → Mini Chart of Accounts: a simple account manager over the existing Chart of
// Accounts. See components/accounts/MiniChartOfAccounts.jsx and backend apps/financial/mini_coa.py.
import React from 'react';
import { Box, Typography } from '@mui/material';
import MiniChartOfAccounts from '../components/accounts/MiniChartOfAccounts';

export default function AccountsMiniChart() {
  return (
    <Box sx={{ p: { xs: 2, md: 4 }, pb: 8 }}>
      <Box sx={{ mb: 3 }} className="no-print">
        <Typography variant="h4" sx={{ fontWeight: 800 }}>Mini Chart of Accounts</Typography>
        <Typography variant="body2" color="text.secondary">
          Create and manage accounts and sub-accounts (e.g. Furniture → Office Furniture), see their balances and every transaction that used them.
        </Typography>
      </Box>
      <MiniChartOfAccounts />
    </Box>
  );
}
