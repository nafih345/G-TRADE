import React, { useState, useEffect, useMemo } from 'react';
import {
  Dialog, DialogTitle, DialogContent, DialogActions,
  Box, Typography, Button, Stack, ToggleButtonGroup, ToggleButton, Paper, Chip, Switch, FormControlLabel, Tooltip,
} from '@mui/material';
import { Print as PrintIcon, Close as CloseIcon, WhatsApp as WhatsAppIcon, PictureAsPdf as PdfIcon } from '@mui/icons-material';
import { printSalesInvoiceReceipt, downloadPdfInvoice } from '../../utils/printInvoice';
import { sendInvoiceWhatsApp, buildInvoiceWhatsAppMessage } from '../../utils/whatsappInvoice';
import { salesKindLabel } from '../../utils/salesReceipt';
import SalesWhatsAppButton from './SalesWhatsAppButton';
import BillPreview from '../../billing/BillPreview';
import { offersPrescriptionToggle, defaultShowPrescription, withPrescriptionVisibility } from '../../billing/prescriptionBox';

// The layout is now driven by the template assigned to SALES_INVOICE in
// Settings → Bill & Invoice Designer. This modal just previews it and triggers print.
// When `showWhatsappPreview` is set, it also renders the exact WhatsApp receipt text that the
// "Send WhatsApp Receipt" button / the Alt+W shortcut will share.
export default function PrintInvoiceModal({ open, onClose, invoice, documentType = 'SALES_INVOICE', showWhatsappPreview = false }) {
  // 'AUTO' = the template assigned to this document type in Settings → Bill & Invoice Designer.
  const [paperSize, setPaperSize] = useState('AUTO');
  // Show Prescription — a print-only choice on a (Complete) Tax Invoice; Orders / Quotations keep
  // their normal print. Default OFF for a sunglasses / frame-only sale (defaultShowPrescription);
  // it resets when another document opens.
  // Switching it re-renders the preview; nothing is saved, no total or Rx record changes.
  const docKey = invoice ? String(invoice.backendId || invoice.id || invoice.invoiceNumber || invoice.invoice_number || '') : '';
  const rxApplies = !!invoice && offersPrescriptionToggle(documentType, invoice);
  const [showRx, setShowRx] = useState(() => (invoice ? defaultShowPrescription(invoice) : true));
  useEffect(() => {
    if (open && invoice) setShowRx(defaultShowPrescription(invoice));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, docKey]);
  // The copy every print path gets: preview, Print and Save PDF all render this same document.
  const printDoc = useMemo(
    () => (rxApplies ? withPrescriptionVisibility(invoice, showRx) : invoice),
    [invoice, rxApplies, showRx],
  );

  // Alt + W shares the currently-previewed invoice on WhatsApp, matching the shortcut wired up
  // on the New Sale screen so it keeps working while this dialog is focused.
  useEffect(() => {
    if (!open || !invoice) return;
    const handleKey = (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      if ((e.key || '').toLowerCase() !== 'w') return;
      e.preventDefault();
      // The receipt PDF + summary (Send to WhatsApp below); the text share only if it is missing.
      const pdfButton = document.querySelector('[data-print-action="whatsapp-pdf"] button');
      if (pdfButton) { if (!pdfButton.disabled) pdfButton.click(); return; }
      sendInvoiceWhatsApp(invoice);
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, invoice]);

  if (!invoice) return null;

  const handleTriggerPrint = () => printSalesInvoiceReceipt(printDoc, paperSize, documentType);
  const wa = showWhatsappPreview ? buildInvoiceWhatsAppMessage(invoice) : null;

  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth PaperProps={{ sx: { borderRadius: 3 } }}>
      <DialogTitle sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', bgcolor: '#0f172a', color: '#fff', py: 1.5, flexWrap: 'wrap', gap: 1 }}>
        <Typography variant="h6" fontWeight={800}>{salesKindLabel(invoice)} Receipt</Typography>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
          <ToggleButtonGroup
            size="small" exclusive value={paperSize}
            onChange={(e, val) => val && setPaperSize(val)}
            sx={{ bgcolor: '#fff', borderRadius: 1.5, mr: 0.5 }}
          >
            <ToggleButton value="AUTO" sx={{ textTransform: 'none', fontWeight: 800, px: 1.5, py: 0.3 }}>Assigned</ToggleButton>
            <ToggleButton value="A4" sx={{ textTransform: 'none', fontWeight: 800, px: 1.5, py: 0.3 }}>A4</ToggleButton>
            <ToggleButton value="A5" sx={{ textTransform: 'none', fontWeight: 800, px: 1.5, py: 0.3 }}>A5</ToggleButton>
            <ToggleButton value="Thermal" sx={{ textTransform: 'none', fontWeight: 800, px: 1.5, py: 0.3 }}>Thermal</ToggleButton>
          </ToggleButtonGroup>
          {rxApplies && (
            <Tooltip title="Print-only: hides the Prescription box on this print. The saved bill and Rx records are not changed.">
              <FormControlLabel
                data-print-option="show-prescription"
                sx={{ bgcolor: '#fff', color: '#0f172a', borderRadius: 1.5, pl: 1, pr: 1.5, mr: 0.5, ml: 0, '& .MuiFormControlLabel-label': { fontWeight: 800, fontSize: '0.8rem' } }}
                control={<Switch size="small" checked={showRx} onChange={(e) => setShowRx(e.target.checked)} inputProps={{ 'aria-label': 'Show Prescription in Invoice' }} />}
                label={`Show Prescription: ${showRx ? 'ON' : 'OFF'}`}
              />
            </Tooltip>
          )}
          <Button variant="contained" color="error" startIcon={<PdfIcon />} onClick={() => downloadPdfInvoice(printDoc, documentType, paperSize)} sx={{ fontWeight: 800 }}>
            Save PDF
          </Button>
          <Button variant="contained" color="primary" startIcon={<PrintIcon />} onClick={handleTriggerPrint} sx={{ fontWeight: 800 }}>
            Print{paperSize === 'AUTO' ? '' : ` ${paperSize}`}
          </Button>
          <Button color="inherit" onClick={onClose}><CloseIcon /></Button>
        </Stack>
      </DialogTitle>

      <DialogContent dividers sx={{ p: 3, bgcolor: '#eef2f7' }}>
        {wa && (
          <Paper variant="outlined" sx={{ mb: 2.5, borderRadius: 2, overflow: 'hidden', borderColor: '#25D366' }}>
            <Box sx={{ bgcolor: '#25D366', color: '#fff', px: 2, py: 1, display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1 }}>
              <Stack direction="row" spacing={1} alignItems="center">
                <WhatsAppIcon fontSize="small" />
                <Typography variant="subtitle2" fontWeight={800}>WhatsApp Message Preview</Typography>
              </Stack>
              <Chip
                size="small"
                label={wa.cleanPhone ? `To: +${wa.cleanPhone}` : 'No saved number — pick a contact in WhatsApp'}
                sx={{ bgcolor: 'rgba(255,255,255,0.2)', color: '#fff', fontWeight: 700 }}
              />
            </Box>
            <Box sx={{ p: 2, bgcolor: '#f0f7f2' }}>
              <Typography
                component="pre"
                sx={{ m: 0, fontFamily: 'inherit', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '0.8rem', lineHeight: 1.55 }}
              >
                {wa.message}
              </Typography>
              <Box data-print-action="whatsapp-pdf" sx={{ mt: 1.5, maxWidth: 420 }}>
                <SalesWhatsAppButton doc={invoice} size="medium" label="Send PDF & Summary to WhatsApp (Alt + W)" />
              </Box>
            </Box>
          </Paper>
        )}
        <BillPreview doc={printDoc} documentType={documentType} paperOverride={paperSize} maxWidth={720} />
      </DialogContent>

      <DialogActions sx={{ p: 2, bgcolor: '#f8fafc', gap: 1 }}>
        <Button onClick={onClose} color="inherit">Close</Button>
        <Button variant="contained" color="error" startIcon={<PdfIcon />} onClick={() => downloadPdfInvoice(printDoc, documentType, paperSize)} sx={{ fontWeight: 800 }}>
          Save PDF
        </Button>
        {!wa && (
          <Box data-print-action="whatsapp-pdf" sx={{ minWidth: 220 }}>
            <SalesWhatsAppButton doc={invoice} size="medium" />
          </Box>
        )}
        <Button variant="contained" color="primary" startIcon={<PrintIcon />} onClick={handleTriggerPrint} sx={{ fontWeight: 800, px: 4 }}>
          Print{paperSize === 'AUTO' ? '' : ` ${paperSize}`}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
