// Browser side of every "Send to WhatsApp" that carries a PDF — Eye Test (eyeTestWhatsAppShare.js)
// and Sales Order / Invoice / Quotation receipts (salesWhatsAppShare.js). The content (PDF bytes,
// caption, file name, customer number) is built by the pure modules; this only delivers it.
//
// Every send first downloads the PDF (the shop's local copy). Then:
//  1. Direct — when the shop's WhatsApp Integration (Settings → Store & Clinic Profile; else the
//     server default — backend whatsapp_gateway.py) is on and the record is saved on the server,
//     the PDF + caption go straight to the customer's number (`sendUrl`, multipart pdf + message).
//  2. Manual fallback — no API, or the API refused (e.g. Meta's 24-hour rule):
//     • phones / tablets that can share files → the system share sheet with the PDF + caption;
//     • elsewhere (desktop browsers, the Windows app) → the customer's chat opens with the caption
//       typed in; the downloaded PDF is attached from there (browsers cannot put a PDF on the
//       clipboard, so it is attached with 📎 / drag-and-drop, not Ctrl+V).
// When the API is not configured the manual path runs synchronously inside the click, so
// pop-up blockers and the share sheet's user-gesture rule allow it — pass `apiConfigured`
// (from fetchWhatsAppApiStatus, read when the screen opens).
import axios from 'axios';

// One status endpoint for the whole app (the gateway is per tenant, not per module).
const STATUS_URL = '/api/sales/eye-examinations/whatsapp-status/';
const SEND_TIMEOUT_MS = 60000;

export const isServerId = (id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id || ''));

const canShareFiles = (file) => {
  try {
    const touch = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    return touch && typeof navigator.share === 'function' && typeof navigator.canShare === 'function'
      && navigator.canShare({ files: [file] });
  } catch {
    return false;
  }
};

/** Save a Blob/File through a temporary link (the Windows app shows its Save dialog). */
export function downloadFile(file, fileName) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export const openWhatsAppChat = (waUrl) => window.open(waUrl, '_blank', 'noopener');

/** { configured, provider, source: 'tenant' | 'server' | '', reason } — whether this shop's
 *  WhatsApp Integration (or the server default) can send documents directly. */
export async function fetchWhatsAppApiStatus() {
  try {
    const { data } = await axios.get(STATUS_URL);
    return {
      configured: Boolean(data?.configured), provider: data?.provider || '',
      source: data?.source || '', reason: data?.reason || '',
    };
  } catch {
    return { configured: false, provider: '', source: '', reason: 'unavailable' };
  }
}

const copyText = async (text) => {
  try { await navigator.clipboard?.writeText(text); return true; } catch { return false; }
};

async function sendViaApi(sendUrl, file, message) {
  const form = new FormData();
  form.append('pdf', file, file.name);
  form.append('message', message);
  const { data } = await axios.post(sendUrl, form, { timeout: SEND_TIMEOUT_MS, __silentError: true });
  return data;
}

/**
 * Deliver one built share ({pdf, fileName, message, phone, waUrl}). `sendUrl` is the record's
 * server send endpoint (null when it is not saved on the server). `manual: false` stops after
 * the API attempt (auto-send on Mark as Delivered — no pop-ups without a click).
 * Resolves to { mode: 'api' | 'share' | 'cancelled' | 'manual' | 'failed', fileName, phone,
 * waUrl, message, file, apiError?, sentTo?, provider? }.
 */
export async function shareWhatsAppPdf(built, {
  sendUrl = null, apiConfigured = false, notSavedError = 'This record is not saved on the server yet, so it was not sent automatically.',
  download = true, manual = true,
} = {}) {
  const file = new File([built.pdf], built.fileName, { type: 'application/pdf' });
  const result = { ...built, file, pdf: undefined, downloaded: Boolean(download) };

  if (download) downloadFile(file, built.fileName);          // the local copy

  let apiError = '';
  if (apiConfigured && sendUrl) {
    try {
      const data = await sendViaApi(sendUrl, file, built.message);
      return { ...result, mode: 'api', sentTo: data?.phone || built.phone, provider: data?.provider || '' };
    } catch (e) {
      apiError = e?.response?.data?.detail || e?.message || 'WhatsApp API send failed.';
    }
  } else if (apiConfigured) {
    apiError = notSavedError;
  }
  if (!manual) return { ...result, mode: 'failed', apiError };

  if (canShareFiles(file)) {
    // Some WhatsApp builds drop the shared text when a file is attached — the caption is also
    // put on the clipboard so it can be pasted under the PDF.
    const copied = await copyText(built.message);
    try {
      await navigator.share({ files: [file], text: built.message, title: built.fileName.replace(/\.pdf$/, '') });
      return { ...result, mode: 'share', apiError, copied };
    } catch (e) {
      if (e?.name === 'AbortError') return { ...result, mode: 'cancelled', apiError };
      // Share refused (no app takes PDFs, or the click's gesture expired) — open the chat below.
    }
  }
  openWhatsAppChat(built.waUrl);
  return { ...result, mode: 'manual', apiError };
}
