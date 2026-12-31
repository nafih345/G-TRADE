// Left panel of the bill designer: the element library, the data-field picker (every field
// is a live binding to the transaction — nothing is typed in) and the layers list.
import React, { useMemo, useState } from 'react';
import {
  Box, ButtonBase, Button, Typography, TextField, InputAdornment, Stack, IconButton, Tooltip, Chip, ListSubheader,
} from '@mui/material';
import {
  Search, Visibility, VisibilityOff, Lock, LockOpen, KeyboardArrowUp, KeyboardArrowDown, DragIndicator, Shield,
  Dashboard, CloudUpload, TextFields, Image as ImageIcon, Store, Person, ReceiptLong, TableRows, Percent, Payments, QrCode2, Category, Layers,
} from '@mui/icons-material';
import { ELEMENT_LIBRARY, elementTitle, BAND_LABELS } from '../../../../billing/billLayout';
import { FIELD_GROUPS, fieldsForDocTypes, DOC_TYPE_LABELS } from '../../../../billing/billFields';
import { DRAG_TYPE } from './dragType';
import UploadsPanel from './UploadsPanel';
import { getCurrencySymbol } from '../../../../utils/localeFormat.js';

// Left rail: section -> what it lists (element labels of the library, field groups).
const RAIL = [
  { id: 'templates', label: 'Templates', icon: Dashboard },
  { id: 'uploads', label: 'Uploads', icon: CloudUpload },
  { id: 'text', label: 'Text', icon: TextFields, items: ['Text', 'Terms & conditions', 'Footer text', 'Page number', 'Notes'] },
  { id: 'images', label: 'Images', icon: ImageIcon, items: ['Company logo', 'Picture', 'Stamp / image', 'Authorised signature'] },
  { id: 'company', label: 'Company', icon: Store, items: ['Company header', 'Company logo'], prefixes: ['company.'] },
  { id: 'customer', label: 'Customer', icon: Person, items: ['Customer / supplier', 'Shipping address', 'Customer GSTIN'], prefixes: ['party.', 'patient.'] },
  { id: 'invoice', label: 'Invoice', icon: ReceiptLong, items: ['Document title', 'Document number', 'Document date', 'Due date', 'Document details'], prefixes: ['document.', 'receipt.', 'return.'] },
  { id: 'table', label: 'Products', icon: TableRows },
  { id: 'tax', label: 'Tax', icon: Percent, items: ['Tax summary (by rate)'], fields: ['totals.taxableAmount', 'totals.tax', 'totals.cgst', 'totals.sgst', 'totals.igst', 'totals.cess', 'company.gstin', 'party.gstin'] },
  { id: 'payment', label: 'Payment', icon: Payments, items: ['Totals', 'Grand total', 'Paid amount', 'Outstanding balance', 'Amount in words', 'Payment details', 'Payment reference'], prefixes: ['totals.', 'payment.'] },
  { id: 'codes', label: 'Barcode/QR', icon: QrCode2, items: ['QR code', 'Barcode'] },
  { id: 'rx', label: 'Prescription', icon: Visibility, prefixes: ['rx.', 'exam.'] },
  { id: 'shapes', label: 'Shapes', icon: Category, items: ['Divider line', 'Vertical line', 'Box / background', 'Cover area'] },
  { id: 'fields', label: 'All fields', icon: Search },
  { id: 'layers', label: 'Layers', icon: Layers },
];

function LibraryItem({ item, onAdd, readOnly }) {
  return (
    <Box
      draggable={!readOnly}
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ kind: 'library', type: item.type, preset: item.preset || {}, w: item.w, h: item.h }));
        e.dataTransfer.effectAllowed = 'copy';
      }}
      onClick={() => !readOnly && onAdd({ kind: 'library', type: item.type, preset: item.preset || {}, w: item.w, h: item.h })}
      title={item.hint || 'Click to add, or drag onto the page'}
      sx={{
        display: 'flex', alignItems: 'center', gap: 0.75, px: 1, py: 0.6, borderRadius: 1, cursor: readOnly ? 'default' : 'grab',
        border: '1px solid', borderColor: 'divider', bgcolor: 'background.paper', fontSize: 13,
        '&:hover': { borderColor: 'primary.main', bgcolor: 'action.hover' },
      }}
      data-testid={`lib-${item.label}`}
    >
      <DragIndicator sx={{ fontSize: 16, color: 'text.disabled' }} />
      <Typography variant="body2" sx={{ fontSize: 13 }}>{item.label}</Typography>
    </Box>
  );
}

export default function BillPalette({
  tab, onTab, onAdd, onInsertToken, targetDocTypes, config, selection, onSelect, onElementPatch, onReorder, readOnly, textSelected,
  templates = [], currentId, onOpenTemplate, onImport, onSelectTable, selectedPicture, onUsePicture,
}) {
  const [q, setQ] = useState('');
  const fields = useMemo(() => fieldsForDocTypes(targetDocTypes), [targetDocTypes]);
  const filtered = fields.filter((f) => !q || `${f.label} ${f.id}`.toLowerCase().includes(q.toLowerCase()));
  const section = RAIL.find((r) => r.id === tab) || RAIL[2];
  const items = (section.items || []).map((label) => ELEMENT_LIBRARY.find((it) => it.label === label)).filter(Boolean);
  const ownFields = tab === 'fields' ? filtered : fields.filter((f) => (section.fields ? section.fields.includes(f.id) : (section.prefixes || []).some((p) => f.id.startsWith(p))));

  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: '64px minmax(0,1fr)', height: '100%', minHeight: 0 }}>
      <Box sx={{ overflowY: 'auto', borderRight: '1px solid', borderColor: 'divider', py: 0.5 }} role="tablist" aria-label="Design tools">
        {RAIL.map(({ id, label, icon: Icon }) => (
          <ButtonBase
            key={id} role="tab" aria-selected={tab === id} data-testid={`rail-${id}`} onClick={() => onTab(id)}
            sx={{ width: '100%', display: 'flex', flexDirection: 'column', py: 0.75, gap: 0.25, color: tab === id ? 'primary.main' : 'text.secondary', bgcolor: tab === id ? 'action.selected' : 'transparent', '&:hover': { bgcolor: 'action.hover' } }}
          >
            <Icon sx={{ fontSize: 20 }} />
            <Typography component="span" sx={{ fontSize: 10, fontWeight: 600, lineHeight: 1.1 }}>{label}</Typography>
          </ButtonBase>
        ))}
      </Box>
      <Box sx={{ overflowY: 'auto', p: 1.25 }}>

      {tab === 'templates' && (
        <Stack spacing={0.75}>
          <Button size="small" variant="outlined" disabled={readOnly} onClick={onImport}>Import existing invoice</Button>
          {templates.map((t) => (
            <ButtonBase key={t.id} disabled={t.id === currentId} onClick={() => onOpenTemplate(t)} data-testid={`open-tpl-${t.name}`}
              sx={{ display: 'block', textAlign: 'left', p: 1, borderRadius: 1, border: '1px solid', borderColor: t.id === currentId ? 'primary.main' : 'divider', '&:hover': { bgcolor: 'action.hover' } }}>
              <Typography variant="body2" fontWeight={700} noWrap>{t.name}</Typography>
              <Typography variant="caption" color="text.secondary">{t.paper_size}{t.is_default ? ' · default' : ''}{t.id === currentId ? ' · open now' : ''}</Typography>
            </ButtonBase>
          ))}
        </Stack>
      )}

      {tab === 'uploads' && <UploadsPanel readOnly={readOnly} onAdd={onAdd} onUse={onUsePicture} selectedPicture={selectedPicture} onImport={onImport} />}

      {tab === 'table' && (
        <Stack spacing={1}>
          <Typography variant="body2">Every template has one product table. Its columns, widths, colours, borders and spacing are on the right.</Typography>
          <Button size="small" variant="contained" onClick={onSelectTable} data-testid="rail-edit-table">Edit the product table</Button>
        </Stack>
      )}

      {items.length > 0 && (
        <Stack spacing={0.5} sx={{ mb: 1.5 }}>
          {items.map((item) => <LibraryItem key={item.label} item={item} onAdd={onAdd} readOnly={readOnly} />)}
          <Typography variant="caption" color="text.secondary">Click to add, or drag onto the page.</Typography>
        </Stack>
      )}
      {tab === 'rx' && !ownFields.length && <Typography variant="body2" color="text.secondary">The documents this layout prints carry no prescription.</Typography>}

      {(ownFields.length > 0 || tab === 'fields') && (
        <Box>
          {tab === 'fields' && (
            <TextField
              size="small" fullWidth placeholder="Search fields" value={q} onChange={(e) => setQ(e.target.value)}
              InputProps={{ startAdornment: <InputAdornment position="start"><Search fontSize="small" /></InputAdornment> }}
              sx={{ mb: 1 }}
            />
          )}
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1 }}>
            {textSelected
              ? 'Click a field to insert it into the selected text.'
              : 'Drag a field onto the page, or click to add it. It prints the value of the real document.'}
            {tab === 'fields' && targetDocTypes?.length ? ` Showing fields for: ${targetDocTypes.map((d) => DOC_TYPE_LABELS[d] || d).join(', ')}.` : ''}
          </Typography>
          {FIELD_GROUPS.map((group) => {
            const list = ownFields.filter((f) => f.group === group);
            if (!list.length) return null;
            return (
              <Box key={group} sx={{ mb: 1 }}>
                <ListSubheader disableSticky sx={{ px: 0, lineHeight: 2, fontWeight: 800, bgcolor: 'transparent' }}>{group}</ListSubheader>
                <Stack spacing={0.4}>
                  {list.map((f) => (
                    <Box
                      key={f.id}
                      draggable={!readOnly}
                      onDragStart={(e) => {
                        e.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ kind: 'field', field: f.id, label: f.label }));
                      }}
                      onClick={() => {
                        if (readOnly) return;
                        if (textSelected) onInsertToken(f.id);
                        else onAdd({ kind: 'field', field: f.id, label: f.label });
                      }}
                      data-testid={`field-${f.id}`}
                      sx={{
                        px: 1, py: 0.4, borderRadius: 1, cursor: readOnly ? 'default' : 'grab', border: '1px solid', borderColor: 'divider',
                        '&:hover': { borderColor: 'primary.main', bgcolor: 'action.hover' },
                      }}
                    >
                      <Typography variant="body2" sx={{ fontSize: 12.5, fontWeight: 600 }}>{f.label}</Typography>
                      <Typography variant="caption" color="text.secondary" sx={{ fontFamily: 'monospace', fontSize: 10.5 }}>
                        {f.id}{f.kind === 'money' ? ` · ${getCurrencySymbol()}` : f.kind === 'date' ? ' · date' : ''}{f.scope ? ' · limited' : ''}
                      </Typography>
                    </Box>
                  ))}
                </Stack>
              </Box>
            );
          })}
        </Box>
      )}

      {tab === 'layers' && (
        <Box>
          {['header', 'summary', 'footer'].map((band) => {
            const els = config.bands[band]?.elements || [];
            return (
              <Box key={band} sx={{ mb: 1.25 }}>
                <Typography variant="overline" color="text.secondary" sx={{ fontWeight: 800, lineHeight: 2 }}>
                  {BAND_LABELS[band]} <Chip size="small" label={`${config.bands[band]?.height ?? 0} mm`} sx={{ height: 18, fontSize: 10, ml: 0.5 }} />
                </Typography>
                {!els.length && <Typography variant="caption" color="text.disabled" sx={{ display: 'block', pl: 1 }}>Empty</Typography>}
                {/* Top of the list = front-most (rendered last). */}
                {[...els].reverse().map((el) => {
                  const sel = selection.includes(el.id);
                  return (
                    <Stack
                      key={el.id} direction="row" alignItems="center" spacing={0.25}
                      onClick={(e) => onSelect(e.shiftKey ? [...selection, el.id] : [el.id])}
                      data-testid={`layer-${el.id}`}
                      sx={{
                        pl: 1, pr: 0.25, py: 0.1, borderRadius: 1, cursor: 'pointer',
                        bgcolor: sel ? 'primary.50' : 'transparent', outline: sel ? '1px solid' : 'none', outlineColor: 'primary.light',
                        opacity: el.hidden ? 0.5 : 1, '&:hover': { bgcolor: sel ? 'primary.50' : 'action.hover' },
                      }}
                    >
                      <Typography variant="body2" noWrap sx={{ flex: 1, fontSize: 12.5 }}>{elementTitle(el)}</Typography>
                      {el.protected && <Tooltip title="Core section — asks before deleting"><Shield sx={{ fontSize: 14, color: 'text.disabled' }} /></Tooltip>}
                      <Tooltip title={el.hidden ? 'Show' : 'Hide'}>
                        <IconButton size="small" disabled={readOnly} onClick={(e) => { e.stopPropagation(); onElementPatch(el.id, { hidden: !el.hidden }); }}>
                          {el.hidden ? <VisibilityOff sx={{ fontSize: 15 }} /> : <Visibility sx={{ fontSize: 15 }} />}
                        </IconButton>
                      </Tooltip>
                      <Tooltip title={el.locked ? 'Unlock' : 'Lock position'}>
                        <IconButton size="small" disabled={readOnly} onClick={(e) => { e.stopPropagation(); onElementPatch(el.id, { locked: !el.locked }); }}>
                          {el.locked ? <Lock sx={{ fontSize: 15 }} /> : <LockOpen sx={{ fontSize: 15 }} />}
                        </IconButton>
                      </Tooltip>
                      <IconButton size="small" disabled={readOnly} onClick={(e) => { e.stopPropagation(); onReorder([el.id], 'up'); }}><KeyboardArrowUp sx={{ fontSize: 15 }} /></IconButton>
                      <IconButton size="small" disabled={readOnly} onClick={(e) => { e.stopPropagation(); onReorder([el.id], 'down'); }}><KeyboardArrowDown sx={{ fontSize: 15 }} /></IconButton>
                    </Stack>
                  );
                })}
              </Box>
            );
          })}
        </Box>
      )}
      </Box>
    </Box>
  );
}

export { DRAG_TYPE };
