// Saved report configurations (filters, not data) for one report screen.
//
// A saved report is a named set of filters stored on the server (/api/saved-reports/). Applying it
// fills the host screen's filters; deleting it goes through the standard Delete Management dialog
// (confirmation, permission, audit) and removes ONLY the saved configuration, never any
// transaction the report shows.
import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import {
  Button, Checkbox, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
  FormControlLabel, IconButton, ListItemText, Menu, MenuItem, Stack, TextField, Tooltip, Typography,
} from '@mui/material';
import { BookmarkBorder as SavedIcon, BookmarkAdd as SaveIcon, DeleteOutline as DeleteIcon } from '@mui/icons-material';
import { confirmDelete } from '../../utils/deleteManager';
import { notify } from '../../utils/notify';

const API = '/api/saved-reports/';

const errText = (e, fallback) => e?.response?.data?.detail || fallback;

/**
 * @param reportKey   stable key of the host report, e.g. 'sales.report_360'
 * @param getParams   () => current filters (plain JSON) to save
 * @param onApply     (params) => void: put a saved set back into the host's filters
 */
export default function SavedReportsBar({ reportKey, getParams, onApply }) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [anchor, setAnchor] = useState(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  const [saving, setSaving] = useState(false);
  const [active, setActive] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await axios.get(API, { params: { report_key: reportKey } });
      setRows(Array.isArray(data?.results) ? data.results : []);
    } catch (e) {
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, [reportKey]);

  useEffect(() => { load(); }, [load]);

  const save = async () => {
    if (saving) return;
    const trimmed = name.trim();
    if (!trimmed) { notify('Give the report a name.', 'warning'); return; }
    setSaving(true);
    try {
      const { data } = await axios.post(API, { report_key: reportKey, name: trimmed, params: getParams() || {}, is_shared: shared });
      notify(`Saved report “${data.name}”.`, 'success');
      setSaveOpen(false);
      setName('');
      setShared(false);
      setActive(data.id);
      load();
    } catch (e) {
      notify(errText(e, 'Could not save the report.'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const apply = (r) => {
    setAnchor(null);
    setActive(r.id);
    onApply?.(r.params || {});
    notify(`Applied saved report “${r.name}”.`, 'info');
  };

  const remove = async (r) => {
    setAnchor(null);
    const res = await confirmDelete({ docType: 'reports.saved_report', id: r.id, label: 'Saved Report', number: r.name, party: r.owner_name });
    if (res) {
      if (active === r.id) setActive('');
      setRows((prev) => prev.filter((x) => x.id !== r.id));
    }
  };

  const current = rows.find((r) => r.id === active);
  return (
    <Stack direction="row" spacing={1} alignItems="center" data-saved-reports={reportKey}>
      <Button size="small" variant="outlined" startIcon={loading ? <CircularProgress size={14} /> : <SavedIcon />}
        onClick={(e) => setAnchor(e.currentTarget)} sx={{ textTransform: 'none', fontWeight: 700 }}>
        Saved Reports{rows.length ? ` (${rows.length})` : ''}
      </Button>
      {current && <Chip size="small" label={current.name} onDelete={() => setActive('')} sx={{ fontWeight: 700 }} />}
      <Tooltip title="Save the current filters as a named report">
        <Button size="small" variant="text" startIcon={<SaveIcon />} onClick={() => setSaveOpen(true)} sx={{ textTransform: 'none', fontWeight: 700 }}>
          Save filters
        </Button>
      </Tooltip>

      <Menu anchorEl={anchor} open={Boolean(anchor)} onClose={() => setAnchor(null)}>
        {!rows.length && <MenuItem disabled>No saved reports yet</MenuItem>}
        {rows.map((r) => (
          <MenuItem key={r.id} onClick={() => apply(r)} selected={r.id === active} sx={{ minWidth: 280 }}>
            <ListItemText primary={r.name}
              secondary={r.is_mine ? (r.is_shared ? 'Shared with everyone' : 'Only you') : `Shared by ${r.owner_name || 'a colleague'}`} />
            {r.is_mine && (
              <Tooltip title="Delete this saved report (your transactions are not affected)">
                <IconButton size="small" color="error" aria-label={`Delete saved report ${r.name}`}
                  onClick={(e) => { e.stopPropagation(); remove(r); }}>
                  <DeleteIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            )}
          </MenuItem>
        ))}
      </Menu>

      <Dialog open={saveOpen} onClose={() => !saving && setSaveOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ fontWeight: 800 }}>Save report filters</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
            Only the filters are saved. The report always shows live data when you open it.
          </Typography>
          <TextField autoFocus fullWidth size="small" label="Report name" value={name}
            onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') save(); }} />
          <FormControlLabel sx={{ mt: 1 }} control={<Checkbox checked={shared} onChange={(e) => setShared(e.target.checked)} />}
            label="Share with everyone in this company" />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setSaveOpen(false)} disabled={saving}>Cancel</Button>
          <Button variant="contained" onClick={save} disabled={saving} startIcon={saving ? <CircularProgress size={14} /> : null}>Save</Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
}
