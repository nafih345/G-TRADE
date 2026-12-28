// Mixed spectacle orders: a frame sold from the shelf + a lens ordered from the lab, on one Order.
//
// The frame is never sent to the lab (backend lens_orders.order_requirements only takes lens
// lines). An open Order does not deduct stock; it holds the frame (lens_orders.reserved_frames,
// Stock Overview "Ordered") until the Order is billed. Billing (Order -> Invoice, the settlement
// pop-up) turns frame + lens into one invoice, deducts both and keeps the advance.
// Pure rules shared by New Sale, Sales > Orders and the Lenses queue.

export const MIXED_ORDER_MESSAGE = 'Frame in stock – ready; Lens on order. Convert both to a single Invoice upon lens arrival.';

export const LINE_STATUS = {
  IN_STOCK: { code: 'IN_STOCK', label: 'In Stock (Ready)', color: 'success' },
  LENS_IN_STOCK: { code: 'LENS_IN_STOCK', label: 'Lens - In Stock', color: 'success' },
  LENS_TO_ORDER: { code: 'LENS_TO_ORDER', label: 'Lens - To Order', color: 'warning' },
  OUT_OF_STOCK: { code: 'OUT_OF_STOCK', label: 'Out of Stock', color: 'error' },
};

const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

/** A service / fee line — no stock, no badge. */
export function isServiceLine(row) {
  const t = String(row?.itemType || row?.item_type || '').toUpperCase();
  return t === 'SERVICE' || t === 'EYE_TEST_FEE' || String(row?.category || '').toUpperCase() === 'SERVICE';
}

/** A spectacle lens line (New Sale row with lens details, or a saved line sold by Pair / Piece). */
export function isLensLine(row) {
  if (!row) return false;
  if (row.lens) return true;
  const unit = String(row.sellingUnit || row.selling_unit || '').toUpperCase();
  if (unit === 'PAIR' || unit === 'PIECE') return true;
  const t = String(row.itemType || row.item_type || '').toUpperCase();
  return t === 'LENS' || /lens/i.test(String(row.category || row.category_name || ''));
}

/**
 * Units of `productId` held by OTHER open orders, from GET reserved-stock rows
 * ({kind, product, units, sales_order, customer}). The order being edited / billed doesn't count, nor
 * does a frame on the same patient's own order. A lens does: it was bought for that order, and is
 * billed from it, not on a second bill.
 */
export function heldForOthers(reserved, productId, { orderId = '', customerId = '' } = {}) {
  if (!productId || !Array.isArray(reserved)) return 0;
  return reserved
    .filter((r) => String(r.product) === String(productId)
      && String(r.sales_order) !== String(orderId || '')
      && !(r.kind !== 'LENS' && customerId && String(r.customer || '') === String(customerId)))
    .reduce((a, r) => a + (num(r.units) || 0), 0);
}

/**
 * Status of one New Sale line, or null for services / lines with no stock figure.
 * `available` = the shelf stock this sale may use (on hand − held for other orders).
 *   frame / accessory: In Stock (Ready) when the shelf covers the qty, else Out of Stock;
 *   lens: Lens - In Stock when the shelf covers it, else Lens - To Order (bought from the lab).
 */
export function lineFulfilment(row, available) {
  if (!row || isServiceLine(row)) return null;
  const qty = Math.max(1, num(row.qty) || 1);
  const stock = num(available);
  if (isLensLine(row)) {
    return stock !== null && stock >= qty ? LINE_STATUS.LENS_IN_STOCK : LINE_STATUS.LENS_TO_ORDER;
  }
  if (!row.productId && !row.product) return null; // custom typed line, not a stocked product
  if (stock === null) return null;
  return stock >= qty ? LINE_STATUS.IN_STOCK : LINE_STATUS.OUT_OF_STOCK;
}

/**
 * Whole-bill view of the line statuses: { frameReady, lensToOrder, mixed, frameShort }.
 * `mixed` = an in-stock frame/accessory together with a lens still to be ordered — the case
 * that must be saved as one Spectacle Order and billed as one invoice when the lens arrives.
 */
export function spectacleOrderSummary(statuses = []) {
  const codes = statuses.filter(Boolean).map((s) => s.code || s);
  const frameReady = codes.includes('IN_STOCK');
  const frameShort = codes.includes('OUT_OF_STOCK');
  const lensToOrder = codes.includes('LENS_TO_ORDER');
  return { frameReady, frameShort, lensToOrder, mixed: frameReady && lensToOrder };
}

/**
 * Indicator for a saved order. From a Lenses-queue row (frame_status + queue_status) when given,
 * else from the order's own lines. Returns { mixed, message, tone } or null when the order is
 * not a frame + lens order still waiting for its lens.
 */
export function savedOrderIndicator(order, queueRow = null) {
  if (!order && !queueRow) return null;
  const billed = queueRow ? queueRow.billed
    : String(order?.documentType || order?.document_type || '').toUpperCase() === 'INVOICE';
  if (billed) return null;
  let hasFrame;
  let hasLens;
  let lensReady = false;
  let frameShort = false;
  if (queueRow) {
    hasFrame = (queueRow.frames || []).length > 0;
    hasLens = (queueRow.lenses || []).length > 0;
    lensReady = ['READY', 'IN_STOCK'].includes(queueRow.queue_status);
    frameShort = queueRow.frame_status === 'SHORT';
  } else {
    const items = (order?.items || []).filter((it) => !isServiceLine(it));
    hasLens = items.some(isLensLine);
    hasFrame = items.some((it) => !isLensLine(it) && (it.productId || it.product));
    if (!items.length) {
      hasFrame = Boolean(order?.frame);
      hasLens = Boolean(order?.lens);
    }
    // Sales > Orders rows carry the lab stage, not the queue status: 'Ready for Delivery' is set
    // once the lens is in stock for this order (lens_orders.STAGE_READY).
    const stage = String(order?.fulfillment_status || (typeof order?.status === 'string' ? order.status : '') || '');
    lensReady = /ready for (delivery|collection)/i.test(stage);
  }
  if (!hasFrame || !hasLens) return null;
  if (lensReady) {
    return { mixed: true, tone: 'success', message: 'Frame and lens are both ready – convert to a single Invoice.' };
  }
  if (frameShort) {
    return { mixed: true, tone: 'warning', message: 'Frame out of stock; Lens on order. Convert both to a single Invoice once both are in.' };
  }
  return { mixed: true, tone: 'info', message: MIXED_ORDER_MESSAGE };
}

/** Bill Designer document type to print a saved sales document with. */
export const printDocTypeFor = (doc) => {
  const t = String(doc?.document_type || doc?.documentType || '').toUpperCase();
  if (t === 'ORDER') return 'ORDER_BILL';
  if (t === 'QUOTATION') return 'QUOTATION';
  return 'SALES_INVOICE';
};

// Per-device switch: print the Order / Rx straight away after an Order is saved in New Sale.
// The printer belongs to the device, so it is a local preference (never synced).
export const AUTO_PRINT_ORDER_KEY = 'gtrade.autoPrintOrderAfterSave';
export function readAutoPrintOrder(storage = globalThis.localStorage) {
  try { return storage?.getItem(AUTO_PRINT_ORDER_KEY) === '1'; } catch { return false; }
}
export function writeAutoPrintOrder(on, storage = globalThis.localStorage) {
  try { storage?.setItem(AUTO_PRINT_ORDER_KEY, on ? '1' : '0'); } catch { /* private mode: not remembered */ }
}
