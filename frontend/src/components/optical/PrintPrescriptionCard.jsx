import React, { useMemo, useState } from 'react';
import { useStoreProfile, companyFromProfile } from '../../utils/storeProfile';
import { professionalRoleLabel } from '../../utils/professionalNames';
import {
  Box, Card, Typography, Grid, Table, TableBody,
  TableCell, TableContainer, TableHead, TableRow, Paper,
  Button, Chip, Stack
} from '@mui/material';
import {
  Print as PrintIcon,
  WhatsApp as WhatsAppIcon,
  Email as EmailIcon,
  ShoppingCartOutlined as SalesIcon,
  QrCode as BarcodeIcon,
} from '@mui/icons-material';
import EyeTestReportDialog from './EyeTestReportDialog';

// The on-screen prescription summary of a visit. Printing goes through the Bill & Invoice
// Designer (Prescription / Rx Report template, or any other Eye Test print) — the old in-page
// window.print() of this card printed the whole app page with every section collapsed (see
// index.css), so labels overlapped and the logo dropped out.
//
// Only recorded values are shown: an empty field stays empty (no 0.00 / 6/6 / PD 63 / sample
// diagnosis), so a blank on screen or paper never looks like a measured result.
const v = (x) => (x === undefined || x === null || String(x).trim() === '' ? '' : String(x));
const withDeg = (x) => (v(x) ? `${v(x)}°` : '');

export default function PrintPrescriptionCard({
  patientData,
  subjectiveRefraction,
  diagnosis,
  prescription,
  medicalHistory,
  onNavigateToSales,
  // A saved visit (Patient History): printed from its own saved record, not the props above.
  exam = null,
}) {
  const store = useStoreProfile();
  const storeCompany = companyFromProfile(store);
  const [printOpen, setPrintOpen] = useState(false);
  const visit = useMemo(() => exam || {
    __exam: true,
    testNo: diagnosis?.testNo || patientData?.testNo || '',
    date: patientData?.date || '',
    patientId: patientData?.id || '',
    name: patientData?.name || '',
    phone: patientData?.phone || '',
    age: patientData?.age || '',
    gender: patientData?.gender || '',
    assignedOptometrist: patientData?.assignedOptometrist || '',
    patientData, subjectiveRefraction, diagnosisData: diagnosis, prescription, medicalHistory,
  }, [exam, patientData, subjectiveRefraction, diagnosis, prescription, medicalHistory]);
  const examDate = v(exam?.date) || v(String(exam?.examination_date || '').slice(0, 10)) || v(patientData?.date);

  return (
    <Card elevation={0} sx={{ p: 4, border: '1px solid', borderColor: 'divider', borderRadius: 3, bgcolor: 'background.paper' }}>
      {/* Action Header bar for Digital Sharing & Print */}
      <Box className="no-print" sx={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', mb: 4, pb: 2, borderBottom: '1px solid', borderColor: 'divider', gap: 2 }}>
        <Box>
          <Typography variant="h6" fontWeight={800} color="primary.main">
            Certified Ophthalmic Prescription Card
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Ready for high-resolution printing, digital signature verification, and Optical POS billing.
          </Typography>
        </Box>

        <Stack direction="row" spacing={1.5} flexWrap="wrap" alignItems="center">
          <Button
            variant="outlined"
            color="success"
            startIcon={<WhatsAppIcon />}
            onClick={() => alert(`Sending digital prescription via WhatsApp to ${patientData?.phone || 'patient'}...`)}
            sx={{ borderRadius: 2, textTransform: 'none' }}
          >
            WhatsApp Rx
          </Button>
          <Button 
            variant="outlined" 
            color="info" 
            startIcon={<EmailIcon />}
            onClick={() => alert(`Emailing PDF prescription to ${patientData?.email || 'patient'}...`)}
            sx={{ borderRadius: 2, textTransform: 'none' }}
          >
            Email Rx
          </Button>
          <Button 
            variant="contained" 
            color="secondary" 
            startIcon={<SalesIcon />}
            onClick={onNavigateToSales}
            sx={{ borderRadius: 2, textTransform: 'none', fontWeight: 700 }}
          >
            Create Optical Order / POS Bill
          </Button>
          <Button 
            variant="contained" 
            color="primary" 
            startIcon={<PrintIcon />}
            onClick={() => setPrintOpen(true)} data-testid="rx-card-print"
            sx={{ borderRadius: 2, textTransform: 'none', fontWeight: 700, px: 3 }}
          >
            Print Prescription
          </Button>
        </Stack>
      </Box>

      {/* Actual Printable Prescription Document Box */}
      <Box>
      <Box sx={{ p: 5, border: '2px solid #0f172a', borderRadius: 2, bgcolor: '#ffffff', color: '#0f172a' }}>
        {/* Clinic Branding Header */}
        <Grid container spacing={2} alignItems="center" sx={{ pb: 3, borderBottom: '2px solid #0f172a' }}>
          <Grid item xs={12}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
              {store.logo_data_url && (
                <Box component="img" src={store.logo_data_url} alt="" sx={{ height: 64, maxWidth: 120, objectFit: 'contain' }} />
              )}
              <Box>
                <Typography sx={{ fontSize: '2.4rem', fontWeight: 900, color: '#059669', letterSpacing: '-0.02em', lineHeight: 1.15 }}>
                  {storeCompany.name}
                </Typography>
                {storeCompany.tagline && (
                  <Typography variant="subtitle1" fontWeight={600} color="text.secondary">{storeCompany.tagline}</Typography>
                )}
              </Box>
            </Box>
            <Typography variant="body2" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
              {[storeCompany.address,
                storeCompany.phone && `Phone: ${storeCompany.phone}`,
                store.clinical_reg_no && `Reg No: ${store.clinical_reg_no}`].filter(Boolean).join(' • ')}
            </Typography>
          </Grid>
        </Grid>

        {/* Patient & Examination Metadata */}
        <Grid container spacing={3} sx={{ my: 4, p: 3, bgcolor: '#f8fafc', borderRadius: 2, border: '1px solid #e2e8f0' }}>
          <Grid item xs={6} sm={(3)}>
            <Typography variant="body2" color="text.secondary" display="block">Patient ID</Typography>
            <Typography variant="h6" fontWeight={800}>{patientData?.id}</Typography>
          </Grid>
          <Grid item xs={6} sm={(3)}>
            <Typography variant="body2" color="text.secondary" display="block">Patient Name</Typography>
            <Typography variant="h6" fontWeight={800}>{patientData?.name}</Typography>
          </Grid>
          <Grid item xs={6} sm={(2)}>
            <Typography variant="body2" color="text.secondary" display="block">Age / Gender</Typography>
            <Typography variant="h6" fontWeight={700}>{[v(patientData?.age) && `${patientData.age} Yrs`, v(patientData?.gender)].filter(Boolean).join(' / ')}</Typography>
          </Grid>
          <Grid item xs={6} sm={(2)}>
            <Typography variant="body2" color="text.secondary" display="block">Mobile</Typography>
            <Typography variant="h6" fontWeight={700}>{patientData?.phone}</Typography>
          </Grid>
          <Grid item xs={12} sm={(2)}>
            <Typography variant="body2" color="text.secondary" display="block">Exam Date</Typography>
            <Typography variant="h6" fontWeight={700}>{examDate}</Typography>
          </Grid>
        </Grid>

        {/* Final Subjective Refraction Table — styled to match the ACCP model on the eye test form:
            OD/OS as column groups (not row labels), with DV/ADD rows underneath a shared TYPE/VAL header. */}
        <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1.5 }}>
          <Typography variant="h6" fontWeight={800} color="#2563eb">
            ACCP (Final Acceptance Refraction & Subjective Rx)
          </Typography>
          <Chip label="Final Rx" sx={{ fontWeight: 800, bgcolor: '#2563eb', color: '#fff' }} />
        </Box>

        <TableContainer component={Paper} elevation={0} sx={{ border: '1px solid #bfdbfe', borderRadius: 2, mb: 0.75 }}>
          <Table sx={{ tableLayout: 'fixed' }}>
            <TableHead sx={{ bgcolor: '#dbeafe' }}>
              <TableRow>
                <TableCell colSpan={2} align="center" sx={{ fontWeight: 900, fontSize: '0.95rem', color: '#1e40af', borderRight: '1px solid #bfdbfe' }}>ACCP</TableCell>
                <TableCell colSpan={4} align="center" sx={{ fontWeight: 900, fontSize: '1rem', color: '#2563eb', bgcolor: '#eff6ff', borderRight: '1px solid #bfdbfe' }}>OD (RIGHT EYE)</TableCell>
                <TableCell colSpan={4} align="center" sx={{ fontWeight: 900, fontSize: '1rem', color: '#059669', bgcolor: '#ecfdf5' }}>OS (LEFT EYE)</TableCell>
              </TableRow>
              <TableRow>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '0.85rem', color: '#1e40af' }}>TYPE</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '0.85rem', color: '#1e40af', borderRight: '1px solid #bfdbfe' }}>VAL</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '0.85rem', color: '#1e40af' }}>SPH</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '0.85rem', color: '#1e40af' }}>CYL</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '0.85rem', color: '#1e40af' }}>AXIS</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '0.85rem', color: '#1e40af', borderRight: '1px solid #bfdbfe' }}>VA</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '0.85rem', color: '#059669' }}>SPH</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '0.85rem', color: '#059669' }}>CYL</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '0.85rem', color: '#059669' }}>AXIS</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '0.85rem', color: '#059669' }}>VA</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {/* DV Row */}
              <TableRow>
                <TableCell rowSpan={2} align="center" sx={{ fontWeight: 900, fontSize: '0.9rem', color: '#1e40af', bgcolor: '#f8fafc', borderRight: '1px solid #bfdbfe' }}>
                  ACCP
                </TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '0.85rem', color: '#2563eb', bgcolor: '#eff6ff', borderRight: '1px solid #bfdbfe' }}>DV</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '1.15rem' }}>{v(subjectiveRefraction?.od?.sph)}</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '1.15rem' }}>{v(subjectiveRefraction?.od?.cyl)}</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '1.15rem' }}>{withDeg(subjectiveRefraction?.od?.axis)}</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '1rem', borderRight: '1px solid #bfdbfe' }}>{v(subjectiveRefraction?.od?.va)}</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '1.15rem' }}>{v(subjectiveRefraction?.os?.sph)}</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '1.15rem' }}>{v(subjectiveRefraction?.os?.cyl)}</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '1.15rem' }}>{withDeg(subjectiveRefraction?.os?.axis)}</TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '1rem' }}>{v(subjectiveRefraction?.os?.va)}</TableCell>
              </TableRow>

              {/* ADD Row */}
              <TableRow>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '0.85rem', color: '#059669', bgcolor: '#ecfdf5', borderRight: '1px solid #bfdbfe' }}>ADD</TableCell>
                <TableCell colSpan={3} align="center" sx={{ fontWeight: 800, fontSize: '1.1rem' }}>
                  {v(subjectiveRefraction?.odNv?.sph) || v(subjectiveRefraction?.nearAdd)}
                </TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '1rem', borderRight: '1px solid #bfdbfe' }}>{v(subjectiveRefraction?.odNv?.va)}</TableCell>
                <TableCell colSpan={3} align="center" sx={{ fontWeight: 800, fontSize: '1.1rem' }}>
                  {v(subjectiveRefraction?.osNv?.sph) || v(subjectiveRefraction?.nearAdd)}
                </TableCell>
                <TableCell align="center" sx={{ fontWeight: 800, fontSize: '1rem' }}>{v(subjectiveRefraction?.osNv?.va)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </TableContainer>

        <Typography variant="body2" color="text.secondary" sx={{ mb: 4, textAlign: 'right' }}>
          Pupil Distance (P.D.): <strong>{v(subjectiveRefraction?.pd) ? `${subjectiveRefraction.pd} mm` : '—'}</strong>
        </Typography>

        {/* Selected Lens & Frame Recommendations */}
        <Grid container spacing={3} sx={{ mb: 4 }}>
          <Grid item xs={12} sm={(7)}>
            <Box sx={{ p: 2.5, border: '1px solid #e2e8f0', borderRadius: 2, bgcolor: '#f8fafc', height: '100%' }}>
              <Typography variant="body2" fontWeight={800} color="text.secondary" display="block" sx={{ textTransform: 'uppercase', mb: 1.5 }}>
                Optical Lens Recommendations
              </Typography>
              <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
                {prescription?.selectedLenses?.length > 0 ? (
                  prescription.selectedLenses.map((lens, i) => (
                    <Chip key={i} label={lens} sx={{ fontWeight: 700, fontSize: '0.85rem', height: 32, bgcolor: '#e0e7ff', color: '#3730a3' }} />
                  ))
                ) : (
                  <Typography variant="body2" color="text.secondary">No lens recommendation recorded.</Typography>
                )}
              </Box>
            </Box>
          </Grid>
          <Grid item xs={12} sm={(5)}>
            <Box sx={{ p: 2.5, border: '1px solid #e2e8f0', borderRadius: 2, bgcolor: '#f8fafc', height: '100%' }}>
              <Typography variant="body2" fontWeight={800} color="text.secondary" display="block" sx={{ textTransform: 'uppercase', mb: 1 }}>
                Clinical Diagnosis & Remarks
              </Typography>
              <Typography variant="body1" fontWeight={700}>
                {v(diagnosis?.primary) || '—'}
              </Typography>
              <Typography variant="body2" color="text.secondary" display="block" sx={{ mt: 0.75 }}>
                {v(diagnosis?.remarks)}
              </Typography>
            </Box>
          </Grid>
        </Grid>

        {/* Doctor's Advice, Medical History & Next Review */}
        <Grid container spacing={3} sx={{ mb: 4 }}>
          <Grid item xs={12} sm={(7)}>
            <Box sx={{ p: 2.5, border: '1px solid #e2e8f0', borderRadius: 2, bgcolor: '#f8fafc', height: '100%' }}>
              <Typography variant="body2" fontWeight={800} color="text.secondary" display="block" sx={{ textTransform: 'uppercase', mb: 1 }}>
                Doctor's Advice & Ergonomics
              </Typography>
              <Typography variant="body1">
                {v(diagnosis?.advice) || '—'}
              </Typography>
              {medicalHistory?.complaints ? (
                <Typography variant="body2" color="text.secondary" display="block" sx={{ mt: 1 }}>
                  Chief Complaints: {medicalHistory.complaints}
                </Typography>
              ) : null}
            </Box>
          </Grid>
          <Grid item xs={12} sm={(5)}>
            <Box sx={{ p: 2.5, border: '1px solid #bfdbfe', borderRadius: 2, bgcolor: '#eff6ff', height: '100%' }}>
              <Typography variant="body2" fontWeight={800} color="text.secondary" display="block" sx={{ textTransform: 'uppercase', mb: 1 }}>
                Next Review Date
              </Typography>
              <Typography variant="h6" fontWeight={800} color="#2563eb">
                {v(diagnosis?.nextReviewDate) || '—'}
              </Typography>
            </Box>
          </Grid>
        </Grid>

        {/* Footer Signature & Doctor Information */}
        <Grid container spacing={2} alignItems="flex-end" sx={{ pt: 4, borderTop: '2px dashed #e2e8f0' }}>
          <Grid item xs={6}>
            <Typography variant="body2" color="text.secondary" display="block">
              Refraction Card Barcode Signature
            </Typography>
            <BarcodeIcon sx={{ fontSize: 56, color: '#475569' }} />
            <Typography variant="caption" display="block" sx={{ fontSize: '0.7rem', color: '#64748b' }}>
              {storeCompany.name || 'Refraction record'}
            </Typography>
          </Grid>

          <Grid item xs={6} sx={{ textAlign: 'right' }}>
            <Box sx={{ display: 'inline-block', textAlign: 'center' }}>
              <Typography variant="h6" fontWeight={800} sx={{ fontStyle: 'italic', textDecoration: 'underline black' }}>
                {patientData?.assignedOptometrist || ' ' /* blank signature line, never a sample name */}
              </Typography>
              <Typography variant="body2" color="text.secondary" display="block">
                {professionalRoleLabel(patientData?.assignedOptometrist, 'Optometrist')} signature
              </Typography>
            </Box>
          </Grid>
        </Grid>
      </Box>
      </Box>
      <EyeTestReportDialog open={printOpen} exam={visit} initialType="PRESCRIPTION" onClose={() => setPrintOpen(false)} />
    </Card>
  );
}
