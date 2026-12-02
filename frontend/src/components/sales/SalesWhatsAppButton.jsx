import React from 'react';
import WhatsAppPdfButton from '../common/WhatsAppPdfButton';
import { useStoreProfile } from '../../utils/storeProfile';
import { customerWhatsAppNumber } from '../../utils/salesWhatsApp';
import { salesKindLabel } from '../../utils/salesReceipt';
import { salesServerId, sendSalesDocToWhatsApp } from '../../utils/salesWhatsAppShare';

/**
 * "Send to WhatsApp" for a saved Order / Invoice / Quotation: the matching receipt PDF (ORDER /
 * INVOICE / QUOTATION RECEIPT) + summary caption, through the same gateway and fallbacks as the
 * Eye Test send. `event`: 'saved' | 'converted' | 'delivered' (utils/salesWhatsApp.js).
 */
export default function SalesWhatsAppButton({ doc, event, label, size, autoFocus, apiStatus, lastResult, sx }) {
  const store = useStoreProfile();
  if (!doc) return null;
  return (
    <WhatsAppPdfButton
      phone={customerWhatsAppNumber(doc)}
      serverSaved={Boolean(salesServerId(doc))}
      pdfLabel={`${salesKindLabel(doc)} Receipt PDF`}
      label={label || 'Send to WhatsApp'}
      size={size}
      autoFocus={autoFocus}
      apiStatus={apiStatus}
      lastResult={lastResult}
      onSend={(apiConfigured) => sendSalesDocToWhatsApp(doc, store, { event, apiConfigured })}
      sx={sx}
    />
  );
}
