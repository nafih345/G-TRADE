// The single print entry point every module funnels through.
//
//   printBill({ doc, documentType, paperOverride, templateOverride, title, mode })
//
// Replaces the old per-module string-HTML builders (printInvoice.js / printPurchase.js /
// the inline WholesaleSales dialog). Presentation only — `doc` already carries every
// computed amount; printing never writes to the transaction.
import { toBillModel } from './documentAdapters';
import { renderBillHtml, prepareBillAssets, paperDimensions } from './renderBillHtml';
import { renderVisualBillHtml, pageGeometry } from './renderBillLayout';
import { loadBillingContext, loadBillingContextWithin, resolveTemplate, applyPaperOverride } from './billingContext';
import { prepareImages } from './billAssets';
import { hasAppPrintPreview } from '../utils/desktopPrint';

// Uploaded pictures are fetched once per session. A server that does not answer must not hold up
// the bill: after `ms` it prints without them (the designer warns about a missing picture).
async function prepareImagesWithin(config, logo, ms = 6000) {
  let timer;
  await Promise.race([
    prepareImages(config, logo).catch(() => null),
    new Promise((resolve) => { timer = setTimeout(resolve, ms); }),
  ]);
  clearTimeout(timer);
}

/** HTML for one template + BillModel, whichever engine the template uses. */
export async function renderTemplateHtml(template, model, { autoPrint = false, branding, editor = false } = {}) {
  if (template?.config?.schema === 2) {
    await prepareImagesWithin(template.config, model.company?.logoDataUrl);
    const { html, layout } = renderVisualBillHtml(template, model, { autoPrint, branding, editor });
    return { html, layout, pageCount: layout.pages.length, geometry: layout.geometry };
  }
  const assets = await prepareBillAssets(template, model);
  const dims = paperDimensions(template);
  return { html: renderBillHtml(template, model, { assets, autoPrint }), layout: null, pageCount: null, geometry: { pageW: dims.w, pageH: dims.h } };
}

export async function buildBillHtml({ doc, modelOverride, documentType = 'SALES_INVOICE', paperOverride, templateOverride, title, autoPrint = false, contextTimeoutMs = 0 }) {
  const ctx = contextTimeoutMs ? await loadBillingContextWithin(contextTimeoutMs) : await loadBillingContext();
  let template = templateOverride || resolveTemplate(documentType, ctx);
  template = applyPaperOverride(template, paperOverride, documentType, ctx);

  // `modelOverride` = an already-built BillModel (the designer's sample data); otherwise
  // run the raw ERP document through the adapter.
  const model = modelOverride || toBillModel(
    title ? { ...doc, __title: title } : doc,
    documentType,
    { company: ctx.company, branding: ctx.settings, user: ctx.user },
  );
  const out = await renderTemplateHtml(template, model, { autoPrint, branding: ctx.settings || {} });
  return { ...out, template, model };
}

const isNarrow = (template) => (template?.config?.schema === 2
  ? pageGeometry(template).pageW <= 100
  : paperDimensions(template).w <= 100);
const windowFeatures = (narrow) => (narrow ? 'width=420,height=740' : 'width=940,height=920');

const PREPARING_HTML = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Preparing print…</title></head>'
  + '<body style="font-family:Arial,Helvetica,sans-serif;color:#475569;display:flex;align-items:center;'
  + 'justify-content:center;height:90vh;margin:0">Preparing document for printing…</body></html>';

/**
 * Open the print window synchronously, inside the user's click. Browsers only allow window.open()
 * while the click's "user activation" is still live (Chrome/Edge: ~5 s; Safari: not across an
 * await at all). Fetching templates first worked on localhost (a few ms) but on the hosted
 * backend (Render, ~250 ms/query, 30-90 s from a cold start) the activation had expired and the
 * pop-up was silently blocked — Print did nothing. Returns null when the browser blocked it.
 */
export function openPendingPrintWindow({ narrow = false } = {}) {
  let win = null;
  try { win = window.open('', '_blank', windowFeatures(narrow)); } catch { win = null; }
  if (!win) return null;
  try { win.document.open(); win.document.write(PREPARING_HTML); win.document.close(); } catch { /* filled later */ }
  return win;
}

/** Write `html` into a print window (an already-open one, or a new one). True once written. */
export function openPrintWindow(html, template, targetWindow = null) {
  const narrow = isNarrow(template);
  const win = targetWindow && !targetWindow.closed ? targetWindow : window.open('', '_blank', windowFeatures(narrow));
  if (!win) return false;
  if (targetWindow && narrow) { try { win.resizeTo(420, 740); } catch { /* size is cosmetic */ } }
  win.document.open();
  win.document.write(html);
  win.document.close();
  return true;
}

/**
 * No pop-up allowed (the browser blocks pop-ups for this site, an extension closed it, or the
 * click's activation was used up): print from a hidden same-origin <iframe> in this page instead,
 * so Print never silently does nothing. The bill's own ready script (printReady.js) calls
 * window.print() inside the frame once fonts and images are in, which prints only the frame.
 * Not used in the desktop app: its print preview renders whole windows, and it never blocks pop-ups.
 */
export function printHtmlInFrame(html, template, { doc = typeof document !== 'undefined' ? document : null } = {}) {
  if (!doc?.body || !html) return false;
  if (hasAppPrintPreview()) return false;
  doc.querySelectorAll('iframe[data-print-frame="bill-fallback"]').forEach((f) => f.remove());
  const frame = doc.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('tabindex', '-1');
  frame.setAttribute('data-print-frame', 'bill-fallback');
  // Off-screen but laid out at the same width as the pop-up (roll receipts measure their height;
  // a 0×0 frame prints blank in some engines).
  Object.assign(frame.style, {
    position: 'fixed', left: '-10000px', top: '0', width: isNarrow(template) ? '420px' : '940px',
    height: '1200px', border: '0', opacity: '0', pointerEvents: 'none',
  });
  frame.onload = () => {
    try {
      frame.contentWindow?.addEventListener('afterprint', () => setTimeout(() => frame.remove(), 1000));
    } catch { /* removed on the next print */ }
  };
  doc.body.appendChild(frame);
  frame.srcdoc = html;
  return true;
}

// Resolves true once the print window (or the in-page fallback frame) is filled; false if there
// was nothing to print or rendering failed.
// `printWindow`: a window the caller already opened inside its click (openPendingPrintWindow), for
// callers that must await something (e.g. a save) before they know what to print.
export async function printBill(options = {}) {
  const { doc, modelOverride, printWindow } = options;
  if (!doc && !modelOverride) {
    if (printWindow) { try { printWindow.close(); } catch { /* ignore */ } }
    return false;
  }
  // Open before any await (see openPendingPrintWindow).
  const win = printWindow && !printWindow.closed
    ? printWindow
    : openPendingPrintWindow({ narrow: String(options.paperOverride || '').toLowerCase() === 'thermal' });
  try {
    const { html, template } = await buildBillHtml({ ...options, autoPrint: true, contextTimeoutMs: 4000 });
    // If the pop-up was blocked up front, still try once (works where the browser allows it).
    let opened = false;
    try { opened = openPrintWindow(html, template, win); } catch { opened = false; }
    if (opened) return true;
    // Pop-ups blocked on this PC/browser: print from inside the page instead.
    console.warn('printBill: pop-up blocked, printing from an in-page frame');
    return printHtmlInFrame(html, template);
  } catch (e) {
    console.error('printBill failed', e);
    if (win) { try { win.close(); } catch { /* ignore */ } }
    return false;
  }
}

export default printBill;
