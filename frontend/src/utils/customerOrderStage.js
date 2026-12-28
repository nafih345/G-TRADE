// Where a customer's lens order stands, in the words the shop uses:
//   Order Created → Awaiting Purchase → Purchase Ordered → Partially Received → Received →
//   Reserved for Customer → Awaiting Collection → Invoice Converted → Completed
// and, for an invoice undone with "Convert Invoice to Order", Converted Back to Order /
// Invoice Reversed. Facts come from the server (list rows + the Lenses queue); this only names them.

const STAGES = {
  ORDER_CREATED: { label: 'Order Created', color: 'default' },
  AWAITING_PURCHASE: { label: 'Awaiting Purchase', color: 'warning' },
  PURCHASE_ORDERED: { label: 'Purchase Ordered', color: 'info' },
  PARTIALLY_RECEIVED: { label: 'Partially Received', color: 'secondary' },
  RECEIVED: { label: 'Received', color: 'secondary' },
  RESERVED: { label: 'Reserved for Customer', color: 'success' },
  AWAITING_COLLECTION: { label: 'Awaiting Collection', color: 'success' },
  INVOICE_CONVERTED: { label: 'Invoice Converted', color: 'primary' },
  CONVERTED_BACK: { label: 'Converted Back to Order', color: 'warning' },
  COMPLETED: { label: 'Completed', color: 'success' },
  CANCELLED: { label: 'Cancelled', color: 'error' },
};
export const ORDER_STAGES = STAGES;

const FROM_QUEUE = {
  PENDING_PURCHASE: 'AWAITING_PURCHASE',
  PURCHASE_PLACED: 'PURCHASE_ORDERED',
  PARTIALLY_RECEIVED: 'PARTIALLY_RECEIVED',
  RECEIVED_NOT_STOCKED: 'RECEIVED',
  READY: 'RESERVED',
  IN_STOCK: 'RESERVED',
  DELIVERED: 'COMPLETED',
};

const type = (d) => String(d?.documentType || d?.document_type || '').toUpperCase();
const isDelivered = (d) => Boolean(d?.deliveredAt || d?.delivered_at)
  || /^delivered/i.test(String(d?.fulfillment_status || d?.status || ''));

/** {code, label, color} for a Sales row (`queueRow` = its Lenses-queue row), or null when a plain
 *  invoice / quotation has no order history to show. */
export function customerOrderStage(doc, queueRow = null) {
  if (!doc) return null;
  const as = (code) => ({ code, ...STAGES[code] });
  if (doc.reversal) return as('CONVERTED_BACK');
  if (String(doc.docStatus || '').toUpperCase() === 'CANCELLED') return as('CANCELLED');
  if (type(doc) === 'QUOTATION') return null;
  if (type(doc) === 'INVOICE') {
    const fromOrder = doc.sourceOrderNumber || doc.source_order_number || doc.orderStatus || doc.order_status;
    if (!fromOrder) return null;
    return as(isDelivered(doc) ? 'COMPLETED' : 'INVOICE_CONVERTED');
  }
  if (isDelivered(doc)) return as('COMPLETED');
  if (/ready for collection/i.test(String(doc.fulfillment_status || doc.status || ''))) return as('AWAITING_COLLECTION');
  if (queueRow) return as(FROM_QUEUE[queueRow.queue_status] || 'ORDER_CREATED');
  return as('ORDER_CREATED');
}

/** May this row still be edited / billed / paid? A converted-back invoice is history. */
export const isReversedInvoice = (doc) => Boolean(doc?.reversal);

export const RESERVED_FOR_OTHER = "This lens is reserved for another customer's order. A separate customer order is required.";
export const LENS_NOT_ON_SHELF = 'This lens is not in stock. A customer order is required: it will be ordered from the supplier and billed when it arrives.';

/** Codes the server uses when lens stock belongs to somebody else's order. */
export const isLensHoldError = (code) => code === 'lens_reserved' || code === 'lens_committed';

/**
 * Why a lens line can't go on a tax invoice now, or '' when it can.
 *   onHand   physical stock (null = unknown: the server decides)
 *   held     units held for other open orders
 *   ownOrder number of this customer's own open order holding it
 */
export function lensNeedsOrder({ qty = 1, onHand, held = 0, ownOrder = '' }) {
  if (onHand === null || onHand === undefined || onHand === '') return '';
  const need = Math.max(1, Number(qty) || 1);
  const stock = Number(onHand) || 0;
  if (stock - held >= need) return '';
  if (stock >= need && held > 0) {
    return ownOrder
      ? `This lens is held for this customer's own order ${ownOrder}. Bill that order (Orders → Convert to Invoice) instead of making a new invoice.`
      : RESERVED_FOR_OTHER;
  }
  return LENS_NOT_ON_SHELF;
}
