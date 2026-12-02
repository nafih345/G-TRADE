// Browser side of Sales → "Send to WhatsApp" (Order / Invoice / Quotation receipt). Content from
// salesWhatsApp.js; delivery through the same pipeline as the Eye Test send (whatsappPdfShare.js):
// download the PDF, then the shop's WhatsApp Integration (POST /api/sales/invoices/<id>/send-whatsapp/),
// else the share sheet / wa.me chat.
import { buildSalesShare } from './salesWhatsApp.js';
import { isServerId, shareWhatsAppPdf } from './whatsappPdfShare.js';

export { downloadFile, fetchWhatsAppApiStatus, openWhatsAppChat } from './whatsappPdfShare.js';

/** The backend id of a sales document, whichever shape it came in ('' for a local-only copy). */
export const salesServerId = (doc) => [doc?.backendId, doc?.id].find(isServerId) || '';

/**
 * Share one sales document. `event`: 'saved' | 'converted' | 'delivered' (see salesWhatsApp.js).
 * `manual: false` = API only (auto-send), no download, no pop-up.
 */
export async function sendSalesDocToWhatsApp(doc, store = {}, { event, apiConfigured = false, manual = true } = {}) {
  const id = salesServerId(doc);
  return shareWhatsAppPdf(buildSalesShare(doc, store, { event }), {
    sendUrl: id ? `/api/sales/invoices/${id}/send-whatsapp/` : null,
    apiConfigured,
    notSavedError: 'This bill is not saved on the server yet, so it was not sent automatically.',
    download: manual,
    manual,
  });
}
