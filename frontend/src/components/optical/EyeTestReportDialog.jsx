import React, { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import {
  Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, LinearProgress,
  MenuItem, TextField, ToggleButton, ToggleButtonGroup, Typography, Alert, Tooltip,
} from '@mui/material';
import {
  Close as CloseIcon, Print as PrintIcon, Assessment as ReportIcon, DesignServices as DesignIcon,
} from '@mui/icons-material';
import { reportFromExam, splitTimestamp } from '../../utils/eyeTestReport';
import BillPreview from '../../billing/BillPreview';
import { loadBillingContext, resolveTemplate, invalidateBillingContext } from '../../billing/billingContext';
import { buildBillHtml, openPendingPrintWindow, openPrintWindow, printHtmlInFrame } from '../../billing/printBill';
import { compatibleDocTypes, DOC_TYPE_LABELS } from '../../billing/billFields';
import { fetchBillingMeta } from '../../billing/billingApi';
import { EYE_TEST_PRINTS, examPrintDoc } from '../../utils/printEyeTest';
import { notify } from '../../utils/notify';

const BillDesigner = lazy(() => import('../settings/billing/designer/BillDesigner'));

const isUuid = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
const backendIdOf = (exam) => (exam ? (exam.backendId || (isUuid(exam.id) ? exam.id : null)) : null);
const visitLabel = (exam) => {
  const r = reportFromExam(exam);
  return [r.visit.testNo && `Test No ${r.visit.testNo}`, r.visit.date || splitTimestamp(exam.examination_date).date,
    r.visit.optometrist].filter(Boolean).join(' · ') || 'Visit';
};
const paperText = (t) => [t?.paper_size, t?.orientation === 'landscape' ? 'landscape' : ''].filter(Boolean).join(' ');

/**
 * Eye Test prints for one saved visit — Eye Test Report, Clinical Examination Report,
 * Prescription (Rx) and the combined Eye Test + Rx — previewed with the template the Bill &
 * Invoice Designer assigns to each (or any other compatible template: A4 / A5, portrait or
 * landscape), printed exactly as previewed. Every print reads that visit's own saved values,
 * never the patient's latest examination. `visits` (optional) switches between the patient's visits.
 */
export default function EyeTestReportDialog({ open, exam, visits = [], onClose, initialType = 'EYE_TEST_REPORT' }) {
  const [current, setCurrent] = useState(exam);
  const [server, setServer] = useState(null); // { exam, billing } from /report/
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [docType, setDocType] = useState(initialType);
  const [ctx, setCtx] = useState(null);
  const [templateId, setTemplateId] = useState('');
  const [canDesign, setCanDesign] = useState(false);
  const [designing, setDesigning] = useState(null);
  const [printing, setPrinting] = useState(false);

  useEffect(() => { if (open) { setCurrent(exam); setDocType(initialType); } }, [open, exam, initialType]);

  const reloadContext = useCallback((force = false) => {
    if (force) invalidateBillingContext();
    return loadBillingContext({ force }).then(setCtx).catch(() => setCtx({}));
  }, []);
  useEffect(() => {
    if (!open) return;
    reloadContext(false);
    fetchBillingMeta().then((m) => setCanDesign(!!m?.can_design)).catch(() => setCanDesign(false));
  }, [open, reloadContext]);

  const backendId = backendIdOf(current);
  useEffect(() => {
    if (!open || !current) return undefined;
    setServer(null);
    setError('');
    if (!backendId) return undefined;
    let cancelled = false;
    setLoading(true);
    axios.get(`/api/sales/eye-examinations/${backendId}/report/`)
      .then((res) => { if (!cancelled) setServer(res.data); })
      .catch(() => { if (!cancelled) setError('Could not load this visit from the server — printing the copy saved on this device.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, current, backendId]);

  // The visit as saved (server copy when reachable, else the directory snapshot).
  const doc = useMemo(() => {
    if (!current) return null;
    return server?.exam ? examPrintDoc(server.exam, server.billing) : examPrintDoc(current);
  }, [current, server]);

  // Templates that can print this document type; the assigned one first.
  const assigned = useMemo(() => (ctx ? resolveTemplate(docType, ctx) : null), [ctx, docType]);
  const options = useMemo(() => {
    const list = (ctx?.templates || []).filter((t) => t.is_active !== false
      && (t.compatible_types || compatibleDocTypes(t.config)).includes(docType));
    if (assigned && !list.some((t) => t.id === assigned.id)) list.unshift(assigned);
    return list;
  }, [ctx, docType, assigned]);
  useEffect(() => { setTemplateId(assigned?.id || ''); }, [assigned]);
  const template = options.find((t) => t.id === templateId) || assigned;

  const handlePrint = () => {
    if (!doc || !template) return;
    // Open inside the click (pop-up blockers), fill once rendered.
    const win = openPendingPrintWindow({ narrow: /mm$/.test(template.paper_size || '') });
    setPrinting(true);
    buildBillHtml({ doc, documentType: docType, templateOverride: template, autoPrint: true, contextTimeoutMs: 4000 })
      .then(({ html }) => {
        if (!openPrintWindow(html, template, win) && !printHtmlInFrame(html, template)) notify('Allow pop-ups to print.', 'warning');
      })
      .catch((e) => {
        console.error('Eye test print failed', e);
        if (win) { try { win.close(); } catch { /* closed */ } }
        notify('Could not prepare the print. Please try again.', 'error');
      })
      .finally(() => setPrinting(false));
  };

  const visitOptions = visits.filter(Boolean);
  const keyOf = (v) => v?.backendId || v?.id;
  const currentIndex = visitOptions.findIndex((v) => v === current || (keyOf(v) && keyOf(v) === keyOf(current)));

  return (
    <>
      <Dialog open={open} onClose={onClose} maxWidth="lg" fullWidth PaperProps={{ sx: { height: '94vh' } }}>
        <DialogTitle component="div" sx={{ display: 'flex', alignItems: 'center', gap: 1.5, pr: 6, flexWrap: 'wrap' }}>
          <ReportIcon color="primary" />
          <Typography variant="h6" fontWeight={800} sx={{ flexGrow: 1 }}>Eye Test Prints</Typography>
          {visitOptions.length > 1 && (
            <TextField select size="small" label="Visit" value={currentIndex >= 0 ? currentIndex : ''}
              onChange={(e) => setCurrent(visitOptions[Number(e.target.value)])} sx={{ minWidth: 260 }}>
              {visitOptions.map((v, i) => <MenuItem key={v.backendId || v.id || i} value={i}>{visitLabel(v)}</MenuItem>)}
            </TextField>
          )}
          <IconButton onClick={onClose} sx={{ position: 'absolute', right: 8, top: 8 }} aria-label="Close"><CloseIcon /></IconButton>
        </DialogTitle>
        <Box sx={{ px: 3, pb: 1.5, display: 'flex', gap: 1.5, flexWrap: 'wrap', alignItems: 'center' }}>
          <ToggleButtonGroup size="small" exclusive value={docType} onChange={(e, v) => v && setDocType(v)} data-testid="eye-print-type">
            {EYE_TEST_PRINTS.map((p) => (
              <ToggleButton key={p.key} value={p.key} data-print-type={p.key} sx={{ textTransform: 'none', fontWeight: 700, px: 1.5 }}>{p.label}</ToggleButton>
            ))}
          </ToggleButtonGroup>
          <TextField select size="small" label="Template / paper" value={template?.id || ''} onChange={(e) => setTemplateId(e.target.value)}
            sx={{ minWidth: 280 }} inputProps={{ 'data-testid': 'eye-print-template' }} disabled={!options.length}>
            {options.map((t) => (
              <MenuItem key={t.id} value={t.id}>{t.name} · {paperText(t)}{t.id === assigned?.id ? ' (assigned)' : ''}</MenuItem>
            ))}
          </TextField>
          {canDesign && template && !template.is_preset && (
            <Tooltip title={`Open “${template.name}” in the Bill & Invoice Designer`}>
              <Button size="small" variant="outlined" startIcon={<DesignIcon />} onClick={() => setDesigning(template)} data-testid="eye-print-edit-template"
                sx={{ textTransform: 'none', fontWeight: 700 }}>
                Edit template
              </Button>
            </Tooltip>
          )}
        </Box>
        {loading && <LinearProgress />}
        <DialogContent dividers sx={{ p: 0, display: 'flex', flexDirection: 'column', bgcolor: '#e2e8f0' }}>
          {error && <Alert severity="warning" sx={{ borderRadius: 0 }}>{error}</Alert>}
          {template?.is_preset && (
            <Alert severity="info" sx={{ borderRadius: 0 }}>
              Using the built-in {DOC_TYPE_LABELS[docType]} layout (no saved template could be loaded). Templates are edited in
              Settings → Bill &amp; Invoice Designer.
            </Alert>
          )}
          <Box sx={{ flexGrow: 1, display: 'flex', justifyContent: 'center', p: 2, overflow: 'auto' }} data-testid="eye-print-preview">
            {doc && template && (
              <BillPreview key={`${template.id}:${template.version || ''}:${docType}`} template={template} doc={doc} documentType={docType} maxWidth={820} minHeight={500} />
            )}
          </Box>
        </DialogContent>
        <DialogActions sx={{ px: 3, py: 1.5 }}>
          <Typography variant="caption" color="text.secondary" sx={{ flexGrow: 1 }}>
            {DOC_TYPE_LABELS[docType]} · prints this visit’s saved values{template ? ` · ${paperText(template)}` : ''}
          </Typography>
          <Button onClick={onClose} sx={{ textTransform: 'none', fontWeight: 700 }}>Close</Button>
          <Button variant="contained" startIcon={<PrintIcon />} onClick={handlePrint} disabled={!doc || !template || loading || printing}
            data-testid="eye-print-go" sx={{ textTransform: 'none', fontWeight: 800 }}>
            Print
          </Button>
        </DialogActions>
      </Dialog>
      {designing && (
        <Suspense fallback={null}>
          <BillDesigner
            open={!!designing} template={designing} settings={ctx?.settings || {}} canDesign={canDesign}
            onClose={() => { setDesigning(null); reloadContext(true); }}
            onSaved={() => reloadContext(true)}
          />
        </Suspense>
      )}
    </>
  );
}
