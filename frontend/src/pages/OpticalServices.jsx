import React, { useState, useEffect, useRef, lazy, Suspense } from 'react';
import axios from 'axios';
import { fetchAllPages } from '../utils/fetchAllPages';
import { useLocation, useNavigate } from 'react-router-dom';
import { 
  Box, Card, Typography, Grid, TextField, Button, 
  MenuItem, Table, TableBody, TableCell, TableContainer, 
  TableHead, TableRow, Paper, Divider, Stack, Chip, 
  IconButton, Tooltip, Alert, Dialog, DialogTitle, 
  DialogContent, DialogActions, LinearProgress
} from '@mui/material';
import { 
  Visibility as EyeIcon, 
  Print as PrintIcon, 
  AssignmentTurnedIn as SaveIcon,
  NavigateNext as NextIcon,
  NavigateBefore as BackIcon,
  Search as SearchIcon,
  PersonAdd as AddPersonIcon,
  CompareArrows as CompareIcon,
  History as HistoryIcon,
  Keyboard as KeyboardIcon,
  ShoppingCartOutlined as SalesIcon,
  MedicalServices as MedicalIcon
} from '@mui/icons-material';

// Import Optical Sub-components. `layoutMode` defaults to 'single', which only ever needs
// SingleScreenEyeTestForm — but the 10-step wizard layout (ExaminationStepper + all 9 Step*
// components) and the two on-demand modals below used to be bundled eagerly too, so every visit
// to Eye Test paid for code nobody was using yet. Lazy-load everything but the default form.
import { stepsList } from '../components/optical/ExaminationStepper';
import SingleScreenEyeTestForm from '../components/optical/SingleScreenEyeTestForm';
import { expectedFeeStatus, feePayload, isFreeEyeTest } from '../utils/eyeTestBill';
import { testTypesLabel, testTypesTotal } from '../utils/eyeTestTypes';
import { EYE_TEST_SHORTCUTS, EYE_TEST_LENS_OPTIONS, useEyeTestShortcuts, focusEyeTestField } from '../components/optical/eyeTestShortcuts';
import { ShortcutHelpDialog } from './wholesale/WholesaleDialogs';
import { ensureEditAccess, hasDirectEdit } from '../utils/editPermissions';
import { cachedProfessionalOptions, loadProfessionalOptions } from '../utils/professionals';
import { OPTOMETRIST } from '../utils/professionalNames';
const ExaminationStepper = lazy(() => import('../components/optical/ExaminationStepper'));
const ExaminationSummarySidebar = lazy(() => import('../components/optical/ExaminationSummarySidebar'));
const PatientSearchModal = lazy(() => import('../components/optical/PatientSearchModal'));
const RxCompareModal = lazy(() => import('../components/optical/RxCompareModal'));
const PrintPrescriptionCard = lazy(() => import('../components/optical/PrintPrescriptionCard'));
const Step1PatientInfo = lazy(() => import('../components/optical/Step1PatientInfo'));
const Step2MedicalHistory = lazy(() => import('../components/optical/Step2MedicalHistory'));
const Step3VisualAcuity = lazy(() => import('../components/optical/Step3VisualAcuity'));
const Step4ObjectiveRefraction = lazy(() => import('../components/optical/Step4ObjectiveRefraction'));
const Step5SubjectiveRefraction = lazy(() => import('../components/optical/Step5SubjectiveRefraction'));
const Step6BinocularVision = lazy(() => import('../components/optical/Step6BinocularVision'));
const Step7EyeHealth = lazy(() => import('../components/optical/Step7EyeHealth'));
const Step8Diagnosis = lazy(() => import('../components/optical/Step8Diagnosis'));
const Step9Prescription = lazy(() => import('../components/optical/Step9Prescription'));

const StepViewFallback = () => (
  <Box sx={{ pt: 2 }}><LinearProgress /></Box>
);

// A real backend Customer id is a UUID; local/legacy records use human-readable
// "P-1001"-style codes as their id, which never match this shape.
const isBackendId = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

// One visit's identity, for collapsing duplicates. An exam that reached the backend carries
// a real row UUID (backendId) — that's the strongest key. Otherwise fall back to Patient ID +
// Test No, which is fixed for the life of a visit. Blank on both -> no usable key.
const examTestNoOf = (t) => (t?.testNo ?? t?.test_no ?? t?.diagnosisData?.testNo ?? t?.raw_data?.testNo ?? '').toString().trim();
const examPatientIdOf = (t) => (t?.patientId ?? t?.patient_id ?? t?.patientData?.id ?? '').toString().trim();
const examVisitKey = (t) => {
  const pid = examPatientIdOf(t);
  const tno = examTestNoOf(t);
  return (pid || tno) ? `${pid}|${tno}` : '';
};

// The merged Recent Examination Directory is (local cache) ++ (backend rows) with no natural
// join key, so the same visit can land in it two or three times: a locally-cached copy saved
// before it synced, plus the authoritative backend row, plus an older cache entry keyed by a
// stale preview number. Collapse them — backend row wins, local-only visits are kept once.
// Same patient, same name, same day — one test session. A local-only copy sharing this with a
// synced backend row is a failed earlier save attempt of that visit: its Test No was only a
// preview (the retry got the next number), so the Patient ID + Test No key alone misses it and
// it lingered in the cache as an extra "unsynced" visit (e.g. Nafih #1002 beside #1003).
const examSessionKey = (t) => {
  const pid = examPatientIdOf(t);
  const name = String(t?.name ?? t?.patient_name ?? '').trim().toLowerCase();
  const date = String(t?.date ?? t?.examination_date ?? '').slice(0, 10);
  return (pid && name && date) ? `${pid}|${name}|${date}` : '';
};

const dedupeExams = (list) => {
  const backendById = new Map();
  const backendVisitKeys = new Set();
  const backendSessionKeys = new Set();
  for (const t of list) {
    if (!t?.backendId) continue;
    if (!backendById.has(t.backendId)) backendById.set(t.backendId, t);
    const vk = examVisitKey(t);
    if (vk) backendVisitKeys.add(vk);
    const sk = examSessionKey(t);
    if (sk) backendSessionKeys.add(sk);
  }
  const out = [...backendById.values()];
  const localKeys = new Set();
  for (const t of list) {
    if (t?.backendId) continue; // already represented by the backend copy above
    const vk = examVisitKey(t);
    if (vk && backendVisitKeys.has(vk)) continue; // same visit as a synced backend row
    const sk = examSessionKey(t);
    if (sk && backendSessionKeys.has(sk)) continue; // stale copy of a test session that synced
    const key = vk || t?.id || null;
    if (key) {
      if (localKeys.has(key)) continue;
      localKeys.add(key);
    }
    out.push(t);
  }
  return out;
};

// Rebuilds the Clinical Refraction & Measurement Grid state (UCVA/PHVA, AR, Streak retinoscopy,
// IOP, lens options, orthoptics) for an exam being opened in Edit mode. Prefers the complete
// raw_data snapshot; falls back to the flat backend columns (`flat`) for records saved before
// those objects were snapshotted, so nothing in the grid comes back blank.
// A saved visit's Eye Test Master picks: the server's snapshot (row.test_types, or a directory
// row's testTypes) first, else the raw_data diagnosis snapshot. A visit saved before the master
// has none and keeps its free-text Test Type (testTypesTouched false → never re-sent).
const savedTestPicks = (row = {}, diag = {}) => {
  const d = diag && typeof diag === 'object' ? diag : {};
  const fromServer = [row.test_types, row.testTypes].find(v => Array.isArray(v) && v.length);
  return {
    testTypes: fromServer || (Array.isArray(d.testTypes) ? d.testTypes : []),
    testTypesTouched: false,
    testType: row.test_type || row.testType || d.testType || '',
  };
};

const buildClinicalGridState = (raw = {}, flat = {}) => {
  const pick = (...vals) => vals.find(v => v !== undefined && v !== null && v !== '') ?? '';
  const rawVa = raw.visualAcuity || {};
  const rawObj = raw.objectiveRefraction || {};
  const rawEye = raw.eyeHealth || {};
  return {
    visualAcuity: {
      distance: {
        odWo: pick(rawVa.distance?.odWo, flat.va_od_distance_unaided),
        osWo: pick(rawVa.distance?.osWo, flat.va_os_distance_unaided),
        odWith: pick(rawVa.distance?.odWith, flat.va_od_distance_corrected),
        osWith: pick(rawVa.distance?.osWith, flat.va_os_distance_corrected),
        odPinhole: pick(rawVa.distance?.odPinhole, flat.va_od_pinhole),
        osPinhole: pick(rawVa.distance?.osPinhole, flat.va_os_pinhole),
      },
      near: {
        odWo: pick(rawVa.near?.odWo, flat.va_od_near), osWo: pick(rawVa.near?.osWo, flat.va_os_near),
        odWith: rawVa.near?.odWith || '', osWith: rawVa.near?.osWith || '',
      },
      colorVision: rawVa.colorVision || 'Normal',
      contrastSensitivity: rawVa.contrastSensitivity || 'Normal',
      dominantEye: rawVa.dominantEye || 'Right (OD)',
    },
    objectiveRefraction: {
      autoRefraction: {
        od: {
          sph: pick(rawObj.autoRefraction?.od?.sph, flat.ar_sph_od),
          cyl: pick(rawObj.autoRefraction?.od?.cyl, flat.ar_cyl_od),
          axis: pick(rawObj.autoRefraction?.od?.axis, flat.ar_axis_od),
          va: rawObj.autoRefraction?.od?.va || '', pd: pick(rawObj.autoRefraction?.od?.pd, flat.distance_pd),
        },
        os: {
          sph: pick(rawObj.autoRefraction?.os?.sph, flat.ar_sph_os),
          cyl: pick(rawObj.autoRefraction?.os?.cyl, flat.ar_cyl_os),
          axis: pick(rawObj.autoRefraction?.os?.axis, flat.ar_axis_os),
          va: rawObj.autoRefraction?.os?.va || '', pd: rawObj.autoRefraction?.os?.pd || '',
        },
      },
      retinoscopy: {
        od: { sph: rawObj.retinoscopy?.od?.sph || '', cyl: rawObj.retinoscopy?.od?.cyl || '', axis: rawObj.retinoscopy?.od?.axis || '', va: rawObj.retinoscopy?.od?.va || '' },
        os: { sph: rawObj.retinoscopy?.os?.sph || '', cyl: rawObj.retinoscopy?.os?.cyl || '', axis: rawObj.retinoscopy?.os?.axis || '', va: rawObj.retinoscopy?.os?.va || '' },
      },
      kReading: rawObj.kReading || { odK1: '', odK2: '', osK1: '', osK2: '', cornealRadius: '', streakNotes: '' },
    },
    eyeHealth: {
      anterior: rawEye.anterior || { lids: '', lashes: '', conjunctiva: '', cornea: '', iris: '', lens: '', anteriorChamber: '' },
      posterior: rawEye.posterior || { disc: '', macula: '', retina: '', vessels: '' },
      iop: {
        od: pick(rawEye.iop?.od, flat.iop_od), os: pick(rawEye.iop?.os, flat.iop_os),
        method: rawEye.iop?.method || '',
      },
      cupDiscRatio: rawEye.cupDiscRatio || { od: '', os: '' },
      dilatedExam: rawEye.dilatedExam || '',
    },
    binocularVision: raw.binocularVision || {},
    prescription: raw.prescription || { selectedLenses: [], frameRecommendation: '', lensRecommendation: '' },
  };
};

export default function OpticalServices() {
  const navigate = useNavigate();
  const location = useLocation();
  const appointmentHandledRef = useRef(false);

  const [layoutMode, setLayoutMode] = useState('single'); // 'single' (Image 3 ERP view) or 'wizard'
  const [viewMode, setViewMode] = useState('form'); // 'form' or 'list'
  const [activeStep, setActiveStep] = useState(0);

  // Modals state
  const [searchModalOpen, setSearchModalOpen] = useState(false);
  const [compareModalOpen, setCompareModalOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  // Database Integration State
  const [pastExaminations, setPastExaminations] = useState([]);
  const [dbPatients, setDbPatients] = useState([]);
  const [recordsLoaded, setRecordsLoaded] = useState(false);
  const [doctorsList, setDoctorsList] = useState([]);
  // Doctor & Optometrist Master picker groups (display name -> 'Optometrists' / 'Doctors' / 'Other').
  const [doctorGroups, setDoctorGroups] = useState({});
  const applyDoctorOptions = (opts) => {
    setDoctorsList(opts.map(o => o.name));
    setDoctorGroups(Object.fromEntries(opts.map(o => [o.name, o.group])));
  };
  // Set when arriving here via Patient History's "Edit" action on a past exam — makes
  // handleSaveDraft PATCH that same backend EyeExamination row instead of always POSTing a
  // new one, which would otherwise leave the original unedited and create a duplicate.
  const [editingExamId, setEditingExamId] = useState(null);
  // Locks the patient/test-detail fields once a clinical record has been saved, so it can't be
  // silently mutated after the fact. Cleared by "New Patient" (handleResetAll) or by using the
  // history table's Edit icon (onSelectExamFromHistory) to intentionally resume that record.
  const [isRecordLocked, setIsRecordLocked] = useState(false);
  // Set while a loaded visit is read-only because the user's Direct Edit for Eye Test is OFF.
  const [editLockNotice, setEditLockNotice] = useState('');
  const editGateRef = useRef(0);
  // Unlock a reopened saved visit for editing — at once with Direct Edit ON, otherwise only once
  // an admin has approved an edit request for it (the form stays locked meanwhile).
  const gateExamEdit = (backendId, ref) => {
    const ticket = ++editGateRef.current;
    if (!backendId || hasDirectEdit('eye_test')) {
      setEditLockNotice('');
      setIsRecordLocked(false);
      return;
    }
    setIsRecordLocked(true);
    setEditLockNotice('Read-only — edit permission required. Checking…');
    ensureEditAccess({ module: 'eye_test', recordId: backendId, recordRef: ref ? `Test No ${ref}` : '' }).then((ok) => {
      if (ticket !== editGateRef.current) return; // another record was loaded meanwhile
      setIsRecordLocked(!ok);
      setEditLockNotice(ok ? '' : 'Read-only — edit permission required. Request sent / awaiting admin approval.');
    });
  };
  // Guards handleSavePatient against firing twice before the first call's POST resolves — two
  // near-simultaneous calls (e.g. an Enter keypress bouncing, or a stray double click) both read
  // the same not-yet-assigned patientData.id, both compute the same "next" patient_code via
  // getNextPatientId(), and both then race the backend's own collision check, which is only safe
  // against genuinely sequential requests. The loser hits a raw IntegrityError instead of the
  // graceful re-roll perform_create otherwise guarantees.
  const savingPatientRef = useRef(false);
  // Same idea for the "Save Clinical Record" button: a bounced Enter keypress or a stray
  // double-click was firing handleSaveDraft twice before the first call's POST resolved. Both
  // reads saw editingExamId still null, so both POSTed — producing two EyeExamination rows
  // (each minting its own fresh test_no) for a single save.
  const savingDraftRef = useRef(false);

  // Core Examination State
  const [patientData, setPatientData] = useState({
    id: '',
    customerId: null,
    name: '',
    age: '',
    gender: 'Male',
    phone: '',
    email: '',
    address: '',
    occupation: '',
    idType: '',
    idNumber: '',
    medicalAidName: '',
    medicalAidScheme: '',
    medicalAidMemberNumber: '',
    branch: 'Main Branch',
    appointmentNum: '',
    visitNum: '',
    assignedOptometrist: '',
    lastVisitDate: '',
    previousPrescription: '',
    visitHistory: []
  });

  const [medicalHistory, setMedicalHistory] = useState({
    chiefComplaints: [],
    medicalHistory: '',
    familyHistory: '',
    ocularHistory: '',
    previousSurgery: '',
    previousGlasses: '',
    currentMedication: '',
    allergy: '',
    contactLensHistory: '',
    lifestyle: '',
    hasDiabetes: false,
    hasHypertension: false,
    notes: ''
  });

  const [visualAcuity, setVisualAcuity] = useState({
    distance: { odWo: '', odWith: '', osWo: '', osWith: '', odPinhole: '', osPinhole: '' },
    near: { odWo: '', odWith: '', osWo: '', osWith: '' },
    colorVision: 'Normal',
    contrastSensitivity: 'Normal',
    dominantEye: 'Right (OD)'
  });

  const [objectiveRefraction, setObjectiveRefraction] = useState({
    autoRefraction: {
      od: { sph: '', cyl: '', axis: '', va: '', pd: '' },
      os: { sph: '', cyl: '', axis: '', va: '', pd: '' }
    },
    retinoscopy: {
      od: { sph: '', cyl: '', axis: '', va: '' },
      os: { sph: '', cyl: '', axis: '', va: '' }
    },
    kReading: {
      odK1: '', odK2: '', osK1: '', osK2: '', cornealRadius: '', streakNotes: ''
    }
  });

  const [subjectiveRefraction, setSubjectiveRefraction] = useState({
    od: { sph: '', cyl: '', axis: '', va: '' },
    os: { sph: '', cyl: '', axis: '', va: '' },
    nearAdd: '',
    pd: '',
    prism: '',
    balanceTest: '',
    fogging: '',
    duochrome: '',
    crossCylinder: ''
  });

  const [binocularVision, setBinocularVision] = useState({
    npc: '',
    coverTest: '',
    phoria: '',
    vergence: '',
    accommodation: '',
    worthFourDot: '',
    stereoVision: '',
    eyeDominance: ''
  });

  const [eyeHealth, setEyeHealth] = useState({
    anterior: { lids: '', lashes: '', conjunctiva: '', cornea: '', iris: '', lens: '', anteriorChamber: '' },
    posterior: { disc: '', macula: '', retina: '', vessels: '' },
    iop: { od: '', os: '', method: '' },
    cupDiscRatio: { od: '', os: '' },
    dilatedExam: ''
  });

  const [diagnosis, setDiagnosis] = useState({
    primary: '',
    icdCode: '',
    remarks: '',
    procedure: '',
    medicine: '',
    advice: '',
    nextReview: '',
    // Eye test fee — see utils/eyeTestBill.js (payLater = "Pay during frame/lens purchase").
    payLater: false,
    paymentMode: 'CASH',
    feeBankAccount: '',
    // Pay Now / No Payment / Pay After Sale, and whether the Payment Details screen confirmed it.
    paymentChoice: '',
    paymentConfirmed: false
  });

  const [prescription, setPrescription] = useState({
    selectedLenses: [],
    frameRecommendation: '',
    lensRecommendation: ''
  });

  // Sync Patients, Examinations, and Registered Doctors from Database / LocalStorage / API
  useEffect(() => {
    // Pure local-only read (no network) — used both for the instant first paint below and,
    // re-read fresh, inside fetchDatabaseRecords every time it runs (including the
    // 'optical_doctors_updated' refresh) so a just-purged/edited local record stays current.
    const readLocalPools = () => {
      let patientsList = [];
      let testsList = [];
      let docsList = [];
      try {
        const localCust = JSON.parse(localStorage.getItem('optical_sales_customers') || '[]');
        const localTests = JSON.parse(localStorage.getItem('optical_eye_tests') || '[]');
        const localDocs = JSON.parse(localStorage.getItem('optical_doctors') || '[]');

        // Purge legacy demo records (e.g. Mohammed, P-7375) from localStorage
        const cleanCust = localCust.filter(c => c.name && c.name !== 'Mohammed' && c.id !== 'P-7375');
        const cleanTests = localTests.filter(t => t.name && t.name !== 'Mohammed' && t.patientId !== 'P-7375' && t.id !== 'P-7375');

        localStorage.setItem('optical_sales_customers', JSON.stringify(cleanCust));
        localStorage.setItem('optical_eye_tests', JSON.stringify(cleanTests));

        patientsList = cleanCust;
        testsList = cleanTests;
        docsList = [...localDocs];
      } catch (e) {}
      return { patientsList, testsList, docsList };
    };

    // Registered Doctors & Optometrists come from the server master (utils/professionals.js);
    // names typed on older visits (optical_doctors) are still offered, grouped by their title.
    const docOptions = { first: OPTOMETRIST };

    // Deduplicate patients: prefer patient_code as the identity key so a locally-cached
    // record (id = "P-1001") and its backend counterpart (id = real UUID, patient_code =
    // "P-1001") collapse into one entry instead of showing the same patient twice.
    const buildLists = (patientsList, docsList) => {
      const uniquePatients = Array.from(
        new Map(patientsList.map(item => [item.patient_code || item.id || item.phone, item])).values()
      ).map(p => {
        // patientData.id is always displayed/typed as the human-readable code; the real
        // backend link (used to PATCH the same Customer row instead of creating a duplicate)
        // is tracked separately in customerId.
        const backendId = isBackendId(p.id) ? p.id : (p.customerId || null);
        const humanId = p.patient_code || (isBackendId(p.id) ? null : p.id) || p.id;
        return {
          ...p,
          id: humanId,
          customerId: backendId,
          // Records fetched straight from the backend carry these as snake_case
          // (id_type, medical_aid_name, ...); the UI/local cache always reads the
          // camelCase form, so alias them here rather than at every call site.
          idType: p.idType || p.id_type || '',
          idNumber: p.idNumber || p.id_number || '',
          medicalAidName: p.medicalAidName || p.medical_aid_name || '',
          medicalAidScheme: p.medicalAidScheme || p.medical_aid_scheme || '',
          medicalAidMemberNumber: p.medicalAidMemberNumber || p.medical_aid_member_number || ''
        };
      });
      return { uniquePatients, uniqueDocs: Array.from(new Set(docsList.filter(Boolean))) };
    };

    // Paint instantly from whatever is already on this device — no need to make the whole form
    // wait on the network for data the browser already has. recordsLoaded stays false until the
    // backend merge below finishes, so the appointment/edit-exam handoff effect still waits for
    // the authoritative pool before matching a patient.
    const localPools = readLocalPools();
    const localDocOptions = cachedProfessionalOptions(localPools.docsList, docOptions);
    if (localPools.patientsList.length || localPools.testsList.length || localDocOptions.length) {
      const { uniquePatients } = buildLists(localPools.patientsList, []);
      setDbPatients(uniquePatients);
      applyDoctorOptions(localDocOptions);
      setPastExaminations(dedupeExams(localPools.testsList));
    }

    const fetchDatabaseRecords = async () => {
      const local = readLocalPools();
      let patientsList = local.patientsList;
      let testsList = local.testsList;
      let docsList = local.docsList;
      let testsFetchOk = false;
      const docsReq = loadProfessionalOptions(docsList, docOptions).catch(() => cachedProfessionalOptions(docsList, docOptions));

      // Requested together — one after another, the hosted backend's per-request latency
      // stacked up. /api/sales/* lists are paginated, and page 1 alone held only the 20 newest
      // patients / exams, so every page is read.
      const custReq = fetchAllPages('/api/sales/customers/');
      const testsReq = fetchAllPages('/api/sales/eye-examinations/');
      [custReq, testsReq].forEach((req) => req.catch(() => {})); // awaited below

      try {
        const custData = await custReq;
        if (Array.isArray(custData)) {
          const apiCust = custData.filter(c => c.name && c.name !== 'Mohammed' && c.id !== 'P-7375');
          patientsList = [...patientsList, ...apiCust];
        }
      } catch (e) {}

      try {
        const testsData = await testsReq;
        if (Array.isArray(testsData)) {
          const apiTests = testsData.map(item => ({
            ...(item.raw_data || {
            id: item.visit_number || item.id,
            date: item.examination_date ? item.examination_date.split('T')[0] : '',
            patientId: item.patient_id,
            name: item.patient_name,
            doctor: item.optometrist,
            diagnosis: item.primary_diagnosis || item.diagnosis,
            rx: item.rx_summary || item.rx,
            subjectiveRefraction: {
              od: { sph: item.sub_sph_od, cyl: item.sub_cyl_od, axis: item.sub_axis_od, va: item.sub_va_od },
              os: { sph: item.sub_sph_os, cyl: item.sub_cyl_os, axis: item.sub_axis_os, va: item.sub_va_os },
              nearAdd: item.sub_add_od || item.sub_add_os,
              odNv: { sph: item.sub_add_od, va: item.sub_add_va_od },
              osNv: { sph: item.sub_add_os, va: item.sub_add_va_os }
            },
            medicalHistory: {
              pgpOdSph: item.pgp_od_sph,
              pgpOdCyl: item.pgp_od_cyl,
              pgpOdAxis: item.pgp_od_axis,
              pgpOdVa: item.pgp_od_va,
              pgpOdAdd: item.pgp_od_add,
              pgpOdAddVa: item.pgp_od_add_va,
              pgpOsSph: item.pgp_os_sph,
              pgpOsCyl: item.pgp_os_cyl,
              pgpOsAxis: item.pgp_os_axis,
              pgpOsVa: item.pgp_os_va,
              pgpOsAdd: item.pgp_os_add,
              pgpOsAddVa: item.pgp_os_add_va,
              previousGlassesDate: item.previous_glasses_date
            }
            }),
            // The saved raw_data snapshot has no idea what its own backend row id is (it was
            // built client-side before the save happened), so it never carries a usable link
            // back to this exact EyeExamination row — loading it from history could only ever
            // create a brand new duplicate record, never update the original. Stamp the real
            // UUID and the backend's authoritative test_no back on afterwards so "Load Exam"/
            // "Edit" can actually resume editing the same row instead of cloning it.
            backendId: item.id,
            testNo: item.test_no || item.raw_data?.testNo,
            // Eye Test Master picks as saved on the server (each with the price it was billed at).
            testTypes: Array.isArray(item.test_types) ? item.test_types : [],
            testType: item.test_type || '',
            // Fee status lives on the server (a deferred fee turns BILLED once New Sale bills it).
            ...(item.fee_status ? { feeStatus: item.fee_status, feeInvoiceNumber: item.fee_invoice_number || '' } : {}),
            // The backend columns are the authoritative identity of the visit — prefer them
            // over a possibly-blank raw_data snapshot so "Edit" always resumes the right row
            // and never regenerates the Patient ID / Test No on save.
            patientId: item.patient_id || item.raw_data?.patientId || item.raw_data?.patientData?.id || '',
            patientData: {
              ...(item.raw_data?.patientData || {}),
              id: item.patient_id || item.raw_data?.patientData?.id || item.raw_data?.patientId || ''
            },
            // Clinical Refraction & Measurement Grid, reconstructed from the raw_data snapshot
            // merged with the flat DB columns — so opening this row in Edit prefills UCVA/PHVA,
            // AR, Streak, IOP and lens options even for records saved before the snapshot
            // carried those objects.
            ...buildClinicalGridState(item.raw_data || {}, item)
          })).filter(t => t.name && t.name !== 'Mohammed' && t.patientId !== 'P-7375');
          testsList = [...testsList, ...apiTests];
          testsFetchOk = true;
        }
      } catch (e) {}


      const { uniquePatients } = buildLists(patientsList, docsList);
      setDbPatients(uniquePatients);
      applyDoctorOptions(await docsReq);
      // Backend rows are appended last, so dedupeExams keeps them and drops the matching
      // local-cache copies — the directory shows each visit exactly once.
      const mergedTests = dedupeExams(testsList);
      setPastExaminations(mergedTests);
      // Converge the local cache onto what actually synced: keep only visits with no backend
      // row yet, so next reload can't resurrect a stale duplicate. Backend-backed visits are
      // re-fetched fresh every load anyway. Only do this when the exam fetch actually
      // succeeded — otherwise an offline load would wipe records that are safe on the server
      // but not reachable right now.
      if (testsFetchOk) {
        try {
          const unsynced = mergedTests.filter(t => !t.backendId);
          localStorage.setItem('optical_eye_tests', JSON.stringify(unsynced));
        } catch (e) {}
      }
      setRecordsLoaded(true);
    };

    fetchDatabaseRecords();

    window.addEventListener('optical_doctors_updated', fetchDatabaseRecords);
    return () => window.removeEventListener('optical_doctors_updated', fetchDatabaseRecords);
  }, []);

  // Generates the next Patient ID by scanning every known patient/exam id for the highest
  // "P-NNNN" number in use and incrementing it. A plain count-based scheme (P-1001 + length)
  // isn't safe: pastExaminations can vary in length between sessions/reloads (depending on what
  // happened to load), so two different patients registered in different sessions could both
  // land on the same "next" number — which is exactly how two unrelated patients ended up
  // sharing the same Patient ID.
  //
  // That local scan is only a fallback now: on the hosted build the patient list is often still
  // loading (or the backend is waking up) when the form opens, so the scan saw nothing and
  // every new patient showed P-1001. The preview comes from the server
  // (/customers/next-patient-code/ = highest code in use + 1 for this store), and the REAL code
  // is assigned by the server at save time and reconciled back from the response — whatever
  // this function returns is display only.
  const [nextPatientIdPreview, setNextPatientIdPreview] = useState('');
  const fetchNextPatientId = async () => {
    try {
      const res = await axios.get('/api/sales/customers/next-patient-code/');
      if (res.data?.patient_code) setNextPatientIdPreview(res.data.patient_code);
    } catch (e) {}
  };
  useEffect(() => { fetchNextPatientId(); }, []);
  const getNextPatientId = () => {
    const allIds = [...(dbPatients || []), ...(pastExaminations || [])]
      .map(p => String(p.id || p.patientId || '').match(/^p-?(\d+)$/i))
      .filter(Boolean)
      .map(m => parseInt(m[1], 10));
    const localMax = allIds.length > 0 ? Math.max(...allIds) : 1000;
    // Server preview first (it sees every device's patients); local scan only when offline.
    return nextPatientIdPreview || `P-${localMax + 1}`;
  };

  // A blank new-patient form filled before the preview arrived (Render waking up) holds the
  // local fallback — swap in the server's number once it lands.
  useEffect(() => {
    if (!nextPatientIdPreview) return;
    setPatientData(prev => (
      !prev.customerId && !prev.name && (!prev.id || /^p-?\d+$/i.test(prev.id))
        ? { ...prev, id: nextPatientIdPreview } : prev
    ));
  }, [nextPatientIdPreview]);

  // The server may hand out a different code than the on-screen preview (another device saved
  // first, or the preview was stale). Move every local copy of this patient onto the real code.
  const reconcilePatientCode = (shownId, realId, customerId) => {
    if (!realId || realId === shownId) return;
    setPatientData(prev => (prev.id === shownId || !prev.id ? { ...prev, id: realId } : prev));
    const fix = (c) => (c.id === shownId ? { ...c, id: realId, customerId: customerId || c.customerId } : c);
    setDbPatients(prev => (prev || []).map(fix));
    try {
      const cached = JSON.parse(localStorage.getItem('optical_sales_customers') || '[]');
      localStorage.setItem('optical_sales_customers', JSON.stringify(cached.map(fix)));
    } catch (e) {}
  };

  // Real backend-tracked Test No preview (replaces the old `pastExaminations.length + 1`
  // guess, which — like the comment above explains for Patient ID — could repeat across
  // sessions). Fetched on mount and refreshed after every reset/save so it's always current.
  const [nextTestNoPreview, setNextTestNoPreview] = useState('');
  const fetchNextTestNo = async () => {
    try {
      const res = await axios.get('/api/sales/eye-examinations/next-test-no/');
      if (res.data?.test_no) setNextTestNoPreview(res.data.test_no);
    } catch (e) {}
  };
  useEffect(() => { fetchNextTestNo(); }, []);

  // Reset all examination fields to 100% blank
  const handleResetAll = () => {
    // Break any edit-lock left over from loading a past exam (see onSelectExamFromHistory) —
    // otherwise a fresh "new patient" form would still silently PATCH over that old record.
    setEditingExamId(null);
    setIsRecordLocked(false);
    editGateRef.current += 1; setEditLockNotice('');
    setPatientData({
      id: getNextPatientId(),
      customerId: null,
      name: '',
      age: '',
      gender: 'Male',
      phone: '',
      email: '',
      address: '',
      occupation: '',
      idType: '',
      idNumber: '',
      medicalAidName: '',
      medicalAidScheme: '',
      medicalAidMemberNumber: '',
      branch: 'Main Branch',
      appointmentNum: '',
      visitNum: '',
      assignedOptometrist: '',
      lastVisitDate: '',
      previousPrescription: '',
      visitHistory: []
    });

    setMedicalHistory({
      chiefComplaints: [],
      medicalHistory: '',
      familyHistory: '',
      ocularHistory: '',
      previousSurgery: '',
      previousGlasses: '',
      previousGlassesDate: '',
      currentMedication: '',
      allergy: '',
      contactLensHistory: '',
      lifestyle: '',
      hasDiabetes: false,
      hasHypertension: false,
      notes: '',
      pgpOdSph: '', pgpOdCyl: '', pgpOdAxis: '', pgpOdVa: '', pgpOdAdd: '',
      pgpOsSph: '', pgpOsCyl: '', pgpOsAxis: '', pgpOsVa: '', pgpOsAdd: ''
    });

    setVisualAcuity({
      distance: { odWo: '', odWith: '', osWo: '', osWith: '', odPinhole: '', osPinhole: '' },
      near: { odWo: '', odWith: '', osWo: '', osWith: '' },
      colorVision: 'Normal',
      contrastSensitivity: 'Normal',
      dominantEye: ''
    });

    setObjectiveRefraction({
      autoRefraction: {
        od: { sph: '', cyl: '', axis: '', va: '', pd: '' },
        os: { sph: '', cyl: '', axis: '', va: '', pd: '' }
      },
      retinoscopy: {
        od: { sph: '', cyl: '', axis: '', va: '' },
        os: { sph: '', cyl: '', axis: '', va: '' }
      },
      kReading: {
        odK1: '', odK2: '', osK1: '', osK2: '', cornealRadius: '', streakNotes: ''
      }
    });

    setSubjectiveRefraction({
      od: { sph: '', cyl: '', axis: '', va: '' },
      os: { sph: '', cyl: '', axis: '', va: '' },
      nearAdd: '',
      pd: '',
      prism: '',
      balanceTest: '',
      fogging: '',
      duochrome: '',
      crossCylinder: ''
    });

    setBinocularVision({
      npc: '',
      coverTest: '',
      phoria: '',
      vergence: '',
      accommodation: '',
      worthFourDot: '',
      stereoVision: '',
      eyeDominance: '',
      therapyNotes: ''
    });

    setEyeHealth({
      anterior: { lids: '', lashes: '', conjunctiva: '', cornea: '', iris: '', lens: '', anteriorChamber: '' },
      posterior: { disc: '', macula: '', retina: '', vessels: '' },
      iop: { od: '', os: '', method: '' },
      cupDiscRatio: { od: '', os: '' },
      dilatedExam: ''
    });

    setDiagnosis({
      primary: '',
      icdCode: '',
      remarks: '',
      procedure: '',
      medicine: '',
      advice: '',
      nextReview: '',
      ocularAssessment: '',
      ergonomicsAdvice: '',
      dispensingRemarks: '',
      procedureCharge: '0',
      medicineCharge: '0',
      medicalAidCharge: '0',
      customerPaidAmount: '0',
      payLater: false,
      paymentMode: 'CASH',
      feeBankAccount: '',
      paymentChoice: '',
      paymentConfirmed: false,
      // Eye Test Master picks — the form pre-selects the master's "Free Eye Test" once loaded.
      testType: '',
      testTypes: [],
      testTypesTouched: false,
      testNo: ''
    });
    fetchNextTestNo();

    setPrescription({
      selectedLenses: [],
      frameRecommendation: '',
      lensRecommendation: ''
    });
  };

  // Smart Keyboard Navigation Handler (Enter, ArrowRight, ArrowLeft, ArrowUp, ArrowDown)
  const handleKeyDownEnter = (e) => {
    const keys = ['Enter', 'ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown'];
    if (!keys.includes(e.key)) return;

    // Use e.target rather than document.activeElement: by the time this bubble-phase
    // handler runs, activeElement can already be one step stale (browser/MUI internals
    // reassign focus asynchronously relative to this listener), which was causing Enter
    // to skip two fields at once instead of one. e.target is fixed at dispatch time.
    const activeEl = e.target;
    // Do not override if user is inside a multiline textarea
    if (activeEl && activeEl.tagName === 'TEXTAREA') return;

    // Patient Details (single-screen form) flows in this exact order:
    //   Test No → Patient ID → Patient Name → Address → Place → Gender → Age → Mobile No →
    //   Email → ID Type → ID Number → Medical Aid Name → Scheme → Member No → Date →
    //   Test Type → Optometrist → Save
    // Enter on Save lets the button's own click run: it saves just the patient details, so no
    // separate "register patient" step is needed. This must NOT create/update an
    // eye-examinations record — that only happens via "Save Clinical Record".
    if (e.key === 'Enter' && activeEl?.id === 'eyetest-save-patient-btn') return;

    // Lens Options (last checkbox, PG) close the IOP card — Enter goes straight to ACCP (Final
    // Acceptance Rx, OD SPH), bypassing PGP (Previous Glasses Power), which stays click-reachable.
    if (e.key === 'Enter' && activeEl?.id === 'eyetest-lens-last') {
      const accp = document.querySelector('[data-et-field="accp"]');
      if (accp) {
        e.preventDefault();
        accp.focus();
        if (accp.select) accp.select();
        return;
      }
    }

    // Charges bar: Medicine Charge is the last charge field — Enter goes straight to "Save
    // Clinical Record" (not on down to the directory search), and Enter there lets the button's
    // own click open the save confirmation.
    if (e.key === 'Enter' && activeEl?.getAttribute?.('data-et-action') === 'saveRecord') return;
    if (e.key === 'Enter' && activeEl?.id === 'eyetest-medicine-charge-input') {
      const saveBtn = document.querySelector('[data-et-action="saveRecord"]');
      if (saveBtn && !saveBtn.disabled) {
        e.preventDefault();
        saveBtn.focus();
        return;
      }
    }

    // MUI selects are focusable <div>s, not inputs. A closed one opens its own menu on
    // Enter/ArrowUp/ArrowDown (MUI has already handled the key) — leave focus on it.
    const isSelectDisplay = (el) => !!el?.classList?.contains('MuiSelect-select');
    if (isSelectDisplay(activeEl) && e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;

    const container = document.getElementById('optical-single-form-container') || document.getElementById('optical-step-container');
    if (!container) return;

    // Filter STRICTLY to interactive inputs (exclude wrapper divs, hidden inputs, disabled inputs).
    // The Patient Details section's selects and its Save button are pulled in explicitly so Enter
    // stops on them too — scoped to that section so the clinical sections keep their existing flow.
    const getFocusables = () => Array.from(container.querySelectorAll(
      'input:not([type="hidden"]):not([disabled]), select:not([disabled]), #eyetest-patient-details .MuiSelect-select, #eyetest-save-patient-btn'
    )).filter(el => {
      if (el.tabIndex === -1 || el.offsetParent === null) return false;
      if (el.type === 'hidden' || el.getAttribute('aria-hidden') === 'true') return false;
      return true;
    });

    // Enter on an option in one of those selects' menus picks it (MUI's own handler); once the
    // menu has closed and handed focus back to the select, carry on to the next field.
    if (e.key === 'Enter' && activeEl?.getAttribute?.('role') === 'option') {
      setTimeout(() => {
        const sel = document.activeElement;
        if (!isSelectDisplay(sel) || !sel.closest('#eyetest-patient-details')) return;
        const list = getFocusables();
        const idx = list.indexOf(sel);
        const nextEl = idx >= 0 ? list[idx + 1] : null;
        if (nextEl) {
          nextEl.focus();
          if (nextEl.select) nextEl.select();
        }
      }, 0);
      return;
    }

    // Medical Aid Name is an MUI Autocomplete (an <input role="combobox">). Up/Down belong to
    // its option list — spatial navigation here was jumping focus to Optometrist instead of
    // highlighting an option. Enter while the list is open commits the highlighted option
    // (MUI's handler); once it has, carry on to the next field (Medical Aid Scheme).
    if (activeEl?.tagName === 'INPUT' && activeEl.getAttribute('role') === 'combobox') {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') return;
      if (e.key === 'Enter' && activeEl.getAttribute('aria-expanded') === 'true') {
        setTimeout(() => {
          const list = getFocusables();
          const idx = list.indexOf(activeEl);
          const nextEl = idx >= 0 ? list[idx + 1] : null;
          if (nextEl) {
            nextEl.focus();
            if (nextEl.select) nextEl.select();
          }
        }, 0);
        return;
      }
    }

    const focusables = getFocusables();

    if (focusables.length === 0) return;

    const currentIndex = focusables.indexOf(activeEl);

    // Enter & ArrowRight: Move to Next Adjacent Field
    if (e.key === 'Enter' || e.key === 'ArrowRight') {
      if (e.key === 'ArrowRight' && activeEl && activeEl.tagName === 'INPUT' && (activeEl.type === 'text' || !activeEl.type)) {
        if (activeEl.selectionStart !== null && activeEl.selectionStart < activeEl.value.length) {
          return; // Allow cursor movement inside text
        }
      }

      if (currentIndex >= 0 && currentIndex < focusables.length - 1) {
        e.preventDefault();
        const nextEl = focusables[currentIndex + 1];
        nextEl.focus();
        if (nextEl.select) nextEl.select();
      } else if (currentIndex === focusables.length - 1 && e.key === 'Enter') {
        e.preventDefault();
        if (activeStep < stepsList.length - 1) {
          setActiveStep(prev => prev + 1);
        }
      }
    }

    // ArrowLeft: Move to Previous Field
    else if (e.key === 'ArrowLeft') {
      if (activeEl && activeEl.tagName === 'INPUT' && (activeEl.type === 'text' || !activeEl.type)) {
        if (activeEl.selectionStart !== null && activeEl.selectionStart > 0) {
          return; // Allow cursor movement inside text
        }
      }

      if (currentIndex > 0) {
        e.preventDefault();
        const prevEl = focusables[currentIndex - 1];
        prevEl.focus();
        if (prevEl.select) prevEl.select();
      }
    }

    // ArrowDown: Spatial Navigation to element directly below
    else if (e.key === 'ArrowDown') {
      if (currentIndex >= 0 && activeEl) {
        const currRect = activeEl.getBoundingClientRect();
        const belowCandidates = focusables.filter(el => {
          const r = el.getBoundingClientRect();
          return r.top >= currRect.bottom - 4;
        });

        if (belowCandidates.length > 0) {
          e.preventDefault();
          belowCandidates.sort((a, b) => {
            const rA = a.getBoundingClientRect();
            const rB = b.getBoundingClientRect();
            const distA = Math.hypot((rA.left + rA.width / 2) - (currRect.left + currRect.width / 2), (rA.top - currRect.top));
            const distB = Math.hypot((rB.left + rB.width / 2) - (currRect.left + currRect.width / 2), (rB.top - currRect.top));
            return distA - distB;
          });
          const target = belowCandidates[0];
          target.focus();
          if (target.select) target.select();
        } else if (currentIndex < focusables.length - 1) {
          e.preventDefault();
          const nextEl = focusables[currentIndex + 1];
          nextEl.focus();
          if (nextEl.select) nextEl.select();
        }
      }
    }

    // ArrowUp: Spatial Navigation to element directly above
    else if (e.key === 'ArrowUp') {
      if (currentIndex >= 0 && activeEl) {
        const currRect = activeEl.getBoundingClientRect();
        const aboveCandidates = focusables.filter(el => {
          const r = el.getBoundingClientRect();
          return r.bottom <= currRect.top + 4;
        });

        if (aboveCandidates.length > 0) {
          e.preventDefault();
          aboveCandidates.sort((a, b) => {
            const rA = a.getBoundingClientRect();
            const rB = b.getBoundingClientRect();
            const distA = Math.hypot((rA.left + rA.width / 2) - (currRect.left + currRect.width / 2), (currRect.top - rA.top));
            const distB = Math.hypot((rB.left + rB.width / 2) - (currRect.left + currRect.width / 2), (currRect.top - rB.top));
            return distA - distB;
          });
          const target = aboveCandidates[0];
          target.focus();
          if (target.select) target.select();
        } else if (currentIndex > 0) {
          e.preventDefault();
          const prevEl = focusables[currentIndex - 1];
          prevEl.focus();
          if (prevEl.select) prevEl.select();
        }
      }
    }
  };

  // Keyboard shortcuts (map + help text: components/optical/eyeTestShortcuts.js). Section keys
  // jump to a section's first field on the single-screen form; Alt+N / Alt+P step the wizard.
  // Buttons owned by the form (Orthoptics, Rx Print, Save Clinical Record) are clicked through
  // their data-et-action hook so a disabled (locked) button stays inert.
  const shortcutRootRef = useRef(null);
  const clickEyeTestAction = (action) => {
    const btn = document.querySelector(`[data-et-action="${action}"]`);
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  };
  const eyeTestShortcuts = {
    patientName: () => focusEyeTestField('patientName'),
    newPatient: () => { handleResetAll(); setTimeout(() => focusEyeTestField('patientName'), 30); },
    searchPatient: () => setSearchModalOpen(true),
    mobile: () => focusEyeTestField('mobile'),
    medicalAid: () => focusEyeTestField('medicalAid'),
    testDate: () => focusEyeTestField('testDate'),
    optometrist: () => focusEyeTestField('optometrist'),
    // Through the form's Save button, so the Payment Details screen follows like a click.
    savePatient: () => { if (!isRecordLocked) clickEyeTestAction('savePatient'); },
    ucva: () => focusEyeTestField('ucva'),
    phva: () => focusEyeTestField('phva'),
    ar: () => focusEyeTestField('ar'),
    streak: () => focusEyeTestField('streak'),
    iop: () => focusEyeTestField('iop'),
    lens: (e) => {
      const lens = EYE_TEST_LENS_OPTIONS[Number(e.key) - 1];
      if (!lens || isRecordLocked) return false;
      setPrescription(prev => {
        const current = prev.selectedLenses || [];
        return { ...prev, selectedLenses: current.includes(lens) ? current.filter(l => l !== lens) : [...current, lens] };
      });
      return true;
    },
    pgp: () => focusEyeTestField('pgp'),
    accp: () => focusEyeTestField('accp'),
    observations: () => focusEyeTestField('observations'),
    diagnosis: () => focusEyeTestField('diagnosis'),
    nextVisit: () => focusEyeTestField('nextVisit'),
    charges: () => focusEyeTestField('charges'),
    orthoptics: () => clickEyeTestAction('orthoptics'),
    rxPrint: () => clickEyeTestAction('rxPrint'),
    saveRecord: () => clickEyeTestAction('saveRecord'),
    directory: () => focusEyeTestField('directory'),
  };
  const singleFormActive = viewMode === 'form' && layoutMode === 'single';
  useEyeTestShortcuts(shortcutRootRef, {
    ...Object.fromEntries(Object.entries(eyeTestShortcuts).map(([id, run]) => [
      id,
      // Search works from any view; the rest need the single-screen form on screen.
      (e) => (singleFormActive || id === 'searchPatient' ? run(e) : false),
    ])),
    historyQueue: () => setViewMode(prev => (prev === 'list' ? 'form' : 'list')),
    layout: () => setLayoutMode(prev => (prev === 'single' ? 'wizard' : 'single')),
    stepNext: () => {
      if (layoutMode !== 'wizard' || viewMode !== 'form') return false;
      setActiveStep(prev => Math.min(prev + 1, stepsList.length - 1));
      return true;
    },
    stepPrev: () => {
      if (layoutMode !== 'wizard' || viewMode !== 'form') return false;
      setActiveStep(prev => Math.max(prev - 1, 0));
      return true;
    },
    help: () => setShortcutsOpen(true),
  });

  // Selecting an existing patient restores their permanent Patient ID (+ the real backend
  // customerId link) and contact/demographic details, but always starts a NEW visit: a fresh
  // Test No and a clean clinical form. Patient ID ties every visit back to the one patient;
  // the Test No identifies this single visit. A returning patient's follow-up must never
  // silently overwrite an earlier exam — see the editingExamId reset below.
  // A brand-new patient (typed in directly, never selected) likewise gets a fresh Patient ID
  // and Test No.
  const handleSelectPatient = (selected, visitTestNo = '') => {
    // A returning patient's visit is a brand-new examination record, not an edit of their last
    // one. Drop any record link / edit-lock left over from a previously saved exam so Save
    // POSTs a fresh row (new UUID + new Test No) against this same patient and every prior
    // visit stays untouched in history.
    setEditingExamId(null);
    setIsRecordLocked(false);
    editGateRef.current += 1; setEditLockNotice('');
    fetchNextTestNo();

    setPatientData(prev => ({
      ...prev,
      ...selected,
      testNo: undefined,
      visitNum: `VIS-${Math.floor(100 + Math.random() * 900)}`,
      appointmentNum: `APT-${Math.floor(1000 + Math.random() * 9000)}`
    }));

    // Find this patient's most recent past visit so its ACCP (the Rx they were finally
    // accepted/prescribed) can be carried forward as THIS visit's PGP (previous glasses
    // power) — standard clinical workflow: what was prescribed last time is what they're
    // wearing now. Everything else clinical (UCVA, AR, retinoscopy, ACCP, diagnosis, etc.)
    // starts blank below, ready for fresh findings at this new visit.
    const sId = String(selected?.id || '').toLowerCase().trim();
    const sPhone = String(selected?.phone || '').toLowerCase().trim();
    const lastExam = (pastExaminations || [])
      .filter(e => {
        const eId = String(e.patientId || e.patient_id || '').toLowerCase().trim();
        const ePhone = String(e.phone || '').toLowerCase().trim();
        return (sId && eId && sId === eId) || (sPhone && ePhone && sPhone === ePhone);
      })
      .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0))[0];
    const lastRx = lastExam?.subjectiveRefraction || {};

    setMedicalHistory(prev => ({
      ...prev,
      pgpOdSph: lastRx?.od?.sph || '',
      pgpOdCyl: lastRx?.od?.cyl || '',
      pgpOdAxis: lastRx?.od?.axis || '',
      pgpOdVa: lastRx?.od?.va || '',
      pgpOdAdd: lastRx?.nearAdd || '',
      pgpOdAddVa: lastRx?.odNv?.va || '',
      pgpOsSph: lastRx?.os?.sph || '',
      pgpOsCyl: lastRx?.os?.cyl || '',
      pgpOsAxis: lastRx?.os?.axis || '',
      pgpOsVa: lastRx?.os?.va || '',
      pgpOsAdd: lastRx?.nearAdd || '',
      pgpOsAddVa: lastRx?.osNv?.va || '',
      previousGlassesDate: lastExam?.date || ''
    }));

    setSubjectiveRefraction({
      od: { sph: '', cyl: '', axis: '', va: '' },
      os: { sph: '', cyl: '', axis: '', va: '' },
      nearAdd: '', pd: '', prism: '', balanceTest: '', fogging: '', duochrome: '', crossCylinder: ''
    });
    setVisualAcuity({
      distance: { odWo: '', odWith: '', osWo: '', osWith: '', odPinhole: '', osPinhole: '' },
      near: { odWo: '', odWith: '', osWo: '', osWith: '' },
      colorVision: 'Normal', contrastSensitivity: 'Normal', dominantEye: 'Right (OD)'
    });
    setObjectiveRefraction({
      autoRefraction: { od: { sph: '', cyl: '', axis: '', va: '', pd: '' }, os: { sph: '', cyl: '', axis: '', va: '', pd: '' } },
      retinoscopy: { od: { sph: '', cyl: '', axis: '', va: '' }, os: { sph: '', cyl: '', axis: '', va: '' } },
      kReading: { odK1: '', odK2: '', osK1: '', osK2: '', cornealRadius: '', streakNotes: '' }
    });
    setEyeHealth({
      anterior: { lids: '', lashes: '', conjunctiva: '', cornea: '', iris: '', lens: '', anteriorChamber: '' },
      posterior: { disc: '', macula: '', retina: '', vessels: '' },
      iop: { od: '', os: '', method: '' },
      cupDiscRatio: { od: '', os: '' },
      dilatedExam: ''
    });
    setPrescription({ selectedLenses: [], frameRecommendation: '', lensRecommendation: '' });
    setDiagnosis(prev => ({
      ...prev,
      testNo: visitTestNo || nextTestNoPreview || '',
      primary: '', icdCode: '', remarks: '', procedure: '', medicine: '', advice: '', nextReview: '', nextReviewDate: '',
      // The picked Test Type(s) stay; the charge restarts from their total.
      procedureCharge: String(testTypesTotal(prev.testTypes)), medicineCharge: '0', medicalAidCharge: '0', customerPaidAmount: '0',
      payLater: false, paymentMode: 'CASH', feeBankAccount: '', paymentChoice: '', paymentConfirmed: false
    }));
  };

  // "Start Eye Test" hands a patient/appointment across via navigate() state from either the
  // Appointments page ({ appointment }) or Patient History ({ patient }). Waits for dbPatients
  // to finish loading so a handoff linked to an existing Customer resolves through the normal
  // "restore their own ID/history" path instead of being treated as a brand-new patient.
  useEffect(() => {
    const apt = location.state?.appointment;
    const directPatient = location.state?.patient;
    const editExam = location.state?.editExam;
    if ((!apt && !directPatient && !editExam) || appointmentHandledRef.current || !recordsLoaded) return;
    appointmentHandledRef.current = true;

    // Patient History's per-visit "Edit" button — reload a past exam's full clinical record
    // (not just patient identity, unlike the appointment/direct-patient handoffs below) so
    // corrections save back over the same visit instead of starting a blank new one.
    if (editExam) {
      const raw = editExam.raw_data || {};
      // The backend's authoritative values for this exact visit — an edit must reuse these,
      // never regenerate them. editExam.test_no is the real persisted test_no; editExam.testNo
      // is only the stale client-side snapshot (blank on records saved before this was fixed).
      const lockedTestNo = editExam.test_no || editExam.testNo || raw.diagnosisData?.testNo || raw.diagnosis?.testNo || '';
      const lockedPatientId = editExam.patient_id || editExam.patientId || raw.patientData?.id || '';
      setEditingExamId(editExam.backendId || null);
      gateExamEdit(editExam.backendId, editExam.test_no || editExam.testNo || editExam.patient_id);
      setPatientData(prev => ({
        ...prev,
        ...(raw.patientData || {}),
        id: lockedPatientId || prev.id,
        customerId: editExam.customerId || raw.patientData?.customerId || prev.customerId,
        name: editExam.name || raw.patientData?.name || '',
        phone: editExam.phone || raw.patientData?.phone || '',
        visitNum: editExam.id || prev.visitNum
      }));
      if (editExam.subjectiveRefraction) setSubjectiveRefraction(editExam.subjectiveRefraction);
      if (editExam.medicalHistory) setMedicalHistory(prev => ({ ...prev, ...editExam.medicalHistory }));
      // raw.diagnosisData is the full diagnosis object (charges, testNo, primary, ...); older
      // snapshots only stored raw.diagnosis as a plain string, so fall back to that.
      if (raw.diagnosisData && typeof raw.diagnosisData === 'object') {
        setDiagnosis({ ...raw.diagnosisData, testNo: lockedTestNo || raw.diagnosisData.testNo || '' });
      } else if (raw.diagnosis && typeof raw.diagnosis === 'object') {
        setDiagnosis({ ...raw.diagnosis, testNo: lockedTestNo || raw.diagnosis.testNo || '' });
      } else {
        setDiagnosis(prev => ({ ...prev, primary: (typeof raw.diagnosis === 'string' ? raw.diagnosis : '') || editExam.diagnosis || '', testNo: lockedTestNo || prev.testNo }));
      }
      setDiagnosis(prev => ({ ...prev, ...savedTestPicks(editExam, raw.diagnosisData || raw.diagnosis) }));
      // Clinical Refraction & Measurement Grid — UCVA/PHVA, AR, Streak, IOP, lens options,
      // orthoptics. Rebuilt from the raw_data snapshot (falling back to the flat DB columns on
      // editExam itself) so every grid field prefills instead of coming back blank.
      const grid = buildClinicalGridState(raw, editExam);
      setVisualAcuity(grid.visualAcuity);
      setObjectiveRefraction(grid.objectiveRefraction);
      setEyeHealth(grid.eyeHealth);
      if (grid.binocularVision && Object.keys(grid.binocularVision).length) {
        setBinocularVision(prev => ({ ...prev, ...grid.binocularVision }));
      }
      setPrescription(grid.prescription);
      return;
    }

    if (directPatient) {
      const matched = directPatient.customerId
        ? dbPatients.find(p => p.customerId === directPatient.customerId)
        : null;
      handleSelectPatient(matched || directPatient);
      return;
    }

    const matched = apt.customerId
      ? dbPatients.find(p => p.customerId === apt.customerId)
      : null;

    if (matched) {
      // This appointment already reserved its own Test No at booking time (a distinct visit) —
      // carry it into the exam rather than letting handleSelectPatient mint another.
      handleSelectPatient(matched, apt.testNo);
    } else {
      // The Patient ID/Test No were already assigned (and possibly quoted to the patient) at
      // booking time in Appointments.jsx — use those rather than re-guessing fresh ones here,
      // so what shows up matches what the front desk saw.
      setPatientData(prev => ({
        ...prev,
        id: apt.patientId || getNextPatientId(),
        customerId: apt.customerId || null,
        name: apt.name || '',
        phone: apt.phone || '',
        email: apt.email || '',
        age: apt.age || '',
        gender: apt.gender || 'Male',
        assignedOptometrist: apt.optometrist || '',
        appointmentNum: apt.id || '',
        lastVisitDate: apt.date || ''
      }));
      if (apt.testNo) {
        setDiagnosis(prev => ({ ...prev, testNo: apt.testNo }));
      }
    }
  }, [location.state, recordsLoaded, dbPatients]);

  const handleRegisterNewPatient = (newP) => {
    setPatientData(newP);
    setDbPatients(prev => [newP, ...prev]);
  };

  // Saves ONLY the patient/demographic details to the Customer database — used by the small
  // "Save" button next to Mobile No and by pressing Enter there. This must never write into
  // optical_eye_tests / pastExaminations or call the eye-examinations API: doing so was what
  // made a row appear in the Recent Examination Directory before any clinical test data had
  // been entered. A directory row is only created by handleSaveDraft ("Save Clinical Record").
  const handleSavePatient = async () => {
    if (!patientData?.name || patientData.name.trim() === '') {
      alert("Please enter Patient Name before saving.");
      return false;
    }
    // See savingPatientRef's declaration — refuses a second overlapping call instead of racing
    // the first one's still-in-flight patient_code reservation.
    if (savingPatientRef.current) return false;
    savingPatientRef.current = true;

    const effectivePatientId = patientData?.id || getNextPatientId();
    if (!patientData?.id) {
      setPatientData(prev => ({ ...prev, id: effectivePatientId }));
    }

    const customerRecord = {
      id: effectivePatientId,
      name: patientData?.name || '',
      phone: patientData?.phone || '',
      email: patientData?.email || '',
      age: patientData?.age || '',
      gender: patientData?.gender || '',
      address: patientData?.address || '',
      place: patientData?.place || patientData?.city || '',
      city: patientData?.place || patientData?.city || '',
      idType: patientData?.idType || '',
      idNumber: patientData?.idNumber || '',
      medicalAidName: patientData?.medicalAidName || '',
      medicalAidScheme: patientData?.medicalAidScheme || '',
      medicalAidMemberNumber: patientData?.medicalAidMemberNumber || '',
      assignedOptometrist: patientData?.assignedOptometrist || ''
    };

    let customerId = patientData?.customerId || null;
    if (!customerId && patientData?.phone) {
      const existingMatch = dbPatients.find(c => c.phone && c.phone === patientData.phone);
      if (existingMatch?.customerId) customerId = existingMatch.customerId;
    }

    // Save locally to the patients list only — not optical_eye_tests / pastExaminations.
    try {
      const existingCust = JSON.parse(localStorage.getItem('optical_sales_customers') || '[]');
      const updatedCust = [customerRecord, ...existingCust.filter(c => c.id !== customerRecord.id)];
      localStorage.setItem('optical_sales_customers', JSON.stringify(updatedCust));

      if (patientData.assignedOptometrist) {
        const localDocs = JSON.parse(localStorage.getItem('optical_doctors') || '[]');
        if (!localDocs.includes(patientData.assignedOptometrist)) {
          const updatedDocs = [...localDocs, patientData.assignedOptometrist];
          localStorage.setItem('optical_doctors', JSON.stringify(updatedDocs));
          setDoctorsList(prev => Array.from(new Set([...prev, patientData.assignedOptometrist])));
        }
      }

      setDbPatients(updatedCust);
    } catch (e) {}

    // Send to API Database (Customer only — no eye-examinations call here)
    try {
      // Backend Customer model fields are snake_case (id_type, medical_aid_name, ...) —
      // camelCase keys in customerRecord are silently ignored by the serializer, so map
      // them explicitly here, same as patient_code below.
      const customerApiPayload = {
        ...customerRecord,
        id: undefined,
        patient_code: effectivePatientId,
        id_type: patientData?.idType || '',
        id_number: patientData?.idNumber || '',
        medical_aid_name: patientData?.medicalAidName || '',
        medical_aid_scheme: patientData?.medicalAidScheme || '',
        medical_aid_member_number: patientData?.medicalAidMemberNumber || ''
      };
      const res = customerId
        ? await axios.patch(`/api/sales/customers/${customerId}/`, customerApiPayload)
        : await axios.post('/api/sales/customers/', customerApiPayload);
      if (res.data?.id && !customerId) {
        customerId = res.data.id;
        setPatientData(prev => ({ ...prev, customerId }));
      }
      // The server assigns the real code — show and keep that, not the preview.
      const savedCode = res.data?.patient_code || effectivePatientId;
      reconcilePatientCode(effectivePatientId, savedCode, customerId);
      fetchNextPatientId();
      alert(`Patient "${patientData.name}" (${savedCode}) saved successfully!`);
    } catch (e) {
      // Surface the real reason (validation error / offline / server error) instead of a
      // generic message — a silent guess here is what made this failure impossible to
      // diagnose from the UI alone. Django's DEBUG error pages come back as a full HTML
      // document (Content-Type text/html) rather than JSON — dumping that raw markup into an
      // alert() was unreadable, so pull just the exception title out of it when present.
      console.warn("API database save notice:", e.response?.data || e);
      let detail;
      if (e.response) {
        const raw = e.response.data;
        if (typeof raw === 'string' && /<title>/i.test(raw)) {
          detail = raw.match(/<title>([\s\S]*?)<\/title>/i)[1].replace(/\s+/g, ' ').trim();
        } else {
          detail = (typeof raw === 'string' ? raw : JSON.stringify(raw)) || `HTTP ${e.response.status}`;
        }
      } else {
        detail = e.message || 'No response from server';
      }
      alert(`Saved locally, but syncing "${patientData.name}"'s details to the database failed: ${detail}`);
    } finally {
      savingPatientRef.current = false;
    }
    // Details are saved (at least locally). The single-screen form now opens Payment Details,
    // and moves on to the Clinical Refraction & Measurement Grid once that is confirmed.
    return true;
  };

  // "Save Clinical Record" must not create a directory entry for a visit where no actual test
  // data was entered yet — only patient/registration fields. Checks the real clinical sections
  // (medical history, acuity, refraction, binocular vision, eye health, diagnosis, prescription),
  // not the patient-detail fields, which are saved separately via the Mobile No "Save" button.
  const hasClinicalData = () => {
    const filled = (v) => v !== undefined && v !== null && String(v).trim() !== '';
    const any = (...vals) => vals.some(filled);

    return (
      any(diagnosis?.primary, diagnosis?.remarks, diagnosis?.procedure, diagnosis?.medicine, diagnosis?.advice, diagnosis?.icdCode) ||
      any(
        subjectiveRefraction?.od?.sph, subjectiveRefraction?.od?.cyl, subjectiveRefraction?.od?.axis, subjectiveRefraction?.od?.va,
        subjectiveRefraction?.os?.sph, subjectiveRefraction?.os?.cyl, subjectiveRefraction?.os?.axis, subjectiveRefraction?.os?.va,
        subjectiveRefraction?.nearAdd, subjectiveRefraction?.pd,
        subjectiveRefraction?.odNv?.sph, subjectiveRefraction?.odNv?.va, subjectiveRefraction?.osNv?.sph, subjectiveRefraction?.osNv?.va
      ) ||
      any(
        objectiveRefraction?.autoRefraction?.od?.sph, objectiveRefraction?.autoRefraction?.od?.cyl, objectiveRefraction?.autoRefraction?.od?.axis,
        objectiveRefraction?.autoRefraction?.os?.sph, objectiveRefraction?.autoRefraction?.os?.cyl, objectiveRefraction?.autoRefraction?.os?.axis,
        objectiveRefraction?.retinoscopy?.od?.sph, objectiveRefraction?.retinoscopy?.os?.sph
      ) ||
      any(
        visualAcuity?.distance?.odWo, visualAcuity?.distance?.odWith, visualAcuity?.distance?.osWo, visualAcuity?.distance?.osWith,
        visualAcuity?.near?.odWo, visualAcuity?.near?.odWith, visualAcuity?.near?.osWo, visualAcuity?.near?.osWith
      ) ||
      (Array.isArray(medicalHistory?.chiefComplaints) && medicalHistory.chiefComplaints.length > 0) ||
      any(
        medicalHistory?.medicalHistory, medicalHistory?.familyHistory, medicalHistory?.ocularHistory, medicalHistory?.previousSurgery,
        medicalHistory?.previousGlasses, medicalHistory?.currentMedication, medicalHistory?.allergy, medicalHistory?.contactLensHistory, medicalHistory?.notes
      ) ||
      Boolean(medicalHistory?.hasDiabetes) || Boolean(medicalHistory?.hasHypertension) ||
      any(
        binocularVision?.npc, binocularVision?.coverTest, binocularVision?.phoria, binocularVision?.vergence,
        binocularVision?.accommodation, binocularVision?.worthFourDot, binocularVision?.stereoVision, binocularVision?.eyeDominance
      ) ||
      any(
        eyeHealth?.anterior?.lids, eyeHealth?.anterior?.lashes, eyeHealth?.anterior?.conjunctiva, eyeHealth?.anterior?.cornea,
        eyeHealth?.anterior?.iris, eyeHealth?.anterior?.lens, eyeHealth?.anterior?.anteriorChamber,
        eyeHealth?.posterior?.disc, eyeHealth?.posterior?.macula, eyeHealth?.posterior?.retina, eyeHealth?.posterior?.vessels,
        eyeHealth?.iop?.od, eyeHealth?.iop?.os, eyeHealth?.dilatedExam
      ) ||
      (Array.isArray(prescription?.selectedLenses) && prescription.selectedLenses.length > 0) ||
      any(prescription?.frameRecommendation, prescription?.lensRecommendation)
    );
  };

  // The save checks on their own, so the single-screen form can run them before it opens the
  // payment screen for a paid test.
  const validateClinicalRecord = () => {
    if (!patientData?.name || patientData.name.trim() === '') {
      alert("Please enter Patient Name before saving clinical record.");
      return false;
    }

    if (!hasClinicalData()) {
      alert("Please enter at least one test detail (refraction, acuity, diagnosis, etc.) before saving the clinical record.");
      return false;
    }
    return true;
  };

  const handleSaveDraft = async () => {
    // A reopened visit waiting for edit approval is read-only (see gateExamEdit).
    if (editingExamId && editLockNotice) {
      alert('This examination is read-only until an admin approves your edit request.');
      return;
    }
    if (!validateClinicalRecord()) return;

    // See savingDraftRef's declaration — refuse a second overlapping call so a bounced
    // Enter / double-click can't POST two duplicate exam rows.
    if (savingDraftRef.current) return;
    savingDraftRef.current = true;

    // Are we editing an exam that's already on record? (Either arrived here via Patient
    // History's "Edit", loaded from the directory table, or just saved this session.) If so,
    // the visit's identity is fixed: reuse the existing Patient ID / Test No and PATCH — never
    // regenerate them, never fall through to getNextPatientId()/nextTestNoPreview, which is
    // what produced a brand-new patient code + test number on every edit.
    const isEditingExisting = Boolean(editingExamId);
    // The record being edited, as last loaded from the backend/directory — its patientId /
    // testNo are the authoritative identity of this visit and must survive the edit even if
    // the on-screen fields were blanked while loading an older snapshot.
    const editingSource = isEditingExisting
      ? (pastExaminations || []).find(t => t.backendId && t.backendId === editingExamId)
      : null;

    // The Patient ID / Test No fields show auto-generated placeholders (P-1001, "1", ...) until
    // the user types over them, but those display values were never written back into state —
    // so saved records ended up with a blank patient ID / test no. Persist the same auto values
    // now (matching the exact formula SingleScreenEyeTestForm uses to display them).
    const effectivePatientId = patientData?.id
      || editingSource?.patientId
      || (isEditingExisting ? '' : getNextPatientId());
    const effectiveTestNo = diagnosis?.testNo
      || editingSource?.testNo
      || (isEditingExisting ? '' : (nextTestNoPreview || (pastExaminations?.length + 1).toString()));
    if (!patientData?.id && effectivePatientId) {
      setPatientData(prev => ({ ...prev, id: effectivePatientId }));
    }
    if (!diagnosis?.testNo && effectiveTestNo) {
      setDiagnosis(prev => ({ ...prev, testNo: effectiveTestNo }));
    }

    const examRecord = {
      // A stable key derived from patient + test no (both now fixed for the duration of this
      // visit — see the Patient ID / Test No persistence fix above) so re-saving the same visit
      // (e.g. clicking Save again after filling in more sections) replaces this exact local
      // entry instead of appending a lookalike duplicate row to the Recent Examination Directory.
      id: `${effectivePatientId}_${effectiveTestNo}`,
      // The real EyeExamination row this local entry mirrors (set once known). Loading it from
      // the directory reads this to PATCH the same row instead of POSTing a duplicate.
      backendId: editingExamId || editingSource?.backendId || null,
      date: new Date().toISOString().split('T')[0],
      testNo: effectiveTestNo,
      patientId: effectivePatientId,
      name: patientData?.name || '',
      phone: patientData?.phone || '',
      age: patientData?.age || '',
      gender: patientData?.gender || '',
      address: patientData?.address || '',
      place: patientData?.place || patientData?.city || '',
      assignedOptometrist: patientData?.assignedOptometrist || '',
      doctor: patientData?.assignedOptometrist || '',
      diagnosis: diagnosis?.primary || 'Routine Refraction',
      procedureCharge: diagnosis?.procedureCharge || '0',
      medicineCharge: diagnosis?.medicineCharge || '0',
      medicalAidCharge: diagnosis?.medicalAidCharge || '0',
      medicalAidName: patientData?.medicalAidName || '',
      // How the fee was settled (Cash / GPay now, free, or deferred to the next New Sale bill).
      // feeStatus is what the server will derive; the reconcile below replaces it with the real one.
      customerPaidAmount: diagnosis?.customerPaidAmount ?? '0',
      isFreeTest: isFreeEyeTest(diagnosis),
      feeStatus: expectedFeeStatus(diagnosis),
      rx: `OD: ${subjectiveRefraction?.od?.sph || ''} SPH / ${subjectiveRefraction?.od?.cyl || ''} CYL @ ${subjectiveRefraction?.od?.axis || ''}° | OS: ${subjectiveRefraction?.os?.sph || ''} SPH / ${subjectiveRefraction?.os?.cyl || ''} CYL @ ${subjectiveRefraction?.os?.axis || ''}°`,
      // Snapshot patientData with the resolved identity baked in — the raw patientData in state
      // can still carry a blank id (the setPatientData above is async), and loading that blank
      // snapshot back via Edit is exactly what made the next save mint a fresh Patient ID.
      patientData: { ...patientData, id: effectivePatientId, testNo: effectiveTestNo },
      subjectiveRefraction,
      medicalHistory,
      prescription,
      // Full diagnosis object (charges, testNo, primary, advice, ...) so an edit restores every
      // field, not just the primary-diagnosis string kept in `diagnosis` above for the table.
      diagnosisData: diagnosis,
      // The Clinical Refraction & Measurement Grid state — UCVA/PHVA (visualAcuity), AR + Streak
      // retinoscopy (objectiveRefraction), IOP + slit-lamp (eyeHealth), orthoptics
      // (binocularVision). Only a subset of these has dedicated DB columns; snapshotting the
      // whole objects here is what lets Edit prefill every grid field on reload.
      visualAcuity,
      objectiveRefraction,
      eyeHealth,
      binocularVision
    };

    const customerRecord = {
      id: effectivePatientId,
      testNo: effectiveTestNo,
      name: patientData?.name || '',
      phone: patientData?.phone || '',
      email: patientData?.email || '',
      age: patientData?.age || '',
      gender: patientData?.gender || '',
      address: patientData?.address || '',
      place: patientData?.place || patientData?.city || '',
      city: patientData?.place || patientData?.city || '',
      idType: patientData?.idType || '',
      idNumber: patientData?.idNumber || '',
      medicalAidName: patientData?.medicalAidName || '',
      medicalAidScheme: patientData?.medicalAidScheme || '',
      medicalAidMemberNumber: patientData?.medicalAidMemberNumber || '',
      assignedOptometrist: patientData?.assignedOptometrist || '',
      sphRight: subjectiveRefraction?.od?.sph || '',
      cylRight: subjectiveRefraction?.od?.cyl || '',
      axisRight: subjectiveRefraction?.od?.axis || '',
      vaOD: subjectiveRefraction?.od?.va || '',
      sphLeft: subjectiveRefraction?.os?.sph || '',
      cylLeft: subjectiveRefraction?.os?.cyl || '',
      axisLeft: subjectiveRefraction?.os?.axis || '',
      vaOS: subjectiveRefraction?.os?.va || '',
      nearAdd: subjectiveRefraction?.nearAdd || '',
      distancePD: subjectiveRefraction?.pd || '',
      diagnosis: diagnosis?.primary || '',
      hasSpecBooking: true,
      specDetails: {
        bookingId: `SPEC-${Math.floor(1000 + Math.random() * 9000)}`,
        status: 'Booked for Spectacles',
        frameRec: prescription.frameRecommendation || 'RayBan Wayfarer Classic',
        lensRec: prescription.lensRecommendation || '1.56 Blue Cut Anti-Glare Lens'
      }
    };

    // Resolve the real backend Customer this examination belongs to: reuse the link already
    // captured on patientData (set when an existing patient was selected, or once this exact
    // patient has been saved before), fall back to matching by phone, otherwise a fresh
    // Customer gets created below.
    let customerId = patientData?.customerId || null;
    if (!customerId && patientData?.phone) {
      const existingMatch = dbPatients.find(c => c.phone && c.phone === patientData.phone);
      if (existingMatch?.customerId) customerId = existingMatch.customerId;
    }

    // Save locally
    try {
      const existingTests = JSON.parse(localStorage.getItem('optical_eye_tests') || '[]');
      // Drop any prior copy of this visit — match on the stable id AND on the backend row id,
      // so editing an exam replaces its directory entry instead of leaving the old one behind
      // next to the freshly-saved one.
      const sameVisit = (t) => t.id === examRecord.id
        || (examRecord.backendId && t.backendId === examRecord.backendId);
      const updatedTests = [examRecord, ...existingTests.filter(t => !sameVisit(t))];
      localStorage.setItem('optical_eye_tests', JSON.stringify(updatedTests));

      const existingCust = JSON.parse(localStorage.getItem('optical_sales_customers') || '[]');
      const updatedCust = [customerRecord, ...existingCust.filter(c => c.id !== customerRecord.id)];
      localStorage.setItem('optical_sales_customers', JSON.stringify(updatedCust));
      
      if (patientData.assignedOptometrist) {
        const localDocs = JSON.parse(localStorage.getItem('optical_doctors') || '[]');
        if (!localDocs.includes(patientData.assignedOptometrist)) {
          const updatedDocs = [...localDocs, patientData.assignedOptometrist];
          localStorage.setItem('optical_doctors', JSON.stringify(updatedDocs));
          setDoctorsList(prev => Array.from(new Set([...prev, patientData.assignedOptometrist])));
        }
      }

      // Merge into what's on screen rather than replacing it with the cache: the cache only
      // holds visits not yet synced (see the convergence step in fetchDatabaseRecords), so
      // replacing made every already-synced exam drop out of the directory after a save.
      setPastExaminations(prev => [examRecord, ...prev.filter(t => !sameVisit(t))]);
      setDbPatients(updatedCust);
    } catch (e) {}

    // Send to API Database
    try {
      // patient_code (not the app-local "id") is the field the backend Customer model
      // actually keys uniqueness off of — sending it explicitly keeps the human-readable
      // code the UI shows in sync with the one stored server-side, instead of the backend
      // silently minting an unrelated one on every save. Known link -> PATCH the same row;
      // otherwise create it once and remember the real id for every future save.
      const customerApiPayload = {
        ...customerRecord,
        id: undefined,
        patient_code: effectivePatientId,
        id_type: patientData?.idType || '',
        id_number: patientData?.idNumber || '',
        medical_aid_name: patientData?.medicalAidName || '',
        medical_aid_scheme: patientData?.medicalAidScheme || '',
        medical_aid_member_number: patientData?.medicalAidMemberNumber || ''
      };
      // The Customer's server-assigned code is the Patient ID this visit is filed under.
      let customerCode = '';
      try {
        const res = customerId
          ? await axios.patch(`/api/sales/customers/${customerId}/`, customerApiPayload)
          : await axios.post('/api/sales/customers/', customerApiPayload);
        if (res.data?.id && !customerId) {
          customerId = res.data.id;
          setPatientData(prev => ({ ...prev, customerId }));
        }
        customerCode = res.data?.patient_code || '';
        if (customerCode) reconcilePatientCode(effectivePatientId, customerCode, customerId);
      } catch (e) {}

      const dbPayload = {
        customer: customerId || null,
        patient_id: customerCode || effectivePatientId,
        // Test No is assigned by the server from the shared atomic sequence at submit time
        // (EyeExaminationViewSet.perform_create) — never predicted here. We only pass a value
        // through when it was already minted by the backend for the appointment this exam was
        // started from, so that number carries into one continuous series instead of being
        // burned. For every other (walk-in / standalone) exam the field is omitted and the
        // real number comes back on savedExam.test_no, which the reconcile step below applies.
        test_no: (!editingExamId && patientData?.appointmentNum) ? effectiveTestNo : undefined,
        patient_name: patientData?.name || '',
        age: String(patientData?.age || ''),
        gender: patientData?.gender || '',
        phone: patientData?.phone || '',
        email: patientData?.email || '',
        address: patientData?.address || '',
        occupation: patientData?.occupation || '',
        visit_number: patientData?.visitNum || `VIS-${Math.floor(100 + Math.random() * 900)}`,
        appointment_id: patientData?.appointmentNum || '',
        branch: patientData?.branch || 'Main Branch',
        optometrist: patientData?.assignedOptometrist || '',
        test_type: testTypesLabel(diagnosis?.testTypes, diagnosis?.testType),
        // Eye Test Master pick (one id) — the server snapshots it with its authoritative price. Omitted for a
        // legacy visit that was never re-picked, so its saved Test Type stays as it was.
        ...(Array.isArray(diagnosis?.testTypes) && (diagnosis.testTypes.length || diagnosis.testTypesTouched)
          ? { test_type_ids: diagnosis.testTypes.slice(0, 1).map(t => String(t.id)) } : {}),  // one test per visit

        complaints: Array.isArray(medicalHistory?.complaints) ? medicalHistory.complaints.join(', ') : (medicalHistory?.complaints || ''),
        complaint_duration: medicalHistory?.complaintDuration || '',
        glasses_usage: medicalHistory?.glassesUsage || '',
        medical_history: Array.isArray(medicalHistory?.systemicConditions) ? medicalHistory.systemicConditions.join(', ') : (medicalHistory?.systemicConditions || ''),
        allergies: medicalHistory?.allergies || '',
        family_history: medicalHistory?.familyHistory || '',

        pgp_od_sph: medicalHistory?.pgpOdSph || '',
        pgp_od_cyl: medicalHistory?.pgpOdCyl || '',
        pgp_od_axis: medicalHistory?.pgpOdAxis || '',
        pgp_od_va: medicalHistory?.pgpOdVa || '',
        pgp_od_add: medicalHistory?.pgpOdAdd || '',
        pgp_od_add_va: medicalHistory?.pgpOdAddVa || '',
        pgp_os_sph: medicalHistory?.pgpOsSph || '',
        pgp_os_cyl: medicalHistory?.pgpOsCyl || '',
        pgp_os_axis: medicalHistory?.pgpOsAxis || '',
        pgp_os_va: medicalHistory?.pgpOsVa || '',
        pgp_os_add: medicalHistory?.pgpOsAdd || '',
        pgp_os_add_va: medicalHistory?.pgpOsAddVa || '',
        previous_glasses_date: medicalHistory?.previousGlassesDate || '',

        sub_sph_od: subjectiveRefraction?.od?.sph || '',
        sub_cyl_od: subjectiveRefraction?.od?.cyl || '',
        sub_axis_od: subjectiveRefraction?.od?.axis || '',
        sub_va_od: subjectiveRefraction?.od?.va || '',
        sub_add_od: subjectiveRefraction?.nearAdd || subjectiveRefraction?.odNv?.sph || '',
        sub_add_va_od: subjectiveRefraction?.odNv?.va || '',
        sub_sph_os: subjectiveRefraction?.os?.sph || '',
        sub_cyl_os: subjectiveRefraction?.os?.cyl || '',
        sub_axis_os: subjectiveRefraction?.os?.axis || '',
        sub_va_os: subjectiveRefraction?.os?.va || '',
        sub_add_os: subjectiveRefraction?.nearAdd || subjectiveRefraction?.osNv?.sph || '',
        sub_add_va_os: subjectiveRefraction?.osNv?.va || '',

        // AR (Auto-Refractor) — the grid writes to objectiveRefraction.autoRefraction.od/os;
        // the payload previously read a non-existent `odAr`/`osAr` path, so AR never persisted.
        ar_sph_od: objectiveRefraction?.autoRefraction?.od?.sph || '',
        ar_cyl_od: objectiveRefraction?.autoRefraction?.od?.cyl || '',
        ar_axis_od: objectiveRefraction?.autoRefraction?.od?.axis || '',
        ar_sph_os: objectiveRefraction?.autoRefraction?.os?.sph || '',
        ar_cyl_os: objectiveRefraction?.autoRefraction?.os?.cyl || '',
        ar_axis_os: objectiveRefraction?.autoRefraction?.os?.axis || '',

        // UCVA (uncorrected distance VA) and PHVA (pinhole VA) from the grid's first two columns.
        va_od_distance_unaided: visualAcuity?.distance?.odWo || '',
        va_os_distance_unaided: visualAcuity?.distance?.osWo || '',
        va_od_pinhole: visualAcuity?.distance?.odPinhole || '',
        va_os_pinhole: visualAcuity?.distance?.osPinhole || '',

        // IOP (tonometry) from the grid's IOP & Lens Options card.
        iop_od: eyeHealth?.iop?.od || '',
        iop_os: eyeHealth?.iop?.os || '',
        distance_pd: subjectiveRefraction?.pd || objectiveRefraction?.autoRefraction?.od?.pd || '',

        primary_diagnosis: diagnosis?.primary || 'Routine Refraction',
        rx_summary: `OD: ${subjectiveRefraction?.od?.sph || ''} SPH / ${subjectiveRefraction?.od?.cyl || ''} CYL @ ${subjectiveRefraction?.od?.axis || ''}° | OS: ${subjectiveRefraction?.os?.sph || ''} SPH / ${subjectiveRefraction?.os?.cyl || ''} CYL @ ${subjectiveRefraction?.os?.axis || ''}°`,

        // Free test / charges / Cash-GPay / "pay during frame/lens purchase" — the server derives
        // fee_status (PENDING is what New Sale picks up) and freezes it once a bill carries it.
        ...feePayload(diagnosis),

        raw_data: examRecord
      };

      // On an edit, never send a blank identity field — that would wipe the visit's Patient ID
      // / Test No on the server. Drop the key so the existing value is preserved (the backend
      // also guards this in perform_update).
      if (editingExamId) {
        if (!dbPayload.patient_id) delete dbPayload.patient_id;
        if (!dbPayload.test_no) delete dbPayload.test_no;
      }

      let savedExam = null;
      if (editingExamId) {
        const res = await axios.patch(`/api/sales/eye-examinations/${editingExamId}/`, dbPayload);
        savedExam = res.data;
        alert(`Clinical Examination & Prescription for ${patientData.name} (${savedExam?.patient_id || effectivePatientId}) updated!`);
      } else {
        const res = await axios.post('/api/sales/eye-examinations/', dbPayload);
        savedExam = res.data;
        // Remember the record we just created — since the Patient ID / Test No now stay on
        // screen after saving, clicking Save again for the same patient must PATCH this same
        // exam instead of silently POSTing a second duplicate one.
        if (res.data?.id) setEditingExamId(res.data.id);
        alert(`Clinical Examination & Prescription for ${patientData.name} (${savedExam?.patient_id || effectivePatientId}) saved to database!`);
        fetchNextTestNo();
        fetchNextPatientId();
      }

      // The server owns Test No / Patient ID (perform_create assigns Test No from the shared
      // atomic sequence; the client value is only a preview). Reconcile every local copy of
      // this visit — on-screen fields, the Recent Examination Directory, and the localStorage
      // cache — onto what actually persisted, and stamp the real backend row UUID on so a
      // later "Edit" PATCHes this row instead of POSTing a duplicate. Doing all three together
      // is what stops a reload from showing the visit twice (stale cache copy + backend row).
      const realBackendId = savedExam?.id || editingExamId || null;
      // The server's snapshot of the picked tests (price included) is what the visit now carries.
      if (Array.isArray(savedExam?.test_types)) {
        setDiagnosis(prev => ({ ...prev, testTypes: savedExam.test_types, testType: savedExam.test_type || prev.testType }));
      }
      const savedTestNo = savedExam?.test_no || effectiveTestNo;
      const savedPatientId = savedExam?.patient_id || effectivePatientId;
      const reconciledId = `${savedPatientId}_${savedTestNo}`;

      if (savedTestNo && savedTestNo !== effectiveTestNo) setDiagnosis(prev => ({ ...prev, testNo: savedTestNo }));
      if (savedPatientId && savedPatientId !== effectivePatientId) setPatientData(prev => ({ ...prev, id: savedPatientId }));

      const isThisVisit = (t) => t.id === examRecord.id
        || t.id === reconciledId
        || (realBackendId && t.backendId === realBackendId)
        || (examRecord.backendId && t.backendId === examRecord.backendId);
      const savedFee = savedExam?.fee_status ? {
        feeStatus: savedExam.fee_status,
        feeInvoiceNumber: savedExam.fee_invoice_number || '',
      } : {};
      const reconcileRow = (t) => ({
        ...t, id: reconciledId, backendId: realBackendId || t.backendId || null,
        testNo: savedTestNo, patientId: savedPatientId, ...savedFee,
      });
      setPastExaminations(prev => {
        const hit = prev.some(isThisVisit);
        const next = prev.map(t => isThisVisit(t) ? reconcileRow(t) : t);
        return hit ? next : [reconcileRow(examRecord), ...next];
      });
      setDbPatients(prev => prev.map(c => c.id === customerRecord.id
        ? { ...c, id: savedPatientId || c.id, testNo: savedTestNo || c.testNo }
        : c));

      // Cache write-back: drop every stale copy of this visit, keep one reconciled entry.
      try {
        const cached = JSON.parse(localStorage.getItem('optical_eye_tests') || '[]');
        const cleaned = cached.filter(t => !isThisVisit(t) && examVisitKey(t) !== `${savedPatientId}|${savedTestNo}`);
        localStorage.setItem('optical_eye_tests', JSON.stringify([reconcileRow(examRecord), ...cleaned]));
      } catch (e) {}

      // Lock the form now that this visit is on record — re-enabled by "New Patient" or by
      // reopening this exact record via the history table's Edit icon.
      setIsRecordLocked(true);
      editGateRef.current += 1;
      setEditLockNotice('');
    } catch (e) {
      console.warn("API database save notice:", e);
      alert(`Saved locally, but syncing "${patientData.name}"'s record to the database failed. Please check your connection and try Save again.`);
    } finally {
      savingDraftRef.current = false;
    }

    // Keep the screen on the same Patient ID / Test No after saving — the patient just saved
    // is still the one on screen, so re-saving (e.g. after adding more details) should update
    // the same record rather than mint a new identity. A new Patient ID is only generated when
    // the user explicitly clicks "New Patient" (see handleResetAll).
    // Saved (at least locally) — the single-screen confirm dialog uses this to bring the
    // directory into view; the validation early-returns above leave it undefined.
    return true;
  };

  const handleNavigateToSales = () => {
    handleSaveDraft();
    navigate('/sales/new', {
      state: {
        patient: patientData,
        prescription: subjectiveRefraction,
        lenses: prescription.selectedLenses
      }
    });
  };

  return (
    <Box ref={shortcutRootRef} sx={{ p: 4, pb: 8 }}>
      {/* Module Header */}
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 3, flexWrap: 'wrap', gap: 2 }}>
        <Box>
          <Typography variant="h4" sx={{ fontWeight: 800, color: 'primary.main', display: 'flex', alignItems: 'center', gap: 1.5 }}>
            <EyeIcon sx={{ fontSize: 36 }} /> Eye Examination
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Refraction and clinical workflow
          </Typography>
        </Box>

        <Stack direction="row" spacing={1.5} flexWrap="wrap">
          <Button 
            variant={layoutMode === 'single' ? 'contained' : 'outlined'} 
            color="primary" 
            onClick={() => setLayoutMode(prev => prev === 'single' ? 'wizard' : 'single')}
            sx={{ borderRadius: 2, textTransform: 'none', fontWeight: 800 }}
          >
            {layoutMode === 'single' ? '📋 Switch to 10-Step Wizard' : '🖥️ Switch to Single-Screen Master View'}
          </Button>

          <Button 
            variant="outlined" 
            color="primary" 
            startIcon={<SearchIcon />} 
            onClick={() => setSearchModalOpen(true)}
            sx={{ borderRadius: 2, textTransform: 'none', fontWeight: 700 }}
          >
            Smart Patient Search
          </Button>

          <Button 
            variant="outlined" 
            color="secondary" 
            startIcon={<KeyboardIcon />} 
            onClick={() => setShortcutsOpen(true)}
            sx={{ borderRadius: 2, textTransform: 'none' }}
          >
            Shortcuts (Ctrl+/)
          </Button>

          <Button 
            variant={viewMode === 'list' ? 'contained' : 'outlined'} 
            color="inherit" 
            onClick={() => setViewMode(prev => prev === 'list' ? 'form' : 'list')}
            sx={{ borderRadius: 2, textTransform: 'none', fontWeight: 600 }}
          >
            {viewMode === 'list' ? 'Back to Active Exam' : 'Past Visit History Queue'}
          </Button>

          <Button 
            variant="contained" 
            color="success" 
            startIcon={<AddPersonIcon />}
            onClick={handleResetAll}
            sx={{ borderRadius: 2, textTransform: 'none', fontWeight: 700 }}
          >
            + Start New Examination
          </Button>
        </Stack>
      </Box>

      {viewMode === 'list' ? (
        /* Queue & Visit History View */
        <Card elevation={0} sx={{ p: 3, border: '1px solid', borderColor: 'divider', borderRadius: 3 }}>
          <Typography variant="h6" fontWeight={800} sx={{ mb: 2 }}>
            Recent Optical Eye Examination Records
          </Typography>
          <TableContainer component={Paper} elevation={0} sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 2 }}>
            <Table>
              <TableHead sx={{ bgcolor: 'action.hover' }}>
                <TableRow>
                  <TableCell sx={{ fontWeight: 800 }}>Visit ID</TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Date</TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Patient ID & Name</TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Optometrist</TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Primary Diagnosis</TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Prescription Summary</TableCell>
                  <TableCell sx={{ fontWeight: 800, textAlign: 'right' }}>Actions</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {pastExaminations.map((exam) => (
                  <TableRow key={exam.id} hover>
                    <TableCell sx={{ fontWeight: 700 }}>{exam.id}</TableCell>
                    <TableCell>{exam.date}</TableCell>
                    <TableCell>
                      <Typography variant="subtitle2" fontWeight={700}>{exam.name}</Typography>
                      <Typography variant="caption" color="text.secondary">{exam.patientId}</Typography>
                    </TableCell>
                    <TableCell>{exam.doctor}</TableCell>
                    <TableCell><Chip label={exam.diagnosis} size="small" color="primary" variant="outlined" /></TableCell>
                    <TableCell sx={{ fontWeight: 600 }}>{exam.rx}</TableCell>
                    <TableCell align="right">
                      <Stack direction="row" spacing={1} justifyContent="flex-end">
                        <Button size="small" variant="outlined" onClick={() => { setViewMode('form'); setActiveStep(9); }}>
                          View Rx
                        </Button>
                        <Button size="small" variant="contained" color="secondary" onClick={handleNavigateToSales}>
                          POS Bill
                        </Button>
                      </Stack>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </Card>
      ) : layoutMode === 'single' ? (
        /* Single Screen Master ERP Eye Test Form (Matching Uploaded Image 3) */
        <Box id="optical-single-form-container" onKeyDown={handleKeyDownEnter}>
          <SingleScreenEyeTestForm
            patientData={patientData}
            setPatientData={setPatientData}
            medicalHistory={medicalHistory}
            setMedicalHistory={setMedicalHistory}
            visualAcuity={visualAcuity}
            setVisualAcuity={setVisualAcuity}
            objectiveRefraction={objectiveRefraction}
            setObjectiveRefraction={setObjectiveRefraction}
            subjectiveRefraction={subjectiveRefraction}
            setSubjectiveRefraction={setSubjectiveRefraction}
            binocularVision={binocularVision}
            setBinocularVision={setBinocularVision}
            eyeHealth={eyeHealth}
            setEyeHealth={setEyeHealth}
            diagnosis={diagnosis}
            setDiagnosis={setDiagnosis}
            prescription={prescription}
            setPrescription={setPrescription}
            doctorsList={doctorsList}
            doctorGroups={doctorGroups}
            onOpenSearchModal={() => setSearchModalOpen(true)}
            onSaveDraft={handleSaveDraft}
            savedExamId={editingExamId}
            onValidateSave={validateClinicalRecord}
            onGoToSales={(visitTestNo) => navigate('/sales/new', { state: { eyeTestNo: visitTestNo } })}
            onSavePatient={handleSavePatient}
            onPrint={() => setActiveStep(9)}
            onClearAll={handleResetAll}
            savedExams={pastExaminations}
            nextPatientId={getNextPatientId()}
            testNo={diagnosis?.testNo}
            isLocked={isRecordLocked}
            lockedLabel={isRecordLocked ? editLockNotice : ''}
            onSelectExamFromHistory={(exam) => {
              // Loading a past exam here means "resume/correct this exact visit" — it must
              // mark the form as editing that record (and restore its real test_no) so Save
              // PATCHes the same row. Without this, the loaded patient's id/testNo silently
              // rode along into what still looked like a blank form, and clicking Save created
              // a brand new duplicate record carrying that stale patient id instead of a fresh
              // one — which is what produced two directory rows for two different patients.
              // Also this is the app's "Edit" action — unlock the form so this record's fields
              // become editable again (see isRecordLocked).
              setEditingExamId(exam.backendId || null);
              // Direct Edit 'eye_test' OFF: the visit loads read-only and the "Edit Permission
              // Required" dialog asks for approval (utils/editPermissions.js).
              gateExamEdit(exam.backendId, exam.testNo || exam.test_no || exam.patientId);
              // This visit's identity — take it from whichever field carries it, never leave it
              // blank, or the next Save would mint a brand-new Patient ID / Test No.
              const lockedPatientId = exam.patientId || exam.patientData?.id || exam.patient_id || '';
              const lockedTestNo = exam.testNo || exam.test_no || exam.diagnosisData?.testNo || '';
              if (exam.patientData) {
                setPatientData({ ...exam.patientData, id: lockedPatientId || exam.patientData.id || '' });
              } else if (lockedPatientId) {
                setPatientData(prev => ({ ...prev, id: lockedPatientId }));
              }
              if (exam.subjectiveRefraction) setSubjectiveRefraction(exam.subjectiveRefraction);
              if (exam.medicalHistory) setMedicalHistory(exam.medicalHistory);
              // Clinical Refraction & Measurement Grid (UCVA/PHVA, AR, Streak, IOP, lens
              // options, orthoptics) — `exam` here already carries the raw_data snapshot
              // (spread by the directory mapping) plus the flat backend columns.
              const grid = buildClinicalGridState(exam, exam);
              setVisualAcuity(grid.visualAcuity);
              setObjectiveRefraction(grid.objectiveRefraction);
              setEyeHealth(grid.eyeHealth);
              if (grid.binocularVision && Object.keys(grid.binocularVision).length) {
                setBinocularVision(prev => ({ ...prev, ...grid.binocularVision }));
              }
              setPrescription(grid.prescription);
              setDiagnosis(prev => ({
                ...prev,
                // Full diagnosis snapshot if this record carries one (newer saves), else keep
                // the fields already on screen.
                ...(exam.diagnosisData && typeof exam.diagnosisData === 'object' ? exam.diagnosisData : {}),
                ...savedTestPicks(exam, exam.diagnosisData),
                testNo: lockedTestNo || prev.testNo || '',
                procedureCharge: exam.procedureCharge ?? exam.diagnosisData?.procedureCharge ?? prev.procedureCharge ?? '0',
                medicineCharge: exam.medicineCharge ?? exam.diagnosisData?.medicineCharge ?? prev.medicineCharge ?? '0',
                medicalAidCharge: exam.medicalAidCharge ?? exam.diagnosisData?.medicalAidCharge ?? prev.medicalAidCharge ?? '0'
              }));
            }}
          />
        </Box>
      ) : (
        /* Stepper & Live Clinical Workspace Layout */
        <Suspense fallback={<StepViewFallback />}>
        <Box>
          {/* Horizontal 10-Step Bar */}
          <ExaminationStepper
            activeStep={activeStep} 
            setActiveStep={setActiveStep} 
            completedSteps={[]} 
          />

          <Grid container spacing={3}>
            {/* Left 75% Column: Current Step Content */}
            <Grid item xs={12} lg={8.5} id="optical-step-container" onKeyDown={handleKeyDownEnter}>
              {activeStep === 0 && (
                <Step1PatientInfo 
                  patientData={patientData} 
                  setPatientData={setPatientData} 
                  onOpenSearchModal={() => setSearchModalOpen(true)}
                  doctorsList={doctorsList}
                  doctorGroups={doctorGroups}
                />
              )}

              {activeStep === 1 && (
                <Step2MedicalHistory 
                  medicalHistory={medicalHistory} 
                  setMedicalHistory={setMedicalHistory} 
                />
              )}

              {activeStep === 2 && (
                <Step3VisualAcuity 
                  visualAcuity={visualAcuity} 
                  setVisualAcuity={setVisualAcuity} 
                />
              )}

              {activeStep === 3 && (
                <Step4ObjectiveRefraction 
                  objectiveRefraction={objectiveRefraction} 
                  setObjectiveRefraction={setObjectiveRefraction} 
                />
              )}

              {activeStep === 4 && (
                <Step5SubjectiveRefraction 
                  subjectiveRefraction={subjectiveRefraction} 
                  setSubjectiveRefraction={setSubjectiveRefraction} 
                />
              )}

              {activeStep === 5 && (
                <Step6BinocularVision 
                  binocularVision={binocularVision} 
                  setBinocularVision={setBinocularVision} 
                />
              )}

              {activeStep === 6 && (
                <Step7EyeHealth 
                  eyeHealth={eyeHealth} 
                  setEyeHealth={setEyeHealth} 
                />
              )}

              {activeStep === 7 && (
                <Step8Diagnosis 
                  diagnosis={diagnosis} 
                  setDiagnosis={setDiagnosis} 
                />
              )}

              {activeStep === 8 && (
                <Step9Prescription 
                  subjectiveRefraction={subjectiveRefraction} 
                  prescription={prescription} 
                  setPrescription={setPrescription} 
                />
              )}

              {activeStep === 9 && (
                <PrintPrescriptionCard 
                  patientData={patientData}
                  subjectiveRefraction={subjectiveRefraction}
                  diagnosis={diagnosis}
                  prescription={prescription}
                  medicalHistory={medicalHistory}
                  onNavigateToSales={handleNavigateToSales}
                />
              )}

              {/* Bottom Navigation Buttons */}
              <Box sx={{ display: 'flex', justifyContent: 'space-between', mt: 3, pt: 2, borderTop: '1px solid', borderColor: 'divider' }}>
                <Button 
                  disabled={activeStep === 0} 
                  onClick={() => setActiveStep(prev => prev - 1)}
                  variant="outlined" 
                  startIcon={<BackIcon />}
                  sx={{ borderRadius: 2, textTransform: 'none', px: 3 }}
                >
                  Previous Step
                </Button>

                <Box sx={{ display: 'flex', gap: 1.5 }}>
                  <Button 
                    variant="outlined" 
                    color="inherit"
                    onClick={handleSaveDraft}
                    startIcon={<SaveIcon />}
                    sx={{ borderRadius: 2, textTransform: 'none' }}
                  >
                    Save Draft
                  </Button>

                  {activeStep < 9 ? (
                    <Button 
                      variant="contained" 
                      onClick={() => setActiveStep(prev => prev + 1)}
                      endIcon={<NextIcon />}
                      sx={{ borderRadius: 2, textTransform: 'none', px: 3, fontWeight: 700 }}
                    >
                      Next Step
                    </Button>
                  ) : (
                    <Button 
                      variant="contained" 
                      color="success"
                      onClick={() => alert(`Eye Examination completed for ${patientData.name}!`)}
                      startIcon={<PrintIcon />}
                      sx={{ borderRadius: 2, textTransform: 'none', px: 3, fontWeight: 700 }}
                    >
                      Complete & Print Rx
                    </Button>
                  )}
                </Box>
              </Box>
            </Grid>

            {/* Right 25% Column: Sticky Examination Live Summary */}
            <Grid item xs={12} lg={3.5}>
              <ExaminationSummarySidebar
                patientData={patientData}
                medicalHistory={medicalHistory}
                subjectiveRefraction={subjectiveRefraction}
                diagnosis={diagnosis}
                prescription={prescription}
                eyeHealth={eyeHealth}
                activeStep={activeStep}
                setActiveStep={setActiveStep}
                onOpenCompareModal={() => setCompareModalOpen(true)}
                onSaveDraft={handleSaveDraft}
                onPrint={() => setActiveStep(9)}
              />
            </Grid>
          </Grid>
        </Box>
        </Suspense>
      )}

      {/* Smart Patient Search & Registration Modal */}
      <Suspense fallback={null}>
      <PatientSearchModal
        open={searchModalOpen}
        onClose={() => setSearchModalOpen(false)}
        onSelectPatient={handleSelectPatient}
        onRegisterNewPatient={handleRegisterNewPatient}
        dbPatients={dbPatients}
      />

      {/* Prescription Delta Comparison Modal */}
      <RxCompareModal
        open={compareModalOpen}
        onClose={() => setCompareModalOpen(false)}
        previousRx={{ od: { sph: '-1.00', cyl: '-0.50' }, os: { sph: '-1.25', cyl: '-0.50' }, nearAdd: '+1.00' }}
        currentRx={subjectiveRefraction}
        patientName={patientData.name}
      />
      </Suspense>

      {/* Keyboard Shortcuts Dialog */}
      <ShortcutHelpDialog
        open={shortcutsOpen} onClose={() => setShortcutsOpen(false)}
        shortcuts={EYE_TEST_SHORTCUTS} title="Eye Test"
      />
    </Box>
  );
}
