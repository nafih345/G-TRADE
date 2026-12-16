// Accounts → Opening Entries (also Financial → Opening Entries): the business's starting
// financial position, posted through the shared ledger engine. See components/accounts/OpeningEntries.jsx.
import React from 'react';
import { Box, Typography } from '@mui/material';
import OpeningEntries from '../components/accounts/OpeningEntries';

export default function AccountsOpeningEntries() {
  return (
    <Box sx={{ p: { xs: 2, md: 4 }, pb: 8 }}>
      <Box sx={{ mb: 3 }} className="no-print">
        <Typography variant="h4" sx={{ fontWeight: 800 }}>Opening Entries</Typography>
        <Typography variant="body2" color="text.secondary">
          Opening capital, stock, assets, cash and bank, customer and supplier balances: the starting point of the books.
        </Typography>
      </Box>
      <OpeningEntries />
    </Box>
  );
}
