import React, { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import {
  Alert, Box, Button, Card, Dialog, DialogContent, DialogTitle, IconButton, MenuItem, Stack, TextField, Typography,
} from '@mui/material';
import {
  Close as CloseIcon, DesignServices as DesignIcon, Visibility as PreviewIcon, Restore as RestoreIcon,
} from '@mui/icons-material';
import { useBillTemplates } from '../../../billing/useBillTemplates';
import BillPreview from '../../../billing/BillPreview';
import { sampleBillModel } from '../../../billing/sampleModels';
import { compatibleDocTypes, DOC_TYPE_LABELS } from '../../../billing/billFields';
import { fetchBillingMeta, restoreTemplateDefault, apiError } from '../../../billing/billingApi';
import { resolveCompany } from '../../../billing/documentAdapters';
import { readCompanyFromLocal, invalidateBillingContext } from '../../../billing/billingContext';
import { notify } from '../../../utils/notify';

const BillDesigner = lazy(() => import('./designer/BillDesigner'));

/** The four eye-test / prescription documents, each with its own assigned designer template. */
export const CLINICAL_PRINT_TYPES = [
  { key: 'EYE_TEST_REPORT', hint: 'Full visit report — patient, Rx, vision, findings, diagnosis.' },
  { key: 'CLINICAL_EXAM', hint: 'History, examination findings and clinical notes.' },
  { key: 'PRESCRIPTION', hint: 'Spectacle prescription (Rx) — OD / OS power, PD, advice.' },
  { key: 'EYE_TEST_RX', hint: 'Eye test report and prescription on one page.' },
];

const paperText = (t) => [t?.paper_size, t?.orientation === 'landscape' ? 'landscape' : 'portrait'].filter(Boolean).join(' ');

/**
 * Settings → Barcode Labels: Eye Test & Prescription print templates.
 * Same templates, assignments and designer as Settings → Bill & Invoice Designer (no second
 * print engine) — here every eye-test document can be assigned, previewed, edited (labels,
 * fields shown / hidden / reordered, branding, paper) and reset to its starter layout.
 * Barcode label templates are untouched.
 */
export default function ClinicalPrintSettingsCard() {
  const { templates, assignments, settings, saveAssignments, refetchAll } = useBillTemplates();
  const [canDesign, setCanDesign] = useState(false);
  const [editing, setEditing] = useState(null);
  const [previewing, setPreviewing] = useState(null); // { docType, tpl }

  useEffect(() => { fetchBillingMeta().then((m) => setCanDesign(!!m?.can_design)).catch(() => setCanDesign(false)); }, []);

  const company = useMemo(() => resolveCompany({ company: readCompanyFromLocal(), branding: settings }), [settings]);

  const live = useMemo(() => (templates || []).filter((t) => !t.is_deleted && t.config?.schema === 2), [templates]);
  const assignedId = (dt) => (assignments || []).find((a) => a.document_type === dt)?.template || '';
  const compatible = (dt) => live.filter((t) => compatibleDocTypes(t.config).includes(dt));

  const assign = (dt, id) => {
    saveAssignments.mutate([{ document_type: dt, template: id || null }], {
      onSuccess: () => { invalidateBillingContext(); notify(`${DOC_TYPE_LABELS[dt]} template saved.`); },
      onError: (e) => notify(apiError(e, 'Could not save the template choice.')),
    });
  };

  const restore = async (tpl) => {
    if (!tpl?.preset_key) { notify('This template has no starter layout to restore — pick a built-in template instead.'); return; }
    if (!window.confirm(`Reset “${tpl.name}” to its starter layout? The current design is kept in Version history.`)) return;
    try {
      await restoreTemplateDefault(tpl.id);
      invalidateBillingContext();
      refetchAll();
      notify('Starter layout restored.');
    } catch (e) { notify(apiError(e, 'Could not restore the starter layout.')); }
  };

  return (
    <Card sx={{ p: 3, mb: 3, borderRadius: 4, border: '1px solid', borderColor: 'divider' }} data-testid="clinical-print-settings">
      <Typography variant="h6" fontWeight={800}>Eye Test &amp; Prescription Print Templates</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        Each eye-test document prints with its own Bill &amp; Invoice Designer template. Edit a template to rename labels,
        show / hide / reorder examination fields, change branding, fonts, margins and paper (A4 / A5, portrait / landscape).
        The logo and company details come from Store &amp; Clinic Profile. Barcode label templates below are separate.
      </Typography>
      <Stack spacing={1.5}>
        {CLINICAL_PRINT_TYPES.map(({ key, hint }) => {
          const options = compatible(key);
          const id = assignedId(key);
          const tpl = live.find((t) => t.id === id) || null;
          return (
            <Box key={key} data-testid={`clinical-print-row-${key}`}
              sx={{ display: 'flex', flexWrap: 'wrap', gap: 1.5, alignItems: 'center', p: 1.5, border: '1px solid', borderColor: 'divider', borderRadius: 2 }}>
              <Box sx={{ minWidth: 220, flex: '1 1 220px' }}>
                <Typography fontWeight={700}>{DOC_TYPE_LABELS[key]}</Typography>
                <Typography variant="caption" color="text.secondary">{hint}</Typography>
              </Box>
              <TextField select size="small" label="Template" value={tpl ? id : ''} sx={{ minWidth: 260 }}
                onChange={(e) => assign(key, e.target.value)} disabled={!canDesign || saveAssignments.isPending}
                inputProps={{ 'data-testid': `clinical-print-template-${key}` }}>
                <MenuItem value=""><em>Built-in layout</em></MenuItem>
                {options.map((t) => <MenuItem key={t.id} value={t.id}>{t.name} · {paperText(t)}</MenuItem>)}
              </TextField>
              <Button size="small" startIcon={<PreviewIcon />} onClick={() => setPreviewing({ docType: key, tpl: tpl || options[0] })}
                disabled={!tpl && !options.length} sx={{ textTransform: 'none', fontWeight: 700 }}>Preview</Button>
              <Button size="small" startIcon={<DesignIcon />} onClick={() => setEditing(tpl)} disabled={!tpl || !canDesign}
                data-testid={`clinical-print-edit-${key}`} sx={{ textTransform: 'none', fontWeight: 700 }}>Edit</Button>
              <Button size="small" startIcon={<RestoreIcon />} onClick={() => restore(tpl)} disabled={!tpl || !canDesign || !tpl.preset_key}
                sx={{ textTransform: 'none', fontWeight: 700 }}>Restore default</Button>
            </Box>
          );
        })}
      </Stack>
      {!canDesign && <Alert severity="info" sx={{ mt: 2 }}>Only users allowed to design bills can change these templates.</Alert>}

      <Dialog open={!!previewing} onClose={() => setPreviewing(null)} maxWidth="md" fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center' }}>
          <Box sx={{ flexGrow: 1 }}>{previewing && `${DOC_TYPE_LABELS[previewing.docType]} — ${previewing.tpl?.name || ''}`}</Box>
          <IconButton onClick={() => setPreviewing(null)}><CloseIcon /></IconButton>
        </DialogTitle>
        <DialogContent dividers sx={{ bgcolor: '#e2e8f0', display: 'flex', justifyContent: 'center' }}>
          {previewing?.tpl && (
            <BillPreview template={previewing.tpl} documentType={previewing.docType}
              model={sampleBillModel(previewing.docType, { company, itemCount: 1 })} maxWidth={760} />
          )}
        </DialogContent>
      </Dialog>

      {editing && (
        <Suspense fallback={null}>
          <BillDesigner open={!!editing} template={editing} settings={settings} canDesign={canDesign}
            onClose={() => { setEditing(null); invalidateBillingContext(); refetchAll(); }}
            onSaved={() => { invalidateBillingContext(); refetchAll(); }} />
        </Suspense>
      )}
    </Card>
  );
}
