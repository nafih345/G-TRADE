import React, { useMemo, useState } from 'react';
import axios from 'axios';
import {
  Box, Paper, Stack, Typography, Button, TextField, InputAdornment, Table, TableHead, TableBody,
  TableRow, TableCell, TableContainer, Switch, IconButton, Tooltip, Chip, Dialog, DialogTitle,
  DialogContent, DialogActions, FormControlLabel, LinearProgress,
} from '@mui/material';
import { Add as AddIcon, Edit as EditIcon, Search as SearchIcon, Visibility as EyeIcon } from '@mui/icons-material';
import EyeTestMasterDialog from './EyeTestMasterDialog';
import { useMasterData } from '../../utils/masterDataCache';
import { formatCurrency } from '../../utils/localeFormat.js';
import { notify } from '../../utils/notify';
import { EYE_TEST_TYPES_URL, apiErrorText } from '../../utils/eyeTestTypes';

/**
 * Eye Test Master list: view, add, edit (name / price / description) and activate / deactivate.
 * Tests are never deleted — a retired test is deactivated so old visits still show it.
 * Shown as Administration → Eye Test Master, and as a dialog from the Eye Test screen.
 */
export function EyeTestMasterList({ onChanged }) {
  const { data: rows, loading, refresh } = useMasterData('eyeTestTypes');
  const [query, setQuery] = useState('');
  const [showInactive, setShowInactive] = useState(true);
  const [editing, setEditing] = useState(undefined); // undefined = closed, null = new, row = edit
  const [busyId, setBusyId] = useState(null);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => (showInactive || r.is_active)
      && (!q || [r.name, r.code, r.description].some((v) => String(v || '').toLowerCase().includes(q))));
  }, [rows, query, showInactive]);

  const after = (saved) => { refresh().catch(() => {}); onChanged?.(saved); };

  const toggle = async (row) => {
    setBusyId(row.id);
    try {
      const res = await axios.post(`${EYE_TEST_TYPES_URL}${row.id}/${row.is_active ? 'deactivate' : 'activate'}/`);
      notify(`${res.data.name} is now ${res.data.is_active ? 'active' : 'inactive'}.`, 'success');
      after(res.data);
    } catch (err) {
      notify(apiErrorText(err?.response?.data, 'Could not change the status.'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const activeCount = rows.filter((r) => r.is_active).length;

  return (
    <Stack spacing={2}>
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} alignItems={{ sm: 'center' }}>
        <TextField
          size="small" placeholder="Search tests" value={query} onChange={(e) => setQuery(e.target.value)}
          InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }}
          sx={{ minWidth: 240 }}
        />
        <FormControlLabel control={<Switch size="small" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />}
          label={<Typography variant="body2" fontWeight={700}>Show inactive</Typography>} />
        <Typography variant="body2" color="text.secondary" sx={{ flex: 1 }}>
          {activeCount} active · {rows.length - activeCount} inactive
        </Typography>
        <Button variant="contained" startIcon={<AddIcon />} onClick={() => setEditing(null)} sx={{ textTransform: 'none', fontWeight: 800 }}>
          Add New Test
        </Button>
      </Stack>
      {loading && <LinearProgress />}
      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2 }}>
        <Table size="small">
          <TableHead>
            <TableRow sx={{ '& th': { fontWeight: 800, bgcolor: '#f1f5f9' } }}>
              <TableCell>Code</TableCell>
              <TableCell>Test Name</TableCell>
              <TableCell align="right">Price</TableCell>
              <TableCell>Description</TableCell>
              <TableCell align="center">Active</TableCell>
              <TableCell align="center">Edit</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {shown.map((r) => (
              <TableRow key={r.id} hover sx={r.is_active ? undefined : { opacity: 0.6 }}>
                <TableCell sx={{ fontFamily: 'monospace', fontWeight: 700 }}>{r.code || '—'}</TableCell>
                <TableCell sx={{ fontWeight: 700 }}>
                  {r.name}
                  {Number(r.price) === 0 && <Chip size="small" label="FREE" color="info" sx={{ ml: 1, height: 18, fontSize: 10, fontWeight: 800 }} />}
                </TableCell>
                <TableCell align="right" sx={{ fontWeight: 800 }}>{formatCurrency(Number(r.price) || 0)}</TableCell>
                <TableCell sx={{ color: 'text.secondary', maxWidth: 280 }}>{r.description || '—'}</TableCell>
                <TableCell align="center">
                  <Switch size="small" color="success" checked={Boolean(r.is_active)} disabled={busyId === r.id} onChange={() => toggle(r)}
                    inputProps={{ 'aria-label': `${r.is_active ? 'Deactivate' : 'Activate'} ${r.name}` }} />
                </TableCell>
                <TableCell align="center">
                  <Tooltip title="Edit name, price, description">
                    <IconButton size="small" onClick={() => setEditing(r)}><EditIcon fontSize="small" /></IconButton>
                  </Tooltip>
                </TableCell>
              </TableRow>
            ))}
            {!loading && !shown.length && (
              <TableRow><TableCell colSpan={6} align="center" sx={{ py: 3, color: 'text.secondary' }}>No eye tests match.</TableCell></TableRow>
            )}
          </TableBody>
        </Table>
      </TableContainer>
      <Typography variant="caption" color="text.secondary">
        Price changes apply to future eye tests only. A test that is no longer offered can be deactivated — visits that used it keep it.
      </Typography>
      <EyeTestMasterDialog
        open={editing !== undefined}
        test={editing || null}
        existing={rows}
        onClose={() => setEditing(undefined)}
        onSaved={after}
      />
    </Stack>
  );
}

/** The same list in a dialog — "Manage" beside the Eye Test screen's Test Type. */
export default function EyeTestMasterManager({ open, onClose, onChanged }) {
  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth PaperProps={{ sx: { borderRadius: 3 } }}
      onKeyDown={(e) => e.stopPropagation()}>
      <DialogTitle sx={{ fontWeight: 850, display: 'flex', alignItems: 'center', gap: 1 }}>
        <EyeIcon color="primary" /> Eye Test Master
      </DialogTitle>
      <DialogContent dividers>
        <Box>{open && <EyeTestMasterList onChanged={onChanged} />}</Box>
      </DialogContent>
      <DialogActions sx={{ px: 2.5, py: 1.5 }}>
        <Button onClick={onClose} sx={{ textTransform: 'none', fontWeight: 700 }}>Close</Button>
      </DialogActions>
    </Dialog>
  );
}
