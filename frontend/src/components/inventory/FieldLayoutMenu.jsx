import React, { useRef, useState } from 'react';
import {
  Box, Button, Checkbox, Divider, IconButton, Popover, Stack, Tooltip, Typography
} from '@mui/material';
import {
  ArrowUpward as UpIcon,
  ArrowDownward as DownIcon,
  DragIndicator as DragIcon,
  RestartAlt as ResetIcon,
  SyncAlt as SyncIcon
} from '@mui/icons-material';
import { moveField } from './fieldLayout';

// "Columns / Customize Fields" panel shared by Add New Product and Add Multiple Items: tick a field
// to show it, drag it (or use ↑ / ↓, or Alt+↑ / Alt+↓ on the focused row) to change its position.
// Changes apply at once; the Enter / Tab order of the screen follows the order shown here.
//
// The Paper carries data-nav-own / data-own-enter so the parent dialog's keyboardNav, its shortcut
// handlers and App.jsx's global Enter handler leave this panel's keys alone.
// Optional (Opening Stock): renderExtra(field, i) adds controls to a row (Required / default value),
// dimHidden greys a disabled column's whole row, footer adds buttons, width widens the panel.
export default function FieldLayoutMenu({
  anchorEl, open, onClose, title = 'Customize Fields', hint, fields, onChange, onReset, syncActions = [],
  renderExtra, dimHidden = false, footer = null, width = 330, resetLabel = 'Reset to default'
}) {
  const [dragFrom, setDragFrom] = useState(null);
  const [dragOver, setDragOver] = useState(null);
  const rowRefs = useRef([]);

  const toggle = (i) => {
    if (fields[i].locked) return;
    onChange(fields.map((f, j) => (j === i ? { ...f, visible: !f.visible } : f)));
  };
  const move = (i, to, refocus) => {
    if (to < 0 || to >= fields.length) return;
    onChange(moveField(fields, i, to));
    if (refocus) setTimeout(() => rowRefs.current[to]?.focus(), 0);
  };

  const onRowKey = (e, i) => {
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault(); e.stopPropagation();
      move(i, e.key === 'ArrowUp' ? i - 1 : i + 1, true);
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault(); e.stopPropagation();
      rowRefs.current[e.key === 'ArrowUp' ? i - 1 : i + 1]?.focus();
    } else if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault(); e.stopPropagation();
      toggle(i);
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
    }
  };

  const shown = fields.filter(f => f.visible).length;

  return (
    <Popover
      open={open} anchorEl={anchorEl} onClose={onClose}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      transformOrigin={{ vertical: 'top', horizontal: 'right' }}
      TransitionProps={{ onEntered: () => rowRefs.current[0]?.focus() }}
      PaperProps={{ 'data-nav-own': '', 'data-own-enter': 'true', sx: { width, maxWidth: 'calc(100vw - 24px)', borderRadius: 2 } }}
    >
      <Box sx={{ px: 1.5, pt: 1.25, pb: 0.75 }}>
        <Typography variant="subtitle2" fontWeight={800}>{title}</Typography>
        <Typography variant="caption" color="text.secondary" component="div">
          {hint || 'Tick to show. Drag or ↑ ↓ to reorder — Enter moves through fields in this order.'}
        </Typography>
        <Typography variant="caption" color="text.secondary" component="div">
          Keys: ↑ ↓ select · Space tick · Alt+↑ / Alt+↓ move · {shown} of {fields.length} shown
        </Typography>
      </Box>
      <Divider />
      <Box sx={{ maxHeight: 380, overflowY: 'auto', py: 0.5 }} role="listbox" aria-label={title}>
        {fields.map((f, i) => (
          <Stack
            key={f.key}
            ref={(el) => { rowRefs.current[i] = el; }}
            tabIndex={0}
            role="option"
            aria-selected={f.visible}
            data-testid={`field-layout-${f.key}`}
            direction="row" alignItems="center" spacing={0.25}
            draggable
            onDragStart={(e) => { setDragFrom(i); e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', f.key); } catch { /* IE */ } }}
            onDragOver={(e) => { e.preventDefault(); if (dragOver !== i) setDragOver(i); }}
            onDragLeave={() => setDragOver(o => (o === i ? null : o))}
            onDrop={(e) => { e.preventDefault(); if (dragFrom != null) move(dragFrom, i); setDragFrom(null); setDragOver(null); }}
            onDragEnd={() => { setDragFrom(null); setDragOver(null); }}
            onKeyDown={(e) => { if (e.target?.closest?.('[data-flm-extra]')) return; onRowKey(e, i); }}
            sx={{
              ...(dimHidden && !f.visible ? { '& .flm-dim': { opacity: 0.5 }, bgcolor: 'action.hover' } : {}),
              px: 0.75, py: 0.1, cursor: 'grab', outline: 'none',
              opacity: dragFrom === i ? 0.4 : 1,
              borderTop: '2px solid', borderColor: dragOver === i && dragFrom !== i ? 'primary.main' : 'transparent',
              '&:hover, &:focus-visible': { bgcolor: 'action.hover' },
              '&:focus': { bgcolor: 'action.selected' },
            }}
          >
            <DragIcon fontSize="small" sx={{ color: 'text.disabled' }} />
            <Checkbox
              size="small" tabIndex={-1} checked={f.visible} disabled={f.locked}
              onChange={() => toggle(i)} sx={{ p: 0.4 }}
              inputProps={{ 'aria-label': `Show ${f.label}` }}
            />
            <Typography variant="body2" className="flm-dim" sx={{ flex: 1, minWidth: 0, fontWeight: f.visible ? 700 : 400, color: f.visible ? 'text.primary' : (dimHidden ? 'text.disabled' : 'text.secondary') }} onClick={() => toggle(i)}>
              {f.label}{f.locked ? ' (always shown)' : ''}
              {f.sublabel && <Typography component="span" variant="caption" sx={{ display: 'block', color: 'text.secondary', lineHeight: 1.1 }}>{f.sublabel}</Typography>}
            </Typography>
            {renderExtra && <Box className="flm-dim" data-flm-extra="" sx={{ display: 'flex', alignItems: 'center' }} onClick={(e) => e.stopPropagation()}>{renderExtra(f, i)}</Box>}
            <IconButton size="small" tabIndex={-1} disabled={i === 0} onClick={() => move(i, i - 1)} aria-label={`Move ${f.label} up`}><UpIcon sx={{ fontSize: 16 }} /></IconButton>
            <IconButton size="small" tabIndex={-1} disabled={i === fields.length - 1} onClick={() => move(i, i + 1)} aria-label={`Move ${f.label} down`}><DownIcon sx={{ fontSize: 16 }} /></IconButton>
          </Stack>
        ))}
      </Box>
      <Divider />
      <Stack direction="row" spacing={0.5} sx={{ p: 1 }} flexWrap="wrap" useFlexGap>
        <Button size="small" startIcon={<ResetIcon />} onClick={onReset}>{resetLabel}</Button>
        {footer}
        {syncActions.map(a => (
          <Tooltip key={a.label} title={a.tooltip || ''}>
            <Button size="small" startIcon={<SyncIcon />} onClick={a.onClick}>{a.label}</Button>
          </Tooltip>
        ))}
      </Stack>
    </Popover>
  );
}
