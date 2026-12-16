// Prints a posted Payment / Receipt / Contra / Journal voucher with the shop's branding and the
// bank account it used (masked). Shared by Finance and Accounts voucher screens and reports.
import axios from 'axios';
import { buildVoucherPrintHtml } from './voucherPrint';
import { fetchStoreProfile, readCachedProfile } from './storeProfile';
import { getCurrencySymbol } from './localeFormat';
import { notify } from './notify';
import { apiErrorMessage } from './apiError';
import { withPrintReady } from './printReady';

/** `ref`: { id } or { number } of the voucher (journal). Several refs print one after another. */
export async function printVoucher(refs) {
  const list = (Array.isArray(refs) ? refs : [refs]).filter((r) => r && (r.id || r.number));
  if (!list.length) return;
  // Open first (inside the click) so pop-up blockers allow it, then fill it.
  const win = window.open('', '_blank', 'width=900,height=760');
  if (!win) { notify('Allow pop-ups to print the voucher.', 'warning'); return; }
  try {
    const docs = await Promise.all(list.map((r) => axios.get(
      r.id ? `/api/financial/voucher-print/${r.id}/` : '/api/financial/voucher-print/',
      r.id ? undefined : { params: { number: r.number } },
    ).then((res) => res.data)));
    let store = readCachedProfile();
    try { store = (await fetchStoreProfile()) || store; } catch { /* the cached copy will do */ }
    const currency = getCurrencySymbol() || '₹';
    const pages = docs.map((doc) => buildVoucherPrintHtml(doc, { store: store || {}, settings: doc.print_settings || {}, currency }));
    // One window: each voucher on its own page.
    const html = pages.length === 1 ? pages[0] : pages.map((p, i) => {
      const body = p.slice(p.indexOf('<body>') + 6, p.lastIndexOf('</body>'));
      return i === 0 ? p.slice(0, p.indexOf('<body>') + 6) + body : `<div style="page-break-before:always">${body}</div>`;
    }).join('') + '</body></html>';
    win.document.open();
    win.document.write(withPrintReady(html));
    win.document.close();
    win.focus();
  } catch (err) {
    win.close();
    notify(`Could not print the voucher — ${apiErrorMessage(err)}`, 'error');
  }
}

export default printVoucher;
