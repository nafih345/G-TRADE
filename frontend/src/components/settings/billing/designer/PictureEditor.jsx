// Logo / picture options: which picture, colours and gradients, shadow. Everything here is stored
// as settings; the uploaded picture itself is never changed, so "Reset to original" always works.
import React, { useRef, useState } from 'react';
import { Box, Button, Stack, Typography, Slider, IconButton, Alert, CircularProgress, Tooltip } from '@mui/material';
import { CloudUpload, Delete, Add, RestartAlt, PhotoLibrary } from '@mui/icons-material';
import { ColorField, NumField, SelectField, Toggle, Section, Row } from './controls';
import { DEFAULT_STOPS, LOOK_MODES, cleanLook, sourceData } from '../../../../billing/imageLook';
import { PICTURE_ACCEPT, checkPicture, uploadAsset } from '../../../../billing/billAssets';
import { pictureSize } from '../../../../billing/assetStore';
import { effectiveDpi, PRINT_DPI_GOOD } from '../../../../billing/elementGeometry';
import { apiError } from '../../../../billing/billingApi';
import { notify } from '../../../../utils/notify';

/** Slider that shows its change while dragging; one undo step per drag (coalesced by key). */
export function RangeField({ label, value, min, max, step, onChange, disabled, format = (v) => `${Math.round(v * 100)}%`, testId }) {
  return (
    <Box>
      <Stack direction="row" justifyContent="space-between">
        <Typography variant="caption">{label}</Typography>
        <Typography variant="caption" color="text.secondary">{format(value)}</Typography>
      </Stack>
      <Slider size="small" value={value} min={min} max={max} step={step} disabled={disabled} onChange={(e, v) => onChange(v)}
        sx={{ py: 0.75 }} slotProps={{ input: { 'data-testid': testId, 'aria-label': label } }} />
    </Box>
  );
}

/** Upload button that stores the file at its original resolution. onPicked(ref, asset). */
export function UploadPicture({ kind = 'image', label = 'Upload picture', onPicked, disabled, testId }) {
  const [busy, setBusy] = useState(false);
  const handle = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const problem = checkPicture(file);
    if (problem) { notify(problem, 'warning'); return; }
    setBusy(true);
    try {
      const asset = await uploadAsset(file, kind);
      onPicked(asset.ref, asset);
    } catch (err) {
      notify(apiError(err, 'The picture could not be uploaded.'), 'error');
    } finally { setBusy(false); }
  };
  return (
    <Button component="label" size="small" variant="outlined" startIcon={busy ? <CircularProgress size={14} /> : <CloudUpload />} disabled={disabled || busy}>
      {label}
      <input hidden type="file" accept={PICTURE_ACCEPT} onChange={handle} data-testid={testId} />
    </Button>
  );
}

export function PictureSource({ el, companyLogo, set, disabled, onOpenUploads, onFitBox }) {
  const isLogo = el.type === 'logo';
  const shown = el.src || (isLogo ? companyLogo : '');
  const size = pictureSize(shown);
  const dpi = size ? effectiveDpi(size.width, size.height, el.w, el.h, el.fit) : null;
  return (
    <Section title={isLogo ? 'Logo' : 'Picture'}>
      <Row>
        {sourceData(shown) && (
          <Box component="img" src={sourceData(shown)} alt="" sx={{ width: 56, height: 44, objectFit: 'contain', border: '1px solid #e2e8f0', borderRadius: 1, background: 'repeating-conic-gradient(#e2e8f0 0 25%, #fff 0 50%) 0 0/10px 10px' }} />
        )}
        <Stack spacing={0.5} alignItems="flex-start">
          <UploadPicture kind={isLogo ? 'logo' : 'image'} label={shown ? 'Replace' : 'Upload'} disabled={disabled} testId="picture-upload" onPicked={(ref) => set({ src: ref })} />
          <Button size="small" startIcon={<PhotoLibrary />} disabled={disabled} onClick={onOpenUploads}>Choose from uploads</Button>
        </Stack>
      </Row>
      {isLogo && (el.src
        ? <Button size="small" startIcon={<RestartAlt />} disabled={disabled} onClick={() => set({ src: undefined })}>Use the store logo again</Button>
        : <Typography variant="caption" color="text.secondary">This is the store logo. Uploading here changes this template only.</Typography>)}
      {!isLogo && el.src && <Button size="small" color="error" startIcon={<Delete />} disabled={disabled} onClick={() => set({ src: '' })}>Remove picture</Button>}
      <SelectField label="How it fills the box" value={el.fit || 'contain'} disabled={disabled} onChange={(v) => set({ fit: v })} testId="picture-fit"
        options={[{ value: 'contain', label: 'Whole picture, own proportions' }, { value: 'cover', label: 'Fill the box, crop the edges' }, { value: 'fill', label: 'Stretch to the box' }]} />
      {size && <Button size="small" disabled={disabled || el.locked} onClick={() => onFitBox(size)}>Fit the box to the picture</Button>}
      {size && (
        <Alert severity={dpi < PRINT_DPI_GOOD ? 'warning' : 'success'} sx={{ py: 0, fontSize: 12 }} data-testid="picture-dpi">
          {size.width} × {size.height} px, prints at {dpi} dots per inch.
          {dpi < PRINT_DPI_GOOD ? ` It may look soft on paper. ${PRINT_DPI_GOOD} or more prints sharply: upload a larger original or make it smaller.` : ''}
        </Alert>
      )}
    </Section>
  );
}

export function LookEditor({ look, onChange, disabled }) {
  const l = look || {};
  const mode = l.mode || 'original';
  const stops = l.stops?.length >= 2 ? l.stops : DEFAULT_STOPS;
  const bar = useRef(null);
  const patch = (p, key) => onChange(cleanLook({ ...l, ...p }) || undefined, key);
  const gradient = mode === 'linear' || mode === 'radial';
  const css = `linear-gradient(90deg, ${[...stops].sort((a, b) => a.at - b.at).map((s) => `${s.color} ${s.at}%`).join(', ')})`;
  const setStop = (i, p) => patch({ stops: stops.map((s, k) => (k === i ? { ...s, ...p } : s)) }, `stop${i}`);
  return (
    <Section title="Colours" action={(
      <Button size="small" startIcon={<RestartAlt />} disabled={disabled || !cleanLook(look)} onClick={() => onChange(undefined)} data-testid="look-reset">Reset to original</Button>
    )}>
      <SelectField label="Colour" value={mode} disabled={disabled} testId="look-mode" options={LOOK_MODES}
        onChange={(v) => patch(v === 'original' ? { mode: v } : { mode: v, ...(v === 'solid' || v === 'tint' ? { color: l.color || '#1d4ed8' } : { stops, angle: l.angle ?? 90 }) })} />
      {(mode === 'solid' || mode === 'tint') && <ColorField label="Picture colour" allowEmpty={false} value={l.color || '#1d4ed8'} disabled={disabled} onChange={(v) => patch({ color: v }, 'color')} />}
      {gradient && (
        <>
          <Box ref={bar} sx={{ height: 18, borderRadius: 1, border: '1px solid #cbd5e1', background: css }} data-testid="gradient-bar" />
          {stops.map((s, i) => (
            // eslint-disable-next-line react/no-array-index-key
            <Row key={i}>
              <ColorField label={`Colour ${i + 1}`} allowEmpty={false} value={s.color} disabled={disabled} onChange={(v) => setStop(i, { color: v })} />
              <NumField label="At" unit="%" step={1} min={0} max={100} value={s.at} disabled={disabled} onChange={(v) => setStop(i, { at: v })} width={92} />
              <Tooltip title="Remove this colour"><span><IconButton size="small" disabled={disabled || stops.length <= 2} onClick={() => patch({ stops: stops.filter((_, k) => k !== i) })}><Delete fontSize="small" /></IconButton></span></Tooltip>
            </Row>
          ))}
          <Row>
            <Button size="small" startIcon={<Add />} disabled={disabled || stops.length >= 8} onClick={() => patch({ stops: [...stops, { at: 50, color: '#f59e0b' }] })}>Add colour</Button>
            {mode === 'linear' && <NumField label="Direction" unit="°" step={5} min={0} max={360} value={l.angle ?? 90} disabled={disabled} onChange={(v) => patch({ angle: v }, 'angle')} width={120} testId="gradient-angle" />}
          </Row>
          <Typography variant="caption" color="text.secondary">The gradient fills the visible logo only. Transparent parts stay transparent.</Typography>
        </>
      )}
      {mode !== 'original' && <RangeField label="Strength" value={l.strength ?? 1} min={0} max={1} step={0.01} disabled={disabled} onChange={(v) => patch({ strength: v }, 'strength')} />}
      <RangeField label="Brightness" value={l.brightness ?? 1} min={0} max={2} step={0.01} disabled={disabled} onChange={(v) => patch({ brightness: v }, 'brightness')} />
      <RangeField label="Contrast" value={l.contrast ?? 1} min={0} max={2} step={0.01} disabled={disabled} onChange={(v) => patch({ contrast: v }, 'contrast')} />
      <RangeField label="Saturation" value={l.saturation ?? 1} min={0} max={2} step={0.01} disabled={disabled} onChange={(v) => patch({ saturation: v }, 'saturation')} />
      <RangeField label="Grayscale" value={l.grayscale ?? 0} min={0} max={1} step={0.01} disabled={disabled} onChange={(v) => patch({ grayscale: v }, 'grayscale')} testId="look-grayscale" />
      <Toggle label="Remove plain background" checked={!!l.removeBg} disabled={disabled} onChange={(v) => patch({ removeBg: v || undefined, tolerance: l.tolerance ?? 12 })}
        hint="Makes the single colour around the logo transparent. The same colour inside the logo stays." />
      {l.removeBg && <RangeField label="How much counts as background" value={l.tolerance ?? 12} min={0} max={60} step={1} format={(v) => `${v}`} disabled={disabled} onChange={(v) => patch({ tolerance: v }, 'tolerance')} />}
    </Section>
  );
}

export function EffectsEditor({ style = {}, onStyle, opacity, onOpacity, disabled }) {
  const sh = style.shadow;
  const setSh = (p) => onStyle({ shadow: { x: 0.6, y: 0.8, blur: 1.2, color: '#000000', opacity: 0.35, ...(sh || {}), ...p } });
  return (
    <Section title="Effects">
      <RangeField label="Opacity" value={opacity} min={0.05} max={1} step={0.01} disabled={disabled} onChange={onOpacity} testId="prop-opacity" />
      <Toggle label="Shadow" checked={!!sh} disabled={disabled} onChange={(v) => (v ? setSh({}) : onStyle({ shadow: undefined }))} />
      {sh && (
        <>
          <Row>
            <NumField label="Right" step={0.1} min={-20} max={20} value={sh.x} disabled={disabled} onChange={(v) => setSh({ x: v })} />
            <NumField label="Down" step={0.1} min={-20} max={20} value={sh.y} disabled={disabled} onChange={(v) => setSh({ y: v })} />
            <NumField label="Blur" step={0.1} min={0} max={20} value={sh.blur} disabled={disabled} onChange={(v) => setSh({ blur: v })} />
          </Row>
          <ColorField label="Shadow colour" allowEmpty={false} value={sh.color} disabled={disabled} onChange={(v) => setSh({ color: v })} />
          <RangeField label="Shadow strength" value={sh.opacity ?? 0.35} min={0} max={1} step={0.01} disabled={disabled} onChange={(v) => setSh({ opacity: v })} />
        </>
      )}
    </Section>
  );
}
