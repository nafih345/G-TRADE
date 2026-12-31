// Import existing invoice: PDF / PNG / JPG → new editable template.
//
//  1. choose or drop a file (checked here and again by the server);
//  2. page size, page of a PDF, what to bring in, where the ERP items table goes, areas to hide;
//  3. for a PDF with real text: every text is listed: keep it, remove it, or print an ERP field;
//  4. saved as a NEW template. The original file is stored unchanged next to it.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Autocomplete, Box, Button, Checkbox, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
  FormControlLabel, IconButton, MenuItem, Radio, RadioGroup, Stack, TextField, Typography,
} from '@mui/material';
import { Close, Delete, UploadFile } from '@mui/icons-material';
import {
  IMPORT_ACCEPT, canvasFile, closeInvoiceFile, colorAround, openInvoiceFile, readPdfPage,
} from '../../../../billing/importInvoice';
import { buildImportedConfig, guessTable, paperFor, paperSize, suggestFields } from '../../../../billing/importLayout';
import { FIELD_BY_ID, fieldsForDocTypes } from '../../../../billing/billFields';
import { PAPER_SIZES, r2 } from '../../../../billing/billLayout';
import { uploadAsset } from '../../../../billing/billAssets';
import { apiError, createTemplate } from '../../../../billing/billingApi';
import { NumField } from './controls';

const VIEW_W = 430;
const DOCS = ['SALES_INVOICE'];

export default function ImportInvoiceDialog({ open, onClose, onCreated, existingNames = [] }) {
  const [opened, setOpened] = useState(null);
  const [pageNo, setPageNo] = useState(1);
  const [page, setPage] = useState(null); // {size, runs, scanned, rotated, full, plain, url}
  const [paper, setPaper] = useState(null); // {w, h}
  const [mode, setMode] = useState('background');
  const [table, setTable] = useState(null);
  const [texts, setTexts] = useState([]);
  const [covers, setCovers] = useState([]);
  const [coverTable, setCoverTable] = useState(true);
  const [addFields, setAddFields] = useState(true);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [over, setOver] = useState(false);
  const [drawing, setDrawing] = useState(null);
  const viewRef = useRef(null);
  const openedRef = useRef(null);
  const job = useRef(0);

  const reset = () => {
    job.current += 1;
    closeInvoiceFile(openedRef.current);
    openedRef.current = null;
    setOpened(null); setPage(null); setPaper(null); setTexts([]); setCovers([]); setTable(null); setError(''); setBusy(''); setPageNo(1);
  };
  useEffect(() => { if (!open) reset(); return undefined; }, [open]);
  useEffect(() => () => closeInvoiceFile(openedRef.current), []);

  const startWith = (pg, size) => {
    setPage(pg);
    setPaper(size);
    const t = guessTable(pg.runs, size);
    setTable(t);
    const hints = suggestFields(pg.runs, t);
    setTexts(pg.runs.filter((r) => !r.baked).map((r) => ({ ...r, action: hints[r.id] ? 'field' : 'keep', ...(hints[r.id] || {}) })));
    const editable = !pg.scanned;
    setMode(editable ? 'text' : 'background');
    setAddFields(!editable);
  };

  const readPage = async (o, n, id) => {
    setBusy('Reading the page…');
    const pg = await readPdfPage(o, n);
    if (job.current !== id) return;
    startWith({ ...pg, url: pg.full.toDataURL('image/jpeg', 0.85), plainUrl: pg.plain.toDataURL('image/jpeg', 0.85) }, pg.size);
    setBusy('');
  };

  const choose = async (file) => {
    if (!file) return;
    reset();
    const id = job.current;
    setBusy('Opening the file…');
    try {
      const o = await openInvoiceFile(file);
      if (job.current !== id) { closeInvoiceFile(o); return; }
      openedRef.current = o;
      setOpened(o);
      const stem = o.name.replace(/\.[^.]+$/, '').slice(0, 90) || 'Imported invoice';
      const taken = new Set(existingNames.map((x) => x.toLowerCase()));
      let nm = stem;
      for (let i = 2; taken.has(nm.toLowerCase()); i += 1) nm = `${stem} ${i}`;
      setName(nm);
      if (o.type === 'pdf') await readPage(o, 1, id);
      else {
        startWith({ size: o.size, runs: [], scanned: true, url: o.url, picture: true }, { w: o.size.w, h: o.size.h });
        setBusy('');
      }
    } catch (e) { if (job.current === id) { setError(e.message || 'The file could not be read.'); setBusy(''); } }
  };

  const turnTo = async (n) => {
    setPageNo(n);
    setCovers([]);
    job.current += 1;
    const id = job.current;
    try { await readPage(openedRef.current, n, id); } catch (e) { if (job.current === id) { setError(e.message); setBusy(''); } }
  };

  const setPaperName = (v) => {
    const s = paperSize(v, page.size.w > page.size.h);
    const k = { x: s.w / paper.w, y: s.h / paper.h };
    setPaper(s);
    setTable((t) => ({ ...t, left: r2(t.left * k.x), right: r2(t.right * k.x), top: r2(t.top * k.y), bottom: r2(t.bottom * k.y) }));
    setCovers((c) => c.map((a) => ({ ...a, x: r2(a.x * k.x), w: r2(a.w * k.x), y: r2(a.y * k.y), h: r2(a.h * k.y) })));
  };

  const k = paper ? VIEW_W / paper.w : 1;
  const at = (e) => {
    const b = viewRef.current.getBoundingClientRect();
    return { x: Math.max(0, Math.min(paper.w, (e.clientX - b.left) / k)), y: Math.max(0, Math.min(paper.h, (e.clientY - b.top) / k)) };
  };
  const down = (e) => { if (e.button !== 0) return; e.preventDefault(); e.currentTarget.setPointerCapture?.(e.pointerId); const p = at(e); setDrawing({ x0: p.x, y0: p.y, x1: p.x, y1: p.y }); };
  const move = (e) => { if (drawing) { const p = at(e); setDrawing((d) => ({ ...d, x1: p.x, y1: p.y })); } };
  const up = () => {
    if (!drawing) return;
    const a = { x: r2(Math.min(drawing.x0, drawing.x1)), y: r2(Math.min(drawing.y0, drawing.y1)), w: r2(Math.abs(drawing.x1 - drawing.x0)), h: r2(Math.abs(drawing.y1 - drawing.y0)) };
    setDrawing(null);
    if (a.w > 2 && a.h > 2) setCovers((c) => [...c, { ...a, color: page.full ? colorAround(page.full, paper, a) : '#ffffff', logo: false }]);
  };
  const setT = (key) => (v) => setTable((t) => ({ ...t, [key]: v }));
  const setText = (id, p) => setTexts((l) => l.map((t) => (t.id === id ? { ...t, ...p } : t)));

  const inTable = (t) => t.y + t.h / 2 > table.top && t.y + t.h / 2 < table.bottom;
  const listed = useMemo(() => (table ? texts.filter((t) => !(t.y + t.h / 2 > table.top && t.y + t.h / 2 < table.bottom)) : []), [texts, table]);
  const fields = useMemo(() => fieldsForDocTypes(DOCS), []);
  const fixedLeft = mode === 'text' ? listed.filter((t) => t.action === 'keep').length : 0;
  const tableOk = table && table.bottom - table.top >= 15 && table.right - table.left >= 30 && table.top >= 0 && table.bottom <= paper.h && table.right <= paper.w;

  const save = async () => {
    const id = job.current;
    setError('');
    try {
      setBusy('Saving the original file…');
      let bg;
      let source;
      if (opened.type === 'pdf') {
        const original = await uploadAsset(opened.file, 'original', opened.name);
        setBusy('Saving the page…');
        const picture = await canvasFile(mode === 'text' ? page.plain : page.full, opened.name);
        bg = (await uploadAsset(picture, 'background', picture.name)).ref;
        source = { asset: original.ref, name: opened.name.slice(0, 120), page: pageNo, mode };
      } else {
        // The uploaded picture itself, byte for byte, is both the original and the background.
        bg = (await uploadAsset(opened.file, 'background', opened.name)).ref;
        source = { asset: bg, name: opened.name.slice(0, 120), page: 1, mode: 'background' };
      }
      setBusy('Creating the template…');
      const config = buildImportedConfig({ page: paper, table, texts: mode === 'text' ? texts : [], covers, bg, source, coverTable, addFields });
      const saved = await createTemplate({
        ...paperFor(paper.w, paper.h), name: name.trim(), description: `Imported from ${opened.name}`.slice(0, 200), template_type: 'CUSTOM',
        margins: { top: 0, right: 0, bottom: 0, left: 0 }, config, is_active: true,
      });
      if (job.current === id) onCreated(saved);
    } catch (e) { setError(apiError(e, e.message || 'The template could not be saved.')); } finally { if (job.current === id) setBusy(''); }
  };

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth="lg" fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center' }}>
        <Box sx={{ flex: 1 }}>Import existing invoice</Box>
        <IconButton onClick={onClose} disabled={busy.startsWith('Saving') || busy.startsWith('Creating')} aria-label="Close"><Close /></IconButton>
      </DialogTitle>
      <DialogContent dividers data-testid="import-dialog"
        onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setOver(true); } }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); choose(e.dataTransfer.files?.[0]); }}>
        {error && <Alert severity="error" sx={{ mb: 2 }} data-testid="import-error">{error}</Alert>}
        {!page ? (
          <Box sx={{ border: '2px dashed', borderColor: over ? 'primary.main' : 'divider', borderRadius: 2, p: 6, textAlign: 'center', bgcolor: over ? 'action.hover' : 'transparent' }}>
            {busy ? <Stack alignItems="center" spacing={1}><CircularProgress /><Typography>{busy}</Typography></Stack> : (
              <>
                <Typography fontWeight={700}>Drop your invoice here</Typography>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>PDF up to 15 MB, PNG or JPG up to 12 MB</Typography>
                <FileButton onFile={choose} label="Choose file" />
                <Typography variant="body2" color="text.secondary" sx={{ mt: 3, maxWidth: 620, mx: 'auto' }}>
                  Text in a PDF made by a computer becomes editable text. Lines, boxes, pictures and logos stay part of the page picture, and you can hide any area of it.
                  A scan or photo is brought in as one picture, with your ERP fields placed on top.
                </Typography>
              </>
            )}
          </Box>
        ) : (
          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: `${VIEW_W + 8}px minmax(0,1fr)` }, gap: 3 }}>
            <Box>
              <Typography variant="caption" color="text.secondary">Drag over the page to hide an area, such as the old logo.</Typography>
              <Box ref={viewRef} data-testid="import-view" onPointerDown={down} onPointerMove={move} onPointerUp={up}
                sx={{ position: 'relative', width: VIEW_W, height: paper.h * k, border: '1px solid #94a3b8', bgcolor: '#fff', overflow: 'hidden', cursor: 'crosshair', touchAction: 'none', userSelect: 'none' }}>
                <Box component="img" src={page.url} alt="Imported page" draggable={false} sx={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }} />
                <Box data-testid="import-table" sx={{ position: 'absolute', left: table.left * k, top: table.top * k, width: (table.right - table.left) * k, height: (table.bottom - table.top) * k, border: '2px solid #7c3aed', bgcolor: coverTable ? 'rgba(255,255,255,0.75)' : 'rgba(124,58,237,0.08)', pointerEvents: 'none' }}>
                  <Typography variant="caption" sx={{ color: '#7c3aed', fontWeight: 700, px: 0.5 }}>ERP items table</Typography>
                </Box>
                {mode === 'text' && listed.map((t) => (
                  <Box key={t.id} title={t.str} sx={{ position: 'absolute', left: t.x * k, top: t.y * k, width: t.w * k, height: t.h * k, pointerEvents: 'none', bgcolor: t.action === 'field' ? 'rgba(22,163,74,0.28)' : t.action === 'remove' ? 'rgba(220,38,38,0.3)' : 'transparent' }} />
                ))}
                {covers.map((c, i) => (
                  // eslint-disable-next-line react/no-array-index-key
                  <Box key={i} sx={{ position: 'absolute', left: c.x * k, top: c.y * k, width: c.w * k, height: c.h * k, bgcolor: c.color, border: '1.5px dashed #dc2626', pointerEvents: 'none', display: 'grid', placeItems: 'center', fontSize: 10, color: '#dc2626' }}>{c.logo ? 'Your logo' : i + 1}</Box>
                ))}
                {drawing && <Box sx={{ position: 'absolute', left: Math.min(drawing.x0, drawing.x1) * k, top: Math.min(drawing.y0, drawing.y1) * k, width: Math.abs(drawing.x1 - drawing.x0) * k, height: Math.abs(drawing.y1 - drawing.y0) * k, border: '1.5px dashed #dc2626', bgcolor: 'rgba(220,38,38,0.15)', pointerEvents: 'none' }} />}
                {busy && <Box sx={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', bgcolor: 'rgba(255,255,255,0.7)' }}><CircularProgress /></Box>}
              </Box>
            </Box>

            <Stack spacing={2} sx={{ minWidth: 0 }}>
              <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                <Chip label={opened.name} sx={{ maxWidth: 280 }} />
                <Chip variant="outlined" label={`${r2(paper.w)} × ${r2(paper.h)} mm · ${paperFor(paper.w, paper.h).paper_size === 'CUSTOM' ? 'custom size' : paperFor(paper.w, paper.h).paper_size} ${paper.w > paper.h ? 'landscape' : 'portrait'}`} data-testid="import-size" />
                <FileButton onFile={choose} label="Choose another" disabled={!!busy} />
              </Stack>
              <Stack direction="row" spacing={1}>
                <TextField size="small" label="Name of the new template" value={name} onChange={(e) => setName(e.target.value)} fullWidth inputProps={{ maxLength: 120, 'data-testid': 'import-name' }} />
                {opened.pages > 1 && (
                  <TextField select size="small" label="Page" value={pageNo} disabled={!!busy} onChange={(e) => turnTo(Number(e.target.value))} sx={{ width: 120 }}>
                    {Array.from({ length: opened.pages }, (_, i) => <MenuItem key={i + 1} value={i + 1}>{i + 1} of {opened.pages}</MenuItem>)}
                  </TextField>
                )}
                {page.picture && (
                  <TextField select size="small" label="Paper" value={paperFor(paper.w, paper.h).paper_size} onChange={(e) => setPaperName(e.target.value)} sx={{ width: 190 }} inputProps={{ 'data-testid': 'import-paper' }}>
                    {PAPER_SIZES.filter((p) => ['A4', 'A5', 'A6', 'LETTER'].includes(p.value)).map((p) => <MenuItem key={p.value} value={p.value}>{p.label}</MenuItem>)}
                    {paperFor(paper.w, paper.h).paper_size === 'CUSTOM' && <MenuItem value="CUSTOM">Shape of the picture</MenuItem>}
                  </TextField>
                )}
              </Stack>

              {page.picture || page.scanned ? (
                <Alert severity="info" data-testid="import-scanned">{page.picture ? 'A picture has no editable text.' : 'This page has no text that can be edited: it is a scan, or its letters are drawn as shapes.'} It becomes the page background. Hide what belonged to the old business and place your own fields on top.</Alert>
              ) : (
                <RadioGroup value={mode} onChange={(e) => { setMode(e.target.value); setAddFields(e.target.value !== 'text'); }}>
                  <FormControlLabel value="text" control={<Radio size="small" inputProps={{ 'data-testid': 'import-mode-text' }} />} label={`Editable text (${texts.length} found) on the page’s lines and pictures`} />
                  <FormControlLabel value="background" control={<Radio size="small" inputProps={{ 'data-testid': 'import-mode-bg' }} />} label="The whole page as a fixed background, words included" />
                </RadioGroup>
              )}
              {mode === 'text' && (page.rotated > 0 || page.runs.some((r) => r.baked)) && (
                <Alert severity="warning" sx={{ py: 0 }}>{page.rotated > 0 ? `${page.rotated} turned text(s) could not be brought in and will be missing. ` : ''}{page.runs.some((r) => r.baked) ? 'Some letters are drawn as shapes and stay in the page picture.' : ''}</Alert>
              )}

              <Box>
                <Typography variant="subtitle2" fontWeight={800}>Items table area (mm)</Typography>
                {!table.found && !page.picture && <Typography variant="caption" color="warning.main">No table heading was recognised. Set the area yourself.</Typography>}
                <Stack direction="row" spacing={1} sx={{ mt: 1 }}>
                  <NumField label="Top" step={1} min={0} max={paper.h} value={table.top} onChange={setT('top')} testId="import-top" />
                  <NumField label="Bottom" step={1} min={0} max={paper.h} value={table.bottom} onChange={setT('bottom')} testId="import-bottom" />
                  <NumField label="Left" step={1} min={0} max={paper.w} value={table.left} onChange={setT('left')} />
                  <NumField label="Right" step={1} min={0} max={paper.w} value={table.right} onChange={setT('right')} />
                </Stack>
                <FormControlLabel control={<Checkbox size="small" checked={coverTable} onChange={(e) => setCoverTable(e.target.checked)} />} label="Hide the old table behind the ERP table" />
                {!tableOk && <Alert severity="warning" sx={{ py: 0 }}>The table area must be at least 30 × 15 mm and lie on the page.</Alert>}
              </Box>

              {covers.length > 0 && (
                <Box>
                  <Typography variant="subtitle2" fontWeight={800}>Hidden areas</Typography>
                  {covers.map((c, i) => (
                    // eslint-disable-next-line react/no-array-index-key
                    <Stack key={i} direction="row" alignItems="center" spacing={1} data-testid={`import-cover-${i}`}>
                      <Typography variant="body2" sx={{ width: 130 }}>{i + 1}: {Math.round(c.w)} × {Math.round(c.h)} mm</Typography>
                      <input type="color" aria-label="Patch colour" value={c.color} onChange={(e) => setCovers((l) => l.map((x, n) => (n === i ? { ...x, color: e.target.value } : x)))} />
                      <FormControlLabel control={<Checkbox size="small" checked={c.logo} onChange={(e) => setCovers((l) => l.map((x, n) => (n === i ? { ...x, logo: e.target.checked } : x)))} inputProps={{ 'data-testid': `import-cover-logo-${i}` }} />} label="Put my logo here" />
                      <IconButton size="small" aria-label="Show this area again" onClick={() => setCovers((l) => l.filter((_, n) => n !== i))}><Delete fontSize="small" /></IconButton>
                    </Stack>
                  ))}
                </Box>
              )}

              <FormControlLabel control={<Checkbox size="small" checked={addFields} onChange={(e) => setAddFields(e.target.checked)} inputProps={{ 'data-testid': 'import-add-fields' }} />} label="Add invoice number, date, customer and totals boxes to place yourself" />

              {mode === 'text' && (
                <Box>
                  <Typography variant="subtitle2" fontWeight={800}>Texts on the page</Typography>
                  {fixedLeft > 0 && (
                    <Alert severity="warning" sx={{ py: 0, my: 0.5 }} data-testid="import-fixed">
                      {fixedLeft} text(s) will print unchanged on every bill. Check that no old company name, address, number or customer is among them.
                    </Alert>
                  )}
                  <Box sx={{ maxHeight: 320, overflowY: 'auto', pr: 1 }} data-testid="import-texts">
                    {listed.map((t) => (
                      <Stack key={t.id} direction="row" spacing={1} alignItems="center" sx={{ py: 0.5, borderBottom: '1px solid', borderColor: 'divider' }}>
                        <Typography variant="body2" noWrap title={t.str} sx={{ flex: 1, minWidth: 0, textDecoration: t.action === 'remove' ? 'line-through' : 'none' }}>{t.str}</Typography>
                        <TextField select size="small" value={t.action} onChange={(e) => setText(t.id, { action: e.target.value, ...(e.target.value === 'field' && !t.field ? { field: 'party.name', prefix: '' } : {}) })} sx={{ width: 118 }} inputProps={{ 'data-testid': `import-action-${t.id}` }}>
                          <MenuItem value="keep">Keep</MenuItem>
                          <MenuItem value="field">ERP field</MenuItem>
                          <MenuItem value="remove">Remove</MenuItem>
                        </TextField>
                        {t.action === 'field' && (
                          <Autocomplete size="small" sx={{ width: 200 }} options={fields} value={FIELD_BY_ID[t.field] || null} disableClearable groupBy={(o) => o.group} getOptionLabel={(o) => o.label}
                            isOptionEqualToValue={(a, b) => a.id === b.id} onChange={(e, v) => v && setText(t.id, { field: v.id })} renderInput={(p) => <TextField {...p} />} />
                        )}
                      </Stack>
                    ))}
                  </Box>
                  {texts.some(inTable) && <Typography variant="caption" color="text.secondary">{texts.filter(inTable).length} text(s) inside the table area are left out: ERP items print there.</Typography>}
                </Box>
              )}
            </Stack>
          </Box>
        )}
      </DialogContent>
      <DialogActions>
        {busy && page && <Typography variant="body2" color="text.secondary" sx={{ flex: 1, pl: 1 }}>{busy}</Typography>}
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" disabled={!page || !!busy || !name.trim() || !tableOk} onClick={save} data-testid="import-save">Create template</Button>
      </DialogActions>
    </Dialog>
  );
}

function FileButton({ onFile, label, disabled }) {
  return (
    <Button component="label" variant="outlined" size="small" startIcon={<UploadFile />} disabled={disabled}>
      {label}
      <input hidden type="file" accept={IMPORT_ACCEPT} data-testid="import-file" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; onFile(f); }} />
    </Button>
  );
}
