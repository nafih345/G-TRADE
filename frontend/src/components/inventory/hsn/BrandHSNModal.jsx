// Brand-HSN Pattern lookup: the HSN codes mapped to the selected brand (or, toggled, every HSN
// code of the tenant), with an inline form that adds a new pattern to the brand and picks it.
//
// Keyboard: the search box has focus — ↑/↓ move the highlight, Enter picks it, Esc closes.
// Alt+N jumps to the new-pattern form (Enter there = next box, Enter on the last = save & pick),
// Alt+A toggles "Show all HSN codes". The Paper owns its keys (data-nav-own / data-own-enter and
// stopPropagation), so the product form's Enter chain never sees them — React bubbles portal
// events through the parent tree.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Dialog, DialogTitle, DialogContent, DialogActions, Button, TextField, Stack, Typography,
  Table, TableHead, TableBody, TableRow, TableCell, TableContainer, Chip, Switch,
  FormControlLabel, Checkbox, Paper, CircularProgress, Box, InputAdornment, Tabs, Tab
} from '@mui/material';
import { Add as AddIcon, Search as SearchIcon, Edit as EditIcon, Delete as DeleteIcon } from '@mui/icons-material';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import { notify } from '../../../utils/notify';
import { describeApiError } from '../../../utils/apiWriteGuard';
import {
  fetchAllHsnCodes, fetchBrandHsnMappings, quickMapBrandHsn, createHsnCode, saveHsnMaster, deleteHsnMaster,
  deleteBrandHsnMapping, updateBrandHsnMapping
} from './brandHsnApi';
import { filterHsnRows, hsnCodeError, moveHighlight, normalizeHsnCode, parseTaxPercent } from './brandHsnLogic';
import HSNMasterManager from './HSNMasterManager';
import HSNBulkImportModal from './HSNBulkImportModal';

const blankDraft = () => ({ hsnCode: '', patternLabel: '', taxPercentage: '', description: '', isDefault: false });
const plainKey = (e) => !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;

export default function BrandHSNModal({ open, onClose, onExited, brandId, brandName, currentCode, onSelect, onMappingsChanged }) {
  const brand = String(brandName || '').trim();
  const hasBrand = Boolean(brandId || brand);
  const [showAll, setShowAll] = useState(false);
  const [mapped, setMapped] = useState([]);
  const [allCodes, setAllCodes] = useState(null); // null = not loaded yet
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [highlight, setHighlight] = useState(-1);
  const [draft, setDraft] = useState(blankDraft());
  const [draftError, setDraftError] = useState('');
  const [saving, setSaving] = useState(false);
  const [view, setView] = useState('pick'); // 'pick' | 'manage' (full HSN Master: edit / delete / linked products)
  const [importOpen, setImportOpen] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  // Row being edited in the top form: { hsnId, mappingId, code } — null = the form adds a new one.
  const [editing, setEditing] = useState(null);

  const searchRef = useRef(null);
  const draftCodeRef = useRef(null);
  const draftRefs = useRef([]);
  const rowRefs = useRef([]);

  // Load on open: the brand's mappings (or every code when no brand is picked).
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    if (!reloadSeq) {
      setSearch('');
      setView('pick');
      setShowAll(!hasBrand);
    }
    setDraft(blankDraft());
    setDraftError('');
    setEditing(null);
    setAllCodes(null);
    setLoading(true);
    const load = hasBrand ? fetchBrandHsnMappings({ brandId, brandName: brand }) : Promise.resolve([]);
    load
      .then((rows) => { if (alive) setMapped(rows); })
      .catch(() => { if (alive) { setMapped([]); notify('Could not load the brand\'s HSN patterns.', 'error'); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [open, brandId, brand, hasBrand, reloadSeq]);

  useEffect(() => { if (!open) setReloadSeq(0); }, [open]);

  // Master edited / imported from inside the modal → re-read the brand's list and all codes.
  const masterChanged = () => {
    setAllCodes(null);
    setReloadSeq((n) => n + 1);
    onMappingsChanged?.();
  };

  useEffect(() => {
    if (!open || !showAll || allCodes !== null) return undefined;
    let alive = true;
    setLoading(true);
    fetchAllHsnCodes()
      .then((rows) => { if (alive) setAllCodes(rows); })
      .catch(() => { if (alive) { setAllCodes([]); notify('Could not load HSN codes.', 'error'); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [open, showAll, allCodes]);

  const mappedCodes = useMemo(() => new Map(mapped.map((m) => [m.hsn_code, m])), [mapped]);
  // "All" rows carry the brand's label / default when the brand has that code too.
  const baseRows = useMemo(() => {
    if (!showAll) return mapped;
    return (allCodes || []).map((h) => {
      const m = mappedCodes.get(h.hsn_code);
      return { ...h, pattern_label: m?.pattern_label || '', is_default: Boolean(m?.is_default), mapped: Boolean(m), mapping_id: m?.id || null };
    });
  }, [showAll, mapped, allCodes, mappedCodes]);
  const rows = useMemo(() => filterHsnRows(baseRows, search), [baseRows, search]);

  // Highlight the code already in the field, else the first row, whenever the list changes.
  useEffect(() => {
    const cur = normalizeHsnCode(currentCode);
    const at = cur ? rows.findIndex((r) => r.hsn_code === cur) : -1;
    setHighlight(rows.length ? Math.max(at, 0) : -1);
  }, [rows, currentCode]);

  // The brand has nothing mapped yet → put the cursor in the new-pattern form instead.
  useEffect(() => {
    if (open && !loading && !showAll && !mapped.length && !search && document.activeElement === searchRef.current) {
      draftCodeRef.current?.focus();
    }
  }, [open, loading, showAll, mapped, search]);

  useEffect(() => {
    rowRefs.current[highlight]?.scrollIntoView?.({ block: 'nearest' });
  }, [highlight]);

  const pick = (row) => {
    if (!row) return;
    onSelect?.({
      hsn_code: row.hsn_code,
      tax_percentage: row.tax_percentage,
      pattern_label: row.pattern_label || '',
      description: row.description || '',
    });
  };

  const knownCode = (code) => mappedCodes.has(code) || (allCodes || []).some((h) => h.hsn_code === code);

  const saveDraft = async () => {
    const code = normalizeHsnCode(draft.hsnCode);
    const codeErr = hsnCodeError(code);
    const rate = parseTaxPercent(draft.taxPercentage);
    if (codeErr) { setDraftError(codeErr); draftCodeRef.current?.focus(); return; }
    if (editing) { await saveEdit(code, rate); return; }
    if (rate === null && !knownCode(code)) {
      setDraftError('Enter the tax % (0–100)');
      draftRefs.current[2]?.focus();
      return;
    }
    setDraftError('');
    setSaving(true);
    try {
      let row;
      if (hasBrand) {
        const res = await quickMapBrandHsn({
          brandId, brandName: brand, hsnCode: code, patternLabel: draft.patternLabel.trim(),
          description: draft.description.trim(), taxPercentage: rate, isDefault: draft.isDefault,
        });
        row = res.mapping;
        if (res.tax_mismatch) {
          notify(`HSN ${code} already exists at ${row.tax_percentage}% — that rate was kept.`, 'info');
        }
        onMappingsChanged?.();
      } else {
        const h = await createHsnCode({ hsnCode: code, description: draft.description.trim(), taxPercentage: rate });
        row = { ...h, pattern_label: '' };
      }
      setSaving(false);
      pick(row);
    } catch (err) {
      setSaving(false);
      setDraftError(describeApiError(err));
    }
  };

  // ── Edit / delete a listed row ─────────────────────────────────────────────────────────────
  // Rows are mappings in the brand view (id = mapping, hsn = code id) and HSN codes in "all".
  const idsOf = (r) => (showAll ? { hsnId: r.id, mappingId: r.mapping_id || null } : { hsnId: r.hsn, mappingId: r.id });

  const startEdit = (r) => {
    if (!r) return;
    setEditing({ ...idsOf(r), code: r.hsn_code });
    setDraft({
      hsnCode: r.hsn_code, patternLabel: r.pattern_label || '', taxPercentage: String(Number(r.tax_percentage)),
      description: r.description || '', isDefault: Boolean(r.is_default),
    });
    setDraftError('');
    setTimeout(() => draftCodeRef.current?.focus(), 0);
  };
  const cancelEdit = () => { setEditing(null); setDraft(blankDraft()); setDraftError(''); searchRef.current?.focus(); };

  async function saveEdit(code, rate) {
    if (rate === null) { setDraftError('Enter the tax % (0–100)'); draftRefs.current[2]?.focus(); return; }
    setDraftError('');
    setSaving(true);
    try {
      await saveHsnMaster(editing.hsnId, { hsnCode: code, description: draft.description.trim(), taxPercentage: rate });
      if (hasBrand && editing.mappingId) {
        await updateBrandHsnMapping(editing.mappingId, { patternLabel: draft.patternLabel.trim(), isDefault: draft.isDefault });
      } else if (hasBrand && (draft.patternLabel.trim() || draft.isDefault)) {
        // A code the brand doesn't have yet: editing it with a label maps it to the brand.
        await quickMapBrandHsn({ brandId, brandName: brand, hsnCode: code, patternLabel: draft.patternLabel.trim(), isDefault: draft.isDefault });
      }
      notify(`HSN ${code} updated.`, 'success');
      setEditing(null);
      masterChanged();
      searchRef.current?.focus();
    } catch (err) {
      setDraftError(describeApiError(err));
    } finally {
      setSaving(false);
    }
  }

  const removeRow = async (r) => {
    if (!r) return;
    const { hsnId, mappingId } = idsOf(r);
    try {
      if (!showAll && mappingId) {
        // Brand view: unlink the pattern from the brand; the HSN code stays in the master.
        // eslint-disable-next-line no-alert
        if (!window.confirm(`Remove ${r.pattern_label ? `"${r.pattern_label}" ` : ''}(HSN ${r.hsn_code}) from ${brand || 'this brand'}?\nThe HSN code itself stays in the HSN Master.`)) return;
        await deleteBrandHsnMapping(mappingId);
        notify(`HSN ${r.hsn_code} removed from ${brand || 'the brand'}.`, 'success');
      } else {
        // eslint-disable-next-line no-alert
        if (!window.confirm(`Delete HSN ${r.hsn_code}?${r.mapped_brands ? ` Its ${r.mapped_brands} brand mapping(s) will be removed too.` : ''}`)) return;
        try {
          await deleteHsnMaster(hsnId);
          notify(`HSN ${r.hsn_code} deleted.`, 'success');
        } catch (err) {
          const data = err?.response?.data;
          if (err?.response?.status !== 409 || !data?.can_deactivate) throw err;
          // eslint-disable-next-line no-alert
          if (!window.confirm(`${data.detail}\n\nDeactivate HSN ${r.hsn_code} now?`)) return;
          await saveHsnMaster(hsnId, { isActive: false });
          notify(`HSN ${r.hsn_code} deactivated — no longer offered on product screens.`, 'success');
        }
      }
      if (editing && editing.hsnId === hsnId) cancelEdit();
      masterChanged();
    } catch (err) {
      notify(describeApiError(err), 'error');
    } finally {
      searchRef.current?.focus();
    }
  };

  // Keys inside the modal stay inside it (see header comment).
  const onPaperKeyDown = (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      if (editing && view === 'pick') cancelEdit(); else onClose?.();
      return;
    }
    if (view !== 'pick') return;
    if (e.altKey && !e.ctrlKey && (e.key === 'n' || e.key === 'N')) {
      e.preventDefault();
      if (editing) cancelEdit();
      draftCodeRef.current?.focus();
      return;
    }
    if (e.altKey && !e.ctrlKey && (e.key === 'e' || e.key === 'E')) {
      e.preventDefault();
      startEdit(rows[highlight]);
      return;
    }
    if (e.altKey && !e.ctrlKey && (e.key === 'd' || e.key === 'D')) {
      e.preventDefault();
      removeRow(rows[highlight]);
      return;
    }
    if (e.altKey && !e.ctrlKey && (e.key === 'a' || e.key === 'A') && hasBrand) {
      e.preventDefault();
      setShowAll((v) => !v);
    }
  };

  const onSearchKeyDown = (e) => {
    if (!plainKey(e)) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlight((i) => moveHighlight(i, e.key === 'ArrowDown' ? 1 : -1, rows.length));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (rows[highlight]) pick(rows[highlight]);
      else if (!rows.length) draftCodeRef.current?.focus(); // nothing to pick: go add one
    }
  };

  // Enter in the new-pattern form: next box; on the last box (or with code + rate filled) save.
  const onDraftKeyDown = (idx) => (e) => {
    if (e.key !== 'Enter' || !plainKey(e)) return;
    e.preventDefault();
    const filled = normalizeHsnCode(draft.hsnCode) && (parseTaxPercent(draft.taxPercentage) !== null || knownCode(normalizeHsnCode(draft.hsnCode)));
    const next = draftRefs.current[idx + 1];
    if (next && !(idx >= 2 && filled)) next.focus();
    else saveDraft();
  };

  const setD = (patch) => { setDraft((d) => ({ ...d, ...patch })); setDraftError(''); };
  const draftBox = (idx, props) => (
    <TextField
      size="small" {...props}
      inputRef={(el) => { draftRefs.current[idx] = el; if (idx === 0) draftCodeRef.current = el; }}
      onKeyDown={onDraftKeyDown(idx)}
    />
  );

  const title = hasBrand ? `HSN Patterns — ${brand || 'Brand'}` : 'HSN / HS Codes';
  const emptyText = loading ? '' : (search
    ? 'No matching HSN code'
    : (showAll ? 'No HSN codes yet — add one above.' : `No patterns mapped to ${brand || 'this brand'} yet — add one above (Alt+N).`));

  return (
    <Dialog
      open={open} onClose={onClose} maxWidth="md" fullWidth
      disableEscapeKeyDown // Escape is handled in onPaperKeyDown (stopPropagation hides it from the Modal)
      PaperProps={{ 'data-nav-own': '', 'data-own-enter': 'true', onKeyDown: onPaperKeyDown, 'data-testid': 'brand-hsn-modal' }}
      TransitionProps={{
        // Nothing mapped (and nothing still loading) → straight to the new-pattern form; the effect
        // above covers a list that finishes loading after this.
        onEntered: () => ((loading || showAll || mapped.length) ? searchRef.current : draftCodeRef.current)?.focus(),
        onExited,
      }}
    >
      <DialogTitle sx={{ py: 1.25, display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <Typography variant="h6" component="span" fontWeight={800} sx={{ flex: 1, minWidth: 0 }} noWrap>{title}</Typography>
        <Button size="small" variant="outlined" onClick={() => setImportOpen(true)} sx={{ whiteSpace: 'nowrap' }}
          data-testid="brand-hsn-import">
          Import / Bulk Paste HSN
        </Button>
        {hasBrand && view === 'pick' && (
          <FormControlLabel
            sx={{ m: 0 }}
            control={<Switch size="small" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} inputProps={{ tabIndex: -1 }} />}
            label={<Typography variant="body2">Show all HSN codes <Typography component="span" variant="caption" color="text.secondary">(Alt+A)</Typography></Typography>}
          />
        )}
      </DialogTitle>

      <Tabs value={view} onChange={(_e, v) => setView(v)} sx={{ px: 2, minHeight: 34, borderBottom: 1, borderColor: 'divider' }}>
        <Tab value="pick" label="Select pattern" sx={{ minHeight: 34, py: 0, fontWeight: 700 }} />
        <Tab value="manage" label="Manage HSN Master" sx={{ minHeight: 34, py: 0, fontWeight: 700 }} data-testid="brand-hsn-manage-tab" />
      </Tabs>

      {view === 'manage' && (
        <DialogContent sx={{ pt: 1.5 }}>
          <HSNMasterManager compact initialBrandName={brand} onPick={pick} onChanged={masterChanged} />
        </DialogContent>
      )}

      {view === 'pick' && (
      <DialogContent dividers sx={{ pt: 1.5 }}>
        {/* New pattern → saved to the brand and picked in one go. */}
        <Paper variant="outlined" sx={{ p: 1.25, mb: 1.5, borderRadius: 2, bgcolor: editing ? 'rgba(37,99,235,0.07)' : 'action.hover', borderColor: editing ? 'primary.main' : undefined }}>
          <Typography variant="caption" fontWeight={800} color="primary.main" sx={{ display: 'block', mb: 1 }}>
            {editing
              ? `Edit HSN ${editing.code} — Update saves, Esc cancels`
              : (hasBrand ? `New pattern for ${brand || 'this brand'} (Alt+N)` : 'New HSN code (Alt+N)')}
          </Typography>
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems={{ sm: 'flex-start' }}>
            {draftBox(0, {
              label: 'HSN / HS Code', value: draft.hsnCode, sx: { width: { sm: 150 } },
              onChange: (e) => setD({ hsnCode: e.target.value }), inputProps: { inputMode: 'numeric', 'data-testid': 'hsn-new-code' },
            })}
            {draftBox(1, {
              label: 'Pattern Label', placeholder: 'e.g. Frame Pattern', value: draft.patternLabel, sx: { flex: 1 },
              disabled: !hasBrand, onChange: (e) => setD({ patternLabel: e.target.value }),
            })}
            {draftBox(2, {
              label: 'Tax %', value: draft.taxPercentage, sx: { width: { sm: 90 } },
              onChange: (e) => setD({ taxPercentage: e.target.value }), inputProps: { inputMode: 'decimal', 'data-testid': 'hsn-new-tax' },
            })}
            {draftBox(3, {
              label: 'Description', placeholder: 'optional', value: draft.description, sx: { flex: 1 },
              onChange: (e) => setD({ description: e.target.value }),
            })}
            {hasBrand && (
              <FormControlLabel
                sx={{ m: 0, whiteSpace: 'nowrap' }}
                control={<Checkbox size="small" checked={draft.isDefault} onChange={(e) => setD({ isDefault: e.target.checked })} inputProps={{ tabIndex: -1 }} />}
                label={<Typography variant="body2">Default</Typography>}
              />
            )}
            <Button variant="contained" size="medium" startIcon={saving ? <CircularProgress size={14} color="inherit" /> : (editing ? <EditIcon /> : <AddIcon />)}
              disabled={saving} onClick={saveDraft} sx={{ whiteSpace: 'nowrap', flexShrink: 0 }} data-testid="hsn-draft-save">
              {editing ? 'Update' : 'Save & Select'}
            </Button>
            {editing && (
              <Button size="medium" onClick={cancelEdit} sx={{ flexShrink: 0 }}>Cancel</Button>
            )}
          </Stack>
          {draftError && <Typography variant="caption" color="error" sx={{ display: 'block', mt: 0.5 }}>{draftError}</Typography>}
        </Paper>

        <TextField
          fullWidth size="small" inputRef={searchRef} value={search}
          placeholder="Search code, pattern or description — ↑/↓ to move, Enter to select"
          onChange={(e) => setSearch(e.target.value)} onKeyDown={onSearchKeyDown}
          inputProps={{ 'data-testid': 'hsn-search' }}
          InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }}
          sx={{ mb: 1 }}
        />

        <TableContainer sx={{ maxHeight: 300, border: 1, borderColor: 'divider', borderRadius: 2 }}>
          <Table size="small" stickyHeader>
            <TableHead>
              <TableRow>
                <TableCell sx={{ fontWeight: 800 }}>Pattern / Category Label</TableCell>
                <TableCell sx={{ fontWeight: 800 }}>HSN / HS Code</TableCell>
                <TableCell sx={{ fontWeight: 800, display: { xs: 'none', sm: 'table-cell' } }}>Description</TableCell>
                <TableCell sx={{ fontWeight: 800 }} align="right">Tax %</TableCell>
                <TableCell sx={{ fontWeight: 800 }} align="center">Default</TableCell>
                <TableCell sx={{ fontWeight: 800 }} align="right">Actions</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map((r, i) => (
                <TableRow
                  key={r.id || r.hsn_code} hover selected={i === highlight}
                  ref={(el) => { rowRefs.current[i] = el; }}
                  onMouseEnter={() => setHighlight(i)} onClick={() => pick(r)}
                  sx={{ cursor: 'pointer' }} data-testid="hsn-row"
                >
                  <TableCell sx={{ fontWeight: 700 }}>
                    {r.pattern_label || <Typography component="span" variant="body2" color="text.disabled">—</Typography>}
                    {showAll && hasBrand && r.mapped && !r.pattern_label && <Chip size="small" label="mapped" sx={{ ml: 0.5, height: 18 }} />}
                  </TableCell>
                  <TableCell sx={{ fontFamily: 'monospace', fontWeight: 700 }}>{r.hsn_code}</TableCell>
                  <TableCell sx={{ display: { xs: 'none', sm: 'table-cell' }, color: 'text.secondary' }}>{r.description}</TableCell>
                  <TableCell align="right">{Number(r.tax_percentage)}%</TableCell>
                  <TableCell align="center">{r.is_default && <Chip size="small" color="primary" label="Default" sx={{ height: 20, fontWeight: 700 }} />}</TableCell>
                  <TableCell align="right" sx={{ whiteSpace: 'nowrap', py: 0 }} onClick={(e) => e.stopPropagation()}>
                    <Tooltip title="Edit (Alt+E)">
                      <IconButton size="small" tabIndex={-1} onClick={() => startEdit(r)} aria-label={`Edit HSN ${r.hsn_code}`} data-testid="hsn-row-edit">
                        <EditIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                    <Tooltip title={!showAll && hasBrand ? `Remove from ${brand || 'brand'} (Alt+D)` : 'Delete (Alt+D)'}>
                      <IconButton size="small" color="error" tabIndex={-1} onClick={() => removeRow(r)} aria-label={`Delete HSN ${r.hsn_code}`} data-testid="hsn-row-delete">
                        <DeleteIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                  </TableCell>
                </TableRow>
              ))}
              {!rows.length && (
                <TableRow>
                  <TableCell colSpan={6} sx={{ textAlign: 'center', color: 'text.secondary', py: 2 }}>
                    {loading ? <CircularProgress size={18} /> : emptyText}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </TableContainer>
      </DialogContent>
      )}

      <DialogActions sx={{ px: 2, py: 1, justifyContent: 'space-between' }}>
        <Box sx={{ display: { xs: 'none', sm: 'block' } }}>
          <Typography variant="caption" color="text.secondary">↑/↓ move · Enter select · Alt+E edit · Alt+D delete · Alt+N new · Esc close</Typography>
        </Box>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>

      <HSNBulkImportModal open={importOpen} onClose={() => setImportOpen(false)} onImported={masterChanged} />
    </Dialog>
  );
}
