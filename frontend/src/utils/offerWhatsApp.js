import { formatCurrency, formatDate } from './localeFormat.js';

// Settings → Pricing Rules & Offers → Share on WhatsApp.
// Builds the offer message from the offer rows (GET pricing-rules/offers/) and the wa.me link for
// one customer. Pure (no React / axios) so it runs under `node --test`.

export const CONTACTS_API = '/api/sales/whatsapp/contacts/';
export const NAME_TOKEN = '{name}';

const money = (n) => {
  const v = Number(n);
  return formatCurrency(v, Number.isInteger(v) ? { decimals: 0 } : {});
};

/** Percent off retail, rounded down (never over-promise), or null when not a real discount. */
export function discountPercent(retail, offer) {
  const r = Number(retail);
  const o = Number(offer);
  if (!(r > 0) || offer == null || !(o >= 0) || o >= r) return null;
  return Math.floor(((r - o) / r) * 100);
}

/** Only offers a customer can act on: running now, with something to show. */
export const shareableOffers = (offers) => (offers || []).filter((o) => o.state === 'RUNNING' || o.state === 'SCHEDULED');

/** The lines for one offer. */
export function offerLines(o) {
  const lines = [];
  if (o.scope === 'PRODUCT') {
    lines.push(`👓 *${o.product_name}*`);
    const pct = discountPercent(o.retail_price, o.offer_price);
    if (o.offer_price != null && Number(o.retail_price) > Number(o.offer_price)) {
      lines.push(`   MRP ~${money(o.retail_price)}~  →  *Offer ${money(o.offer_price)}*${pct ? `  (${pct}% OFF)` : ''}`);
    } else if (o.offer_price != null) {
      lines.push(`   *Offer price ${money(o.offer_price)}*`);
    } else if (Number(o.retail_price) > 0) {
      lines.push(`   MRP ${money(o.retail_price)} · *Special price in store*`);
    }
  } else {
    lines.push(`🏷️ *Offer on all ${o.category_name}*`);
  }
  const validity = [];
  if (o.state === 'SCHEDULED' && o.start_date) validity.push(`from ${formatDate(o.start_date)}`);
  if (o.end_date) validity.push(`till ${formatDate(o.end_date)}`);
  if (validity.length) lines.push(`   📅 Valid ${validity.join(' ')}`);
  return lines;
}

/** The editable message; `{name}` is replaced per customer when each chat opens. */
export function buildOfferMessage(offers, store = {}) {
  const storeName = String(store.name || '').trim();
  const storePhone = String(store.phone || '').trim();
  const list = offers || [];
  const tags = [...new Set(list.map((o) => o.tag).filter(Boolean))];
  const heading = tags.length === 1 ? tags[0] : 'Special Offers';
  const body = list.map((o) => offerLines(o).join('\n')).join('\n\n');
  return [
    `🎉 *${storeName ? `${storeName} – ` : ''}${heading}* 🎉`,
    '',
    `Hi ${NAME_TOKEN},`,
    `We have special prices for you${storeName ? ` at ${storeName}` : ''}:`,
    '',
    body,
    '',
    'Limited stock — visit us soon!',
    storePhone ? `📞 ${storePhone}` : '',
    storeName ? `*${storeName}*` : '',
  ].filter((l, i, arr) => !(l === '' && arr[i - 1] === '')).join('\n').trim();
}

/** Message for one customer: their first name, or a neutral greeting when we have none. */
export function personalise(message, name) {
  const first = String(name || '').trim().split(/\s+/)[0] || '';
  const shown = first ? first.charAt(0).toUpperCase() + first.slice(1).toLowerCase() : 'there';
  return String(message || '').split(NAME_TOKEN).join(shown);
}

/** wa.me chat link for an international-digits number (from the contacts API). */
export function whatsappLink(phone, text) {
  const digits = String(phone || '').replace(/\D/g, '');
  const q = `text=${encodeURIComponent(text || '')}`;
  return digits ? `https://wa.me/${digits}?${q}` : `https://wa.me/?${q}`;
}

// Store country → international calling code. Mirrors CALLING_CODES in
// backend apps/sales/offer_contacts.py (never a hard-coded "91").
export const CALLING_CODES = {
  IN: '91', AE: '971', SA: '966', QA: '974', OM: '968', KW: '965', BH: '973',
  BD: '880', NP: '977', LK: '94', BT: '975', MV: '960', PK: '92', SG: '65',
  MY: '60', ID: '62', TH: '66', PH: '63', CN: '86', JP: '81', KR: '82',
  HK: '852', AU: '61', NZ: '64', GB: '44', IE: '353', DE: '49', FR: '33',
  IT: '39', ES: '34', NL: '31', CH: '41', US: '1', CA: '1', MX: '52', BR: '55',
  ZA: '27', NG: '234', KE: '254', EG: '20', AT: '43', BE: '32', PT: '351',
  GR: '30', FI: '358', SE: '46', DK: '45', PL: '48', CZ: '420', LU: '352',
};
export const callingCodeForCountry = (country) => CALLING_CODES[String(country || '').trim().toUpperCase()] || '';

/** Turn a typed number into international digits using the store calling code (same rule as the server). */
export function normaliseTypedPhone(raw, callingCode) {
  const text = String(raw || '').trim();
  const explicit = text.startsWith('+') || text.startsWith('00');
  let digits = text.replace(/\D/g, '');
  if (text.startsWith('00')) digits = digits.slice(2);
  if (digits.length < 7) return '';
  const code = String(callingCode || '');
  if (explicit || !code) return digits;
  if (digits.startsWith(code) && digits.length > 10 && digits.length - code.length >= 7) return digits;
  if (digits.length <= 11) return code + digits.replace(/^0+/, '');
  return digits;
}

/** "+91 98470 12345"-style display of international digits. */
export function displayPhone(phone, callingCode) {
  const d = String(phone || '');
  const code = String(callingCode || '');
  if (code && d.startsWith(code)) {
    const rest = d.slice(code.length);
    return `+${code} ${rest.length === 10 ? `${rest.slice(0, 5)} ${rest.slice(5)}` : rest}`;
  }
  return d ? `+${d}` : '';
}
