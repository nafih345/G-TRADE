// Opening Stock entry screen — the Purchase Entry → Add Multiple Items pattern for opening stock:
// header (number, date, warehouse, remarks), toolbar (Import / Export Excel, Customize Columns,
// Automatic Barcode Generation, bulk Add Rows), the virtualised spreadsheet grid shared with Add
// Multiple Items (VariantGrid: keyboard navigation, paste, duplicate / delete), footer totals and
// Save Draft / Validate / Save. The same screen views and edits a saved entry: an edit sends every
// row with its line id and the server moves stock only by each row's difference.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Box, Button, ButtonGroup, Card, Checkbox, Chip, CircularProgress, Divider, FormControlLabel, IconButton,
  MenuItem, Stack, Switch, TextField, Tooltip, Typography,
} from '@mui/material';
import {
  Add as AddIcon, ContentCopy as DupIcon, DeleteSweep as ClearIcon, Download as ExportIcon, Edit as EditIcon,
  FactCheck as CheckIcon, Save as SaveIcon, SaveAs as DraftIcon, Tune as ColumnsIcon, UploadFile as ImportIcon,
  DeleteOutline as DeleteIcon, SwapHoriz as MapIcon, Close as CloseIcon, Restore as RestoreIcon, Summarize as ReportIcon,
} from '@mui/icons-material';
import VariantGrid from '../variants/VariantGrid';
import FieldLayoutMenu from '../FieldLayoutMenu';
import { layoutStorageKey } from '../fieldLayout';
import OpeningStockImportDialog from './OpeningStockImportDialog';
import {
  addCustomColumn, addRows, applyDefaults, buildCatalog, cleanPrefs, clientErrors, duplicateRow, emptyPrefs, extraHeadersOf,
  fieldMessage, gridTotals, hasData, importCatalog, importReport, newRid, parseClipboard, pasteBlock, payloadRows,
  prefsFromColumns, remapRows, removeCustomColumn, removeRows, reportSheet, requiredColumns, rowNumber, setColumnWidth, resolveColumns, resultsByRid, rowsFromSheet, setCell, sourceColumns,
  MAX_ROWS, NO_DEFAULT_KEYS,
} from './openingStockGrid';
import {
  downloadOpeningTemplate, exportOpeningGrid, fetchOpeningEntry, newClientToken, saveOpeningDraft, saveOpeningStock, updateOpeningEntry,
  validateOpeningRows,
} from '../../purchasing/stock/stockApi';
import { apiErrorMessage } from '../../../utils/apiError';
import { notify } from '../../../utils/notify';
import { ensureEditAccess } from '../../../utils/editPermissions';
import { formatCurrency } from '../../../utils/localeFormat.js';

const PREFS_SCREEN = 'openingStock.grid';
const readPrefs = () => {
  try { return cleanPrefs(JSON.parse(localStorage.getItem(layoutStorageKey(PREFS_SCREEN)))); } catch { return emptyPrefs(); }
};
const writePrefs = (p) => {
  try {
    if (p) localStorage.setItem(layoutStorageKey(PREFS_SCREEN), JSON.stringify(p));
    else localStorage.removeItem(layoutStorageKey(PREFS_SCREEN));
  } catch { /* storage blocked: the layout just isn't remembered */ }
};
// The widths and added columns an entry was saved with (over the user's own).
const entryLook = (data) => ({
  ...(Object.keys(data.column_layout?.widths || {}).length ? { widths: data.column_layout.widths } : {}),
  ...(data.column_layout?.custom?.length ? { custom: data.column_layout.custom } : {}),
});
const userHidden = () => readPrefs().layout?.hidden || [];
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const DETAIL_LOCKED = new Set(['name', 'sku', 'barcode', 'secondary_barcode', 'category', 'sub_category', 'group', 'sub_group', 'brand', 'product_type',
  'model_no', 'color', 'size', 'material', 'sale_price', 'mrp', 'batch_no', 'rack', 'supplier']);
const VIEWS = [
  { value: 'all', label: 'All rows' },
  { value: 'error', label: 'Errors' },
  { value: 'existing', label: 'Existing products' },
  { value: 'new', label: 'New products' },
];

const LIST_LABELS = { categories: 'Categories', sub_categories: 'Subcategories', groups: 'Groups', sub_groups: 'Subgroups',
  brands: 'Brands', product_types: 'Product types' };

export default function OpeningStockEditor({ meta, entryId = null, startEditing = false, onSaved, onClose, onDelete: onDeleteEntry }) {
  const caps = meta?.permissions || {};
  const canSave = Boolean(caps.adjust_stock);
  const canViewCost = caps.view_cost !== false;

  const [loading, setLoading] = useState(Boolean(entryId));
  const [entry, setEntry] = useState(null); // the saved entry (posted or draft) when one is open
  const [editing, setEditing] = useState(!entryId);
  const [header, setHeader] = useState({ entry_date: today(), warehouse_id: meta?.default_warehouse_id || '', remarks: '' });
  const [rows, setRows] = useState(() => addRows([], 10));
  const [session, setSession] = useState({ kind: 'manual' }); // or { kind: 'import', file_name, sheet, mapping }
  const [prefs, setPrefs] = useState(readPrefs);
  const [layoutDirty, setLayoutDirty] = useState(false);
  const [newColumn, setNewColumn] = useState('');
  const [removed, setRemoved] = useState([]); // rows of the Excel file taken out before saving (for the report)
  const [autoBarcode, setAutoBarcode] = useState(false);
  const [results, setResults] = useState({}); // rid → server result
  const [summary, setSummary] = useState(null);
  const [extraErrors, setExtraErrors] = useState([]);
  const [busy, setBusy] = useState('');
  const [selected, setSelected] = useState(() => new Set());
  const [view, setView] = useState('all');
  const [customCount, setCustomCount] = useState('50');
  const [panelAnchor, setPanelAnchor] = useState(null);
  const [importOpen, setImportOpen] = useState(false);
  const [remapOpen, setRemapOpen] = useState(false);
  const [dirty, setDirty] = useState(false);
  const tokenRef = useRef(null);
  const autoEdited = useRef(false);
  const gridRef = useRef(null);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  const isPosted = entry?.status === 'POSTED';
  const draftId = entry?.status === 'DRAFT' ? entry.id : null;
  const reviewRequired = entry?.review_required || ''; // locked by the server until its data is checked
  const readOnly = !editing || !canSave || Boolean(reviewRequired);

  // -------------------------------------------------------------------------- columns
  const catalog = useMemo(() => {
    if (session.kind === 'import' && session.mapping) return importCatalog(session.mapping, { canViewCost, custom: prefs.custom }).catalog;
    return buildCatalog({ extraHeaders: [...new Set([...extraHeadersOf(rows), ...(prefs.custom || [])])], canViewCost });
  }, [session, canViewCost, rows, prefs.custom]);
  const fromExcel = session.kind === 'import';
  const columns = useMemo(() => resolveColumns(catalog, prefs), [catalog, prefs]);
  const defaults = prefs.defaults || {};
  const visible = columns.filter((c) => c.visible);

  const changeColumns = (next) => {
    setPrefs((p) => prefsFromColumns(next, p));
    setLayoutDirty(true);
  };
  const resizeColumn = (key, px) => { setPrefs((p) => setColumnWidth(p, key, px)); setLayoutDirty(true); };
  const addColumn = () => {
    const next = addCustomColumn(prefs, newColumn, columns);
    if (!next) { notify(newColumn.trim() ? 'There is already a column with this name — tick it in the list.' : 'Type a name for the column.'); return; }
    setPrefs(next); setNewColumn(''); setLayoutDirty(true);
  };
  const saveLayout = () => {
    const saved = readPrefs();
    // An Excel session's column order belongs to that file: only Required / defaults are kept then.
    writePrefs(session.kind === 'import' ? { ...saved, required: prefs.required, defaults: prefs.defaults, widths: prefs.widths } : prefs);
    setLayoutDirty(false);
    notify(session.kind === 'import'
      ? 'Required, default and width settings saved. An imported sheet shows its own columns; set your usual columns in a new entry.'
      : 'Column layout saved — it opens like this next time.');
  };
  const restoreDefault = () => {
    writePrefs(null);
    setPrefs(session.kind === 'import' && session.mapping
      ? cleanPrefs({ layout: importCatalog(session.mapping, { canViewCost }).layout })
      : emptyPrefs());
    setLayoutDirty(false);
  };

  // -------------------------------------------------------------------------- load an entry
  const loadEntry = useCallback(async (id, { edit = false } = {}) => {
    setLoading(true);
    try {
      const data = await fetchOpeningEntry(id);
      setEntry(data);
      setHeader({ entry_date: data.entry_date || today(), warehouse_id: data.warehouse_id || meta?.default_warehouse_id || '',
        remarks: data.remarks || '' });
      setAutoBarcode(Boolean(data.auto_barcode));
      const loaded = (data.rows || []).map((r) => ({ ...r, _rid: newRid() }));
      setRows(data.status === 'DRAFT' && loaded.length < 5 ? addRows(loaded, 5 - loaded.length) : loaded);
      const src = data.source_columns || [];
      if (data.method === 'IMPORT' && src.length) {
        const mapping = src.map((c, i) => ({ index: c.index ?? i, header: c.header, mode: c.mode || 'extra', field: c.field || '', filled: 0 }));
        setSession({ kind: 'import', file_name: data.file_name, mapping, sheet: null });
        const base = importCatalog(mapping, { canViewCost, userHidden: userHidden() }).layout;
        setPrefs(cleanPrefs({ ...readPrefs(), ...entryLook(data), layout: data.column_layout?.order ? data.column_layout : base }));
      } else {
        setSession({ kind: 'manual' });
        setPrefs(cleanPrefs({ ...readPrefs(), ...entryLook(data), ...(data.column_layout?.order ? { layout: data.column_layout } : {}) }));
      }
      setResults({}); setSummary(null); setExtraErrors([]); setSelected(new Set()); setRemoved([]); setDirty(false);
      setEditing(data.status === 'DRAFT' || edit);
      tokenRef.current = null;
    } catch (err) {
      notify(apiErrorMessage(err, 'Could not open this opening stock entry.'));
    } finally {
      setLoading(false);
    }
  }, [meta, canViewCost]);

  useEffect(() => {
    if (entryId) loadEntry(entryId, { edit: false });
  }, [entryId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // Once only: the address keeps mode=edit, and the reload after a save must stay a read-only view.
    if (entryId && startEditing && !autoEdited.current && entry?.id === entryId && entry.status === 'POSTED' && !editing) {
      autoEdited.current = true;
      startEdit();
    }
  }, [entry]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!header.warehouse_id && meta?.default_warehouse_id) setHeader((h) => ({ ...h, warehouse_id: meta.default_warehouse_id }));
  }, [meta]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const startEdit = async () => {
    if (!entry) return;
    const ok = await ensureEditAccess({ module: 'inventory', recordId: String(entry.id), recordRef: entry.batch_number });
    if (ok) setEditing(true);
  };

  // -------------------------------------------------------------------------- rows
  const touch = () => { tokenRef.current = null; setDirty(true); };
  const onCellChange = useCallback((rid, key, value) => {
    touch();
    setRows((rs) => setCell(rs, rid, key, value));
    setResults((res) => (res[rid] ? { ...res, [rid]: undefined } : res));
  }, []);
  const addCount = (n) => {
    const count = Number.parseInt(n, 10) || 0;
    if (count <= 0) return;
    if (rows.length + count > MAX_ROWS) notify(`At most ${MAX_ROWS.toLocaleString('en-IN')} rows per entry.`);
    const first = rows.length;
    setRows((rs) => addRows(rs, count, defaults));
    setTimeout(() => gridRef.current?.focusRow?.(first), 30);
  };
  // Rows of the Excel file that leave the grid are still accounted for in the import report.
  const noteRemoved = useCallback((gone, reasonOf = () => ({ reason: 'Removed from the import by the user.' })) => {
    const fromFile = gone.filter((r) => r.row_number && !r.line_id && hasData(r, {}));
    if (fromFile.length) setRemoved((x) => [...x, ...fromFile.map((row) => ({ row, ...reasonOf(row) }))]);
  }, []);
  const onDelete = useCallback((rid) => {
    const row = rowsRef.current.find((r) => r._rid === rid);
    if (row && hasData(row, defaults)) {
      const label = row.name || row.barcode || 'this row';
      if (!window.confirm(row.line_id
        ? `Remove ${label} from the entry? Its opening quantity is taken back out of stock when you save.`
        : `Remove ${label}? What you typed in it is lost.`)) return;
    }
    touch();
    if (row) noteRemoved([row]);
    setRows((rs) => { const next = removeRows(rs, [rid]); return next.length ? next : addRows([], 1, defaults); });
  }, [defaults]); // eslint-disable-line react-hooks/exhaustive-deps
  const onDuplicate = useCallback((rid) => { touch(); setRows((rs) => duplicateRow(rs, rid)); }, []);
  const removeSelected = () => {
    const doomed = rows.filter((r) => selected.has(r._rid));
    const withData = doomed.filter((r) => hasData(r, defaults)).length;
    if (!doomed.length) return;
    if (withData && !window.confirm(`Remove ${doomed.length} selected row(s)? ${withData} of them have data.`)) return;
    touch();
    noteRemoved(doomed);
    setRows((rs) => { const next = removeRows(rs, [...selected]); return next.length ? next : addRows([], 1, defaults); });
    setSelected(new Set());
  };
  const duplicateSelected = () => {
    touch();
    setRows((rs) => [...selected].reduce((acc, rid) => duplicateRow(acc, rid), rs));
  };
  const clearRows = () => {
    const n = rows.filter((r) => hasData(r, defaults)).length;
    if (n && !window.confirm(isPosted
      ? `Clear all ${n} row(s)? Saving the entry like this takes all of its opening stock back out.`
      : `Clear all ${n} row(s) from the grid?`)) return;
    touch();
    setRows(addRows([], 10, defaults));
    setResults({}); setSummary(null); setSelected(new Set()); setRemoved([]);
    if (!isPosted) setSession({ kind: 'manual' });
  };
  const fillDefaults = () => { touch(); setRows((rs) => applyDefaults(rs, defaults)); };

  // -------------------------------------------------------------------------- errors / totals
  const clientErrs = useMemo(() => clientErrors(rows, columns, defaults), [rows, columns, defaults]);
  // -------------------------------------------------------------------------- paste
  const shownRows = useMemo(() => {
    if (view === 'all') return rows;
    return rows.filter((r) => {
      const res = results[r._rid];
      if (view === 'error') return res?.status === 'error' || clientErrs[r._rid];
      if (view === 'existing') return res?.match?.kind === 'existing' || (r.line_id && r.created_product === false);
      if (view === 'new') return res?.match?.kind === 'new' || (r.line_id && r.created_product);
      return true;
    });
  }, [rows, results, view, clientErrs]);

  const gridColumns = useMemo(() => (fromExcel ? [{
    key: '_row', label: 'Excel Row', width: 80, display: (row) => row.row_number || '—',
  }] : []).concat(visible.map((c) => ({
    key: c.key,
    label: c.label,
    sublabel: session.kind === 'import' ? (c.extra ? 'Extra information' : (c.label !== c.fieldLabel ? c.fieldLabel : '')) : '',
    width: c.width || 130,
    align: c.align,
    numeric: c.numeric,
    required: c.required,
    placeholder: (row) => {
      if (c.key === 'barcode' && !row.barcode) {
        const code = results[row._rid]?.generated_barcode;
        if (code) return `Auto: ${code}`;
        if (autoBarcode && !readOnly) return 'Generated on save';
      }
      if (c.defaultValue && !row[c.key]) return c.defaultValue;
      return '';
    },
    readOnly: (row) => Boolean(row.line_id && row.created_product === false && DETAIL_LOCKED.has(c.key)),
    options: c.list ? () => [{ label: LIST_LABELS[c.list], items: meta?.options?.[c.list] || [] }] : undefined,
  }))).concat([{
    key: '_match', label: 'Status', width: 150,
    display: (row) => {
      const res = results[row._rid];
      if (res) {
        if (res.status === 'error') return '⚠ Error';
        const m = res.match || {};
        if (m.kind === 'existing') return `Existing · ${m.sku}`;
        if (res.status === 'duplicate') return 'New · possible duplicate';
        return res.status === 'warning' ? 'New product · note' : 'New product';
      }
      if (row.line_id) return row.created_product === false ? `Existing · ${row.product_sku || ''}` : `Saved · ${row.product_sku || ''}`;
      return '';
    },
  }]), [visible, session.kind, fromExcel, results, autoBarcode, readOnly, meta]);

  const onPasteCells = (rowIndex, colIndex, text) => {
    const matrix = parseClipboard(text);
    const inputKeys = gridColumns.slice(colIndex).filter((c) => !c.display).map((c) => c.key);
    const target = shownRows[rowIndex];
    const at = target ? rows.findIndex((r) => r._rid === target._rid) : rowIndex;
    touch();
    setRows((rs) => pasteBlock(rs, at, inputKeys, matrix, defaults));
    notify(`Pasted ${matrix.length} row(s) × ${Math.min(matrix[0]?.length || 0, inputKeys.length)} column(s).`);
  };

  const gridErrors = useMemo(() => {
    const out = {};
    rows.forEach((r) => {
      const server = results[r._rid]?.errors;
      const merged = { ...(server || {}), ...(clientErrs[r._rid] || {}) };
      if (Object.keys(merged).length) out[r._rid] = merged;
    });
    return out;
  }, [rows, results, clientErrs]);
  const totals = useMemo(() => gridTotals(rows, defaults), [rows, defaults]);
  const issueList = useMemo(() => {
    const out = [];
    rows.forEach((r, i) => {
      const errs = gridErrors[r._rid];
      if (errs) Object.entries(errs).forEach(([k, m]) => out.push({ rid: r._rid, row: rowNumber(r, i, fromExcel), text: fieldMessage(k, m), hidden: !visible.some((c) => c.key === k) }));
    });
    return out;
  }, [rows, gridErrors, visible, fromExcel]);
  const warnCount = Object.values(results).filter((r) => r && r.status !== 'error' && r.status !== 'ok').length;

  const focusRow = (rid) => {
    setView('all');
    const i = rows.findIndex((r) => r._rid === rid);
    setTimeout(() => gridRef.current?.focusRow?.(i), 30);
  };

  // -------------------------------------------------------------------------- server calls
  const requiredKeys = requiredColumns(columns).map((c) => c.key);
  const columnLayout = () => ({ ...(prefs.layout || {}), required: prefs.required, defaults: prefs.defaults,
    widths: prefs.widths, custom: prefs.custom });
  const body = () => ({
    rows: payloadRows(rows, defaults, { canViewCost, excelRows: fromExcel }),
    auto_barcode: autoBarcode,
    required: requiredKeys,
    header,
    column_layout: columnLayout(),
    ...(session.kind === 'import' && session.mapping ? { source_columns: sourceColumns(session.mapping), file_name: session.file_name } : {}),
  });

  const applyServer = (data, sent) => {
    const map = resultsByRid(sent, data.results, defaults);
    setResults(map);
    setSummary(data.summary || null);
    setExtraErrors(data.errors || []);
    return map;
  };

  const validate = async () => {
    const payload = body();
    if (!payload.rows.length) { notify('Type or import at least one item first.'); return null; }
    setBusy('validate');
    try {
      const data = await validateOpeningRows(payload.rows, {
        auto_barcode: autoBarcode, required: requiredKeys, ...(isPosted ? { batch_id: entry.id } : {}),
      });
      applyServer(data, rows);
      const s = data.summary;
      notify(s.invalid ? `${s.invalid} row(s) need fixing — see the list under the grid.` : `All ${s.total} row(s) are ready to save.`);
      return data;
    } catch (err) {
      notify(apiErrorMessage(err));
      return null;
    } finally { setBusy(''); }
  };

  const save = async () => {
    if (busy || !canSave || readOnly) return;
    const payload = body();
    if (!payload.rows.length && !isPosted) { notify('Type or import at least one item first.'); return; }
    if (Object.keys(clientErrs).length) {
      notify(`${Object.keys(clientErrs).length} row(s) need fixing — see the list under the grid.`);
      return;
    }
    const verb = isPosted ? 'Update' : 'Save';
    if (!window.confirm(`${verb} opening stock: ${totals.products} item(s), ${totals.qty.toLocaleString('en-IN')} units${canViewCost ? `, ${formatCurrency(totals.value)} at purchase price` : ''}?${totals.noQuantity ? `\n${totals.noQuantity} item(s) have no Stock Quantity: they are saved with 0 and add no stock.` : ''}${summary?.named ? `\n${summary.named} item(s) have no Product Name: they are listed by their brand, model number or barcode.` : ''}${removed.length ? `\n${removed.length} row(s) of the file were removed and are not imported.` : ''}${isPosted ? '\nOnly the changes are applied to stock.' : ''}`)) return;
    setBusy('save');
    try {
      if (isPosted) {
        const data = await updateOpeningEntry(entry.id, { ...payload, revision: entry.revision });
        setDirty(false);
        onSaved?.(data, { edited: true });
        await loadEntry(entry.id, { edit: false });
      } else {
        if (!tokenRef.current) tokenRef.current = newClientToken();
        const data = await saveOpeningStock(session.kind === 'import' ? 'import' : 'manual', {
          ...payload, client_token: tokenRef.current, ...(draftId ? { draft_id: draftId } : {}),
        });
        tokenRef.current = null;
        setDirty(false);
        const report = fromExcel && importReport(rows, results, removed, { posted: true, defaults });
        onSaved?.(data.batch, { created: true, report, reportFile: report && { ...reportSheet(report, columns),
          file_name: `${data.batch.batch_number}-import-report` } });
        if (data.batch.id === entryId) await loadEntry(data.batch.id, { edit: false }); // a posted draft
      }
    } catch (err) {
      const d = err?.response?.data;
      if (err?.response?.status === 400 && d?.results) {
        tokenRef.current = null;
        applyServer(d, rows);
        setView('error');
      }
      notify(apiErrorMessage(err));
    } finally { setBusy(''); }
  };

  const saveDraft = async () => {
    if (busy || !canSave) return;
    setBusy('draft');
    try {
      const payload = body();
      const data = await saveOpeningDraft({ ...payload, method: session.kind === 'import' ? 'IMPORT' : 'MANUAL',
        ...(draftId ? { draft_id: draftId } : {}) });
      setDirty(false);
      setEntry((e) => ({ ...(e || {}), ...data, status: 'DRAFT' }));
      onSaved?.(data, { draft: true });
      notify('Draft saved. Nothing is added to stock until you click Save Opening Stock.');
    } catch (err) {
      notify(apiErrorMessage(err));
    } finally { setBusy(''); }
  };

  const exportExcel = async () => {
    const withData = columns.filter((c) => c.visible || rows.some((r) => String(r[c.key] ?? '').trim()));
    try {
      await exportOpeningGrid({
        columns: withData.map((c) => ({ key: c.key, label: c.label })),
        rows: payloadRows(rows, defaults, { canViewCost }),
        file_name: entry?.batch_number || (session.file_name ? `${session.file_name.replace(/\.[^.]+$/, '')}-checked` : 'opening-stock'),
      });
    } catch (err) {
      notify(apiErrorMessage(err, 'Export failed.'));
    }
  };

  // -------------------------------------------------------------------------- Excel
  const downloadReport = async () => {
    const report = importReport(rows, results, removed, { defaults });
    try {
      await exportOpeningGrid({ ...reportSheet(report, columns), file_name: `${(session.file_name || 'opening-stock').replace(/\.[^.]+$/, '')}-check-report` });
    } catch (err) {
      notify(apiErrorMessage(err, 'The report could not be downloaded.'));
    }
  };
  const applyImport = ({ sheet, mapping, file_name }) => {
    if (rows.some((r) => hasData(r, defaults)) && !window.confirm('Replace the rows in the grid with the rows of this file?')) return;
    const imported = rowsFromSheet(sheet, mapping);
    setSession({ kind: 'import', file_name, sheet, mapping });
    setPrefs((p) => cleanPrefs({ ...p, layout: importCatalog(mapping, { canViewCost, userHidden: userHidden(), custom: p.custom }).layout }));
    setRows(imported.length ? imported : addRows([], 1));
    setResults({}); setSummary(null); setView('all'); setSelected(new Set()); setRemoved([]);
    setImportOpen(false);
    touch();
    notify(`${imported.length.toLocaleString('en-IN')} row(s) loaded from ${file_name}. Review them, then Validate.`);
  };
  const applyRemap = ({ mapping }) => {
    setSession((s) => ({ ...s, mapping }));
    setPrefs((p) => cleanPrefs({ ...p, layout: importCatalog(mapping, { canViewCost, userHidden: userHidden(), custom: p.custom }).layout }));
    setRows((rs) => remapRows(rs, mapping));
    setResults({}); setSummary(null);
    setRemapOpen(false);
    touch();
  };
  const removeInvalid = () => {
    const bad = rows.filter((r) => results[r._rid]?.status === 'error');
    if (!bad.length) return;
    if (!window.confirm(`Leave out the ${bad.length} row(s) with errors? They are not imported; the import report lists each one with its Excel row number and reason.`)) return;
    touch();
    noteRemoved(bad, (r) => ({
      reason: Object.entries(results[r._rid].errors).map(([k, m]) => fieldMessage(k, m)).join(' '),
      duplicate: results[r._rid].duplicate, conflict: results[r._rid].barcode_conflict,
    }));
    setSummary(null);
    setRows((rs) => removeRows(rs, bad.map((r) => r._rid)));
    setResults((res) => { const n = { ...res }; bad.forEach((r) => { delete n[r._rid]; }); return n; });
  };

  // -------------------------------------------------------------------------- keys
  const onKeyDown = (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) { e.preventDefault(); save(); }
  };

  if (loading) {
    return <Box sx={{ py: 8, textAlign: 'center' }}><CircularProgress /></Box>;
  }

  const barcodeHidden = !visible.some((c) => c.key === 'barcode');
  const number = entry?.batch_number || (draftId ? 'Draft — numbered when posted' : 'New — numbered on saving');
  const warehouses = meta?.warehouses || [];

  return (
    <Card variant="outlined" sx={{ borderRadius: 3 }} onKeyDown={onKeyDown} data-testid="os-editor">
      {reviewRequired && <Alert severity="warning" sx={{ m: 1.5, mb: 0 }} data-testid="os-review-required">{reviewRequired}</Alert>}
      {/* Header ------------------------------------------------------------------------------------ */}
      <Box sx={{ p: 1.5, display: 'grid', gap: 1.5, gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr', md: '220px 170px 240px 1fr' }, alignItems: 'center', borderBottom: '1px solid', borderColor: 'divider' }}>
        <Box>
          <Typography variant="caption" color="text.secondary">Opening Stock Number</Typography>
          <Stack direction="row" spacing={1} alignItems="center">
            <Typography variant="subtitle1" fontWeight={800} sx={{ fontFamily: entry?.batch_number ? 'monospace' : undefined }} data-testid="os-number">{number}</Typography>
            {entry && <Chip size="small" label={entry.status === 'DRAFT' ? 'Draft' : reviewRequired ? 'Needs review' : (editing ? 'Editing' : 'Posted')} color={entry.status === 'DRAFT' ? 'default' : (editing || reviewRequired) ? 'warning' : 'success'} />}
          </Stack>
          {isPosted && entry.revision > 0 && <Typography variant="caption" color="text.secondary">Edited {entry.revision}× · last by {entry.edited_by || '—'}</Typography>}
        </Box>
        <TextField size="small" type="date" label="Entry Date" value={header.entry_date} InputLabelProps={{ shrink: true }}
          disabled={readOnly} onChange={(e) => { touch(); setHeader((h) => ({ ...h, entry_date: e.target.value })); }} />
        <TextField size="small" select label="Warehouse" value={header.warehouse_id || ''} disabled={readOnly || isPosted}
          helperText={isPosted ? 'Fixed once posted' : ''} onChange={(e) => { touch(); setHeader((h) => ({ ...h, warehouse_id: e.target.value })); }}
          SelectProps={{ displayEmpty: true }}>
          {!warehouses.length && <MenuItem value="">Branch default</MenuItem>}
          {warehouses.map((w) => <MenuItem key={w.id} value={w.id}>{w.name}{w.code ? ` (${w.code})` : ''}</MenuItem>)}
        </TextField>
        <TextField size="small" label="Remarks" value={header.remarks} disabled={readOnly} inputProps={{ maxLength: 2000 }}
          onChange={(e) => { touch(); setHeader((h) => ({ ...h, remarks: e.target.value })); }} />
      </Box>

      {/* Toolbar ----------------------------------------------------------------------------------- */}
      <Box sx={{ px: 1.5, py: 1, display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap', borderBottom: '1px solid', borderColor: 'divider' }}>
        {!readOnly && !isPosted && (
          <Button size="small" variant="outlined" startIcon={<ImportIcon />} onClick={() => setImportOpen(true)} data-testid="os-import">Import Excel</Button>
        )}
        {!readOnly && !isPosted && (
          <Button size="small" variant="outlined" startIcon={<ExportIcon />} data-testid="os-template-button"
            onClick={() => downloadOpeningTemplate().catch((err) => notify(apiErrorMessage(err, 'The template could not be downloaded.')))}>Template</Button>
        )}
        <Button size="small" variant="outlined" startIcon={<ExportIcon />} onClick={exportExcel} disabled={!totals.products && !columns.length}>Export Excel</Button>
        <Button size="small" variant="outlined" startIcon={<ColumnsIcon />} onClick={(e) => setPanelAnchor(e.currentTarget)} data-testid="os-columns">
          Customize Columns{layoutDirty ? ' •' : ''}
        </Button>
        {session.kind === 'import' && session.sheet && !readOnly && (
          <Button size="small" startIcon={<MapIcon />} onClick={() => setRemapOpen(true)}>Column Mapping</Button>
        )}
        <Tooltip title={barcodeHidden && autoBarcode ? 'Barcode 1 is hidden, but missing codes are still generated and saved.' : 'Fills an empty Barcode 1 on new products from the barcode series (Administration → Barcode Settings). Barcode 2 is never generated.'}>
          <FormControlLabel sx={{ ml: 0.5 }}
            control={<Switch size="small" checked={autoBarcode} disabled={readOnly} onChange={(e) => { touch(); setAutoBarcode(e.target.checked); setResults({}); }} inputProps={{ 'data-testid': 'os-auto-barcode' }} />}
            label={<Typography variant="body2" fontWeight={700}>Automatic Barcode Generation: {autoBarcode ? 'ON' : 'OFF'}</Typography>} />
        </Tooltip>
        <Box sx={{ flex: 1 }} />
        {!readOnly && (
          <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap>
            <ButtonGroup size="small" variant="outlined">
              <Button startIcon={<AddIcon />} onClick={() => addCount(1)} data-testid="os-add-1">Add Row</Button>
              <Button onClick={() => addCount(5)} data-testid="os-add-5">+5</Button>
              <Button onClick={() => addCount(10)} data-testid="os-add-10">+10</Button>
              <Button onClick={() => addCount(25)} data-testid="os-add-25">+25</Button>
            </ButtonGroup>
            <TextField size="small" type="number" value={customCount} onChange={(e) => setCustomCount(e.target.value)}
              inputProps={{ min: 1, max: MAX_ROWS, 'aria-label': 'Number of rows', 'data-testid': 'os-add-count' }} sx={{ width: 80 }}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); addCount(customCount); } }} />
            <Button size="small" variant="contained" disableElevation onClick={() => addCount(customCount)} data-testid="os-add-custom">Add Rows</Button>
          </Stack>
        )}
      </Box>

      {/* Import / check summary --------------------------------------------------------------------- */}
      {(session.kind === 'import' || summary) && (
        <Box sx={{ px: 1.5, py: 1, display: 'flex', gap: 0.75, flexWrap: 'wrap', alignItems: 'center', bgcolor: 'action.hover', borderBottom: '1px solid', borderColor: 'divider' }} data-testid="os-summary">
          {session.kind === 'import' && <Chip size="small" icon={<ImportIcon />} label={session.file_name || 'Excel file'} sx={{ fontWeight: 700 }} />}
          <Chip size="small" label={`${fromExcel ? 'Excel rows' : 'Total rows'} ${(summary ? summary.total : totals.products) + removed.length}`} />
          {removed.length > 0 && <Chip size="small" color="warning" label={`Left out ${removed.length}`} />}
          {summary && <>
            <Chip size="small" color="success" variant="outlined" label={`Valid ${summary.valid}`} />
            <Chip size="small" color={summary.invalid ? 'error' : 'default'} variant={summary.invalid ? 'filled' : 'outlined'} label={`Invalid ${summary.invalid}`} onClick={() => setView('error')} />
            <Chip size="small" color={summary.duplicates ? 'warning' : 'default'} variant="outlined" label={`Duplicates ${summary.duplicates}`} />
            <Chip size="small" color={summary.barcode_conflicts ? 'error' : 'default'} variant="outlined" label={`Barcode conflicts ${summary.barcode_conflicts || 0}`} />
            <Chip size="small" variant="outlined" label={`Existing products ${summary.existing}`} onClick={() => setView('existing')} />
            <Chip size="small" variant="outlined" label={`New products ${summary.new}`} onClick={() => setView('new')} />
            <Chip size="small" variant="outlined" label={`Barcode 1 values ${summary.barcode_1}`} />
            <Chip size="small" variant="outlined" label={`Barcode 2 values ${summary.barcode_2}`} />
            {autoBarcode && <Chip size="small" color="info" variant="outlined" label={`Barcodes to generate ${summary.generated_barcodes}`} />}
            <Chip size="small" color={summary.missing_required ? 'error' : 'default'} variant="outlined" label={`Missing required ${summary.missing_required}`} />
            {summary.named > 0 && <Chip size="small" color="info" variant="outlined" label={`No product name ${summary.named}`} />}
            {summary.no_quantity > 0 && <Chip size="small" color="warning" variant="outlined" label={`No stock quantity ${summary.no_quantity}`} />}
            {summary.no_cost > 0 && canViewCost && <Chip size="small" color="warning" variant="outlined" label={`No purchase price ${summary.no_cost}`} />}
          </>}
          {!summary && <Typography variant="caption" color="text.secondary">Click Validate to check every row against the product master.</Typography>}
          <Box sx={{ flex: 1 }} />
          {fromExcel && (summary || removed.length > 0) && !readOnly && <Button size="small" startIcon={<ReportIcon />} onClick={downloadReport} data-testid="os-check-report">Download report</Button>}
          {summary?.invalid > 0 && !readOnly && <Button size="small" color="error" startIcon={<DeleteIcon />} onClick={removeInvalid} data-testid="os-remove-invalid">Leave out invalid rows</Button>}
        </Box>
      )}

      {/* Grid ------------------------------------------------------------------------------------- */}
      <Box sx={{ p: 1.5 }}>
        <Stack direction="row" spacing={0.75} alignItems="center" sx={{ mb: 1 }} flexWrap="wrap" useFlexGap>
          {VIEWS.map((v) => (
            <Chip key={v.value} size="small" label={v.label} color={view === v.value ? 'primary' : 'default'}
              variant={view === v.value ? 'filled' : 'outlined'} onClick={() => setView(v.value)} />
          ))}
          <Box sx={{ flex: 1 }} />
          {selected.size > 0 && !readOnly && <>
            <Typography variant="caption">{selected.size} selected</Typography>
            <Button size="small" startIcon={<DupIcon />} onClick={duplicateSelected}>Duplicate</Button>
            <Button size="small" color="error" startIcon={<DeleteIcon />} onClick={removeSelected}>Remove</Button>
          </>}
          {!readOnly && Object.keys(defaults).length > 0 && <Button size="small" startIcon={<RestoreIcon />} onClick={fillDefaults}>Fill defaults into blank cells</Button>}
          {!readOnly && <Button size="small" color="inherit" startIcon={<ClearIcon />} onClick={clearRows}>Clear Rows</Button>}
        </Stack>
        <VariantGrid
          ref={gridRef}
          rows={shownRows}
          columns={gridColumns}
          errors={gridErrors}
          selected={selected}
          onToggle={(rid) => setSelected((s) => { const n = new Set(s); n.has(rid) ? n.delete(rid) : n.add(rid); return n; })}
          onToggleAll={(on) => setSelected(on ? new Set(shownRows.map((r) => r._rid)) : new Set())}
          onChange={onCellChange}
          onDuplicate={onDuplicate}
          onDelete={onDelete}
          sort={null}
          onSort={() => {}}
          onPasteCells={onPasteCells}
          onResizeColumn={resizeColumn}
          readOnly={readOnly}
          height={Math.min(520, Math.max(260, 36 + shownRows.length * 34))}
          footerHint="↑ ↓ ← → / Enter move between cells · paste a block copied from Excel · Ctrl+S save"
          emptyState={<Typography color="text.secondary">No rows in this view.</Typography>}
        />
        {(issueList.length > 0 || extraErrors.length > 0) && (
          <Alert severity="error" sx={{ mt: 1.5, maxHeight: 180, overflowY: 'auto' }} data-testid="os-issues">
            <Typography variant="body2" fontWeight={800}>{issueList.length + extraErrors.length} problem(s) — nothing is saved until they are fixed:</Typography>
            {extraErrors.map((t) => <Typography key={t} variant="body2">• {t}</Typography>)}
            {issueList.slice(0, 200).map((it, i) => (
              <Typography key={`${it.rid}-${i}`} variant="body2" sx={{ cursor: 'pointer', '&:hover': { textDecoration: 'underline' } }} onClick={() => focusRow(it.rid)}>
                • {fromExcel ? 'Excel row' : 'Row'} {it.row}: {it.text}{it.hidden ? ' (column hidden — show it in Customize Columns)' : ''}
              </Typography>
            ))}
          </Alert>
        )}
        {warnCount > 0 && !issueList.length && (
          <Alert severity="info" sx={{ mt: 1.5 }}>{warnCount} row(s) have notes (existing product, possible duplicate, no product name, stock quantity or purchase price…) — hover the row number to read them. They can be saved.</Alert>
        )}
      </Box>

      {/* Footer ------------------------------------------------------------------------------------ */}
      <Divider />
      <Box sx={{ px: 1.5, py: 1, display: 'flex', gap: 2.5, flexWrap: 'wrap', alignItems: 'center' }} data-testid="os-footer">
        <Typography variant="body2">Total Rows <b>{totals.rows}</b></Typography>
        <Typography variant="body2">Total Products <b data-testid="os-total-products">{totals.products}</b></Typography>
        <Typography variant="body2">Total Quantity <b data-testid="os-total-qty">{totals.qty.toLocaleString('en-IN')}</b></Typography>
        {canViewCost && <Typography variant="body2">Opening Stock Value <b>{formatCurrency(totals.value)}</b> <Typography component="span" variant="caption" color="text.secondary">(qty × purchase price)</Typography></Typography>}
        {summary && <Typography variant="body2" color="text.secondary">New {summary.new} · Existing {summary.existing}{autoBarcode ? ` · Barcodes to generate ${summary.generated_barcodes}` : ''} · Errors {summary.invalid}</Typography>}
      </Box>
      <Divider />
      <Box sx={{ px: 1.5, py: 1.25, display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
        {onClose && <Button startIcon={<CloseIcon />} onClick={() => { if (!dirty || window.confirm('Leave without saving your changes?')) onClose(); }}>{readOnly ? 'Close' : 'Cancel'}</Button>}
        <Box sx={{ flex: 1 }} />
        {readOnly && isPosted && canSave && onDeleteEntry && <Button color="error" variant="outlined" startIcon={<DeleteIcon />} onClick={() => onDeleteEntry(entry)} data-testid="os-delete">Delete Opening Stock</Button>}
        {readOnly && isPosted && canSave && !reviewRequired && <Button variant="contained" startIcon={<EditIcon />} onClick={startEdit} data-testid="os-edit">Edit Opening Stock</Button>}
        {!readOnly && !isPosted && <Button variant="outlined" startIcon={busy === 'draft' ? <CircularProgress size={16} /> : <DraftIcon />} disabled={Boolean(busy)} onClick={saveDraft} data-testid="os-save-draft">Save Draft</Button>}
        {!readOnly && <Button variant="outlined" startIcon={busy === 'validate' ? <CircularProgress size={16} /> : <CheckIcon />} disabled={Boolean(busy)} onClick={validate} data-testid="os-validate">Validate</Button>}
        {!readOnly && (
          <Button variant="contained" startIcon={busy === 'save' ? <CircularProgress size={16} color="inherit" /> : <SaveIcon />}
            disabled={Boolean(busy) || (!totals.products && !isPosted)} onClick={save} sx={{ fontWeight: 800 }} data-testid="os-save">
            {isPosted ? 'Update Opening Stock' : 'Save Opening Stock'}
          </Button>
        )}
      </Box>

      <FieldLayoutMenu
        anchorEl={panelAnchor} open={Boolean(panelAnchor)} onClose={() => setPanelAnchor(null)}
        title="Customize Columns" width={470} dimHidden
        hint={session.kind === 'import' ? 'This file’s columns, in its order. Tick to show; hidden columns keep their values and are still saved.' : 'Tick to show. Drag or ↑ ↓ to reorder. Hidden columns keep their values and are still saved.'}
        fields={columns.map((c) => ({ ...c, sublabel: session.kind === 'import' && c.label !== c.fieldLabel ? c.fieldLabel : (c.extra ? 'Extra information' : '') }))}
        onChange={changeColumns}
        onReset={restoreDefault}
        resetLabel="Restore Default Layout"
        footer={<>
          <Button size="small" variant="contained" disableElevation startIcon={<SaveIcon />} onClick={saveLayout} data-testid="os-save-layout">Save My Layout</Button>
          <Stack direction="row" spacing={0.5} alignItems="center" data-flm-extra="" sx={{ width: '100%', mt: 0.5 }}>
            <TextField size="small" fullWidth placeholder="Add a column of your own, e.g. Shelf life" value={newColumn}
              inputProps={{ 'aria-label': 'New column name', maxLength: 120, 'data-testid': 'os-new-column' }}
              onChange={(e) => setNewColumn(e.target.value)}
              onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); addColumn(); } }} />
            <Button size="small" variant="outlined" startIcon={<AddIcon />} onClick={addColumn} data-testid="os-add-column">Add</Button>
          </Stack>
        </>}
        renderExtra={(f) => (
          <Stack direction="row" spacing={0.5} alignItems="center">
            <Tooltip title="Required: rows with data must fill this column while it is shown">
              <FormControlLabel sx={{ mr: 0 }} label={<Typography variant="caption">Req.</Typography>}
                control={<Checkbox size="small" sx={{ p: 0.25 }} checked={Boolean(f.required)} disabled={!f.visible}
                  onChange={(e) => changeColumns(columns.map((c) => (c.key === f.key ? { ...c, required: e.target.checked } : c)))}
                  inputProps={{ 'aria-label': `${f.label} required` }} />} />
            </Tooltip>
            {!f.code && !NO_DEFAULT_KEYS.includes(f.key) && (
              <TextField size="small" placeholder="Default" value={f.defaultValue || ''} sx={{ width: 92, '& input': { py: 0.4, fontSize: 12 } }}
                inputProps={{ 'aria-label': `${f.label} default value`, maxLength: 150 }}
                onChange={(e) => changeColumns(columns.map((c) => (c.key === f.key ? { ...c, defaultValue: e.target.value } : c)))} />
            )}
            {f.extra && prefs.custom.includes(f.key.slice(6)) && !rows.some((r) => String(r[f.key] ?? '').trim()) && (
              <Tooltip title="Remove this added column"><IconButton size="small" aria-label={`Remove column ${f.label}`}
                onClick={() => { setPrefs((p) => removeCustomColumn(p, f.key.slice(6))); setLayoutDirty(true); }}><CloseIcon sx={{ fontSize: 16 }} /></IconButton></Tooltip>
            )}
          </Stack>
        )}
      />
      <OpeningStockImportDialog open={importOpen} onClose={() => setImportOpen(false)} onApply={applyImport} canViewCost={canViewCost} />
      <OpeningStockImportDialog open={remapOpen} onClose={() => setRemapOpen(false)} onApply={applyRemap} canViewCost={canViewCost}
        current={session.kind === 'import' && session.sheet ? { sheet: session.sheet, mapping: session.mapping, file_name: session.file_name } : null} />
    </Card>
  );
}

