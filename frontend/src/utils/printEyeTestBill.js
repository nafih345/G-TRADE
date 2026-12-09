// Prints an Eye Test's Clinical Record & Invoice with the shop's Store & Clinic Profile branding.
import { buildEyeTestBillHtml, buildEyeTestReceiptHtml } from './eyeTestBill.js';
import { fetchStoreProfile, readCachedProfile } from './storeProfile';
import { notify } from './notify';

// Never let printing wait on a sleeping hosted backend (a cold Render start or its proxy-429
// retry can take 30-90 s, leaving a blank pop-up that looks like "Print did nothing"). After this
// long the locally cached profile is used; the fetch still refreshes the cache for next time.
const PROFILE_WAIT_MS = 3000;

async function storeProfileForPrint() {
  const cached = readCachedProfile();
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), PROFILE_WAIT_MS); });
  try {
    const fresh = await Promise.race([fetchStoreProfile().catch(() => null), timeout]);
    return fresh || cached;
  } finally {
    clearTimeout(timer);
  }
}

// Open first (inside the click) so pop-up blockers allow it, then fill it. The page's own
// script calls print() once it has loaded, so the call comes from the document being printed.
async function printInPopup(features, buildHtml, blockedMessage) {
  const win = window.open('', '_blank', features);
  if (!win) { notify(blockedMessage, 'warning'); return; }
  try {
    win.document.open();
    win.document.write('<!DOCTYPE html><html><head><meta charset="utf-8"><title>Preparing print…</title></head>'
      + '<body style="font-family:Arial,Helvetica,sans-serif;color:#475569;padding:24px">Preparing document for printing…</body></html>');
    win.document.close();
  } catch { /* filled below */ }
  const store = await storeProfileForPrint();
  if (win.closed) return;
  const autoPrint = '<script>window.addEventListener("load",function(){setTimeout(function(){try{window.focus();window.print();}catch(e){}},250);});<\/script>';
  const html = buildHtml(store);
  win.document.open();
  win.document.write(html.includes('</body>') ? html.replace('</body>', `${autoPrint}</body>`) : html + autoPrint);
  win.document.close();
  win.focus();
}

export async function printEyeTestBill(record, { paperSize = 'A4' } = {}) {
  if (!record) return;
  await printInPopup(
    paperSize === 'A5' ? 'width=640,height=800' : 'width=900,height=950',
    (store) => buildEyeTestBillHtml(record, { store, paperSize }),
    'Allow pop-ups to print the clinical record.',
  );
}

/** The short payment receipt (80 mm). */
export async function printEyeTestReceipt(record) {
  if (!record) return;
  await printInPopup(
    'width=420,height=700',
    (store) => buildEyeTestReceiptHtml(record, { store }),
    'Allow pop-ups to print the receipt.',
  );
}

export default printEyeTestBill;
