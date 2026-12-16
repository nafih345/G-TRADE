// Optical order & prescription prints and the order lifecycle status, shared by Sales > Orders,
// Sales > Orders > Lenses, New Sale (after saving) and the customer's Prescription History.
//
// Every print goes through the one bill engine (billing/printBill) with the template the Bill &
// Invoice Designer assigns to its document type, so A4 / A5 / 80 mm follow the designer in the
// browser and in the desktop app alike, with no cloud dependency (the local server serves the
// document, the template and the logo):
//   LENS_ORDER   — Lens Order Confirmation       ORDER_BILL   — Sales Order / job slip
//   PRESCRIPTION — Prescription / Rx            ORDER_RX     — Order + Prescription (combined)
import axios from 'axios';
import { printBill, openPendingPrintWindow } from '../billing/printBill';
import { printSavedOrder } from './printOrderRx';

import {
  ORDER_STATUSES, ORDER_PRINTS, orderStatusMeta, orderStatusOf, hasOrderLifecycle,
} from './orderStatus.js';

export { ORDER_STATUSES, ORDER_PRINTS, orderStatusMeta, orderStatusOf, hasOrderLifecycle };

const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));

/**
 * Print a saved order / bill as `documentType`. Call it straight from the click handler (the
 * print window opens before the fetch, so it is never blocked as a pop-up).
 */
export function printOrderAs(order, documentType, { onError } = {}) {
  const id = order?.id;
  if (isUuid(id)) return printSavedOrder(id, { documentType, fallbackDoc: order, onError });
  return printBill({ doc: order, documentType });
}

/** Print one Prescription History entry (a saved record or an eye test row). */
export function printPrescriptionRecord(record) {
  const win = openPendingPrintWindow();
  return printBill({ doc: { ...record, kind: record?.kind || 'RECORD' }, documentType: 'PRESCRIPTION', printWindow: win });
}

export async function setOrderStatus(id, status, note = '') {
  const res = await axios.post(`/api/sales/invoices/${id}/order-status/`, { status, note });
  return res.data;
}

export async function fetchOrderHistory(id) {
  const res = await axios.get(`/api/sales/invoices/${id}/order-history/`);
  return res.data;
}

/** The prescription saved with an order (its CustomerPrescription record), else the bill's own Rx. */
export async function fetchOrderPrescription(order) {
  const id = order?.id;
  if (!isUuid(id)) return { source: 'screen', doc: order };
  try {
    const res = await axios.get(`/api/sales/prescriptions/?invoice=${id}`);
    const rows = Array.isArray(res.data) ? res.data : (res.data?.results || []);
    if (rows.length) return { source: 'record', doc: rows[0] };
  } catch { /* fall back to the bill */ }
  const inv = await axios.get(`/api/sales/invoices/${id}/`).then((r) => r.data).catch(() => order);
  return { source: 'bill', doc: inv };
}

export async function fetchPrescriptionHistory(customerId) {
  const res = await axios.get(`/api/sales/prescriptions/history/?customer=${encodeURIComponent(customerId)}`);
  return res.data;
}

export async function createPrescription(body) {
  const res = await axios.post('/api/sales/prescriptions/', body);
  return res.data;
}
