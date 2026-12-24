import React, { useEffect, useState } from 'react';
import axios from 'axios';
import {
  Alert, Box, Button, Checkbox, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
  FormControlLabel, TextField, Typography,
} from '@mui/material';
import { AssignmentReturn as BackIcon } from '@mui/icons-material';
import { apiErrorMessage } from '../../utils/apiError';
import { ensureEditAccess } from '../../utils/editPermissions';
import { formatCurrency } from '../../utils/localeFormat.js';
import { notify } from '../../utils/notify';

const when = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(); };

/** The record a converted-back invoice carries: who, when, why, and the order it became. */
function ReversalRecord({ reversal }) {
  if (!reversal) return null;
  const stock = (reversal.stock_restored || []).map((s) => `${s.quantity} × ${s.name}`).join(', ');
  const receipts = reversal.payments || [];
  return (
    <Alert severity="warning" data-invoice-reversal={reversal.restored_order_number}>
      <Typography variant="body2" fontWeight={800}>{reversal.label} — {reversal.restored_order_number}</Typography>
      <Typography variant="body2">{reversal.text}</Typography>
      <Typography variant="caption" display="block">
        {[reversal.converted_by, when(reversal.converted_at)].filter(Boolean).join(' · ')}
        {' · '}Invoice {reversal.invoice_number} for {formatCurrency(Number(reversal.invoice_amount) || 0)}
      </Typography>
      {stock && <Typography variant="caption" display="block">Back into stock: {stock}</Typography>}
      {receipts.length > 0 && (
        <Typography variant="caption" display="block">
          Kept as the order&apos;s advance: {receipts.map((p) => `${p.receipt_no || p.method} ${formatCurrency(Number(p.amount) || 0)}`).join(', ')}
        </Typography>
      )}
      {reversal.accounting?.reversal && (
        <Typography variant="caption" display="block">Accounts: {reversal.accounting.entry} reversed by {reversal.accounting.reversal}</Typography>
      )}
    </Alert>
  );
}

/**
 * Update Invoice → "Convert Invoice to Order". The server says whether it can be done and what it
 * will do (GET), then reverses the invoice, stock, payments and accounts together (POST) — see
 * backend apps/sales/invoice_reversal.py. The button shows only when it is possible; otherwise the
 * reason does.
 */
export default function ConvertInvoiceToOrder({ invoiceId, invoiceRef = '', refreshKey, onConverted }) {
  const [info, setInfo] = useState(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [inShop, setInShop] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const url = `/api/sales/invoices/${invoiceId}/convert-to-order/`;

  useEffect(() => {
    let alive = true;
    setInfo(null); setError('');
    axios.get(url, { __silentError: true })
      .then((res) => { if (alive) setInfo(res.data); })
      .catch((err) => { if (alive) setError(apiErrorMessage(err, 'Could not check whether this invoice can go back to an order.')); });
    return () => { alive = false; };
  }, [url, refreshKey]);

  const start = async () => {
    const ok = await ensureEditAccess({ module: 'sales', recordId: String(invoiceId), recordRef: invoiceRef });
    if (!ok) return;
    setReason(''); setInShop(false); setFailed(''); setOpen(true);
  };

  const convert = async () => {
    if (busy) return;
    setBusy(true); setFailed('');
    try {
      const { data } = await axios.post(url, {
        reason: reason.trim(), goods_in_shop: info.delivered ? inShop : false, expected_updated_at: info.updated_at,
      }, { __silentError: true });
      setOpen(false);
      notify(`Invoice ${data.reversal.invoice_number} converted back to order ${data.reversal.restored_order_number}.`, 'success');
      window.dispatchEvent(new Event('optical_stock_updated'));
      window.dispatchEvent(new Event('optical_accounts_updated'));
      onConverted?.(data);
    } catch (err) {
      setFailed(apiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (error) return <Alert severity="info">{error}</Alert>;
  if (!info) return null;
  if (info.reversal) return <ReversalRecord reversal={info.reversal} />;
  if (!info.eligible) {
    return (
      <Alert severity="info" data-convert-blocked>
        <Typography variant="body2" fontWeight={800}>This invoice cannot be converted back to an order</Typography>
        {info.blockers.map((b, i) => <Typography key={i} variant="body2">{b.detail}</Typography>)}
        {info.permission && <Typography variant="body2">{info.permission}</Typography>}
      </Alert>
    );
  }
  const ready = reason.trim().length >= 3 && (!info.delivered || inShop) && !busy;
  return (
    <Box>
      <Button variant="outlined" color="warning" startIcon={<BackIcon />} onClick={start} data-convert-to-order
        sx={{ fontWeight: 700, textTransform: 'none' }}>
        Convert Invoice to Order
      </Button>
      <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
        For an invoice made by mistake. Goods a customer brings back belong in Sales Return.
      </Typography>
      <Dialog open={open} onClose={() => !busy && setOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle sx={{ fontWeight: 800 }}>Convert Invoice to Order — {info.invoice_number}</DialogTitle>
        <DialogContent dividers>
          <Typography variant="body1" sx={{ mb: 1.5 }}>{info.confirm}</Typography>
          <Typography variant="body2" fontWeight={800}>
            {info.customer_name}{info.original_order_number ? ` · original order ${info.original_order_number}` : ''} · {formatCurrency(Number(info.net_amount) || 0)}
          </Typography>
          <Box component="ul" sx={{ pl: 2.5, my: 1 }}>
            {info.effects.map((e, i) => <Typography key={i} component="li" variant="body2">{e}</Typography>)}
          </Box>
          <Alert severity={Number(info.paid_amount) > 0 ? 'warning' : 'info'} sx={{ mb: 2 }} data-payment-note>{info.payment_note}</Alert>
          <TextField autoFocus fullWidth multiline minRows={2} label="Reason" required value={reason}
            placeholder="Incorrect customer-specific lens allocation" inputProps={{ 'data-reversal-reason': true, maxLength: 500 }}
            onChange={(e) => setReason(e.target.value)} />
          {info.delivered && (
            <FormControlLabel sx={{ mt: 1 }}
              control={<Checkbox checked={inShop} onChange={(e) => setInShop(e.target.checked)} />}
              label="This invoice is marked delivered. I have checked that the goods are in the shop." />
          )}
          {failed && <Alert severity="error" sx={{ mt: 2 }}>{failed}</Alert>}
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
          <Button variant="contained" color="warning" onClick={convert} disabled={!ready} data-confirm-convert
            startIcon={busy ? <CircularProgress size={16} color="inherit" /> : <BackIcon />}>
            Convert to Order
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
