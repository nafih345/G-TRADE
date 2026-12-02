import React, { useEffect, useRef, useState } from 'react';
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Paper, Stack, Typography,
} from '@mui/material';
import { WhatsApp as WhatsAppIcon, DoneAll as DeliveredIcon, Print as PrintIcon } from '@mui/icons-material';
import SalesWhatsAppButton from './SalesWhatsAppButton';
import { useStoreProfile } from '../../utils/storeProfile';
import { buildSalesWhatsAppMessage, customerWhatsAppNumber } from '../../utils/salesWhatsApp';
import { salesDocKind, salesKindLabel } from '../../utils/salesReceipt';
import { fetchWhatsAppApiStatus, salesServerId, sendSalesDocToWhatsApp } from '../../utils/salesWhatsAppShare';
import { shownPhone } from '../common/WhatsAppPdfButton';
import { notify } from '../../utils/notify';

const TITLES = {
  saved: (kind) => `Send ${salesKindLabel(kind)} to WhatsApp`,
  converted: () => 'Converted to Invoice — Send Invoice to WhatsApp',
  delivered: () => 'Order Delivered — Send Delivery & Invoice to WhatsApp',
};

/**
 * Orders screen → WhatsApp: the receipt PDF + caption for one document, for
 *  • a row's WhatsApp button ('saved', or 'delivered' once handed over),
 *  • Convert to Invoice ('converted'),
 *  • Mark as Delivered ('delivered') — with `autoSend`, the PDF goes straight out through the shop's
 *    WhatsApp Integration when it is switched on (no pop-ups; the manual button stays for a resend
 *    or when the automatic send could not go).
 */
export default function SalesWhatsAppDialog({ open, onClose, doc, event = 'saved', autoSend = false, onPrint }) {
  const store = useStoreProfile();
  const [apiStatus, setApiStatus] = useState(null);
  const [autoResult, setAutoResult] = useState(null);
  const [autoBusy, setAutoBusy] = useState(false);
  const autoDone = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    setAutoResult(null);
    fetchWhatsAppApiStatus().then((s) => { if (alive) setApiStatus(s); });
    return () => { alive = false; };
  }, [open, doc?.id]);

  // Auto-send (Mark as Delivered) — only through the API, once per document + event.
  useEffect(() => {
    if (!open || !autoSend || !doc || !apiStatus?.configured) return;
    const key = `${doc.id}:${event}`;
    if (autoDone.current === key || !salesServerId(doc) || !customerWhatsAppNumber(doc)) return;
    autoDone.current = key;
    setAutoBusy(true);
    sendSalesDocToWhatsApp(doc, store, { event, apiConfigured: true, manual: false })
      .then((res) => {
        setAutoResult(res);
        if (res.mode === 'api') notify(`Delivery message & receipt sent to ${shownPhone(res.sentTo)} on WhatsApp.`, 'success');
      })
      .catch((e) => setAutoResult({ mode: 'failed', apiError: e?.message || String(e) }))
      .finally(() => setAutoBusy(false));
  }, [open, autoSend, doc, event, apiStatus, store]);

  if (!doc) return null;
  const kind = salesDocKind(doc);
  const message = buildSalesWhatsAppMessage(doc, store, { event });
  const stillOrder = event === 'delivered' && kind === 'ORDER';

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth PaperProps={{ sx: { borderRadius: 3 } }}>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, bgcolor: '#075E54', color: '#fff', py: 1.5 }}>
        {event === 'delivered' ? <DeliveredIcon /> : <WhatsAppIcon />}
        <Typography variant="h6" component="span" fontWeight={800} sx={{ fontSize: '1.05rem' }}>
          {(TITLES[event] || TITLES.saved)(kind)}
        </Typography>
      </DialogTitle>
      <DialogContent dividers sx={{ bgcolor: '#f8fafc' }}>
        <Typography variant="body2" fontWeight={800} color="primary.main" sx={{ mb: 1 }}>
          {doc.invoiceNumber || doc.id} · {doc.customerName || doc.customer || ''}
        </Typography>
        {stillOrder && (
          <Alert severity="info" sx={{ mb: 1.5, py: 0.25 }}>
            This order has not been billed yet, so it goes out with its <b>Order Receipt</b>. Use <b>→ Invoice</b> to
            bill it and send the Invoice Receipt.
          </Alert>
        )}
        {autoBusy && <Alert severity="info" sx={{ mb: 1.5, py: 0.25 }}>Sending the delivery message on WhatsApp…</Alert>}
        <Paper variant="outlined" sx={{ p: 1.5, mb: 2, bgcolor: '#f0f7f2', borderColor: '#25D366' }}>
          <Typography component="pre" sx={{ m: 0, fontFamily: 'inherit', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '0.8rem', lineHeight: 1.55 }}>
            {message}
          </Typography>
        </Paper>
        <Box>
          <SalesWhatsAppButton
            doc={doc} event={event} autoFocus={!autoSend}
            label={event === 'delivered' ? 'Send Delivered WhatsApp' : event === 'converted' ? 'Send Invoice to WhatsApp' : 'Send to WhatsApp'}
            apiStatus={apiStatus} lastResult={autoResult}
          />
        </Box>
      </DialogContent>
      <DialogActions sx={{ px: 2 }}>
        {onPrint && (
          <Stack direction="row" sx={{ mr: 'auto' }}>
            <Button startIcon={<PrintIcon />} onClick={() => onPrint(doc)} sx={{ fontWeight: 700, textTransform: 'none' }}>
              Print {salesKindLabel(kind)} Receipt
            </Button>
          </Stack>
        )}
        <Button onClick={onClose} sx={{ fontWeight: 700 }}>Close</Button>
      </DialogActions>
    </Dialog>
  );
}
