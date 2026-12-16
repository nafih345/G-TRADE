// "Print Order / Rx": the saved Order Bill (shop header, customer, frame + lens lines, the
// Prescription box and the payment summary), printed through the one bill engine (billing/
// printBill) with the template assigned to ORDER_BILL in Settings → Bill & Invoice Designer —
// so A4 / A5 / 80 mm all follow the designer, in the browser and in the desktop app alike.
import axios from 'axios';
import { printBill, openPendingPrintWindow, buildBillHtml } from '../billing/printBill';
import { printFrame } from './desktopPrint';
import { printDocTypeFor } from './spectacleOrder';

/**
 * Print a saved sales document by id. Call it straight from the click handler: the print window
 * is opened synchronously (before the fetch), so the browser never blocks it as a pop-up on the
 * hosted backend. Resolves true once the print window was filled.
 */
// `fallbackDoc`: the copy already on screen (e.g. the Orders row), printed when the server can't
// be reached so the button never does nothing.
export function printSavedOrder(id, { documentType, fallbackDoc = null, onError } = {}) {
  if (!id && !fallbackDoc) return Promise.resolve(false);
  const win = openPendingPrintWindow();
  const fetched = id ? axios.get(`/api/sales/invoices/${id}/`).then((res) => res.data) : Promise.reject(new Error('no id'));
  return fetched
    .then((doc) => printBill({ doc, documentType: documentType || printDocTypeFor(doc), printWindow: win }))
    .catch((e) => {
      onError?.(e);
      if (fallbackDoc) {
        return printBill({ doc: fallbackDoc, documentType: documentType || printDocTypeFor(fallbackDoc), printWindow: win });
      }
      if (win) { try { win.close(); } catch { /* already closed */ } }
      return false;
    });
}

/**
 * Print a document with no pop-up: the bill is rendered into a hidden same-origin <iframe> and
 * printed from there (desktop app: through its own print preview, see utils/desktopPrint).
 * Used for "auto-print after save", which runs after the save's await — a pop-up opened there
 * would be blocked by the browser.
 */
export async function printDocumentInFrame(doc, documentType) {
  if (!doc || typeof document === 'undefined') return false;
  const { html } = await buildBillHtml({ doc, documentType: documentType || printDocTypeFor(doc), contextTimeoutMs: 4000 });
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('data-print-frame', 'order-rx');
  // Off-screen but laid out at page size (a 0×0 frame prints blank in some engines).
  Object.assign(frame.style, { position: 'fixed', left: '-10000px', top: '0', width: '900px', height: '1200px', border: '0' });
  document.body.appendChild(frame);
  const cleanup = () => setTimeout(() => frame.remove(), 1000);
  return new Promise((resolve) => {
    frame.onload = () => {
      // Images (logo) are loaded by now; a short pause lets fonts settle, as the pop-ups do.
      setTimeout(() => {
        try { frame.contentWindow?.addEventListener('afterprint', cleanup); } catch { /* cross-doc */ }
        printFrame(frame, { html }).then((ok) => { setTimeout(cleanup, 60000); resolve(ok); })
          .catch(() => { cleanup(); resolve(false); });
      }, 250);
    };
    frame.srcdoc = html;
  });
}
