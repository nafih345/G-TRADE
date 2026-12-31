// Left panel → Uploads: the client's own logos and pictures. Click to add to the page, or to use in
// the selected logo / picture. Files stay at their original resolution on the ERP server.
import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Box, Button, CircularProgress, IconButton, Stack, Tooltip, Typography } from '@mui/material';
import { Delete, UploadFile, Refresh } from '@mui/icons-material';
import { deleteAsset, fetchAssets, loadAsset } from '../../../../billing/billAssets';
import { apiError } from '../../../../billing/billingApi';
import { notify } from '../../../../utils/notify';
import { UploadPicture } from './PictureEditor';
import { DRAG_TYPE } from './dragType';

function Thumb({ asset }) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    let alive = true;
    loadAsset(asset.ref).then((a) => { if (alive) setSrc(a.dataUrl); }).catch(() => {});
    return () => { alive = false; };
  }, [asset.ref]);
  return src
    ? <Box component="img" src={src} alt="" draggable={false} sx={{ width: '100%', height: 64, objectFit: 'contain' }} />
    : <Box sx={{ height: 64, display: 'grid', placeItems: 'center' }}><CircularProgress size={16} /></Box>;
}

export default function UploadsPanel({ readOnly, onAdd, onUse, selectedPicture, onImport, kinds = 'logo,image' }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    setError('');
    fetchAssets(kinds).then(setRows).catch((e) => { setRows([]); setError(apiError(e, 'The uploads could not be loaded.')); });
  }, [kinds]);
  useEffect(load, [load]);

  const payload = (a) => {
    const w = a.kind === 'logo' ? 40 : 50;
    return { kind: 'library', type: 'image', preset: { src: a.ref, name: a.name.replace(/\.[^.]+$/, '').slice(0, 40) }, w, h: Math.max(4, Math.round((w * (a.height || 1)) / (a.width || 1) * 10) / 10) };
  };
  const remove = async (a) => {
    if (!window.confirm(`Delete “${a.name}” from the uploads? This cannot be undone.`)) return;
    try { await deleteAsset(a.id); setRows((r) => r.filter((x) => x.id !== a.id)); } catch (e) { notify(apiError(e, 'It could not be deleted.'), 'warning'); }
  };
  return (
    <Stack spacing={1}>
      <Row2>
        <UploadPicture label="Upload picture" disabled={readOnly} testId="uploads-file" onPicked={(ref, a) => { setRows((r) => [a, ...(r || []).filter((x) => x.id !== a.id)]); }} />
        <Tooltip title="Reload"><IconButton size="small" onClick={load}><Refresh fontSize="small" /></IconButton></Tooltip>
      </Row2>
      <Button size="small" variant="outlined" startIcon={<UploadFile />} disabled={readOnly} onClick={onImport} data-testid="rail-import">Import existing invoice</Button>
      <Typography variant="caption" color="text.secondary">
        {selectedPicture ? 'Click a picture to use it in the selected element.' : 'Click a picture to add it, or drag it onto the page.'} PNG, JPG, WebP or GIF, up to 8 MB.
      </Typography>
      {error && <Alert severity="warning" sx={{ py: 0 }}>{error}</Alert>}
      {rows === null ? <CircularProgress size={20} /> : (
        <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1 }}>
          {rows.map((a) => (
            <Box
              key={a.id} data-testid={`asset-${a.id}`} draggable={!readOnly} title={`${a.name} · ${a.width} × ${a.height} px`}
              onDragStart={(e) => { e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(payload(a))); e.dataTransfer.effectAllowed = 'copy'; }}
              onClick={() => { if (!readOnly) (selectedPicture ? onUse(a.ref) : onAdd(payload(a))); }}
              sx={{ position: 'relative', border: '1px solid', borderColor: 'divider', borderRadius: 1, p: 0.5, cursor: readOnly ? 'default' : 'grab', bgcolor: '#fff', '&:hover': { borderColor: 'primary.main' } }}
            >
              <Thumb asset={a} />
              <Typography variant="caption" noWrap sx={{ display: 'block', fontSize: 10.5 }}>{a.name}</Typography>
              {!readOnly && (
                <IconButton size="small" aria-label={`Delete ${a.name}`} onClick={(e) => { e.stopPropagation(); remove(a); }} sx={{ position: 'absolute', right: 0, top: 0, p: 0.25, bgcolor: 'rgba(255,255,255,0.85)' }}>
                  <Delete sx={{ fontSize: 15 }} />
                </IconButton>
              )}
            </Box>
          ))}
        </Box>
      )}
      {rows?.length === 0 && !error && <Typography variant="body2" color="text.secondary">No uploads yet.</Typography>}
    </Stack>
  );
}

const Row2 = ({ children }) => <Stack direction="row" spacing={1} alignItems="center">{children}</Stack>;
