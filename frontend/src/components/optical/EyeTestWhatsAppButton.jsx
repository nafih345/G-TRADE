import React from 'react';
import WhatsAppPdfButton from '../common/WhatsAppPdfButton';
import { useStoreProfile } from '../../utils/storeProfile';
import { patientWhatsAppNumber } from '../../utils/eyeTestWhatsApp';
import { sendEyeTestToWhatsApp } from '../../utils/eyeTestWhatsAppShare';

/**
 * "Send to WhatsApp" for a saved Eye Test visit: the Clinical Record & Receipt PDF + summary
 * (shared button / pipeline: common/WhatsAppPdfButton.jsx, utils/whatsappPdfShare.js).
 * `getRecord` returns the billRecordFromExam record at click time; `examId` is the saved row's id.
 */
export default function EyeTestWhatsAppButton({ getRecord, examId, sx }) {
  const store = useStoreProfile();
  return (
    <WhatsAppPdfButton
      phone={patientWhatsAppNumber(getRecord())}
      serverSaved={Boolean(examId)}
      pdfLabel="Clinical Record & Receipt PDF"
      onSend={(apiConfigured) => sendEyeTestToWhatsApp(getRecord(), store, { examId, apiConfigured })}
      sx={sx}
    />
  );
}
