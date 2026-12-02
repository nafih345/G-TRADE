import { getBusinessPrefs } from './localeFormat.js';
import { callingCodeForCountry, normaliseTypedPhone } from './offerWhatsApp.js';
import { buildSalesWhatsAppMessage } from './salesWhatsApp.js';
// Builds the WhatsApp receipt text + share URL for an invoice/order snapshot. Split out from
// sendInvoiceWhatsApp so the "Show Bill" preview can display exactly what will be sent before
// anything opens, and so an Alt+W shortcut can share the same text on demand.
// The customer's own store identity (Store & Clinic Profile cache). Never a vendor or sample name.
export const storeIdentityForMessages = () => {
  try {
    const s = JSON.parse(localStorage.getItem('optical_app_settings') || '{}');
    return { name: String(s.displayName || s.storeName || '').trim(), phone: String(s.storePhone || '').trim() };
  } catch {
    return { name: '', phone: '' };
  }
};

export const buildInvoiceWhatsAppMessage = (invoice, customPhone = null, store = storeIdentityForMessages(), { event } = {}) => {
  if (!invoice) return null;
  const storeName = (store && store.name) || '';
  const storePhone = (store && store.phone) || '';

  const patientName = invoice.customerName || invoice.patientName || invoice.customer_name || invoice.customer || 'Valued Customer';

  // Try looking up real phone from invoice or localStorage customer directory
  let phone = customPhone || invoice.phone || invoice.customerPhone || invoice.customer_phone || '';
  if (!phone || phone === 'N/A' || phone.includes('9847012345') || phone.includes('98470 12345')) {
    try {
      const custs = JSON.parse(localStorage.getItem('optical_sales_customers') || '[]');
      const matched = custs.find(c => (c.name && c.name.toLowerCase() === patientName.toLowerCase()) || c.id === invoice.customerId);
      if (matched && matched.phone && matched.phone !== 'N/A' && !matched.phone.includes('9847012345')) {
        phone = matched.phone;
      } else {
        phone = '';
      }
    } catch (e) {
      phone = '';
    }
  }

  // International digits with the store's own calling code (never a hard-coded "91").
  const cleanPhone = normaliseTypedPhone(phone, callingCodeForCountry(getBusinessPrefs()?.country));

  // Same caption as the PDF send (salesWhatsApp.js): ORDER / INVOICE / QUOTATION RECEIPT by the
  // document's own type — never "Tax Invoice" — and no delivery time on an order.
  const message = buildSalesWhatsAppMessage(invoice, { display_name: storeName, phone: storePhone }, { event });

  const encodedMessage = encodeURIComponent(message);

  // If valid customer phone exists, open direct chat. Otherwise, open WhatsApp with text
  // pre-filled so the user can pick the contact.
  const waUrl = cleanPhone && cleanPhone.length >= 10
    ? `https://api.whatsapp.com/send?phone=${cleanPhone}&text=${encodedMessage}`
    : `https://api.whatsapp.com/send?text=${encodedMessage}`;

  return { message, waUrl, cleanPhone, phone: phone || '', patientName };
};

// Guards against a single Alt+W press being handled by more than one mounted listener (the New
// Sale screen and an open preview dialog both watch for it) and against key-repeat — collapse
// rapid duplicate shares into one opened tab.
let lastShareAt = 0;

export const sendInvoiceWhatsApp = (invoice, customPhone = null) => {
  const built = buildInvoiceWhatsAppMessage(invoice, customPhone);
  if (!built) return;
  const now = Date.now();
  if (now - lastShareAt < 1500) return;
  lastShareAt = now;
  window.open(built.waUrl, '_blank');
};
