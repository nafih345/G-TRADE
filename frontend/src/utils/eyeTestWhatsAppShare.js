// Browser side of Eye Test → "Send to WhatsApp" (the content is built in eyeTestWhatsApp.js; the
// download / API send / share-sheet / wa.me pipeline is shared with Sales in whatsappPdfShare.js).
import { buildEyeTestShare } from './eyeTestWhatsApp.js';
import { isServerId, shareWhatsAppPdf } from './whatsappPdfShare.js';

export { downloadFile, fetchWhatsAppApiStatus, openWhatsAppChat } from './whatsappPdfShare.js';

const API = '/api/sales/eye-examinations/';

/**
 * Share one saved visit. Resolves to
 *   { mode: 'api' | 'share' | 'cancelled' | 'manual', fileName, phone, waUrl, message, file,
 *     apiError?, sentTo?, provider? }.
 */
export async function sendEyeTestToWhatsApp(record, store = {}, { examId, apiConfigured = false } = {}) {
  return shareWhatsAppPdf(buildEyeTestShare(record, store), {
    sendUrl: isServerId(examId) ? `${API}${examId}/send-whatsapp/` : null,
    apiConfigured,
    notSavedError: 'This visit is not saved on the server yet, so it was not sent automatically.',
  });
}
