// Print Diagnostics: tells apart problems in the TEMPLATE / CSS / PDF / fonts / browser from
// problems in the PRINTER SETTINGS / DRIVER / HARDWARE. Runs entirely on this computer: nothing
// (no customer, invoice or diagnostic data) is sent anywhere.
//
//   buildTestPageHtml(paper)   standard calibration document: edge ticks (unprintable margin),
//                              100 mm rulers (scaling), font samples, fixed-width table, long-text
//                              wrapping, background shading, and a second page (page breaks)
//   templateIssues(template)   static checks on a bill template (margins inside the printer's
//                              unprintable zone, roll paper, etc.)
//   classifyReport(report)     turns a print document's window.__gtradePrintReport into findings
//   SYMPTOMS                   "preview right, paper wrong" guide: which layer and what to do
import { FONT_FAMILIES } from '../billing/billLayout.js';
import { printReadyScript } from './printReady.js';

export const PAPERS = {
  A4: { w: 210, h: 297, label: 'A4 (210 × 297 mm)' },
  A5: { w: 148, h: 210, label: 'A5 (148 × 210 mm)' },
  '80mm': { w: 80, h: null, label: 'Thermal roll 80 mm' },
  '58mm': { w: 58, h: null, label: 'Thermal roll 58 mm' },
};
// Office laser / inkjet printers cannot put toner or ink on the outer ~3–6 mm of a sheet.
export const SAFE_SHEET_MARGIN_MM = 5;
export const SAFE_ROLL_MARGIN_MM = 2;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function ticks(lengthMm, vertical) {
  // A tick every mm for the first 10 mm from the edge, labelled every 2 mm.
  let out = '';
  for (let i = 1; i <= 10; i += 1) {
    const long = i % 2 === 0;
    const style = vertical
      ? `top:${i}mm;left:0;width:${long ? 6 : 3}mm;height:0;border-top:0.25mm solid #000`
      : `left:${i}mm;top:0;height:${long ? 6 : 3}mm;width:0;border-left:0.25mm solid #000`;
    out += `<div class="t" style="${style}"></div>`;
    if (long) {
      out += `<div class="tl" style="${vertical ? `top:${i - 1.2}mm;left:6.6mm` : `left:${i - 0.8}mm;top:6.6mm`}">${i}</div>`;
    }
  }
  return `<div class="tk" style="${vertical ? `height:${lengthMm}mm;width:12mm` : `width:${lengthMm}mm;height:12mm`}">${out}</div>`;
}

/** The standard test document for `paper` (A4 | A5 | 80mm | 58mm). Self-contained, no data. */
export function buildTestPageHtml(paper = 'A4', { autoPrint = false, now = new Date() } = {}) {
  const p = PAPERS[paper] || PAPERS.A4;
  const roll = !p.h;
  const ruler = Math.min(100, p.w - 10);
  const fonts = FONT_FAMILIES.map((f) => `<tr><td class="fn">${esc(f.label)}</td><td style="font-family:${esc(f.value)}">The quick brown fox 0123456789 ₹ €</td></tr>`).join('');
  const rows = [
    ['1', 'Single vision lens 1.56 HMC — RE −1.25 / −0.50 × 180', '1', '1,250.00'],
    ['2', 'A very long frame description that must wrap onto several lines inside its fixed column without pushing the amount column off the page or overlapping the next row', '2', '12,345.67'],
    ['3', 'Cleaning kit', '10', '99.00'],
  ].map((r) => `<tr><td>${r[0]}</td><td>${esc(r[1])}</td><td class="r">${r[2]}</td><td class="r">${r[3]}</td></tr>`).join('');
  const page = (n) => `
<section class="pg">
  <div class="edge top">${ticks(roll ? p.w - 1 : 60, false)}</div>
  <div class="edge left">${ticks(60, true)}</div>
  <h1>G OPTICALS print test — page ${n}</h1>
  <p class="meta">Paper: <b>${esc(p.label)}</b> · generated ${esc(now.toISOString().slice(0, 16).replace('T', ' '))} · this page contains no business data</p>
  <h2>1. Scale — measure this bar with a ruler</h2>
  <div class="bar" style="width:${ruler}mm"></div>
  <p>It must be exactly <b>${ruler} mm</b> long. Shorter or longer = the print dialog's <i>Scale / Fit to page</i> is not 100 % (printer setting, not the bill).</p>
  <h2>2. Unprintable margin</h2>
  <p>The tick marks along the top and left edge are 1 mm apart. The first mark you can see on paper is the printer's unprintable margin. Keep bill margins at least that wide (5 mm is safe for most office printers).</p>
  <h2>3. Background shading</h2>
  <div class="shade">This box should be light grey with a dark band →<span></span></div>
  <p>Missing shading = <i>Background graphics</i> is off in the print dialog.</p>
  <h2>4. Fonts</h2>
  <table class="fonts">${fonts}</table>
  <h2>5. Table alignment and wrapping</h2>
  <table class="grid"><colgroup><col style="width:8%"><col style="width:62%"><col style="width:10%"><col style="width:20%"></colgroup>
    <thead><tr><th>#</th><th>Description</th><th class="r">Qty</th><th class="r">Amount</th></tr></thead><tbody>${rows}</tbody></table>
  <p>Amounts must line up on the right; the long description must wrap inside its column.</p>
</section>`;
  const pageCss = roll
    ? `@page{size:${p.w}mm auto;margin:3mm}body{width:${p.w - 6}mm}`
    : `@page{size:${p.w}mm ${p.h}mm;margin:0}.pg{width:${p.w}mm;height:${p.h}mm;padding:14mm 12mm 10mm 14mm;break-after:page}.pg:last-child{break-after:auto}`;
  const meta = roll ? `<meta name="gtrade-print-kind" content="receipt"/><meta name="gtrade-roll-width" content="${p.w}" data-margin-v="6"/>` : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/>${meta}<title>Print test ${esc(paper)}</title><style>
${pageCss}
*{box-sizing:border-box}html,body{margin:0;padding:0;background:#fff;color:#000;-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{font:${roll ? 9 : 10}pt Arial,Helvetica,sans-serif}
.pg{position:relative;overflow:hidden}${roll ? '.pg{padding:12mm 1mm 4mm 12mm}' : ''}
.edge{position:absolute}.edge.top{top:0;left:0}.edge.left{top:0;left:0}
.tk{position:relative}.t{position:absolute}.tl{position:absolute;font-size:6pt}
h1{font-size:${roll ? 11 : 14}pt;margin:0 0 1mm}h2{font-size:${roll ? 9.5 : 11}pt;margin:3mm 0 1mm}p{margin:0 0 1mm}.meta{color:#333;font-size:8pt}
.bar{height:3mm;background:#000;border:0}
.shade{background:#e5e7eb;padding:2mm;position:relative}.shade span{display:inline-block;width:12mm;height:3mm;background:#1e3a8a;margin-left:2mm;vertical-align:middle}
table{border-collapse:collapse;width:100%;table-layout:fixed}td,th{border:0.2mm solid #555;padding:0.8mm 1.2mm;vertical-align:top;overflow-wrap:anywhere}
th{background:#d1d5db}.r{text-align:right;font-variant-numeric:tabular-nums}.fn{width:32%;font-weight:700}
</style></head><body>${page(1)}${roll ? '' : page(2)}${printReadyScript({ autoPrint })}</body></html>`;
}

/** Static checks on one bill template (legacy or visual). -> [{level, area, message}] */
export function templateIssues(template) {
  const out = [];
  if (!template) return out;
  const visual = template.config?.schema === 2;
  const size = String(template.paper_size || 'A4');
  const roll = /mm$/i.test(size) || /THERMAL/i.test(template.template_type || '');
  const m = template.margins || {};
  const sides = ['top', 'right', 'bottom', 'left'].map((k) => [k, Number(m[k])]).filter(([, v]) => Number.isFinite(v));
  const safe = roll ? SAFE_ROLL_MARGIN_MM : SAFE_SHEET_MARGIN_MM;
  const tight = sides.filter(([, v]) => v < safe);
  if (tight.length) {
    out.push({ level: 'warning', area: 'Template margins', message: `${tight.map(([k, v]) => `${k} ${v} mm`).join(', ')} — most ${roll ? 'receipt' : 'office'} printers cannot print the outer ${safe} mm, so text there is cut off on paper although the preview and PDF show it. Use margins of at least ${safe} mm.` });
  }
  if (visual) {
    const els = ['header', 'summary', 'footer'].flatMap((b) => template.config?.bands?.[b]?.elements || []);
    const nowrap = els.filter((e) => e.style?.wrap === false && !e.hidden);
    if (nowrap.length) out.push({ level: 'info', area: 'Template', message: `${nowrap.length} element(s) never wrap — long values end in “…”.` });
  }
  if (template.is_active === false) out.push({ level: 'warning', area: 'Template', message: 'This template is switched off.' });
  return out;
}

/** Findings from a rendered print document's window.__gtradePrintReport. */
export function classifyReport(report, { expectPaper } = {}) {
  const out = [];
  if (!report) return [{ level: 'error', area: 'Rendering', message: 'The document did not finish preparing (script blocked or a render error). Printing would also fail.' }];
  if (!report.ready) out.push({ level: 'error', area: 'Rendering', message: 'The document did not become ready to print.' });
  if (report.images?.failed) out.push({ level: 'warning', area: 'Images', message: `${report.images.failed} image(s) (logo / QR / barcode) failed to load — they print blank.` });
  if (report.overflowLeft?.length) out.push({ level: 'error', area: 'Template', message: `${report.overflowLeft.length} box(es) are too small for their text even at reduced size — enlarge them in the designer.` });
  if (report.overflowFixed?.length) out.push({ level: 'info', area: 'Template', message: `${report.overflowFixed.length} box(es) were shrunk slightly to fit their text on this computer.` });
  (report.fonts || []).filter((f) => f.primaryAvailable === false).forEach((f) => out.push({ level: 'warning', area: 'Fonts', message: `Font ${f.family.split(',')[0]} is not available here; a substitute is used (spacing can differ from other PCs).` }));
  if (expectPaper && report.page && expectPaper.w && Math.abs(report.page.widthMm - expectPaper.w) > 1) {
    out.push({ level: 'warning', area: 'Paper', message: `Page is ${report.page.widthMm} mm wide; the template paper is ${expectPaper.w} mm.` });
  }
  (report.warnings || []).forEach((w) => out.push({ level: 'warning', area: 'Rendering', message: w }));
  return out;
}

/** Is a font really installed? Compares text widths against generic fallbacks (canvas). */
export function fontInstalled(family, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return null;
  try {
    const ctx = doc.createElement('canvas').getContext('2d');
    const sample = 'mmmmmmmmmmlli1WQ@#₹0123456789';
    return ['monospace', 'serif', 'sans-serif'].some((base) => {
      ctx.font = `72px ${base}`; const a = ctx.measureText(sample).width;
      ctx.font = `72px "${family}", ${base}`; const b = ctx.measureText(sample).width;
      return Math.abs(a - b) > 0.5;
    });
  } catch { return null; }
}

export function environmentInfo(win = typeof window !== 'undefined' ? window : null) {
  if (!win) return {};
  const ua = win.navigator?.userAgent || '';
  const pick = (re) => (ua.match(re) || [])[1] || '';
  const desktop = !!win.gtradeDesktop;
  return {
    desktopApp: desktop,
    browser: desktop ? `G OPTICALS desktop (Electron ${pick(/Electron\/([\d.]+)/) || '?'})`
      : pick(/Edg\/([\d.]+)/) ? `Microsoft Edge ${pick(/Edg\/([\d.]+)/)}` : pick(/Chrome\/([\d.]+)/) ? `Chrome ${pick(/Chrome\/([\d.]+)/)}`
        : pick(/Firefox\/([\d.]+)/) ? `Firefox ${pick(/Firefox\/([\d.]+)/)}` : pick(/Version\/([\d.]+).*Safari/) ? `Safari ${pick(/Version\/([\d.]+).*Safari/)}` : ua.slice(0, 80),
    chromium: !!pick(/Chrome\/([\d.]+)/),
    devicePixelRatio: win.devicePixelRatio || 1,
    platform: win.navigator?.platform || '',
  };
}

/** Preview correct but paper wrong? Which layer, and the fix. */
export const SYMPTOMS = [
  { symptom: 'Everything is slightly smaller / larger than on screen; the 100 mm bar is not 100 mm', layer: 'Printer settings', fix: 'In the print dialog set Scale to 100 % / “Actual size” (not “Fit to page” / “Shrink oversized pages”).' },
  { symptom: 'Text at the very edge of the paper is missing; the PDF is complete', layer: 'Printer hardware', fix: 'The printer cannot print its outer margin. Increase the template margins to at least 5 mm (Diagnostics shows which templates are too tight).' },
  { symptom: 'Shaded headers / coloured bands are missing', layer: 'Printer settings', fix: 'Turn on “Background graphics” in the browser print dialog (the desktop app always prints backgrounds).' },
  { symptom: 'Date, page URL or “about:blank” printed at top / bottom', layer: 'Printer settings', fix: 'Turn off “Headers and footers” in the browser print dialog.' },
  { symptom: 'Receipt prints on several A4 / Letter sheets, or tiny in a corner', layer: 'Paper configuration', fix: 'Choose the receipt printer and its roll paper size (80 / 58 mm) in the dialog. Bills now request the exact roll length themselves.' },
  { symptom: 'A long bill breaks onto a new page at a different row than the preview', layer: 'Application (fixed)', fix: 'Fixed in this version: rows are measured in the same environment as the print window. If it still happens, run Diagnostics and send the copied report to support.' },
  { symptom: 'The last line of an address or totals box is cut off', layer: 'Template', fix: 'Fixed in this version: boxes shrink their text to fit instead of cutting it. Enlarge the box in the designer for full-size text.' },
  { symptom: 'Different letters / spacing on another PC', layer: 'Fonts', fix: 'That PC lacks the template font. Pick Arial / Segoe UI, or install the font there. Diagnostics lists missing fonts.' },
  { symptom: 'Faint, streaky or blank areas; the PDF looks right', layer: 'Printer hardware', fix: 'Toner / ribbon / print-head problem. Print the test page from Windows (Printer properties → Print Test Page) to confirm.' },
  { symptom: 'Nothing happens when printing', layer: 'Browser', fix: 'Allow pop-ups for this site. In the desktop app check the printer is online (Diagnostics → printers).' },
];

export function reportText({ env, templates = [], docs = [] }) {
  const lines = ['G OPTICALS print diagnostics (local; contains no business data)', `Generated: ${new Date().toISOString()}`, ''];
  lines.push(`Browser: ${env.browser || '?'} · desktop app: ${env.desktopApp ? 'yes' : 'no'} · pixel ratio ${env.devicePixelRatio}`);
  (env.fonts || []).forEach((f) => lines.push(`Font ${f.label}: ${f.installed === null ? 'unknown' : f.installed ? 'installed' : 'MISSING'}`));
  lines.push('');
  docs.forEach((d) => {
    lines.push(`[${d.documentType}] ${d.templateName || ''} — ${d.page ? `${d.page.widthMm}×${d.page.heightMm ?? '?'} mm, ${d.pageCount ?? '?'} page(s)` : ''}`);
    (d.findings || []).forEach((f) => lines.push(`  ${f.level.toUpperCase()} ${f.area}: ${f.message}`));
  });
  templates.forEach((t) => (t.issues || []).forEach((f) => lines.push(`  template "${t.name}": ${f.message}`)));
  return lines.join('\n');
}
