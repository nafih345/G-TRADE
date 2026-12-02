// Run: npm run test:sales-whatsapp   (Node's built-in test runner)
// Sales → Send to WhatsApp: ORDER / INVOICE / QUOTATION RECEIPT titles (no "Tax"), no delivery-day
// promises on orders, the Convert-to-Invoice and Delivered messages, and the printed bill titles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publishBusinessPrefs } from '../localeFormat.js';
import {
  buildSalesReceiptPdf, buildSalesShare, buildSalesWhatsAppMessage, customerWhatsAppNumber, itemsText,
  paidSummary, salesPdfFileName, salesReceiptRecord,
} from '../salesWhatsApp.js';
import { ORDER_PLACED_NOTICE, salesDocKind, salesReceiptTitle, isDeliveredDoc } from '../salesReceipt.js';
import { buildInvoiceWhatsAppMessage } from '../whatsappInvoice.js';
import { toBillModel } from '../../billing/documentAdapters.js';

const INR = { preferences: { country: 'IN', base_currency: 'INR', number_format: 'INDIAN', currency_decimals: 2, date_format: 'DD/MM/YYYY' }, currency_symbol: '₹' };
publishBusinessPrefs(INR);

const store = { display_name: 'Main Company', phone: '0484 123456', address: 'MG Road', city: 'Kochi' };
const latin1 = (bytes) => Array.from(bytes, (b) => String.fromCharCode(b)).join('');
const DELIVERY_DAYS = /ready in|\d+\s*(working\s*)?days?|days? delivery/i;

// A New Sale snapshot (lastCompletedOrder) for an order with an advance.
const order = {
  id: '6f1e2d3c-4b5a-4c6d-8e7f-9a0b1c2d3e4f', invoiceNumber: 'ORD-2026-0005', docType: 'Order', date: '2026-12-02',
  deliveryDate: '2026-12-05', customerName: 'Nuhman', customerPhone: '98470 22222', fulfillmentStatus: 'Order Received',
  items: [
    { item: 'Ray Frame', category: 'FRAME', qty: 1, price: 400, total: 400 },
    { item: 'Blue Cut Lens', itemType: 'LENS', category: 'LENS', qty: 1, price: 200, total: 200, power: 'RE -1.25 / LE -1.00' },
  ],
  netTotal: 600, totalPaidAmount: 100, balanceDue: 500, paymentMode: 'Cash',
};
const invoice = { ...order, invoiceNumber: 'INV-2026-0012', docType: 'Invoice', fulfillmentStatus: undefined, totalPaidAmount: 600, balanceDue: 0, paymentMode: 'UPI' };
const quotation = { ...order, invoiceNumber: 'QTN-2026-0003', docType: 'Quotation', totalPaidAmount: 0, balanceDue: 600 };
// Orders-list row shape (normalizeSalesRow) after Convert to Invoice + Mark as Delivered.
const deliveredRow = {
  id: order.id, invoiceNumber: 'ORD-2026-0005', documentType: 'INVOICE', customer: 'Nuhman', customerName: 'Nuhman',
  phone: '9847022222', total: 600, paidAmount: 600, balanceDue: 0, status: 'Delivered', deliveredAt: '2026-12-06',
  paymentMethod: 'Cash', items: order.items,
};

test('document kind and receipt title follow the document type, never "Tax Invoice"', () => {
  assert.equal(salesDocKind(order), 'ORDER');
  assert.equal(salesDocKind({ documentType: 'QUOTATION' }), 'QUOTATION');
  assert.equal(salesDocKind({ document_type: 'INVOICE' }), 'INVOICE');
  assert.equal(salesDocKind({ invoiceNumber: 'ORD-2026-0001' }), 'ORDER');
  assert.equal(salesDocKind({ invoiceNumber: 'QTN-2026-0001' }), 'QUOTATION');
  assert.equal(salesDocKind({}), 'INVOICE');
  assert.equal(salesReceiptTitle(order), 'ORDER RECEIPT');
  assert.equal(salesReceiptTitle(invoice), 'INVOICE RECEIPT');
  assert.equal(salesReceiptTitle(quotation), 'QUOTATION RECEIPT');
  assert.ok(isDeliveredDoc(deliveredRow));
  assert.ok(!isDeliveredDoc(order));
});

test('printed / PDF bills (Bill Designer) use ORDER / INVOICE / QUOTATION RECEIPT', () => {
  assert.equal(toBillModel(order, 'SALES_INVOICE').document.title, 'ORDER RECEIPT');
  assert.equal(toBillModel(invoice, 'SALES_INVOICE').document.title, 'INVOICE RECEIPT');
  assert.equal(toBillModel(quotation, 'SALES_INVOICE').document.title, 'QUOTATION RECEIPT');
  assert.equal(toBillModel(quotation, 'QUOTATION').document.title, 'QUOTATION RECEIPT');
  assert.equal(toBillModel({ items: [] }, 'SALES_INVOICE').document.title, 'INVOICE RECEIPT');
  // Other documents keep their own titles.
  assert.equal(toBillModel({}, 'ORDER_BILL').document.title, 'ORDER / JOB SLIP');
});

test('an open order prints as placed, with the notify notice and no delivery date', () => {
  const doc = toBillModel(order, 'SALES_INVOICE').document;
  assert.equal(doc.deliveryDate, '');
  assert.equal(doc.status, 'Order Confirmed / Placed');
  assert.ok(doc.notes.startsWith(ORDER_PLACED_NOTICE));
  // Once handed over, the real hand-over date prints.
  const delivered = toBillModel({ ...order, fulfillmentStatus: 'Delivered', deliveredAt: '2026-12-06' }, 'SALES_INVOICE').document;
  assert.equal(delivered.deliveryDate, '2026-12-06');
  assert.ok(!delivered.notes.includes(ORDER_PLACED_NOTICE));
  // An invoice keeps its delivery date as before.
  assert.equal(toBillModel(invoice, 'SALES_INVOICE').document.deliveryDate, '2026-12-05');
});

test('order WhatsApp message: order details, advance / balance, placed notice, no delivery days', () => {
  const m = buildSalesWhatsAppMessage(order, store);
  assert.match(m, /^Hello Nuhman,/);
  assert.match(m, /Your \*ORDER RECEIPT\* is attached above/);
  for (const needle of ['- Order No: ORD-2026-0005', '- Customer: Nuhman', '- Frame: Ray Frame', '- Lens: Blue Cut Lens',
    '- Total Amount: ₹600.00', '- Advance Paid: ₹100.00', '- Balance Due: ₹500.00', '- Status: Order Confirmed / Placed',
    ORDER_PLACED_NOTICE, '*Main Company*']) {
    assert.ok(m.includes(needle), needle);
  }
  assert.doesNotMatch(m, /tax/i);
  assert.doesNotMatch(m, DELIVERY_DAYS);
});

test('invoice and quotation WhatsApp messages', () => {
  const inv = buildSalesWhatsAppMessage(invoice, store);
  assert.match(inv, /Your \*INVOICE RECEIPT\* is attached above/);
  for (const needle of ['- Invoice No: INV-2026-0012', '- Items: Frame: Ray Frame / Lens: Blue Cut Lens', '- Total Amount: ₹600.00',
    '- Paid: ₹600.00 (UPI)', '- Balance Due: ₹0.00 (PAID)', 'Ph: 0484 123456']) {
    assert.ok(inv.includes(needle), needle);
  }
  assert.doesNotMatch(inv, /tax/i);
  const q = buildSalesWhatsAppMessage(quotation, store);
  assert.match(q, /\*QUOTATION RECEIPT\*/);
  assert.ok(q.includes('- Quoted Amount: ₹600.00'));
  assert.doesNotMatch(q, /tax|balance due/i);
});

test('Convert Order to Invoice: the invoice message says the order was billed', () => {
  const converted = { ...order, docType: 'Invoice', totalPaidAmount: 300, balanceDue: 300 };
  const m = buildSalesWhatsAppMessage(converted, store, { event: 'converted' });
  assert.match(m, /Your order \(ORD-2026-0005\) at Main Company has been billed\. Your \*INVOICE RECEIPT\* is attached above\./);
  assert.ok(m.includes('- Balance Due: ₹300.00 (PARTIALLY PAID)'));
  assert.equal(salesPdfFileName(converted), 'Invoice_Receipt_ORD-2026-0005_Nuhman.pdf');
});

test('Delivered: the exact delivery & invoice summary', () => {
  const m = buildSalesWhatsAppMessage(deliveredRow, store);   // delivered rows default to the delivered message
  assert.equal(m, [
    'Hello Nuhman,',
    'Your order (ORD-2026-0005) from Main Company has been *DELIVERED*!',
    '',
    '*Delivery & Invoice Summary:*',
    '- Customer: Nuhman',
    '- Items: Frame: Ray Frame / Lens: Blue Cut Lens',
    '- Status: Delivered',
    '- Total Amount: ₹600.00 (Paid via Cash)',
    '',
    'Your Invoice Receipt PDF is attached above. Thank you for choosing Main Company!',
  ].join('\n'));
  const part = salesReceiptRecord({ ...deliveredRow, paidAmount: 400, balanceDue: 200 });
  assert.equal(paidSummary(part), 'Paid ₹400.00 via Cash, Balance ₹200.00');
  assert.equal(paidSummary(salesReceiptRecord({ ...deliveredRow, paidAmount: 0, balanceDue: 600 })), 'Unpaid');
  assert.equal(itemsText(salesReceiptRecord({ ...deliveredRow, items: [{ item: 'Cleaning Kit', category: 'ACCESSORY', total: 50 }] })), 'Cleaning Kit');
});

test('currency follows the store (QAR), never a hard-coded rupee', () => {
  publishBusinessPrefs({ preferences: { country: 'QA', base_currency: 'QAR', number_format: 'INTERNATIONAL', currency_decimals: 2 }, currency_symbol: 'QAR' });
  try {
    const m = buildSalesWhatsAppMessage(deliveredRow, store);
    assert.ok(m.includes('- Total Amount: QAR 600.00 (Paid via Cash)'), m);
    assert.doesNotMatch(m, /₹|Rs\./);
    assert.equal(customerWhatsAppNumber({ customerPhone: '5512 3456' }), '97455123456');
    assert.ok(latin1(buildSalesReceiptPdf(deliveredRow, store)).includes('QAR 600.00'));
  } finally {
    publishBusinessPrefs(INR);
  }
});

test('receipt PDFs: titles without "Tax", order notice, no delivery days', () => {
  const o = latin1(buildSalesReceiptPdf(order, store));
  assert.ok(o.startsWith('%PDF'));
  for (const needle of ['MAIN COMPANY', 'ORDER RECEIPT', 'ORDER PLACED', 'ORD-2026-0005', 'Nuhman', 'Ray Frame', 'Blue Cut Lens',
    'RE -1.25 / LE -1.00', 'Advance Paid', 'Rs. 100.00', 'Balance Due', 'Rs. 500.00', 'Order Confirmed / Placed',
    'We will notify you as soon as your product arrives', 'For Main Company']) {
    assert.ok(o.includes(needle), needle);
  }
  assert.doesNotMatch(o, /TAX INVOICE/i);
  assert.doesNotMatch(o, DELIVERY_DAYS);
  assert.doesNotMatch(o, /05\/12\/2026/);       // the New Sale delivery date is not printed on an open order

  const i = latin1(buildSalesReceiptPdf(invoice, store));
  assert.ok(i.includes('INVOICE RECEIPT') && i.includes('Payment Status:') && i.includes('PAID'));
  assert.doesNotMatch(i, /TAX INVOICE/i);
  const q = latin1(buildSalesReceiptPdf(quotation, store));
  assert.ok(q.includes('QUOTATION RECEIPT') && q.includes('Quoted Amount') && q.includes('not a bill'));
  assert.doesNotMatch(q, /TAX INVOICE|Balance Due/i);
  const d = latin1(buildSalesReceiptPdf(deliveredRow, store));
  assert.ok(d.includes('INVOICE RECEIPT') && d.includes('DELIVERED') && d.includes('Delivered on 06/12/2026'));
});

test('share bundle: customer number, wa.me link, file name per document type', () => {
  const s = buildSalesShare(order, store);
  assert.equal(s.phone, '919847022222');
  assert.equal(s.kind, 'ORDER');
  assert.equal(s.fileName, 'Order_Receipt_ORD-2026-0005_Nuhman.pdf');
  assert.ok(s.waUrl.startsWith('https://wa.me/919847022222?text=Hello%20Nuhman'));
  assert.equal(buildSalesShare(quotation, store).fileName, 'Quotation_Receipt_QTN-2026-0003_Nuhman.pdf');
  assert.equal(buildSalesShare(deliveredRow, store, { event: 'delivered' }).title, 'INVOICE RECEIPT');
});

test('the Alt+W / preview text share uses the same caption (no "TAX INVOICE RECEIPT")', () => {
  const { message, cleanPhone } = buildInvoiceWhatsAppMessage(order, null, { name: 'Main Company', phone: '' });
  assert.match(message, /\*ORDER RECEIPT\*/);
  assert.doesNotMatch(message, /TAX INVOICE/i);
  assert.doesNotMatch(message, DELIVERY_DAYS);
  assert.equal(cleanPhone, '919847022222');
});
