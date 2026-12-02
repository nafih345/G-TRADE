// What kind of retail sales document a record is (Order / Invoice / Quotation) and the receipt
// title it prints under. Shared by the bill renderer (billing/documentAdapters.js) and the
// WhatsApp receipt (salesWhatsApp.js / whatsappInvoice.js), so the PDF, the printed receipt and the
// WhatsApp caption always agree. Pure (no React / DOM) so it runs under `node --test`.
//
// The receipt titles carry no "Tax" prefix (ORDER RECEIPT / INVOICE RECEIPT / QUOTATION RECEIPT),
// and an order never promises a delivery time — it says it was placed and that the store will let
// the customer know when the product arrives.

export const SALES_KINDS = ['ORDER', 'INVOICE', 'QUOTATION'];

export const SALES_RECEIPT_TITLES = {
  ORDER: 'ORDER RECEIPT',
  INVOICE: 'INVOICE RECEIPT',
  QUOTATION: 'QUOTATION RECEIPT',
};

export const ORDER_PLACED_STATUS = 'Order Confirmed / Placed';
export const ORDER_PLACED_NOTICE =
  'Your spectacle/product order has been placed. We will notify you as soon as your product arrives.';

const KIND_ALIASES = {
  ORDER: 'ORDER', ORDER_BILL: 'ORDER', 'SALES ORDER': 'ORDER', 'SPECTACLE ORDER': 'ORDER',
  INVOICE: 'INVOICE', SALES_INVOICE: 'INVOICE', 'TAX INVOICE': 'INVOICE', BILL: 'INVOICE',
  QUOTATION: 'QUOTATION', QUOTE: 'QUOTATION', ESTIMATE: 'QUOTATION',
};

const normKind = (v) => KIND_ALIASES[String(v || '').trim().toUpperCase()] || '';

/**
 * 'ORDER' | 'INVOICE' | 'QUOTATION' for any shape a sales document comes in — a New Sale
 * snapshot (docType 'Order'), an Orders-list row (documentType 'ORDER'), an API row
 * (document_type) — falling back to the number prefix (ORD- / QTN- / INV-), then INVOICE.
 */
export function salesDocKind(doc = {}) {
  const d = doc || {};
  const explicit = normKind(d.documentType) || normKind(d.document_type) || normKind(d.docType);
  if (explicit) return explicit;
  const number = String(d.invoiceNumber || d.invoice_number || d.number || d.id || '').toUpperCase();
  if (/^ORD[-/]/.test(number)) return 'ORDER';
  if (/^(QTN|QT|QUO)[-/]/.test(number)) return 'QUOTATION';
  return 'INVOICE';
}

export const salesReceiptTitle = (doc) => SALES_RECEIPT_TITLES[salesDocKind(doc)];

/** "Order" / "Invoice" / "Quotation" — for "Order Saved", "Send Invoice to WhatsApp"… */
export const salesKindLabel = (kindOrDoc) => {
  const kind = typeof kindOrDoc === 'string' ? (normKind(kindOrDoc) || 'INVOICE') : salesDocKind(kindOrDoc);
  return kind.charAt(0) + kind.slice(1).toLowerCase();
};

/** Has the order / bill been handed over (Mark as Delivered, or billed on delivery)? */
export function isDeliveredDoc(doc = {}) {
  const d = doc || {};
  const stage = String(d.fulfillmentStatus || d.fulfillment_status || d.status || '').trim().toLowerCase();
  return stage.startsWith('delivered') || stage === 'collected';
}
