// Bulk import of HSN codes + brand mappings.
//  - Paste tab: paste rows straight from Excel / Notepad (tab, comma, pipe or semicolon
//    separated; header row optional). They are parsed live into the preview below.
//  - File tab: upload .xlsx / .csv (parsed by the server, nothing saved) — sample template download.
// The preview is editable: fix a bad cell in place, or drop the row. Save All sends the valid
// rows to /api/hsn-master/bulk-import/ (one transaction) and shows the server's report; rows
// the server refused stay in the preview to fix.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel,
  IconButton, Stack, Switch, Tab, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Tabs, TextField,
  Typography
} from '@mui/material';
import { Close as CloseIcon, Download as DownloadIcon, UploadFile as UploadIcon } from '@mui/icons-material';
import { notify } from '../../../utils/notify';
import { describeApiError } from '../../../utils/apiWriteGuard';
import { invalidateMaster } from '../../../utils/masterDataCache';
import { bulkImportHsn, fetchHsnMaster, parseHsnImportFile } from './brandHsnApi';
import {
  IMPORT_COLUMNS, IMPORT_COLUMN_LABELS, IMPORT_TEMPLATE_CSV, importRowErrors, normalizeHsnCode,
  parsePastedRows, summarizeImportRows
} from './brandHsnLogic';

const PREVIEW_LIMIT = 300; // rows rendered as editable cells; the rest are still imported
const COL_WIDTH = { hsn_code: 130, brand_name: 150, pattern_label: 180, tax_percentage: 80, description: 200 };

let uid = 0;
const withKeys = (rows) => rows.map((r) => ({ ...r, _key: `r${uid += 1}` }));

export default function HSNBulkImportModal({ open, onClose, onImported }) {
  const [tab, setTab] = useState(0);
  const [text, setText] = useState('');
  const [rows, setRows] = useState([]);
  const [knownCodes, setKnownCodes] = useState(new Set());
  const [onlyInvalid, setOnlyInvalid] = useState(false);
  const [parsingFile, setParsingFile] = useState(false);
  const [fileName, setFileName] = useState('');
  const [saving, setSaving] = useState(false);
  const [report, setReport] = useState(null);
  const fileRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    setTab(0); setText(''); setRows([]); setReport(null); setFileName(''); setOnlyInvalid(false);
    fetchHsnMaster()
      .then((list) => { if (alive) setKnownCodes(new Set(list.map((h) => h.hsn_code))); })
      .catch(() => { if (alive) setKnownCodes(new Set()); });
    return () => { alive = false; };
  }, [open]);

  const onPaste = (value) => {
    setText(value);
    setReport(null);
    setRows(withKeys(parsePastedRows(value)));
  };

  const onFile = async (file) => {
    if (!file) return;
    setFileName(file.name);
    setReport(null);
    setParsingFile(true);
    try {
      const res = await parseHsnImportFile(file);
      // The server numbers nothing: row 1 is the first data line under the header.
      setRows(withKeys((res.rows || []).map((r, i) => ({ row: i + 2, ...r }))));
      if (!(res.rows || []).length) notify('No rows found in that file.', 'warning');
    } catch (err) {
      setRows([]);
      notify(describeApiError(err), 'error');
    } finally {
      setParsingFile(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const downloadTemplate = () => {
    const blob = new Blob([`﻿${IMPORT_TEMPLATE_CSV}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'hsn_brand_mapping_template.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const errorsByKey = useMemo(
    () => Object.fromEntries(rows.map((r) => [r._key, importRowErrors(r, knownCodes)])),
    [rows, knownCodes],
  );
  const summary = useMemo(() => summarizeImportRows(rows, knownCodes), [rows, knownCodes]);
  const shown = useMemo(() => {
    const list = onlyInvalid ? rows.filter((r) => Object.keys(errorsByKey[r._key] || {}).length) : rows;
    return list.slice(0, PREVIEW_LIMIT);
  }, [rows, onlyInvalid, errorsByKey]);

  const setCell = (key, field, value) => setRows((rs) => rs.map((r) => (r._key === key ? { ...r, [field]: value } : r)));
  const dropRow = (key) => setRows((rs) => rs.filter((r) => r._key !== key));

  const saveAll = async () => {
    const valid = rows.filter((r) => !Object.keys(errorsByKey[r._key] || {}).length);
    if (!valid.length) return;
    // eslint-disable-next-line no-alert
    if (summary.invalid && !window.confirm(`${summary.invalid} row${summary.invalid === 1 ? ' has' : 's have'} problems and will be left out. Import the other ${valid.length}?`)) return;
    setSaving(true);
    try {
      const payload = valid.map(({ _key, ...r }) => ({ ...r, hsn_code: normalizeHsnCode(r.hsn_code) }));
      const res = await bulkImportHsn(payload);
      setReport(res);
      // Keep only the rows still needing attention: local problems + rows the server refused.
      const refused = new Set((res.errors || []).map((e) => String(e.row)));
      setRows((rs) => rs.filter((r) => Object.keys(errorsByKey[r._key] || {}).length || refused.has(String(r.row))));
      const done = res.created_count + res.updated_count + res.unchanged_count;
      notify(`Imported ${done} row${done === 1 ? '' : 's'}: ${res.created_count} new, ${res.updated_count} updated HSN codes, ${res.mappings_created} brand mappings added.`,
        res.errors?.length ? 'warning' : 'success');
      invalidateMaster('brands'); // typed brand names may have been created
      onImported?.(res);
      setKnownCodes((s) => new Set([...s, ...payload.map((r) => r.hsn_code)]));
    } catch (err) {
      notify(describeApiError(err), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open} onClose={saving ? undefined : onClose} maxWidth="lg" fullWidth
      disableEscapeKeyDown // handled below: the Paper stops key events reaching the Modal (and any parent dialog)
      PaperProps={{
        'data-nav-own': '', 'data-own-enter': 'true', 'data-testid': 'hsn-import-modal',
        onKeyDown: (e) => {
          e.stopPropagation();
          if (e.key === 'Escape' && !saving) { e.preventDefault(); onClose?.(); }
        },
      }}
    >
      <DialogTitle sx={{ py: 1.25, display: 'flex', alignItems: 'center' }}>
        <Typography variant="h6" component="span" fontWeight={800} sx={{ flex: 1 }}>Import / Bulk Paste HSN</Typography>
        <IconButton size="small" onClick={onClose} disabled={saving} aria-label="Close"><CloseIcon /></IconButton>
      </DialogTitle>
      <DialogContent dividers sx={{ pt: 1 }}>
        <Tabs value={tab} onChange={(_e, v) => setTab(v)} sx={{ mb: 1.5, minHeight: 36 }}>
          <Tab label="Copy-Paste Grid" sx={{ minHeight: 36, fontWeight: 700 }} />
          <Tab label="Excel / CSV File" sx={{ minHeight: 36, fontWeight: 700 }} />
        </Tabs>

        {tab === 0 && (
          <Box sx={{ mb: 1.5 }}>
            <TextField
              fullWidth multiline minRows={5} maxRows={10} value={text} onChange={(e) => onPaste(e.target.value)}
              placeholder={'Paste from Excel or type one row per line:\nHSN Code | Brand Name | Pattern Label | Tax % | Description\n90041000\tRay-Ban\tSunglasses Pattern\t18\n90031100, Oakley, Optical Frames, 12'}
              inputProps={{ 'data-testid': 'hsn-import-paste', style: { fontFamily: 'monospace', fontSize: 13 } }}
            />
            <Typography variant="caption" color="text.secondary">
              Columns: HSN Code, Brand, Pattern Label, Tax %, Description — tab, comma, | or ; separated. A header row is optional
              (any order when it is there). Brand may be blank; a new brand name is added to the Brand master.
            </Typography>
          </Box>
        )}

        {tab === 1 && (
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems={{ sm: 'center' }} sx={{ mb: 1.5 }}>
            <Button variant="contained" component="label" startIcon={parsingFile ? <CircularProgress size={14} color="inherit" /> : <UploadIcon />}
              disabled={parsingFile}>
              Choose .xlsx / .csv
              <input ref={fileRef} hidden type="file" accept=".xlsx,.xlsm,.csv,.txt"
                onChange={(e) => onFile(e.target.files?.[0])} data-testid="hsn-import-file" />
            </Button>
            <Button variant="outlined" startIcon={<DownloadIcon />} onClick={downloadTemplate}>Download sample template</Button>
            {fileName && <Typography variant="body2" color="text.secondary" noWrap>{fileName}</Typography>}
          </Stack>
        )}

        {report && (
          <Alert severity={report.errors?.length ? 'warning' : 'success'} sx={{ mb: 1.5 }} onClose={() => setReport(null)}>
            <strong>{report.created_count}</strong> HSN created · <strong>{report.updated_count}</strong> updated ·{' '}
            <strong>{report.unchanged_count}</strong> unchanged · <strong>{report.mappings_created}</strong> brand mappings added ·{' '}
            <strong>{report.mappings_updated}</strong> mappings updated
            {report.skipped?.length > 0 && <> · {report.skipped.length} empty rows skipped</>}
            {report.errors?.length > 0 && (
              <Box component="ul" sx={{ m: 0, mt: 0.5, pl: 2.5 }}>
                {report.errors.slice(0, 20).map((e) => <li key={`${e.row}-${e.hsn_code}`}>Row {e.row}{e.hsn_code ? ` (${e.hsn_code})` : ''}: {e.error}</li>)}
                {report.errors.length > 20 && <li>… and {report.errors.length - 20} more</li>}
              </Box>
            )}
          </Alert>
        )}

        {rows.length > 0 && (
          <>
            <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap sx={{ mb: 1 }}>
              <Typography variant="subtitle2" fontWeight={800}>Preview</Typography>
              <Chip size="small" color="success" label={`${summary.valid} valid`} />
              {summary.invalid > 0 && <Chip size="small" color="error" label={`${summary.invalid} to fix`} />}
              <Chip size="small" variant="outlined" label={`${summary.newCodes} new code${summary.newCodes === 1 ? '' : 's'}`} />
              <Chip size="small" variant="outlined" label={`${summary.existingCodes} existing (rate / description updated)`} />
              <Box sx={{ flex: 1 }} />
              <FormControlLabel sx={{ m: 0 }} label={<Typography variant="body2">Only rows to fix</Typography>}
                control={<Switch size="small" checked={onlyInvalid} onChange={(e) => setOnlyInvalid(e.target.checked)} />} />
            </Stack>
            <TableContainer sx={{ maxHeight: 360, border: 1, borderColor: 'divider', borderRadius: 2 }}>
              <Table size="small" stickyHeader>
                <TableHead>
                  <TableRow>
                    <TableCell sx={{ fontWeight: 800, width: 50 }}>Row</TableCell>
                    {IMPORT_COLUMNS.map((c) => <TableCell key={c} sx={{ fontWeight: 800, minWidth: COL_WIDTH[c] }}>{IMPORT_COLUMN_LABELS[c]}</TableCell>)}
                    <TableCell sx={{ width: 40 }} />
                  </TableRow>
                </TableHead>
                <TableBody>
                  {shown.map((r) => {
                    const errs = errorsByKey[r._key] || {};
                    return (
                      <TableRow key={r._key} sx={{ bgcolor: Object.keys(errs).length ? 'rgba(239,68,68,0.06)' : undefined }} data-testid="hsn-import-row">
                        <TableCell sx={{ color: 'text.secondary' }}>{r.row}</TableCell>
                        {IMPORT_COLUMNS.map((c) => (
                          <TableCell key={c} sx={{ py: 0.25 }}>
                            <TextField
                              variant="standard" fullWidth value={r[c] ?? ''} onChange={(e) => setCell(r._key, c, e.target.value)}
                              error={Boolean(errs[c])} helperText={errs[c] || ''}
                              inputProps={{ style: { fontSize: 13, fontFamily: c === 'hsn_code' ? 'monospace' : undefined } }}
                              FormHelperTextProps={{ sx: { m: 0, fontSize: 11 } }}
                            />
                          </TableCell>
                        ))}
                        <TableCell sx={{ py: 0 }}>
                          <IconButton size="small" onClick={() => dropRow(r._key)} aria-label={`Remove row ${r.row}`}><CloseIcon fontSize="small" /></IconButton>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </TableContainer>
            {rows.length > PREVIEW_LIMIT && (
              <Typography variant="caption" color="text.secondary">
                Showing the first {PREVIEW_LIMIT} of {rows.length} rows — all valid rows are imported.
              </Typography>
            )}
          </>
        )}
      </DialogContent>
      <DialogActions sx={{ px: 2, py: 1 }}>
        <Button onClick={onClose} disabled={saving}>Close</Button>
        <Button variant="contained" onClick={saveAll} disabled={saving || !summary.valid} data-testid="hsn-import-save"
          startIcon={saving ? <CircularProgress size={14} color="inherit" /> : null}>
          Save All{summary.valid ? ` (${summary.valid})` : ''}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
