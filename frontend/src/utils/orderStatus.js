// Order lifecycle status (Invoice.order_status, backend sales/order_status.py) and the optical
// order / prescription print types. Pure module — no browser or network imports, so node --test
// can load it; utils/orderPrints.js re-exports it with the print and API helpers.
export const ORDER_STATUSES = [
  { value: 'DRAFT', label: 'Draft', color: 'default' },
  { value: 'ORDER_CONFIRMED', label: 'Order Confirmed', color: 'primary' },
  { value: 'STOCK_ORDERED', label: 'Stock Ordered', color: 'warning' },
  { value: 'PARTIALLY_RECEIVED', label: 'Partially Received', color: 'warning' },
  { value: 'FULLY_RECEIVED', label: 'Fully Received', color: 'info' },
  { value: 'READY_FOR_DELIVERY', label: 'Ready for Delivery', color: 'success' },
  { value: 'COMPLETED', label: 'Completed', color: 'success' },
  { value: 'CANCELLED', label: 'Cancelled', color: 'error' },
];
const BY_VALUE = Object.fromEntries(ORDER_STATUSES.map((s) => [s.value, s]));

export const orderStatusMeta = (value) => BY_VALUE[String(value || '').toUpperCase()] || null;

/** The order's lifecycle status, from an API row (order_status) or an Orders-list row (orderStatus). */
export function orderStatusOf(doc) {
  return String(doc?.order_status || doc?.orderStatus || '').toUpperCase();
}

/** True for a document that has an order lifecycle (an Order, or an Invoice that was one). */
export function hasOrderLifecycle(doc) {
  const type = String(doc?.document_type || doc?.documentType || '').toUpperCase();
  return type === 'ORDER' || !!orderStatusOf(doc);
}

export const ORDER_PRINTS = [
  { key: 'LENS_ORDER', label: 'Print Order (Lens Order Confirmation)', short: 'Order Confirmation' },
  { key: 'ORDER_BILL', label: 'Print Sales Order', short: 'Sales Order' },
  { key: 'PRESCRIPTION', label: 'Print Prescription (Rx)', short: 'Prescription' },
  { key: 'ORDER_RX', label: 'Print Order + Prescription', short: 'Order + Rx' },
];
