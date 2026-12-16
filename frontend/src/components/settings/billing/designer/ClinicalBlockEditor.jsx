// Right panel when the clinical (examination / prescription) block is selected: which sections
// print, their order and headings, the Rx grid's columns, the clinical-detail rows and styling.
// Values always come from the saved eye-test visit — nothing here is printed as data.
import React from 'react';
import {
  Box, Stack, TextField, Typography, IconButton, Checkbox, Alert, Divider, Button,
} from '@mui/material';
import { KeyboardArrowUp, KeyboardArrowDown } from '@mui/icons-material';
import { NumField, ColorField, SelectField, Toggle, Section, Row } from './controls';
import {
  CLINICAL_SECTIONS, RX_COLUMNS, CLINICAL_ITEMS, defaultClinicalConfig, normalizeClinical,
} from '../../../../billing/clinicalBlock';

const DEFAULT_LABEL = {
  sections: Object.fromEntries(CLINICAL_SECTIONS.map((x) => [x.key, x.label])),
  rxColumns: Object.fromEntries(RX_COLUMNS.map((x) => [x.key, x.label])),
  clinicalItems: Object.fromEntries(CLINICAL_ITEMS.map((x) => [x.key, x.label])),
};

function KeyedList({ name, list, onChange, readOnly, testId }) {
  const move = (i, dir) => {
    const j = i + dir;
    if (j < 0 || j >= list.length) return;
    const next = [...list];
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  };
  const set = (i, patch, key) => onChange(list.map((r, k) => (k === i ? { ...r, ...patch } : r)), key);
  return (
    <Stack spacing={0.5} data-testid={testId}>
      {list.map((r, i) => {
        const vis = r.visible !== false;
        return (
          <Stack key={r.key} direction="row" spacing={0.5} alignItems="center" data-testid={`${testId}-${r.key}`}
            sx={{ p: 0.4, border: '1px solid', borderColor: vis ? 'divider' : 'transparent', borderRadius: 1, bgcolor: vis ? 'background.paper' : 'action.hover' }}>
            <Checkbox size="small" checked={vis} disabled={readOnly} onChange={(e) => set(i, { visible: e.target.checked })} sx={{ p: 0.25 }}
              inputProps={{ 'aria-label': `Show ${DEFAULT_LABEL[name][r.key]}` }} />
            <TextField size="small" value={r.label ?? ''} placeholder={DEFAULT_LABEL[name][r.key]} disabled={readOnly}
              onChange={(e) => set(i, { label: e.target.value }, `${name}:${r.key}:label`)} sx={{ flex: 1 }}
              inputProps={{ 'data-label-key': r.key }} />
            <IconButton size="small" disabled={readOnly || i === 0} onClick={() => move(i, -1)} aria-label="Move up"><KeyboardArrowUp fontSize="small" /></IconButton>
            <IconButton size="small" disabled={readOnly || i === list.length - 1} onClick={() => move(i, 1)} aria-label="Move down"><KeyboardArrowDown fontSize="small" /></IconButton>
          </Stack>
        );
      })}
    </Stack>
  );
}

export default function ClinicalBlockEditor({ clinical: raw, onClinical, readOnly, docType }) {
  const d = readOnly;
  if (!raw) {
    return (
      <Box>
        <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 1 }}>Clinical sections</Typography>
        <Alert severity="info" sx={{ mb: 1 }}>
          This layout has no examination section. Add one to print Eye Test Reports, Clinical Examination
          Reports, Prescriptions and the combined Eye Test + Rx with it. (The items table is switched off: a
          clinical layout prints no line items.)
        </Alert>
        <Button variant="contained" size="small" disabled={d} data-testid="add-clinical-block"
          onClick={() => onClinical(() => defaultClinicalConfig(docType || 'EYE_TEST_REPORT'), null, { hideItems: true })}>
          Add clinical sections
        </Button>
      </Box>
    );
  }
  const c = normalizeClinical(raw);
  const st = c.style;
  const patch = (p, key) => onClinical((prev) => ({ ...normalizeClinical(prev), ...p }), key);
  const style = (p, key) => onClinical((prev) => { const n = normalizeClinical(prev); return { ...n, style: { ...n.style, ...p } }; }, key);

  return (
    <Box data-testid="clinical-editor">
      <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 1 }}>Clinical sections</Typography>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1 }}>
        Filled from the saved examination when printed. A section with nothing recorded is left out; the
        prescription grid always prints (blank cells when there is no Rx).
      </Typography>
      <Toggle label="Print the clinical sections" checked={c.visible} disabled={d} onChange={(v) => patch({ visible: v })} />

      <Section title="Sections (tick to print · rename · reorder)">
        <KeyedList name="sections" list={c.sections} readOnly={d} testId="clin-sections" onChange={(list, key) => patch({ sections: list }, key)} />
      </Section>

      <Section title="Prescription (Rx) columns">
        <KeyedList name="rxColumns" list={c.rxColumns} readOnly={d} testId="clin-rxcols" onChange={(list, key) => patch({ rxColumns: list }, key)} />
        <Toggle label="PD / lens line under the grid" checked={st.showPdRow !== false} disabled={d} onChange={(v) => style({ showPdRow: v })} />
        <SelectField label="Eye labels" value={st.eyeLabels || 'both'} disabled={d} onChange={(v) => style({ eyeLabels: v })}
          options={[{ value: 'both', label: 'Right Eye (OD) / Left Eye (OS)' }, { value: 'odos', label: 'OD / OS' }, { value: 'relr', label: 'RE / LE' }]} />
      </Section>

      <Section title="Diagnosis, advice & review rows">
        <KeyedList name="clinicalItems" list={c.clinicalItems} readOnly={d} testId="clin-items" onChange={(list, key) => patch({ clinicalItems: list }, key)} />
      </Section>

      <Section title="Text & table style">
        <Row>
          <NumField label="Text size" unit="pt" step={0.5} min={5} max={16} value={st.fontSize} onChange={(v) => style({ fontSize: v }, 'fs')} disabled={d} />
          <NumField label="Rx value size" unit="pt" step={0.5} min={5} max={20} value={st.valueSize} onChange={(v) => style({ valueSize: v }, 'vs')} disabled={d} />
        </Row>
        <Row>
          <NumField label="Heading size" unit="pt" step={0.5} min={5} max={16} value={st.titleSize} onChange={(v) => style({ titleSize: v }, 'ts')} disabled={d} />
          <Toggle label="Bold values" checked={st.boldValues !== false} disabled={d} onChange={(v) => style({ boldValues: v })} />
        </Row>
        <ColorField label="Heading colour (blank = theme)" value={st.titleColor} onChange={(v) => style({ titleColor: v || '' })} disabled={d} />
        <Row>
          <Box sx={{ flex: 1 }}><ColorField label="Grid header" value={st.headerBg} onChange={(v) => style({ headerBg: v || '' })} disabled={d} /></Box>
          <Box sx={{ flex: 1 }}><ColorField label="Header text" value={st.headerColor} onChange={(v) => style({ headerColor: v || '' })} disabled={d} /></Box>
        </Row>
        <Row>
          <SelectField label="Borders" value={st.borders || 'grid'} disabled={d} onChange={(v) => style({ borders: v })}
            options={[{ value: 'grid', label: 'Full grid' }, { value: 'rows', label: 'Row lines' }, { value: 'none', label: 'None' }]} />
          <Box sx={{ flex: 1 }}><ColorField label="Border colour" allowEmpty={false} value={st.borderColor} onChange={(v) => style({ borderColor: v })} disabled={d} /></Box>
        </Row>
        <Row>
          <NumField label="Row padding" step={0.1} min={0} max={6} value={st.rowPadding} onChange={(v) => style({ rowPadding: v }, 'rp')} disabled={d} />
          <NumField label="Gap between sections" step={0.5} min={0} max={20} value={st.gap} onChange={(v) => style({ gap: v }, 'gap')} disabled={d} />
        </Row>
      </Section>

      <Section title="Spacing">
        <Row>
          <NumField label="Space above" step={0.5} min={0} max={100} value={c.marginTop} onChange={(v) => patch({ marginTop: v }, 'mt')} disabled={d} />
          <NumField label="Space below" step={0.5} min={0} max={100} value={c.marginBottom} onChange={(v) => patch({ marginBottom: v }, 'mb')} disabled={d} />
        </Row>
      </Section>
      <Divider />
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>
        Long examinations continue on the next page (with the header repeated when “Header on every page” is on).
        Patient, doctor and date fields are ordinary elements — add, move or relabel them on the canvas
        (Add element → Patient / Examination fields).
      </Typography>
    </Box>
  );
}
