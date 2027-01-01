// Inventory → Opening Stock: the stock a newly onboarded shop already holds. One entry screen
// (Purchase Entry → Add Multiple Items style grid: custom columns, bulk rows, Excel import that keeps
// the file's own columns, automatic Barcode 1) and the list of entries, each viewable and editable —
// an edit moves stock only by the difference. Rows matched to an existing product add to its stock;
// other rows become new products tagged "Opening Stock" (Stock Overview → Opening Stock).
// Backend: apps/inventory/opening_stock.py.
import React, { useCallback, useEffect, useState } from 'react';
import { Link as RouterLink, useSearchParams } from 'react-router-dom';
import {
  Alert, Box, Breadcrumbs, Button, Card, Chip, IconButton, Link, Stack, Tab, Table, TableBody, TableCell,
  Dialog, DialogActions, DialogContent, DialogTitle, TableContainer, TableHead, TableRow, Tabs, Tooltip, Typography,
} from '@mui/material';
import {
  AddBox as NewIcon, Edit as EditIcon, History as HistoryIcon, Inventory as OverviewIcon, Visibility as ViewIcon,
  DeleteOutline as DiscardIcon, PlayArrow as ContinueIcon, Download as DownloadIcon,
} from '@mui/icons-material';
import OpeningStockEditor from '../components/inventory/opening/OpeningStockEditor';
import {
  discardOpeningDraft, exportOpeningGrid, fetchOpeningBatches, fetchOpeningMeta, formatDateTime, formatMoney, formatQty,
} from '../components/purchasing/stock/stockApi';
import { apiErrorMessage } from '../utils/apiError';
import { notify } from '../utils/notify';
import { confirmDelete } from '../utils/deleteManager';

const OVERVIEW_URL = '/inventory/stock-overview?source=OPENING_STOCK';

export default function OpeningStock() {
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'entries' ? 'entries' : 'entry';
  const entryId = params.get('entry') || null;
  const startEditing = params.get('mode') === 'edit';
  const [meta, setMeta] = useState(null);
  const [metaError, setMetaError] = useState('');
  const [batches, setBatches] = useState(null);
  const [editorKey, setEditorKey] = useState(0);
  const [imported, setImported] = useState(null); // { batch, report, file } of the import just saved
  const caps = meta?.permissions || {};
  const canSave = Boolean(caps.adjust_stock);

  const loadMeta = useCallback(() => {
    fetchOpeningMeta().then(setMeta).catch((err) => setMetaError(apiErrorMessage(err, 'Could not load opening stock settings.')));
  }, []);
  useEffect(() => { loadMeta(); }, [loadMeta]);
  const loadBatches = useCallback(() => {
    fetchOpeningBatches().then(setBatches).catch(() => setBatches([]));
  }, []);
  useEffect(() => { loadBatches(); }, [loadBatches]);

  const go = (next) => {
    const p = new URLSearchParams();
    Object.entries(next).forEach(([k, v]) => { if (v) p.set(k, v); });
    setParams(p);
  };
  const newEntry = () => { go({}); setEditorKey((k) => k + 1); };
  const openEntry = (id, mode = 'view') => go({ entry: id, mode: mode === 'edit' ? 'edit' : '' });

  const onSaved = (batch, info = {}) => {
    window.dispatchEvent(new Event('optical_stock_updated'));
    loadBatches();
    if (!info.draft) loadMeta(); // new categories, groups… join the lists
    if (info.report) setImported({ batch, report: info.report, file: info.reportFile });
    if (info.draft) {
      if (batch?.id && batch.id !== entryId) go({ entry: batch.id });
      return;
    }
    notify(info.edited
      ? `${batch.batch_number} updated: ${formatQty(batch.product_count)} item(s), ${formatQty(batch.total_quantity)} units. Stock moved by the changes only.`
      : `${batch.batch_number}: ${formatQty(batch.product_count)} item(s), ${formatQty(batch.total_quantity)} units added as opening stock.`);
    if (batch?.id && batch.id !== entryId) go({ entry: batch.id });
  };

  const discard = async (b) => {
    if (!window.confirm('Discard this draft? Nothing was posted from it.')) return;
    try {
      await discardOpeningDraft(b.id);
      loadBatches();
      if (entryId === b.id) newEntry();
    } catch (err) {
      notify(apiErrorMessage(err));
    }
  };

  // Posted: the standard delete dialog (reason, what it reverses, what blocks it).
  const remove = async (b) => {
    const done = await confirmDelete({ docType: 'inventory.opening_stock', id: b.id, label: 'Opening Stock', number: b.batch_number, party: b.file_name || '' });
    if (!done) return;
    window.dispatchEvent(new Event('optical_stock_updated'));
    loadBatches();
    loadMeta();
    if (entryId === b.id) go({ tab: 'entries' });
  };

  const drafts = (batches || []).filter((b) => b.status === 'DRAFT');

  return (
    <Box sx={{ p: { xs: 1.5, md: 2 }, pb: 6 }}>
      <Breadcrumbs sx={{ mb: 0.5, fontSize: 13 }}>
        <Link component={RouterLink} to="/inventory/products" underline="hover" color="inherit">Inventory</Link>
        <Typography color="text.primary" fontSize={13} fontWeight={700}>Opening Stock</Typography>
      </Breadcrumbs>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 2, flexWrap: 'wrap', mb: 2 }}>
        <Box>
          <Typography variant="h4" fontWeight={800}>Opening Stock</Typography>
          <Typography variant="body2" color="text.secondary">
            Enter or import the stock the shop already holds. Rows that match an existing product add to its stock; the rest become new products.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1}>
          {canSave && <Button variant="contained" startIcon={<NewIcon />} onClick={newEntry} sx={{ fontWeight: 800 }}>New Opening Stock</Button>}
          <Button variant="outlined" startIcon={<OverviewIcon />} component={RouterLink} to={OVERVIEW_URL} sx={{ fontWeight: 800 }}>
            Stock Overview
          </Button>
        </Stack>
      </Box>

      {metaError && <Alert severity="warning" sx={{ mb: 2 }}>{metaError}</Alert>}
      {meta && !canSave && <Alert severity="info" sx={{ mb: 2 }}>Your role can view opening stock entries but not add or change them.</Alert>}
      {drafts.length > 0 && tab === 'entry' && !entryId && (
        <Alert severity="info" sx={{ mb: 2 }} action={<Button color="inherit" size="small" onClick={() => go({ tab: 'entries' })}>Show</Button>}>
          {drafts.length} draft{drafts.length === 1 ? '' : 's'} waiting to be posted.
        </Alert>
      )}

      <Tabs value={tab} onChange={(_, v) => go(v === 'entries' ? { tab: 'entries' } : { entry: entryId })} sx={{ mb: 2, borderBottom: '1px solid', borderColor: 'divider' }}>
        <Tab value="entry" icon={<NewIcon />} iconPosition="start" label={entryId ? 'Opening Stock Entry' : 'New Entry'} sx={{ fontWeight: 800 }} />
        <Tab value="entries" icon={<HistoryIcon />} iconPosition="start" label={`Opening Stock Entries${batches?.length ? ` (${batches.length})` : ''}`} sx={{ fontWeight: 800 }} data-testid="os-tab-entries" />
      </Tabs>

      {tab === 'entry' && meta && (
        <OpeningStockEditor
          key={`${entryId || 'new'}-${editorKey}`}
          meta={meta} entryId={entryId} startEditing={startEditing}
          onSaved={onSaved} onClose={entryId ? () => go({ tab: 'entries' }) : null} onDelete={remove}
        />
      )}
      {tab === 'entries' && (
        <Card variant="outlined" sx={{ borderRadius: 3 }}>
          <TableContainer>
            <Table size="small" data-testid="os-entries">
              <TableHead>
                <TableRow>
                  {['Number', 'Status', 'Entry Date', 'Method', 'File', 'Warehouse', 'Items', 'Units', 'Value', 'Edits', 'By', 'Saved', ''].map((h) => (
                    <TableCell key={h} sx={{ fontWeight: 800 }} align={['Items', 'Units', 'Value', 'Edits'].includes(h) ? 'right' : 'left'}>{h}</TableCell>
                  ))}
                </TableRow>
              </TableHead>
              <TableBody>
                {(batches || []).map((b) => (
                  <TableRow key={b.id} hover sx={{ cursor: 'pointer' }} onClick={() => openEntry(b.id)}>
                    <TableCell sx={{ fontWeight: 700, fontFamily: 'monospace', whiteSpace: 'nowrap' }}>{b.batch_number || '—'}</TableCell>
                    <TableCell><Chip size="small" label={b.status === 'DRAFT' ? 'Draft' : 'Posted'} color={b.status === 'DRAFT' ? 'default' : 'success'} variant="outlined" /></TableCell>
                    <TableCell>{b.entry_date || '—'}</TableCell>
                    <TableCell>{b.method_label}</TableCell>
                    <TableCell>{b.file_name || '—'}</TableCell>
                    <TableCell>{b.warehouse_name || '—'}</TableCell>
                    <TableCell align="right">{formatQty(b.product_count)}</TableCell>
                    <TableCell align="right">{formatQty(b.total_quantity)}</TableCell>
                    <TableCell align="right">{b.status === 'DRAFT' ? '—' : b.total_value === null ? 'Restricted' : formatMoney(b.total_value)}</TableCell>
                    <TableCell align="right">{b.revision || '—'}</TableCell>
                    <TableCell>{b.edited_by || b.performed_by || '—'}</TableCell>
                    <TableCell>{formatDateTime(b.edited_at || b.created_at)}</TableCell>
                    <TableCell onClick={(e) => e.stopPropagation()} sx={{ whiteSpace: 'nowrap' }}>
                      {b.status === 'DRAFT' ? (
                        <>
                          <Tooltip title="Continue draft"><span><IconButton size="small" disabled={!canSave} onClick={() => openEntry(b.id)}><ContinueIcon fontSize="small" /></IconButton></span></Tooltip>
                          <Tooltip title="Discard draft"><span><IconButton size="small" color="error" disabled={!canSave} onClick={() => discard(b)}><DiscardIcon fontSize="small" /></IconButton></span></Tooltip>
                        </>
                      ) : (
                        <>
                          <Tooltip title="View"><IconButton size="small" onClick={() => openEntry(b.id)}><ViewIcon fontSize="small" /></IconButton></Tooltip>
                          <Tooltip title={b.review_required || 'Edit'}><span><IconButton size="small" disabled={!canSave || Boolean(b.review_required)} onClick={() => openEntry(b.id, 'edit')} data-testid={`os-edit-${b.batch_number}`}><EditIcon fontSize="small" /></IconButton></span></Tooltip>
                          <Tooltip title="Delete"><span><IconButton size="small" color="error" disabled={!canSave} onClick={() => remove(b)} data-testid={`os-delete-${b.batch_number}`}><DiscardIcon fontSize="small" /></IconButton></span></Tooltip>
                        </>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
                {batches && !batches.length && (
                  <TableRow><TableCell colSpan={13} align="center" sx={{ py: 4, color: 'text.secondary' }}>No opening stock entered yet.</TableCell></TableRow>
                )}
              </TableBody>
            </Table>
          </TableContainer>
        </Card>
      )}
      <Dialog open={Boolean(imported)} onClose={() => setImported(null)} maxWidth="md" fullWidth>
        {imported && <>
          <DialogTitle sx={{ fontWeight: 800 }}>Import result — {imported.batch.batch_number}</DialogTitle>
          <DialogContent dividers data-testid="os-import-result">
            <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ mb: 1.5 }}>
              <Chip label={`Excel rows ${imported.report.total}`} />
              <Chip color="success" label={`Imported ${imported.report.imported}`} />
              <Chip color={imported.report.failed ? 'error' : 'default'} label={`Not imported ${imported.report.failed}`} />
              <Chip variant="outlined" label={`Duplicates ${imported.report.duplicates}`} />
              <Chip variant="outlined" label={`Invalid ${imported.report.invalid}`} />
              <Chip variant="outlined" label={`Barcode conflicts ${imported.report.conflicts}`} />
            </Stack>
            {imported.report.failed === 0
              ? <Alert severity="success">Every row of the file was imported.</Alert>
              : (
                <Box sx={{ maxHeight: 320, overflowY: 'auto' }}>
                  {imported.report.lines.filter((l) => l.failed).slice(0, 200).map((l, i) => (
                    <Typography key={i} variant="body2">• Excel row {l.number}: {l.reason}</Typography>
                  ))}
                  {imported.report.failed > 200 && <Typography variant="body2" color="text.secondary">…the rest are in the report.</Typography>}
                </Box>
              )}
          </DialogContent>
          <DialogActions>
            <Button startIcon={<DownloadIcon />} data-testid="os-import-report"
              onClick={() => exportOpeningGrid(imported.file).catch((err) => notify(apiErrorMessage(err, 'The report could not be downloaded.')))}>Download report</Button>
            <Button variant="contained" onClick={() => setImported(null)}>Close</Button>
          </DialogActions>
        </>}
      </Dialog>
    </Box>
  );
}
