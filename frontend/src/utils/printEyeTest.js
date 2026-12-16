// Eye Test prints through the one bill engine (billing/printBill), with the templates the
// Bill & Invoice Designer assigns to each document type:
//   EYE_TEST_REPORT — Eye Test Report          CLINICAL_EXAM — Clinical Examination Report
//   PRESCRIPTION    — Prescription / Rx Report  EYE_TEST_RX   — Combined Eye Test + Rx
// The printed values are always the visit's own saved values (directory row / server row), so
// reprinting an older visit prints that visit — never the patient's latest examination.
import { printBill, openPendingPrintWindow } from '../billing/printBill';

export const EYE_TEST_PRINTS = [
  { key: 'EYE_TEST_REPORT', label: 'Eye Test Report' },
  { key: 'CLINICAL_EXAM', label: 'Clinical Examination' },
  { key: 'PRESCRIPTION', label: 'Prescription (Rx)' },
  { key: 'EYE_TEST_RX', label: 'Eye Test + Rx' },
];

/** A visit marked for the clinical adapter; `billing` = the /report/ endpoint's billing links. */
export function examPrintDoc(row, billing = null) {
  if (!row) return null;
  return { ...row, __exam: true, ...(billing ? { __billing: billing } : {}) };
}

/** Print one visit as `documentType` with its assigned template. Call straight from the click. */
export function printEyeExam(row, documentType = 'EYE_TEST_REPORT', { paperOverride } = {}) {
  const doc = examPrintDoc(row);
  if (!doc) return Promise.resolve(false);
  const win = openPendingPrintWindow();
  return printBill({ doc, documentType, paperOverride, printWindow: win });
}
