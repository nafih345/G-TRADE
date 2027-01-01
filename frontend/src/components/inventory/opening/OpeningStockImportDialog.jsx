// Opening Stock → Import Excel: upload the shop's own sheet (any layout), then confirm how each of
// its columns is used. Every column starts KEPT — mapped to a field when its heading matched one,
// otherwise as extra information — so blank columns (an empty Barcode 1 / Barcode 2) and columns
// the product master has no field for are never dropped silently. "Ignore" is the user's choice,
// and ignoring a column that holds data asks first. The rows then open in the main grid in the
// file's column order for preview, editing and validation.
import React, { useMemo, useRef, useState } from 'react';
import {
  Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Stack,
  Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField, Typography,
} from '@mui/material';
import { CloudUpload as UploadIcon, Download as DownloadIcon } from '@mui/icons-material';
import { downloadOpeningTemplate, parseOpeningFile } from '../../purchasing/stock/stockApi';
import { apiErrorMessage } from '../../../utils/apiError';
import { notify } from '../../../utils/notify';
import { OS_FIELDS, codeConversions, initialMapping, mappingProblems, setMapping } from './openingStockGrid';

const MODE_EXTRA = '__extra__';
const MODE_IGNORE = '__ignore__';

export default function OpeningStockImportDialog({ open, onClose, onApply, current, canViewCost = true }) {
  // `current` = { sheet, mapping, file_name } to re-open the mapping of the file already loaded.
  const [parsed, setParsed] = useState(null);
  const [sheetIdx, setSheetIdx] = useState(0);
  const [mapping, setMap] = useState(current?.mapping || []);
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef(null);

  const sheet = current?.sheet && !parsed ? current.sheet : parsed?.sheets?.[sheetIdx];
  const fileName = parsed?.file_name || current?.file_name || '';
  const remapOnly = Boolean(current?.sheet) && !parsed;
  const fields = OS_FIELDS.filter((f) => canViewCost || !f.cost);
  const problems = useMemo(() => mappingProblems(mapping), [mapping]);
  const converted = useMemo(() => (sheet ? codeConversions(sheet, mapping) : []), [sheet, mapping]);

  React.useEffect(() => {
    if (open) {
      setParsed(null);
      setSheetIdx(0);
      setMap(current?.mapping || []);
    }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const readFile = async (file) => {
    if (!file) return;
    setBusy(true);
    try {
      const data = await parseOpeningFile(file);
      setParsed(data);
      setSheetIdx(0);
      setMap(initialMapping(data.sheets[0]));
    } catch (err) {
      notify(apiErrorMessage(err, 'This file could not be read.'));
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const choose = (index, value) => {
    if (value === MODE_IGNORE) {
      const col = mapping.find((m) => m.index === index);
      if (col?.filled > 0 && !window.confirm(`"${col.header}" has ${col.filled} filled cell(s). Ignore this column? Its values will not be imported.`)) return;
      setMap((m) => setMapping(m, index, { mode: 'ignore' }));
    } else if (value === MODE_EXTRA) {
      setMap((m) => setMapping(m, index, { mode: 'extra' }));
    } else {
      setMap((m) => setMapping(m, index, { field: value }));
    }
  };

  const apply = () => {
    if (problems.ignoredWithData.length && !window.confirm(
      `${problems.ignoredWithData.length} ignored column(s) contain data (${problems.ignoredWithData.map((m) => m.header).join(', ')}). Continue without them?`)) return;
    onApply({ sheet, mapping, file_name: fileName, sheetName: sheet?.name });
  };

  const kept = mapping.filter((m) => m.mode !== 'ignore').length;

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth="lg" fullWidth
      PaperProps={{ 'data-nav-own': '', 'data-own-enter': 'true' }}>
      <DialogTitle sx={{ fontWeight: 800 }}>{remapOnly ? 'Column Mapping' : 'Import Excel — Opening Stock'}</DialogTitle>
      <DialogContent dividers>
        {!sheet && (
          <Box
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => { e.preventDefault(); setDragOver(false); readFile(e.dataTransfer.files?.[0]); }}
            onClick={() => !busy && fileRef.current?.click()}
            role="button" tabIndex={0} data-testid="os-import-drop"
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileRef.current?.click(); } }}
            sx={{ border: '2px dashed', borderColor: dragOver ? 'primary.main' : 'divider', borderRadius: 3, p: 6,
              textAlign: 'center', cursor: 'pointer', bgcolor: dragOver ? 'action.hover' : 'transparent' }}>
            {busy ? <CircularProgress /> : <UploadIcon sx={{ fontSize: 48, color: 'primary.main' }} />}
            <Typography variant="h6" fontWeight={800} sx={{ mt: 1 }}>
              {busy ? 'Reading the sheet…' : 'Drop the opening stock sheet here, or click to choose'}
            </Typography>
            <Typography variant="body2" color="text.secondary">
              .xlsx or .csv · up to 5,000 rows · the file's own columns, headings and order are kept
            </Typography>
            <input ref={fileRef} type="file" hidden accept=".xlsx,.xls,.csv" data-testid="os-import-file"
              onChange={(e) => readFile(e.target.files?.[0])} />
          </Box>
        )}

        {sheet && (
          <>
            <Stack direction="row" spacing={1.5} alignItems="center" flexWrap="wrap" useFlexGap sx={{ mb: 1.5 }}>
              <Typography variant="body2"><b>{fileName}</b> · {sheet.rows.length.toLocaleString('en-IN')} data rows · {sheet.headers.length} columns · header on row {sheet.header_row}</Typography>
              {parsed?.sheets?.length > 1 && (
                <TextField select size="small" label="Sheet" value={sheetIdx} sx={{ minWidth: 180 }}
                  onChange={(e) => { const i = Number(e.target.value); setSheetIdx(i); setMap(initialMapping(parsed.sheets[i])); }}>
                  {parsed.sheets.map((s, i) => <MenuItem key={s.name} value={i}>{s.name} ({s.rows.length})</MenuItem>)}
                </TextField>
              )}
              <Chip size="small" label={`${kept} of ${mapping.length} columns kept`} color="primary" variant="outlined" />
            </Stack>
            {(sheet.notes || []).map((n) => <Alert key={n} severity="warning" sx={{ mb: 1.5 }}>{n}</Alert>)}
            {sheet.truncated && <Alert severity="warning" sx={{ mb: 1.5 }}>Only the first 5,000 rows were read. Load the rest as a second entry.</Alert>}
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
              Each column of the file, in the file's order. Matching headings are mapped automatically; anything else is
              kept as extra information on the product. Choose “Ignore” only for columns you don't want.
            </Typography>
            <TableContainer sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 2, maxHeight: '52vh' }}>
              <Table size="small" stickyHeader>
                <TableHead>
                  <TableRow>
                    <TableCell sx={{ fontWeight: 800, width: 40 }}>#</TableCell>
                    <TableCell sx={{ fontWeight: 800 }}>Excel column</TableCell>
                    <TableCell sx={{ fontWeight: 800 }}>Sample values</TableCell>
                    <TableCell sx={{ fontWeight: 800 }} align="right">Filled</TableCell>
                    <TableCell sx={{ fontWeight: 800, width: 250 }}>ERP field</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {mapping.map((m) => {
                    const samples = sheet.rows.slice(0, 3).map((r) => r.cells[m.index]).filter(Boolean);
                    const value = m.mode === 'ignore' ? MODE_IGNORE : m.mode === 'extra' ? MODE_EXTRA : (m.field || '');
                    const ignoredWithData = m.mode === 'ignore' && m.filled > 0;
                    return (
                      <TableRow key={m.index} hover sx={m.mode === 'ignore' ? { '& td': { color: 'text.disabled' } } : undefined}>
                        <TableCell>{m.index + 1}</TableCell>
                        <TableCell sx={{ fontWeight: 700 }}>{m.header}</TableCell>
                        <TableCell sx={{ fontSize: 12.5, maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'text.secondary' }}>
                          {samples.join(' · ') || <em>empty column — kept</em>}
                        </TableCell>
                        <TableCell align="right">{m.filled}</TableCell>
                        <TableCell>
                          <TextField select size="small" fullWidth value={value} error={ignoredWithData || (m.mode === 'field' && !m.field)}
                            inputProps={{ 'aria-label': `Map ${m.header}` }}
                            onChange={(e) => choose(m.index, e.target.value)} SelectProps={{ displayEmpty: true }}>
                            {fields.map((f) => <MenuItem key={f.key} value={f.key}>{f.label}</MenuItem>)}
                            <MenuItem value={MODE_EXTRA}><em>Keep as extra information</em></MenuItem>
                            <MenuItem value={MODE_IGNORE}><em>Ignore this column</em></MenuItem>
                          </TextField>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </TableContainer>
            {converted.length > 0 && (
              <Alert severity="info" sx={{ mt: 1.5 }} data-testid="os-code-check">
                {converted.length} code(s) are numbers that Excel shows with number formatting. The number itself is imported:
                <Box component="table" sx={{ mt: 0.5, fontSize: 12.5, '& td, & th': { pr: 3, textAlign: 'left' } }}>
                  <thead><tr><th>Excel row</th><th>Column</th><th>Shown in Excel</th><th>Imported as</th></tr></thead>
                  <tbody>
                    {converted.slice(0, 8).map((c) => (
                      <tr key={`${c.row}-${c.column}`}><td>{c.row}</td><td>{c.column}</td><td>{c.shown}</td><td><b>{c.code}</b></td></tr>
                    ))}
                  </tbody>
                </Box>
                {converted.length > 8 && `…and ${converted.length - 8} more.`}
              </Alert>
            )}
            {problems.noIdentifier && (
              <Alert severity="warning" sx={{ mt: 1.5 }}>
                No column is mapped to Product Name, Barcode, SKU, Model Number, Brand or Category. Every row needs one of them to say which product it is.
              </Alert>
            )}
            {problems.noQuantity && (
              <Alert severity="info" sx={{ mt: 1.5 }}>
                No column is mapped to Stock Quantity. Rows without a quantity are saved with 0 and add no stock.
              </Alert>
            )}
            {problems.ignoredWithData.length > 0 && (
              <Alert severity="warning" sx={{ mt: 1.5 }}>
                Ignored columns with data will NOT be imported: {problems.ignoredWithData.map((m) => `${m.header} (${m.filled})`).join(', ')}.
              </Alert>
            )}
          </>
        )}
      </DialogContent>
      <DialogActions>
        {!sheet && <Button startIcon={<DownloadIcon />} disabled={busy} data-testid="os-template"
          onClick={() => downloadOpeningTemplate().catch((err) => notify(apiErrorMessage(err, 'The template could not be downloaded.')))}>Download Template</Button>}
        {sheet && !remapOnly && <Button onClick={() => { setParsed(null); setMap([]); }} disabled={busy}>Choose another file</Button>}
        <Box sx={{ flex: 1 }} />
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="contained" onClick={apply} disabled={!sheet || busy || !sheet.rows.length || problems.unassigned.length > 0}
          data-testid="os-import-apply" sx={{ fontWeight: 800 }}>
          {remapOnly ? 'Apply Mapping' : 'Load into Preview'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
