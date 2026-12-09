// HSN Master management: every HSN / HS code of the tenant with its mapped brands, pattern labels,
// linked products (expand a row to see the product names, grouped by brand), tax %, and Edit /
// Delete. The form at the top adds a code — or edits one — with any number of brands under it.
//
// Used on the Products page ("HSN Master" tab) and inside <BrandHSNModal /> ("Manage" tab).
// `onPick(row)` (optional) adds a "Use" button per row, for the product screens' picker.
import React, { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Autocomplete, Box, Button, Checkbox, Chip, CircularProgress, Collapse, FormControlLabel, IconButton,
  InputAdornment, Paper, Stack, Switch, Table, TableBody, TableCell, TableContainer, TableHead, TableRow,
  TextField, Tooltip, Typography
} from '@mui/material';
import {
  Add as AddIcon, Delete as DeleteIcon, Edit as EditIcon, ExpandLess, ExpandMore, Search as SearchIcon,
  UploadFile as UploadIcon, Close as CloseIcon, CheckCircle as UseIcon
} from '@mui/icons-material';
import { notify } from '../../../utils/notify';
import { describeApiError } from '../../../utils/apiWriteGuard';
import { invalidateMaster, useMasterData } from '../../../utils/masterDataCache';
import { deleteHsnMaster, fetchHsnDetails, fetchHsnMaster, saveHsnMaster } from './brandHsnApi';
import { hsnCodeError, normalizeHsnCode, parseTaxPercent, rowHasBrand } from './brandHsnLogic';
import HSNBulkImportModal from './HSNBulkImportModal';

const blankForm = () => ({ id: null, hsnCode: '', description: '', taxPercentage: '', isActive: true, links: [] });
const linkFromBrand = (b) => ({ brand: b.id || null, brand_name: b.name || b.brand_name || '', pattern_label: '', is_default: false });
const productsText = (n) => `${n} Product${n === 1 ? '' : 's'}`;

export default function HSNMasterManager({ initialBrandName = '', onPick, onChanged, compact = false }) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [brandFilter, setBrandFilter] = useState(initialBrandName || '');
  const [showInactive, setShowInactive] = useState(false);
  const [form, setForm] = useState(null); // null = closed
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(null); // hsn id
  const [details, setDetails] = useState({}); // id → details | 'loading' | 'error'
  const [importOpen, setImportOpen] = useState(false);
  const codeRef = useRef(null);

  const { data: brandMaster } = useMasterData('brands');
  const brandOptions = useMemo(
    () => (brandMaster || []).filter((b) => b && b.name).map((b) => ({ id: b.id, name: b.name })),
    [brandMaster],
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setRows(await fetchHsnMaster());
    } catch (err) {
      notify(`Could not load the HSN master: ${describeApiError(err)}`, 'error');
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const changed = () => { setDetails({}); invalidateMaster('brands'); load(); onChanged?.(); };

  const visible = useMemo(() => {
    const t = search.trim().toLowerCase();
    const codeT = normalizeHsnCode(t);
    return rows.filter((r) => (showInactive || r.is_active)
      && rowHasBrand(r, brandFilter)
      && (!t
        || (codeT && String(r.hsn_code).includes(codeT))
        || String(r.description || '').toLowerCase().includes(t)
        || (r.brands || []).some((b) => `${b.brand_name} ${b.pattern_label}`.toLowerCase().includes(t))));
  }, [rows, search, brandFilter, showInactive]);

  // ── Expandable linked products ────────────────────────────────────────────────────────────
  const toggleExpand = async (row) => {
    if (expanded === row.id) { setExpanded(null); return; }
    setExpanded(row.id);
    if (details[row.id] && details[row.id] !== 'error') return;
    setDetails((d) => ({ ...d, [row.id]: 'loading' }));
    try {
      const data = await fetchHsnDetails(row.id);
      setDetails((d) => ({ ...d, [row.id]: data }));
    } catch {
      setDetails((d) => ({ ...d, [row.id]: 'error' }));
    }
  };

  // ── Add / edit form ───────────────────────────────────────────────────────────────────────
  const openNew = () => {
    const f = blankForm();
    const pre = brandOptions.find((b) => b.name.toLowerCase() === brandFilter.trim().toLowerCase());
    if (pre) f.links = [linkFromBrand(pre)];
    setForm(f);
    setFormError('');
    setTimeout(() => codeRef.current?.focus(), 0);
  };
  const openEdit = (row) => {
    setForm({
      id: row.id, hsnCode: row.hsn_code, description: row.description || '',
      taxPercentage: String(Number(row.tax_percentage)), isActive: row.is_active,
      links: (row.brands || []).map((b) => ({ brand: b.brand, brand_name: b.brand_name, pattern_label: b.pattern_label || '', is_default: b.is_default })),
      linkedProducts: row.linked_products,
    });
    setFormError('');
    setTimeout(() => codeRef.current?.focus(), 0);
  };
  const setF = (patch) => { setForm((f) => ({ ...f, ...patch })); setFormError(''); };
  const setLink = (i, patch) => setForm((f) => ({ ...f, links: f.links.map((l, j) => (j === i ? { ...l, ...patch } : l)) }));

  // Brands picked in the multi-select become link rows (kept rows keep their label / default).
  const onBrandsPicked = (_e, values) => {
    setForm((f) => {
      const next = values.map((v) => {
        const name = typeof v === 'string' ? v.trim() : v.name;
        const id = typeof v === 'string' ? (brandOptions.find((b) => b.name.toLowerCase() === name.toLowerCase())?.id || null) : v.id;
        const kept = f.links.find((l) => (id && l.brand === id) || l.brand_name.toLowerCase() === name.toLowerCase());
        return kept || linkFromBrand({ id, name });
      }).filter((l) => l.brand_name);
      return { ...f, links: next };
    });
  };

  const duplicateOf = form && !form.id
    ? rows.find((r) => r.hsn_code === normalizeHsnCode(form.hsnCode)) : null;

  const saveForm = async () => {
    const codeErr = hsnCodeError(form.hsnCode);
    const rate = parseTaxPercent(form.taxPercentage);
    if (codeErr) { setFormError(codeErr); codeRef.current?.focus(); return; }
    if (rate === null) { setFormError('Enter the tax % (0–100)'); return; }
    if (duplicateOf) { setFormError(`HSN ${duplicateOf.hsn_code} already exists — use Edit on its row.`); return; }
    const original = form.id ? rows.find((r) => r.id === form.id) : null;
    if (original && Number(original.tax_percentage) !== rate && (original.brands || []).length > 1
      // eslint-disable-next-line no-alert
      && !window.confirm(`Changing the rate of HSN ${original.hsn_code} affects every brand mapped to it (${original.brands.length}). Products already saved keep their own rate. Continue?`)) return;
    setSaving(true);
    try {
      await saveHsnMaster(form.id, {
        hsnCode: normalizeHsnCode(form.hsnCode), description: form.description.trim(), taxPercentage: rate,
        isActive: form.isActive,
        brandLinks: form.links.map((l) => ({
          ...(l.brand ? { brand: l.brand } : { brand_name: l.brand_name }),
          pattern_label: l.pattern_label.trim(), is_default: l.is_default,
        })),
      });
      notify(form.id ? `HSN ${normalizeHsnCode(form.hsnCode)} updated.` : `HSN ${normalizeHsnCode(form.hsnCode)} saved.`, 'success');
      setForm(null);
      changed();
    } catch (err) {
      setFormError(describeApiError(err));
    } finally {
      setSaving(false);
    }
  };

  const onFormKeyDown = (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveForm(); }
  };

  // ── Delete (409 in-use → offer Deactivate) ────────────────────────────────────────────────
  const remove = async (row) => {
    const brands = (row.brands || []).length;
    // eslint-disable-next-line no-alert
    if (!window.confirm(`Delete HSN ${row.hsn_code}?${brands ? ` Its ${brands} brand mapping${brands === 1 ? '' : 's'} will be removed too.` : ''}`)) return;
    try {
      await deleteHsnMaster(row.id);
      notify(`HSN ${row.hsn_code} deleted.`, 'success');
      changed();
    } catch (err) {
      const data = err?.response?.data;
      if (err?.response?.status === 409 && data?.can_deactivate) {
        // eslint-disable-next-line no-alert
        if (row.is_active && window.confirm(`${data.detail}\n\nDeactivate HSN ${row.hsn_code} now?`)) {
          try {
            await saveHsnMaster(row.id, { isActive: false });
            notify(`HSN ${row.hsn_code} deactivated — no longer offered on product screens.`, 'success');
            changed();
          } catch (e2) { notify(describeApiError(e2), 'error'); }
        } else if (!row.is_active) {
          notify(data.detail, 'warning');
        }
        return;
      }
      notify(describeApiError(err), 'error');
    }
  };

  const reactivate = async (row) => {
    try {
      await saveHsnMaster(row.id, { isActive: true });
      notify(`HSN ${row.hsn_code} reactivated.`, 'success');
      changed();
    } catch (err) { notify(describeApiError(err), 'error'); }
  };

  const colSpan = onPick ? 7 : 6;
  const pickedBrandValues = form ? form.links.map((l) => brandOptions.find((b) => (l.brand && b.id === l.brand)) || l.brand_name) : [];

  return (
    <Box data-testid="hsn-master-manager">
      {/* Toolbar */}
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems={{ sm: 'center' }} sx={{ mb: 1.5 }}>
        <TextField
          size="small" value={search} onChange={(e) => setSearch(e.target.value)} sx={{ flex: 1, minWidth: 0 }}
          placeholder="Search HSN code, description, pattern or brand"
          inputProps={{ 'data-testid': 'hsn-master-search' }}
          InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }}
        />
        <Autocomplete
          freeSolo size="small" options={brandOptions.map((b) => b.name)} value={brandFilter || null}
          onInputChange={(_e, v) => setBrandFilter(v || '')} sx={{ width: { xs: '100%', sm: 200 } }}
          renderInput={(params) => <TextField {...params} label="Filter by brand" />}
        />
        <FormControlLabel
          sx={{ m: 0, whiteSpace: 'nowrap' }}
          control={<Switch size="small" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />}
          label={<Typography variant="body2">Inactive</Typography>}
        />
        <Stack direction="row" spacing={1}>
          <Button variant="outlined" size="small" startIcon={<UploadIcon />} onClick={() => setImportOpen(true)}
            sx={{ whiteSpace: 'nowrap' }} data-testid="hsn-import-open">
            Import / Bulk Paste HSN
          </Button>
          <Button variant="contained" size="small" startIcon={<AddIcon />} onClick={openNew} sx={{ whiteSpace: 'nowrap' }}
            data-testid="hsn-master-add">
            Add HSN
          </Button>
        </Stack>
      </Stack>

      {/* Add / edit form */}
      <Collapse in={Boolean(form)} unmountOnExit>
        {form && (
          <Paper variant="outlined" sx={{ p: 1.5, mb: 1.5, borderRadius: 2, bgcolor: 'action.hover' }} onKeyDown={onFormKeyDown}>
            <Stack direction="row" alignItems="center" sx={{ mb: 1 }}>
              <Typography variant="subtitle2" fontWeight={800} color="primary.main" sx={{ flex: 1 }}>
                {form.id ? `Edit HSN ${form.hsnCode}` : 'New HSN code & brand mapping'}
              </Typography>
              {form.id && (
                <Chip size="small" label={`${productsText(form.linkedProducts || 0)} linked`} sx={{ mr: 1 }} />
              )}
              <IconButton size="small" onClick={() => setForm(null)} aria-label="Close form"><CloseIcon fontSize="small" /></IconButton>
            </Stack>
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ mb: 1 }}>
              <TextField size="small" label="HSN / HS Code" value={form.hsnCode} inputRef={codeRef}
                onChange={(e) => setF({ hsnCode: e.target.value })} sx={{ width: { sm: 170 } }}
                inputProps={{ inputMode: 'numeric', 'data-testid': 'hsn-form-code' }}
                error={Boolean(duplicateOf)} helperText={duplicateOf ? 'Already exists' : ''} />
              <TextField size="small" label="Tax %" value={form.taxPercentage} sx={{ width: { sm: 100 } }}
                onChange={(e) => setF({ taxPercentage: e.target.value })}
                inputProps={{ inputMode: 'decimal', 'data-testid': 'hsn-form-tax' }} />
              <TextField size="small" label="Description" value={form.description} sx={{ flex: 1 }}
                onChange={(e) => setF({ description: e.target.value })} />
              <FormControlLabel sx={{ m: 0 }} label={<Typography variant="body2">Active</Typography>}
                control={<Checkbox size="small" checked={form.isActive} onChange={(e) => setF({ isActive: e.target.checked })} />} />
            </Stack>

            <Autocomplete
              multiple freeSolo size="small" options={brandOptions} value={pickedBrandValues}
              getOptionLabel={(o) => (typeof o === 'string' ? o : o.name)}
              isOptionEqualToValue={(o, v) => (typeof v === 'string' ? o.name.toLowerCase() === v.toLowerCase() : o.id === v.id)}
              onChange={onBrandsPicked}
              renderTags={(value, getTagProps) => value.map((v, i) => (
                <Chip size="small" label={typeof v === 'string' ? `${v} (new)` : v.name} {...getTagProps({ index: i })} key={typeof v === 'string' ? v : v.id} />
              ))}
              renderInput={(params) => <TextField {...params} label="Brands under this HSN" placeholder="Pick or type brands" />}
              sx={{ mb: form.links.length ? 1 : 0 }}
            />

            {form.links.map((l, i) => (
              <Stack key={`${l.brand || l.brand_name}-${i}`} direction="row" spacing={1} alignItems="center" sx={{ mb: 0.5 }}>
                <Typography variant="body2" fontWeight={700} sx={{ width: { xs: 90, sm: 160 } }} noWrap title={l.brand_name}>
                  {l.brand_name}
                </Typography>
                <TextField size="small" placeholder="Pattern label, e.g. Sunglasses Pattern" value={l.pattern_label}
                  onChange={(e) => setLink(i, { pattern_label: e.target.value })} sx={{ flex: 1 }} />
                <FormControlLabel sx={{ m: 0 }} label={<Typography variant="caption">Default</Typography>}
                  control={<Checkbox size="small" checked={l.is_default} onChange={(e) => setLink(i, { is_default: e.target.checked })} />} />
                <IconButton size="small" aria-label={`Unlink ${l.brand_name}`}
                  onClick={() => setForm((f) => ({ ...f, links: f.links.filter((_, j) => j !== i) }))}>
                  <CloseIcon fontSize="small" />
                </IconButton>
              </Stack>
            ))}

            {formError && <Typography variant="caption" color="error" sx={{ display: 'block', mt: 0.5 }}>{formError}</Typography>}
            <Stack direction="row" spacing={1} justifyContent="flex-end" sx={{ mt: 1 }}>
              <Typography variant="caption" color="text.secondary" sx={{ alignSelf: 'center', mr: 'auto', display: { xs: 'none', sm: 'block' } }}>
                Ctrl+Enter save · a default pattern fills in automatically when its brand is picked
              </Typography>
              <Button size="small" onClick={() => setForm(null)}>Cancel</Button>
              <Button size="small" variant="contained" disabled={saving} onClick={saveForm} data-testid="hsn-form-save"
                startIcon={saving ? <CircularProgress size={14} color="inherit" /> : null}>
                Save
              </Button>
            </Stack>
          </Paper>
        )}
      </Collapse>

      {/* Table */}
      <TableContainer sx={{ maxHeight: compact ? 380 : 'calc(100vh - 320px)', border: 1, borderColor: 'divider', borderRadius: 2 }}>
        <Table size="small" stickyHeader>
          <TableHead>
            <TableRow>
              <TableCell sx={{ fontWeight: 800 }}>HSN / HS Code</TableCell>
              <TableCell sx={{ fontWeight: 800, display: { xs: 'none', md: 'table-cell' } }}>Pattern / Category Label</TableCell>
              <TableCell sx={{ fontWeight: 800 }}>Mapped Brands</TableCell>
              <TableCell sx={{ fontWeight: 800 }}>Linked Products</TableCell>
              <TableCell sx={{ fontWeight: 800 }} align="right">Tax %</TableCell>
              <TableCell sx={{ fontWeight: 800 }} align="right">Actions</TableCell>
              {onPick && <TableCell sx={{ fontWeight: 800 }} align="center">Use</TableCell>}
            </TableRow>
          </TableHead>
          <TableBody>
            {visible.map((r) => {
              const labels = [...new Set((r.brands || []).map((b) => b.pattern_label).filter(Boolean))];
              const det = details[r.id];
              return (
                <Fragment key={r.id}>
                  <TableRow hover data-testid="hsn-master-row" sx={{ opacity: r.is_active ? 1 : 0.55, '& > td': { borderBottom: expanded === r.id ? 0 : undefined } }}>
                    <TableCell>
                      <Typography sx={{ fontFamily: 'monospace', fontWeight: 800 }}>{r.hsn_code}</Typography>
                      {r.description && <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>{r.description}</Typography>}
                      {!r.is_active && <Chip size="small" label="Inactive" sx={{ height: 18, mt: 0.25 }} />}
                    </TableCell>
                    <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>
                      {labels.length ? labels.join(', ') : <Typography component="span" variant="body2" color="text.disabled">—</Typography>}
                    </TableCell>
                    <TableCell>
                      <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap>
                        {(r.brands || []).map((b) => (
                          <Tooltip key={b.mapping_id} title={b.pattern_label ? `${b.pattern_label}${b.is_default ? ' · default' : ''}` : (b.is_default ? 'Default' : '')}>
                            <Chip size="small" label={b.brand_name} color={b.is_default ? 'primary' : 'default'}
                              variant={b.is_default ? 'filled' : 'outlined'} sx={{ height: 22, fontWeight: 600 }} />
                          </Tooltip>
                        ))}
                        {!(r.brands || []).length && <Typography variant="body2" color="text.disabled">No brand</Typography>}
                      </Stack>
                    </TableCell>
                    <TableCell>
                      <Chip
                        size="small" clickable={r.linked_products > 0} disabled={!r.linked_products}
                        label={productsText(r.linked_products || 0)}
                        color={r.linked_products ? 'secondary' : 'default'} variant={expanded === r.id ? 'filled' : 'outlined'}
                        onClick={r.linked_products ? () => toggleExpand(r) : undefined}
                        onDelete={r.linked_products ? () => toggleExpand(r) : undefined}
                        deleteIcon={expanded === r.id ? <ExpandLess /> : <ExpandMore />}
                        data-testid="hsn-linked-products"
                      />
                    </TableCell>
                    <TableCell align="right" sx={{ fontWeight: 700 }}>{Number(r.tax_percentage)}%</TableCell>
                    <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                      <Tooltip title="Edit"><IconButton size="small" onClick={() => openEdit(r)} aria-label={`Edit ${r.hsn_code}`}><EditIcon fontSize="small" /></IconButton></Tooltip>
                      {r.is_active
                        ? <Tooltip title="Delete"><IconButton size="small" color="error" onClick={() => remove(r)} aria-label={`Delete ${r.hsn_code}`}><DeleteIcon fontSize="small" /></IconButton></Tooltip>
                        : <Button size="small" onClick={() => reactivate(r)}>Reactivate</Button>}
                    </TableCell>
                    {onPick && (
                      <TableCell align="center">
                        <IconButton size="small" color="primary" disabled={!r.is_active} aria-label={`Use ${r.hsn_code}`}
                          onClick={() => onPick({ hsn_code: r.hsn_code, tax_percentage: r.tax_percentage, description: r.description, pattern_label: labels[0] || '' })}>
                          <UseIcon fontSize="small" />
                        </IconButton>
                      </TableCell>
                    )}
                  </TableRow>
                  {expanded === r.id && (
                    <TableRow>
                      <TableCell colSpan={colSpan} sx={{ bgcolor: 'action.hover', py: 1 }}>
                        {det === 'loading' && <CircularProgress size={16} />}
                        {det === 'error' && <Typography variant="body2" color="error">Could not load the linked products.</Typography>}
                        {det && typeof det === 'object' && (
                          <Stack spacing={1}>
                            {det.products_by_brand.map((g) => (
                              <Box key={g.brand_name}>
                                <Typography variant="caption" fontWeight={800} color="text.secondary">
                                  {g.brand_name} · {productsText(g.count)}
                                </Typography>
                                <Typography variant="body2" sx={{ lineHeight: 1.6 }}>
                                  {g.products.map((p) => p.name).join(' · ')}
                                  {g.count > g.products.length && ` … and ${g.count - g.products.length} more`}
                                </Typography>
                              </Box>
                            ))}
                            {!det.products_by_brand.length && <Typography variant="body2" color="text.secondary">No products carry this code.</Typography>}
                          </Stack>
                        )}
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              );
            })}
            {!visible.length && (
              <TableRow>
                <TableCell colSpan={colSpan} sx={{ textAlign: 'center', color: 'text.secondary', py: 3 }}>
                  {loading ? <CircularProgress size={18} /> : (rows.length ? 'No matching HSN code' : 'No HSN codes yet — Add HSN or Import / Bulk Paste.')}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </TableContainer>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
        {visible.length} of {rows.length} code{rows.length === 1 ? '' : 's'}
      </Typography>

      <HSNBulkImportModal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImported={changed}
      />
    </Box>
  );
}
