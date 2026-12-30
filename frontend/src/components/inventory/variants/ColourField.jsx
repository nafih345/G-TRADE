import React, { useMemo, useRef, useState } from 'react';
import {
  Autocomplete, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel,
  IconButton, Stack, Switch, TextField, Tooltip, Typography
} from '@mui/material';
import { Add as AddIcon, Archive as ArchiveIcon, Unarchive as RestoreIcon } from '@mui/icons-material';
import { isAddShortcut } from '../ProductMasterDialog';
import { notify } from '../../../utils/notify';
import { addColour, archiveColour, MAX_COLOUR_LENGTH, readColours } from './colourOptions';
import { uniqueValues } from './variantUtils';

// Product information → Color: ON/OFF, the colours of this product (they drive Generate multiple
// variants) and the "+" colour list. `used` = [{ name, count }], colours products already have.
export default function ColourField({ on, onToggle, value, onChange, used, note }) {
  const [version, setVersion] = useState(0); // the list lives in localStorage; bump to re-read it
  const [manage, setManage] = useState(false);
  const [draft, setDraft] = useState('');
  const [filter, setFilter] = useState('');
  const fieldRef = useRef(null);
  const draftRef = useRef(null);
  const { options, archived } = useMemo(() => readColours(used), [used, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const countOf = useMemo(() => {
    const m = new Map(used.map(u => [u.name.toLowerCase(), u.count]));
    return (name) => m.get(name.toLowerCase()) || 0;
  }, [used]);

  const select = (names) => {
    onChange(uniqueValues(names.map(n => (value.includes(n) ? n : addColour(n, used))).filter(Boolean)));
    setVersion(v => v + 1);
  };
  const openManage = () => { setDraft(''); setFilter(''); setManage(true); };
  const addDraft = () => {
    if (!draft.trim()) return;
    const name = addColour(draft, used);
    if (value.some(v => v.toLowerCase() === name.toLowerCase())) notify(`"${name}" is already selected.`, 'info');
    select([...value, name]);
    setDraft('');
    draftRef.current?.focus();
  };
  const archive = (name) => {
    archiveColour(name);
    onChange(value.filter(v => v.toLowerCase() !== name.toLowerCase()));
    setVersion(v => v + 1);
    const n = countOf(name);
    notify(`"${name}" was taken off the color list.${n ? ` ${n} product${n === 1 ? ' keeps' : 's keep'} this color.` : ''}`, 'info');
  };

  const match = (o) => o.toLowerCase().includes(filter.trim().toLowerCase());
  const line = (name, action, muted) => {
    const n = countOf(name);
    return (
      <Stack key={name} direction="row" alignItems="center" spacing={1} sx={{ px: 1.5, py: 0.25, borderTop: 1, borderColor: 'divider' }}>
        <Typography variant="body2" sx={{ flex: 1 }} color={muted ? 'text.secondary' : 'text.primary'}>{name}</Typography>
        {n > 0 && <Typography variant="caption" color="text.secondary">{n} product{n === 1 ? '' : 's'}</Typography>}
        {action}
      </Stack>
    );
  };

  return (
    <Box data-testid="pvm-color">
      <Stack direction="row" spacing={1} alignItems="flex-start">
        <FormControlLabel
          sx={{ m: 0, minWidth: 116, minHeight: 40 }}
          control={<Switch size="small" checked={on} onChange={(e) => onToggle(e.target.checked)} inputProps={{ 'aria-label': 'Use Color', 'data-testid': 'pvm-color-switch' }} />}
          label={<Typography variant="body2" fontWeight={700}>Color: {on ? 'ON' : 'OFF'}</Typography>}
        />
        {on && (
          <>
            <Autocomplete
              multiple freeSolo autoHighlight fullWidth size="small" filterSelectedOptions
              options={options}
              value={value}
              onChange={(e, v) => select(v)}
              onKeyDown={(e) => {
                if (!isAddShortcut(e)) return;
                e.preventDefault();
                e.stopPropagation();
                openManage();
              }}
              renderTags={(vals, getTagProps) => vals.map((v, i) => <Chip size="small" label={v} {...getTagProps({ index: i })} key={v} />)}
              renderInput={(params) => (
                <TextField {...params} inputRef={fieldRef} label="Colors" placeholder={value.length ? '' : 'Pick colors, or type a new one and press Enter'} />
              )}
            />
            <Tooltip title={'Add / manage colors (Ctrl + "+" or Alt+N)'}>
              <IconButton size="small" color="primary" sx={{ mt: 0.3 }} tabIndex={-1} onClick={openManage} aria-label="Add color" data-testid="pvm-color-add"><AddIcon fontSize="small" /></IconButton>
            </Tooltip>
          </>
        )}
      </Stack>
      {note && <Typography variant="caption" color="warning.main" component="div">{note}</Typography>}

      <Dialog
        open={manage} onClose={() => setManage(false)} maxWidth="xs" fullWidth
        PaperProps={{ 'data-nav-own': '', 'data-own-enter': 'true' }}
        TransitionProps={{ onEntered: () => draftRef.current?.focus(), onExited: () => fieldRef.current?.focus() }}
      >
        <DialogTitle sx={{ fontWeight: 800 }}>Colors</DialogTitle>
        <DialogContent>
          <Stack direction="row" spacing={1} sx={{ mt: 1 }} alignItems="flex-start">
            <TextField
              autoFocus fullWidth size="small" label="New color name" value={draft} inputRef={draftRef}
              inputProps={{ maxLength: MAX_COLOUR_LENGTH }}
              helperText="Enter = add and select for this product"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); addDraft(); } }}
            />
            <Button variant="contained" startIcon={<AddIcon />} disabled={!draft.trim()} onClick={addDraft}>Add</Button>
          </Stack>
          <TextField fullWidth size="small" placeholder="Search colors…" value={filter} onChange={(e) => setFilter(e.target.value)} sx={{ my: 1 }} />
          <Box sx={{ maxHeight: 300, overflowY: 'auto', border: 1, borderColor: 'divider', borderRadius: 2 }}>
            {options.filter(match).map(o => line(o, (
              <Tooltip title="Take off the list (products keep their color)">
                <IconButton size="small" onClick={() => archive(o)} aria-label={`Remove ${o} from the list`}><ArchiveIcon fontSize="small" /></IconButton>
              </Tooltip>
            )))}
            {archived.some(match) && <Typography variant="caption" fontWeight={800} color="text.secondary" component="div" sx={{ px: 1.5, pt: 1, pb: 0.5 }}>REMOVED FROM THE LIST</Typography>}
            {archived.filter(match).map(o => line(o, (
              <Tooltip title="Put back on the list">
                <IconButton size="small" color="primary" onClick={() => { addColour(o, used); setVersion(v => v + 1); }} aria-label={`Restore ${o}`}><RestoreIcon fontSize="small" /></IconButton>
              </Tooltip>
            ), true))}
            {![...options, ...archived].some(match) && <Typography variant="body2" color="text.secondary" sx={{ p: 2, textAlign: 'center' }}>No colors found</Typography>}
          </Box>
        </DialogContent>
        <DialogActions><Button onClick={() => setManage(false)}>Close</Button></DialogActions>
      </Dialog>
    </Box>
  );
}
