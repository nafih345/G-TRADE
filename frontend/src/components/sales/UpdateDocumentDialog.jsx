import React, { useEffect, useRef, useState } from 'react';
import {
  Dialog, DialogTitle, DialogContent, DialogActions, Divider, Grid,
  TextField, MenuItem, Button, Typography, Chip
} from '@mui/material';
import {
  Save as SaveIcon, LocalShipping as DeliveryIcon
} from '@mui/icons-material';
import { paymentStatusOf, rowNetAmount } from '../../utils/salesDocStatus';

// Lab / delivery workflow stages — kept in sync with OrdersManagerView.labStages.
const PIPELINE_STAGES = [
  'Order Received',
  'Pending Supplier Purchase', // New Sale: a lens not on the shelf, to be bought from a supplier
  'In Lab Processing',
  'Awaiting Remaining Lens', // Lens PO: some of the order's lenses have arrived
  'Lens Arrived',            // Lens PO: every lens is in — ready for fitting
  'Ready for Delivery',      // Lens PO's Purchase Entry: the lenses are in stock for this order
  'Frame Mounting',
  'Quality Control',
  'Ready for Collection',
  'Delivered'
];

import PaymentModeDetails from '../common/PaymentModeDetails';
import PaymentHistoryPanel from './PaymentHistoryPanel';
import ConvertInvoiceToOrder from './ConvertInvoiceToOrder';
import { needsBank } from '../../utils/paymentModes';
import { formatCurrency, formatDate } from '../../utils/localeFormat.js';
import { Table, TableBody, TableCell, TableHead, TableRow, Box } from '@mui/material';

const isBackendUuid = (id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id || ''));

const PAYMENT_METHODS = ['Cash', 'Card', 'UPI', 'Bank', 'Credit'];

const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

const todayStr = () => new Date().toISOString().split('T')[0];

/**
 * Quick "Update" dialog for a Sales > Orders row (Order / Invoice / Quotation) — payment
 * state and lab/delivery status only. `doc` is the table row; `fullDoc` (optional) is the
 * backend detail. `onSave(patch)` receives a normalised patch the parent maps to the API.
 */
export default function UpdateDocumentDialog({ open, docView, doc, fullDoc, onClose, onSave, onPaymentsChanged, onConvertedToOrder }) {
  const [form, setForm] = useState(null);
  // Guards the init effect so a late-arriving `fullDoc` (async fetch) never wipes edits the
  // user already made in the open dialog. We only build the form fresh once per opened row.
  const initedFor = useRef(null);
  // Payments changed while the dialog is open: what "Convert Invoice to Order" would do changed too.
  const [paymentsRev, setPaymentsRev] = useState(0);

  useEffect(() => {
    if (!open || !doc) { initedFor.current = null; return; }
    if (initedFor.current === (doc.id || doc.invoiceNumber)) return;
    initedFor.current = doc.id || doc.invoiceNumber;

    const src = fullDoc || {};
    // Net payable — what "Paid" is measured against.
    const total = rowNetAmount(doc) || num(src.net_amount ?? src.total_amount ?? 0);
    const paidAmount = num(doc.paidAmount ?? doc.totalPaidAmount ?? src.paid_amount ?? 0);

    setForm({
      total,
      paidAmount,
      paymentMethod: doc.paymentMethod || doc.paymentMode || src.payment_method || 'Cash',
      bankAccount: '',
      pipelineStatus:
        doc.status || doc.fulfillmentStatus || src.fulfillment_status || 'Order Received',
      deliveredAt: doc.deliveredAt || src.delivered_at || '',
      fulfillmentNotes: doc.fulfillmentNotes || src.fulfillment_notes || '',
      origPaid: paidAmount
    });
  }, [open, doc, fullDoc]);

  if (!open || !form) return null;

  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const isQuotation = docView === 'QUOTATION';
  // A bill saved in the database: its payments are the saved receipts (Payment History below) —
  // corrected or added one by one there, never by overwriting Total Paid here.
  const savedBill = isBackendUuid(doc.id);
  // An invoice already converted back to an order is kept for the record: nothing here can change it.
  const reversal = doc.reversal || fullDoc?.reversal || null;
  if (reversal) {
    return (
      <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth PaperProps={{ sx: { borderRadius: 3 } }}>
        <DialogTitle sx={{ fontWeight: 800 }}>Invoice — {doc.invoiceNumber || doc.id}</DialogTitle>
        <DialogContent dividers>
          <InvoiceDetailsSection doc={doc} fullDoc={fullDoc} />
          <ConvertInvoiceToOrder invoiceId={doc.id} />
        </DialogContent>
        <DialogActions sx={{ p: 2.5 }}><Button variant="contained" onClick={onClose}>Close</Button></DialogActions>
      </Dialog>
    );
  }

  const balance = Math.max(0, num(form.total) - num(form.paidAmount));
  const balanceSettled = num(form.total) > 0 && balance <= 0;
  // Always follows the amounts: Paid = Total Paid covers the net payable, Partially Paid = some of
  // it, Unpaid = nothing. (It used to be a free choice, so a bill could say "Paid" with money due.)
  const payStatus = paymentStatusOf(form.total, form.paidAmount);

  // "Balance" toggle — Fully Paid sets paid = total; Outstanding reverts to the amount the
  // document was opened with.
  const setBalanceSettled = (settled) => {
    if (settled) {
      set({ paidAmount: num(form.total) });
    } else {
      set({ paidAmount: form.origPaid >= num(form.total) && num(form.total) > 0 ? 0 : form.origPaid });
    }
  };

  const handleSave = () => {
    if (savedBill) {
      // Payments were saved by the Payment Details section itself; this saves the delivery side only.
      const patch = {};
      if (!isQuotation) {
        patch.status = form.pipelineStatus;
        patch.deliveredAt = form.pipelineStatus === 'Delivered' && !form.deliveredAt
          ? todayStr()
          : (form.deliveredAt || null);
        patch.fulfillmentNotes = (form.fulfillmentNotes || '').trim();
      }
      onSave(patch);
      return;
    }
    const patch = {
      paymentStatus: payStatus.short,
      paidAmount: num(form.paidAmount),
      paymentMethod: form.paymentMethod,
      // Money newly collected in this update: recorded as its own receipt (method + bank), so
      // it reaches the books in the right account.
      paidDelta: Math.round((num(form.paidAmount) - num(form.origPaid)) * 100) / 100,
      bankAccount: needsBank(form.paymentMethod) ? (form.bankAccount || null) : null
    };
    if (!isQuotation) {
      patch.status = form.pipelineStatus;
      patch.deliveredAt = form.pipelineStatus === 'Delivered' && !form.deliveredAt
        ? todayStr()
        : (form.deliveredAt || null);
      patch.fulfillmentNotes = (form.fulfillmentNotes || '').trim();
    }
    onSave(patch);
  };

  return (
    <Dialog open={open} onClose={onClose} maxWidth={savedBill ? 'md' : 'sm'} fullWidth PaperProps={{ sx: { borderRadius: 3 } }}>
      <DialogTitle sx={{ fontWeight: 800, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        Update {isQuotation ? 'Quotation' : docView === 'ORDER' ? 'Order' : 'Invoice'} — {doc.invoiceNumber || doc.id}
        <Chip label={form.pipelineStatus} size="small" color="primary" sx={{ fontWeight: 700 }} />
      </DialogTitle>
      <Divider />
      <DialogContent sx={{ py: 3 }}>
        {savedBill && (
          <>
            <InvoiceDetailsSection doc={doc} fullDoc={fullDoc} />
            <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 1.5 }}>B. Payment Details — Payment History</Typography>
            <PaymentHistoryPanel invoiceId={doc.id} invoiceRef={doc.invoiceNumber || ''}
              onChanged={(history) => {
                const s = history?.summary || {};
                set({ paidAmount: parseFloat(s.total_paid) || 0, origPaid: parseFloat(s.total_paid) || 0 });
                onPaymentsChanged?.(history);
                setPaymentsRev((n) => n + 1);
              }} />
            <Box sx={{ mb: isQuotation ? 0 : 3 }} />
          </>
        )}
        {!savedBill && (<>
        {/* Payment */}
        <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 1.5 }}>Payment</Typography>
        <Grid container spacing={2}>
          <Grid item xs={12} sm={4}>
            <Typography variant="caption" color="text.secondary" display="block">Payment Status</Typography>
            <Chip label={payStatus.label} color={payStatus.color} size="small" sx={{ fontWeight: 800, mt: 0.5 }} />
          </Grid>
          <Grid item xs={12} sm={4}>
            <TextField fullWidth size="small" type="number" label="Total Paid" value={form.paidAmount}
              onChange={(e) => set({ paidAmount: e.target.value })} />
          </Grid>
          <Grid item xs={12} sm={4}>
            <TextField fullWidth size="small" select label="Method" value={form.paymentMethod}
              onChange={(e) => set({ paymentMethod: e.target.value })}>
              {PAYMENT_METHODS.map((m) => <MenuItem key={m} value={m}>{m}</MenuItem>)}
            </TextField>
          </Grid>
          {needsBank(form.paymentMethod) && (
            <Grid item xs={12} sm={8} sx={{ ml: { sm: 'auto' } }}>
              <PaymentModeDetails method={form.paymentMethod}
                bankAccount={form.bankAccount} onBankAccountChange={(id) => set({ bankAccount: id || '' })} />
            </Grid>
          )}
        </Grid>

        {/* Balance — paid or not */}
        <Grid container spacing={2} alignItems="center" sx={{ mt: 0.5, mb: isQuotation ? 0 : 3 }}>
          <Grid item xs={12} sm={5}>
            <TextField fullWidth size="small" select label="Balance"
              value={balanceSettled ? 'PAID' : 'DUE'}
              onChange={(e) => setBalanceSettled(e.target.value === 'PAID')}>
              <MenuItem value="DUE">Balance Outstanding</MenuItem>
              <MenuItem value="PAID">Balance Fully Paid</MenuItem>
            </TextField>
          </Grid>
          <Grid item xs={12} sm={7}>
            <Typography variant="body2" color={balance > 0 ? 'warning.main' : 'success.main'} fontWeight={700}>
              Total {formatCurrency(num(form.total))} · Paid {formatCurrency(num(form.paidAmount))} ·{' '}
              {balance > 0 ? `Balance Due ${formatCurrency(balance)}` : 'No balance due'}
            </Typography>
          </Grid>
        </Grid>
        </>)}

        {/* Fulfillment / delivery — not for quotations */}
        {!isQuotation && (
          <>
            <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 1.5 }}>Lab / Delivery Status</Typography>
            <Grid container spacing={2}>
              <Grid item xs={12} sm={4}>
                <TextField fullWidth size="small" select label="Pipeline Status" value={form.pipelineStatus}
                  onChange={(e) => set({ pipelineStatus: e.target.value })}>
                  {PIPELINE_STAGES.map((s) => <MenuItem key={s} value={s}>{s}</MenuItem>)}
                </TextField>
              </Grid>
              <Grid item xs={12} sm={4}>
                <TextField fullWidth size="small" type="date" label="Delivery Date" InputLabelProps={{ shrink: true }}
                  value={form.deliveredAt || ''} onChange={(e) => set({ deliveredAt: e.target.value })} />
              </Grid>
              <Grid item xs={12} sm={4}>
                <TextField fullWidth size="small" label="Notes (collected by / courier ref)" value={form.fulfillmentNotes}
                  onChange={(e) => set({ fulfillmentNotes: e.target.value })} />
              </Grid>
            </Grid>
            <Button
              size="small" startIcon={<DeliveryIcon />} sx={{ mt: 1.5, textTransform: 'none', fontWeight: 700 }}
              onClick={() => set({ pipelineStatus: 'Delivered', deliveredAt: form.deliveredAt || todayStr() })}
            >
              Mark as Delivered (today)
            </Button>
          </>
        )}
        {savedBill && docView === 'INVOICE' && (
          <Box sx={{ mt: 3 }}>
            <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 1 }}>D. Convert Invoice to Order</Typography>
            <ConvertInvoiceToOrder invoiceId={doc.id} invoiceRef={doc.invoiceNumber || ''} refreshKey={paymentsRev}
              onConverted={onConvertedToOrder} />
          </Box>
        )}
      </DialogContent>
      <DialogActions sx={{ p: 2.5 }}>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" startIcon={<SaveIcon />} onClick={handleSave} sx={{ fontWeight: 700 }}>
          Save Changes
        </Button>
      </DialogActions>
    </Dialog>
  );
}

const num2 = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

/** A. Invoice Details — read-only: what was billed (edit the bill itself in New Sale). */
function InvoiceDetailsSection({ doc, fullDoc }) {
  const src = fullDoc || {};
  const items = Array.isArray(src.items) ? src.items : [];
  const net = num2(src.net_amount ?? rowNetAmount(doc));
  const gross = items.reduce((s, it) => s + num2(it.quantity) * num2(it.unit_price), 0);
  const kv = (label, value) => (
    <Grid item xs={6} sm={3}>
      <Typography variant="caption" color="text.secondary" display="block">{label}</Typography>
      <Typography variant="body2" fontWeight={700}>{value || '—'}</Typography>
    </Grid>
  );
  return (
    <Box sx={{ mb: 3 }}>
      <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 1.5 }}>A. Invoice Details</Typography>
      <Grid container spacing={1.5} sx={{ mb: 1.5 }}>
        {kv('Number', src.invoice_number || doc.invoiceNumber)}
        {kv('Customer', src.customer_name || doc.customer || doc.customerName)}
        {kv('Date', (src.invoice_date || doc.date) ? formatDate(src.invoice_date || doc.date) : '')}
        {kv('Net Payable', formatCurrency(net))}
      </Grid>
      {!fullDoc && <Typography variant="caption" color="text.secondary">Loading the bill…</Typography>}
      {items.length > 0 && (
        <Table size="small" sx={{ '& td, & th': { px: 1 } }}>
          <TableHead>
            <TableRow>
              <TableCell sx={{ fontWeight: 800 }}>Product / Service</TableCell>
              <TableCell sx={{ fontWeight: 800 }} align="right">Qty</TableCell>
              <TableCell sx={{ fontWeight: 800 }} align="right">Price</TableCell>
              <TableCell sx={{ fontWeight: 800 }} align="right">Discount</TableCell>
              <TableCell sx={{ fontWeight: 800 }} align="right">Tax</TableCell>
              <TableCell sx={{ fontWeight: 800 }} align="right">Amount</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {items.map((it, i) => (
              <TableRow key={it.id || i}>
                <TableCell>{it.display_name || it.product_name || it.description || 'Item'}</TableCell>
                <TableCell align="right">{it.quantity}</TableCell>
                <TableCell align="right">{formatCurrency(num2(it.unit_price))}</TableCell>
                <TableCell align="right">{num2(it.discount_amount) ? formatCurrency(num2(it.discount_amount)) : '—'}</TableCell>
                <TableCell align="right">{num2(it.tax_amount) ? formatCurrency(num2(it.tax_amount)) : '—'}</TableCell>
                <TableCell align="right">{formatCurrency(num2(it.subtotal))}</TableCell>
              </TableRow>
            ))}
            <TableRow>
              <TableCell colSpan={3} sx={{ fontWeight: 800 }}>Gross Total {formatCurrency(gross)}</TableCell>
              <TableCell align="right" sx={{ fontWeight: 700 }}>{num2(src.discount_amount) ? formatCurrency(num2(src.discount_amount)) : '—'}</TableCell>
              <TableCell align="right" sx={{ fontWeight: 700 }}>{num2(src.tax_amount) ? formatCurrency(num2(src.tax_amount)) : '—'}</TableCell>
              <TableCell align="right" sx={{ fontWeight: 800 }}>{formatCurrency(net)}</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      )}
    </Box>
  );
}
