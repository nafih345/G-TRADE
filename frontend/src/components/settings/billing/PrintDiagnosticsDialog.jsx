// Print Diagnostics (Settings → Bill & Invoice Designer → Print diagnostics).
// Finds out whether a print problem comes from a template, the browser / desktop app, fonts, the
// paper configuration, the printer driver or the printer itself. Sample data only; nothing leaves
// this computer (the report can be copied by hand for support).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, LinearProgress, MenuItem,
  Stack, Tab, Table, TableBody, TableCell, TableHead, TableRow, Tabs, TextField, Typography,
} from '@mui/material';
import { loadBillingContext, resolveTemplate } from '../../../billing/billingContext';
import { renderTemplateHtml } from '../../../billing/printBill';
import { sampleBillModel } from '../../../billing/sampleModels';
import { ALL_DOC_TYPES, DOC_TYPE_LABELS } from '../../../billing/billFields';
import { FONT_FAMILIES } from '../../../billing/billLayout';
import {
  PAPERS, SYMPTOMS, buildTestPageHtml, classifyReport, environmentInfo, fontInstalled, reportText, templateIssues,
} from '../../../utils/printDiagnostics';
import { desktopBridge } from '../../../utils/edition';

const LEVEL_COLOR = { error: 'error', warning: 'warning', info: 'info' };

/** Render `html` in a hidden frame and wait for its print-ready report (never prints). */
function readyReport(html, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;left:-30000px;top:0;width:1200px;height:1600px;border:0;visibility:hidden';
    document.body.appendChild(frame);
    const started = Date.now();
    const done = (r) => { frame.remove(); resolve(r); };
    try {
      const d = frame.contentDocument; d.open(); d.write(html); d.close();
    } catch { done(null); return; }
    const poll = () => {
      const r = frame.contentWindow && frame.contentWindow.__gtradePrintReport;
      if (r && r.ready) { done(JSON.parse(JSON.stringify(r))); return; }
      if (Date.now() - started > timeoutMs) { done(r ? JSON.parse(JSON.stringify(r)) : null); return; }
      setTimeout(poll, 120);
    };
    poll();
  });
}

export default function PrintDiagnosticsDialog({ open, onClose }) {
  const [tab, setTab] = useState(0);
  const [env, setEnv] = useState(null);
  const [printers, setPrinters] = useState(null);
  const [docs, setDocs] = useState([]);
  const [templates, setTemplates] = useState([]);
  const [running, setRunning] = useState(false);
  const [paper, setPaper] = useState('A4');
  const testFrame = useRef(null);

  const runChecks = useCallback(async () => {
    setRunning(true);
    const e = environmentInfo();
    e.fonts = FONT_FAMILIES.map((f) => ({ label: f.label, installed: fontInstalled(f.value.split(',')[0].replace(/['"]/g, '').trim()) }));
    setEnv(e);
    const bridge = desktopBridge();
    if (bridge?.listPrinters) bridge.listPrinters().then(setPrinters).catch(() => setPrinters([]));
    const ctx = await loadBillingContext({ force: true });
    const seen = new Map();
    const out = [];
    for (const documentType of ALL_DOC_TYPES) {
      const template = resolveTemplate(documentType, ctx);
      if (template?.id && !seen.has(template.id)) seen.set(template.id, { name: template.name, issues: templateIssues(template) });
      try {
        const model = sampleBillModel(documentType, { itemCount: 25, longNames: true, company: ctx.company || {} });
        const rendered = await renderTemplateHtml(template, model, { branding: ctx.settings || {} });
        const report = await readyReport(rendered.html);
        const findings = [
          ...templateIssues(template),
          ...(rendered.layout?.warnings || []).filter((w) => w.level !== 'info').map((w) => ({ level: w.level === 'error' ? 'error' : 'warning', area: 'Template', message: w.message })),
          ...classifyReport(report, { expectPaper: { w: rendered.geometry?.pageW } }),
        ];
        out.push({ documentType, templateName: template?.name || 'Built-in', page: report?.page || { widthMm: rendered.geometry?.pageW, heightMm: rendered.geometry?.pageH },
          pageCount: rendered.pageCount ?? report?.page?.pages ?? null, findings, readyMs: report?.readyMs });
      } catch (err) {
        out.push({ documentType, templateName: template?.name || '', findings: [{ level: 'error', area: 'Rendering', message: `Could not render: ${err.message}` }] });
      }
      setDocs([...out]);
    }
    setTemplates([...seen.values()]);
    setRunning(false);
  }, []);

  useEffect(() => { if (open) runChecks(); }, [open, runChecks]);

  const previewTest = () => {
    const f = testFrame.current;
    if (!f) return;
    const d = f.contentDocument; d.open(); d.write(buildTestPageHtml(paper)); d.close();
  };
  useEffect(() => { if (open && tab === 1) setTimeout(previewTest, 0); }); // eslint-disable-line react-hooks/exhaustive-deps

  const printTest = () => {
    // Open inside the click (pop-up blockers), then fill.
    const w = window.open('', '_blank', PAPERS[paper].h ? 'width=900,height=950' : 'width=420,height=740');
    if (!w) return;
    w.document.open(); w.document.write(buildTestPageHtml(paper, { autoPrint: true })); w.document.close();
  };

  const copyReport = async () => {
    const text = reportText({ env: env || {}, templates, docs });
    try { await navigator.clipboard.writeText(text); } catch { window.prompt('Copy the report:', text); }
  };

  const problems = docs.reduce((n, d) => n + d.findings.filter((f) => f.level !== 'info').length, 0);
  return (
    <Dialog open={open} onClose={onClose} maxWidth="lg" fullWidth>
      <DialogTitle sx={{ pb: 0 }}>
        Print diagnostics
        <Typography variant="body2" color="text.secondary">Sample data only — nothing is sent from this computer.</Typography>
      </DialogTitle>
      <DialogContent>
        <Tabs value={tab} onChange={(_e, v) => setTab(v)} sx={{ mb: 2 }}>
          <Tab label={`Documents${docs.length ? ` (${problems} to check)` : ''}`} />
          <Tab label="Test page" />
          <Tab label="This computer" />
          <Tab label="Preview OK, paper wrong?" />
        </Tabs>
        {running && <LinearProgress sx={{ mb: 2 }} />}
        {tab === 0 && (
          <Table size="small">
            <TableHead><TableRow><TableCell>Document</TableCell><TableCell>Template</TableCell><TableCell>Page</TableCell><TableCell>Findings</TableCell></TableRow></TableHead>
            <TableBody>
              {docs.map((d) => (
                <TableRow key={d.documentType}>
                  <TableCell>{DOC_TYPE_LABELS[d.documentType] || d.documentType}</TableCell>
                  <TableCell>{d.templateName}</TableCell>
                  <TableCell>{d.page?.widthMm ? `${d.page.widthMm} × ${d.page.heightMm ?? 'roll'} mm` : '—'}{d.pageCount ? ` · ${d.pageCount} page(s) for 25 items` : ''}</TableCell>
                  <TableCell>
                    {d.findings.length ? d.findings.map((f, n) => (
                      <Stack key={n} direction="row" spacing={1} alignItems="flex-start" sx={{ mb: 0.5 }}>
                        <Chip size="small" label={f.area} color={LEVEL_COLOR[f.level]} variant={f.level === 'info' ? 'outlined' : 'filled'} />
                        <Typography variant="body2">{f.message}</Typography>
                      </Stack>
                    )) : <Chip size="small" color="success" label="OK" />}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {tab === 1 && (
          <Box>
            <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1 }}>
              <TextField select size="small" label="Paper" value={paper} onChange={(e) => setPaper(e.target.value)} sx={{ minWidth: 220 }}>
                {Object.entries(PAPERS).map(([k, p]) => <MenuItem key={k} value={k}>{p.label}</MenuItem>)}
              </TextField>
              <Button variant="contained" onClick={printTest}>Print test page</Button>
            </Stack>
            <Alert severity="info" sx={{ mb: 1 }}>
              Print it on the printer that misbehaves, then compare: the 100 mm bar (scaling), the first visible edge tick (unprintable margin),
              the grey box (background graphics), font rows and the table. If this page prints correctly but a bill does not, the bill template is
              the cause; if this page is also wrong, it is the printer settings, driver or hardware.
            </Alert>
            <Box sx={{ border: '1px solid #cbd5e1', height: 520, overflow: 'hidden' }}>
              <iframe ref={testFrame} title="print-test" style={{ width: '100%', height: '100%', border: 0, background: '#fff' }} />
            </Box>
          </Box>
        )}
        {tab === 2 && env && (
          <Box>
            <Typography variant="body2"><b>Browser:</b> {env.browser} · <b>Desktop app:</b> {env.desktopApp ? 'yes (app print preview)' : 'no (browser print dialog)'} · <b>Pixel ratio:</b> {env.devicePixelRatio}</Typography>
            {!env.chromium && <Alert severity="warning" sx={{ my: 1 }}>Bills are laid out and tested for Chrome, Edge and the desktop app. Other browsers may break pages differently.</Alert>}
            <Typography variant="subtitle2" sx={{ mt: 2 }}>Template fonts on this computer</Typography>
            <Stack direction="row" flexWrap="wrap" gap={1} sx={{ my: 1 }}>
              {(env.fonts || []).map((f) => <Chip key={f.label} size="small" label={`${f.label}: ${f.installed === null ? '?' : f.installed ? 'installed' : 'missing'}`} color={f.installed === false ? 'warning' : 'default'} />)}
            </Stack>
            {printers && (
              <>
                <Typography variant="subtitle2" sx={{ mt: 2 }}>Printers</Typography>
                <Table size="small"><TableBody>
                  {printers.map((p) => (
                    <TableRow key={p.name}><TableCell>{p.displayName || p.name}</TableCell>
                      <TableCell>{p.isDefault && <Chip size="small" label="default" sx={{ mr: 1 }} />}{p.virtual && <Chip size="small" label="virtual (PDF / OneNote)" sx={{ mr: 1 }} />}{p.offline && <Chip size="small" color="error" label="offline" />}</TableCell></TableRow>
                  ))}
                  {!printers.length && <TableRow><TableCell>No printer found by Windows.</TableCell></TableRow>}
                </TableBody></Table>
              </>
            )}
          </Box>
        )}
        {tab === 3 && (
          <Table size="small">
            <TableHead><TableRow><TableCell>What you see</TableCell><TableCell>Cause</TableCell><TableCell>What to do</TableCell></TableRow></TableHead>
            <TableBody>{SYMPTOMS.map((s) => <TableRow key={s.symptom}><TableCell>{s.symptom}</TableCell><TableCell><b>{s.layer}</b></TableCell><TableCell>{s.fix}</TableCell></TableRow>)}</TableBody>
          </Table>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={runChecks} disabled={running}>Run again</Button>
        <Button onClick={copyReport} disabled={running || !docs.length}>Copy report</Button>
        <Button variant="contained" onClick={onClose}>Close</Button>
      </DialogActions>
    </Dialog>
  );
}
