import React, { useState, useEffect, useMemo, useRef } from 'react';
import axios from 'axios';
import useBarcodeScanner from '../../hooks/useBarcodeScanner';
import { sendInvoiceWhatsApp } from '../../utils/whatsappInvoice';
import { ORDER_PLACED_NOTICE, ORDER_PLACED_STATUS, isDeliveredDoc, salesKindLabel } from '../../utils/salesReceipt';
import SalesWhatsAppButton from './SalesWhatsAppButton';
import { barcodeMatchesProduct } from '../../utils/barcodeMatch';
import { notify } from '../../utils/notify';
import { fetchAllPages } from '../../utils/fetchAllPages';
import { isRealCustomerName } from '../../utils/salesDocStatus';
import { apiErrorMessage } from '../../utils/apiError';
import { confirmPosting, peekDocumentNumber } from '../../utils/businessPrefs';
import { CASH_PAID, CASH_UNPAID, needsBank } from '../../utils/paymentModes';
import { eyeTestFeeLine, isEyeTestFeeLine } from '../../utils/eyeTestBill';
import PaymentModeDetails from '../common/PaymentModeDetails';
import { getBusinessPrefs } from '../../utils/localeFormat';
import {
  PRICING_FLOORS_API, findPriceViolations, violationText, offerUnitPrice, offerForBarcode, offerForProduct,
  offerUnitsLeft, offerBadgeText,
} from '../../utils/pricingRules';
import useLiveOffers from '../../hooks/useLiveOffers';
import PriceApprovalDialog from './PriceApprovalDialog';
import {
  LENS_QUEUE_API, RESERVED_LENS_API, queueStatusMeta, canBillOrder, lensQueueSummary,
} from '../../utils/lensOrderQueue';
import {
  MIXED_ORDER_MESSAGE, heldForOthers, isLensLine, lineFulfilment, spectacleOrderSummary, readAutoPrintOrder, writeAutoPrintOrder,
} from '../../utils/spectacleOrder';
import { lensNeedsOrder } from '../../utils/customerOrderStage';
import {
  PAIR, PIECE, BOTH, RE, LE, BASE_OPTIONS, isPairSellable, isSpectacleLensCategory, lensPricing, unitPrice,
  priceBasis, physicalQty, unitWord, qtyLabel, stockHint, formatDioptre, eyeEntered,
  formatEyeRx, validateLensLine, lensPowerText, rxFromGrid, lensFromSavedItem, lensToPayload,
  isLensProduct, lensAvailability,
} from '../../utils/lensUnits';
import {
  Box, Card, Typography, Grid, TextField,
  Button, MenuItem, Table, TableBody, TableCell,
  TableContainer, TableHead, TableRow, Paper, IconButton,
  Stack, Divider, Dialog, DialogTitle, DialogContent, DialogActions,
  Chip, Step, Stepper, StepLabel, Checkbox, FormControlLabel,
  InputAdornment, Avatar, Tooltip, Alert, Switch, RadioGroup, Radio,
  Autocomplete, ToggleButtonGroup, ToggleButton,
  Skeleton
} from '@mui/material';
import {
  Person as PersonIcon,
  Search as SearchIcon,
  Add as AddIcon,
  Block as BlockIcon,
  OpenInFull as WindowEditIcon,
  Delete as DeleteIcon,
  Print as PrintIcon,
  QrCodeScanner as ScannerIcon,
  ShoppingCart as CartIcon,
  History as HistoryIcon,
  Payment as PaymentIcon,
  LocalOffer as DiscountIcon,
  AutoAwesome as SparkleIcon,
  MedicalServices as DoctorIcon,
  Inbox as EmptyIcon,
  Send as SendIcon,
  Speed as SpeedIcon,
  CloudDone as CloudIcon,
  Visibility as EyeIcon,
  ReceiptLong as BillIcon,
  CheckCircle as DoneIcon,
  AddCircleOutline as NewSaleIcon,
  Edit as EditIcon,
  GppMaybe as PriceLockIcon,
  Lock as LockIcon,
  PersonAddAlt1 as NewCustomerIcon,
  Save as SaveIcon
} from '@mui/icons-material';
import PrintInvoiceModal from './PrintInvoiceModal';
import OrderSettlementDialog from './OrderSettlementDialog';
import TestNoLookupDialog from './TestNoLookupDialog';
import ServiceMasterDialog from './ServiceMasterDialog';
import ProductMasterDialog from '../inventory/ProductMasterDialog';
import { navScopeProps, enterOpensSelectProps, focusField, focusRelative } from '../../pages/wholesale/keyboardNav';
import { ShortcutHelpDialog, Kbd } from '../../pages/wholesale/WholesaleDialogs';
import { NEW_SALE_SHORTCUTS, useNewSaleShortcuts } from './newSaleShortcuts';
import { formatCurrency, currencyPrefix, getCurrencySymbol, effectiveTaxPercent } from '../../utils/localeFormat.js';
import { computeBill, lineAmounts, serviceTaxConfig, serviceTaxLabel, TAX_INCLUSIVE } from '../../utils/billMath.js';
import { BULK_DISTRIBUTE, BULK_PER_LINE, planBulkDiscount, splitLineDiscount } from '../../utils/bulkDiscount.js';
import { useTaxSettings } from '../../context/SettingsContext';
import { taxRateChoices, taxRateList } from '../../utils/taxRates';
import { prescriptionPayload, gridFromPrescription, extrasFromPrescription } from '../../billing/prescriptionBox';
import OrderPrintActions from './OrderPrintActions';
import PrescriptionHistoryPanel from './PrescriptionHistoryPanel';
import { readCachedProfessionals, loadProfessionals } from '../../utils/professionals';

// Quick-pick cards shown in the 🔧 Services entry panel. `match` is the Service Master name
// each card maps onto (so clicking it pulls that service's default price/tax/description);
// "Custom Service" carries no match and just opens blank fields for a one-off charge.
const QUICK_SERVICE_CARDS = [
  { label: 'Repair', icon: '🔧', match: 'Frame Repair', repair: true },
  { label: 'Fitting', icon: '👓', match: 'Frame Fitting' },
  { label: 'Adjustment', icon: '⚙️', match: 'Frame Adjustment' },
  { label: 'Cleaning', icon: '🧹', match: 'Cleaning Service' },
  { label: 'Parts Replacement', icon: '🔩', match: 'Parts Replacement' },
  { label: 'Custom Service', icon: '➕', match: null },
];

// Repair job-card workflow stages (optional — only Repair-type services use them).
const SERVICE_STATUS_OPTIONS = ['RECEIVED', 'PENDING', 'UNDER REPAIR', 'READY', 'DELIVERED'];

// Resolve a numeric tax % for a product picked from the DB. `taxRate`/`gst` are the
// numeric rates the product loaders derive; `tax` is a Tax-master UUID and must never
// be treated as a rate. Returns 18 only when the product carries no tax information,
// and 0 whenever tax is switched off in Tax Configuration.
const resolveProductTaxPercent = (prod) => {
  if (!prod) return effectiveTaxPercent(18);
  const candidates = [prod.taxRate, prod.tax_rate, prod.gst];
  for (const c of candidates) {
    if (c === null || c === undefined || c === '') continue;
    const n = parseFloat(String(c).replace('%', '').trim());
    if (!isNaN(n)) return effectiveTaxPercent(n);
  }
  return effectiveTaxPercent(18);
};

// Build the <MenuItem> list for a Tax % select, injecting the product's own rate as an
// extra option when it isn't one of the standard slabs (otherwise the select goes blank).
const taxSlabItems = (currentValue) => taxRateChoices(undefined, currentValue).map(({ value, label }) => (
  <MenuItem key={value} value={value}>{label}</MenuItem>
));

// One searchable string per product — name, barcode, SKU, brand, category and (for
// imported items) model no / colour / size — so the Optical DB selector matches on
// whichever detail the user actually typed.
const productHaystack = (p) => {
  const extra = p.extra_data || {};
  return [
    p.name, p.barcode, p.sku, p.brand, p.category, p.type,
    p.hsn_code, p.colour, p.color, p.size, p.frameType,
    p.supplier, p.supplier_name, p.rack, p.rack_location,
    extra.model_no, extra.modelNo, extra.color_code, extra.color, extra.size,
    // Lens specifications, so a lens is found by its design / index / coating / material too.
    extra.lens_design, extra.lensType, extra.refractive_index, extra.coating, extra.material,
    extra.power_range, extra.sub_category, p.category_name, p.brand_name,
    ...(p.extra_barcodes || []),
  ].filter(Boolean).join(' ').toLowerCase();
};

// Compact always-on in-cell editor for the billing grid — every row's cells are live inputs,
// no "edit mode" toggle. onBlur tidies the row (coerce numbers, dash-fill blanks).
const GridCellInput = ({ value, onChange, onBlur, type = 'text', width = 88, align = 'left', field }) => (
  <TextField
    size="small"
    variant="standard"
    type={type}
    value={value ?? ''}
    onChange={(e) => onChange(e.target.value)}
    onBlur={onBlur}
    onFocus={(e) => e.target.select()}
    inputProps={{ ...(type === 'number' ? { min: 0 } : {}), ...(field ? { 'data-grid-field': field } : {}) }}
    sx={{
      width,
      '& input': { fontSize: '0.75rem', py: 0.3, textAlign: align, fontWeight: 700 },
      '& input[type=number]': { MozAppearance: 'textfield' },
      '& input::-webkit-outer-spin-button, & input::-webkit-inner-spin-button': { WebkitAppearance: 'none', margin: 0 },
    }}
  />
);

// Stock badge on the billing grid's search-match rows: green with the quantity when available,
// red "0 · Out of Stock" when not, a plain dash when there's no stock figure (services).
const StockBadge = ({ stock, lens = false }) => {
  if (stock == null || stock === '') {
    return lens
      ? <Chip size="small" label="Lens · To Order" data-lens-availability="TO_ORDER" sx={{ fontWeight: 900, height: 22, fontSize: '0.7rem', bgcolor: '#fef3c7', color: '#92400e', border: '1px solid #fcd34d' }} />
      : <Box component="span" sx={{ color: 'text.disabled' }}>—</Box>;
  }
  const n = parseFloat(stock);
  const inStock = Number.isFinite(n) && n > 0;
  // A lens with no stock is still sold — it is ordered from the supplier for this customer.
  if (lens && !inStock) {
    return (
      <Tooltip title="Out of stock — can still be added: it is ordered from the supplier for this customer.">
        <Chip size="small" label={`Lens · Out of Stock / ${Number.isFinite(n) ? stock : 0} Qty · To Order`} data-lens-availability="TO_ORDER"
          sx={{ fontWeight: 900, height: 22, fontSize: '0.7rem', whiteSpace: 'nowrap', bgcolor: '#fef3c7', color: '#92400e', border: '1px solid #fcd34d' }} />
      </Tooltip>
    );
  }
  return (
    <Chip
      size="small"
      data-lens-availability={lens ? 'IN_STOCK' : undefined}
      label={inStock ? `${lens ? 'Lens · In Stock: ' : 'Stock: '}${stock}` : `Out of Stock / ${Number.isFinite(n) ? stock : 0} Qty`}
      sx={{
        fontWeight: 900, height: 22, fontSize: '0.7rem', whiteSpace: 'nowrap',
        bgcolor: inStock ? '#dcfce7' : '#fee2e2',
        color: inStock ? '#15803d' : '#b91c1c',
        border: `1px solid ${inStock ? '#86efac' : '#fca5a5'}`,
      }}
    />
  );
};

// A line's discount can be entered two ways: as a % of the line's gross, or as a flat rupee
// amount off. `discMode` picks which, `discValue` holds whatever the user typed in that mode —
// and BOTH `disc` (₹) and `discPercent` are always derived from it, so every downstream reader
// (totals, bill preview, print, save payload) keeps working off the same two fields as before.
//
// `bulkDisc` (₹) is the line's share of "Apply Discount to All Products" (utils/bulkDiscount.js).
// It is kept apart from the typed discount so editing one doesn't disturb the other, and so a
// re-apply replaces it instead of stacking. `disc` = own + bulk (bulk capped at what own leaves)
// — the one line discount every reader (totals, print, save, below-cost check) already uses.
// `ownDisc` / `discPercent` describe the typed part only.
const resolveOwnDiscount = (src, gross) => {
  const mode = src.discMode === 'AMT' ? 'AMT' : 'PCT';
  // Rows created before this field existed carry only discPercent — fall back to it.
  const rawValue = src.discValue ?? (mode === 'AMT' ? src.disc : src.discPercent);
  const value = Math.max(0, parseFloat(rawValue) || 0);
  if (mode === 'AMT') {
    const disc = Math.min(value, gross);
    return { discMode: mode, discValue: value, disc, discPercent: gross > 0 ? (disc / gross) * 100 : 0 };
  }
  // A % over 100 is capped (a flat ₹ over gross is NOT — it stays as typed so the line stays
  // right if the qty is raised later; only the applied discount is capped at the gross).
  const pct = Math.min(value, 100);
  return { discMode: mode, discValue: pct, disc: (gross * pct) / 100, discPercent: pct };
};
const resolveDiscount = (src, gross) => {
  const own = resolveOwnDiscount(src, gross);
  const split = splitLineDiscount({ gross, own: own.disc, bulk: src.bulkDisc });
  return { ...own, ownDisc: split.own, bulkApplied: split.bulk, disc: split.total };
};
// The discount a line has room for (gross), and whether its typed ₹ discount is over it.
const ownDiscountOverGross = (row) => row.discMode === 'AMT'
  && (parseFloat(row.discValue) || 0) > (parseInt(row.qty) || 0) * (parseFloat(row.price) || 0) + 0.005;
// Bulk discounts go on product lines with a price; services (eye test fee, repairs) and
// zero-price lines keep only what is typed on them.
const isBulkEligibleRow = (row) => !((row.itemType === 'SERVICE') || row.category === 'SERVICE')
  && (parseInt(row.qty) || 0) * (parseFloat(row.price) || 0) > 0;

// gross / disc / tax / total for a billing row from its qty, price, discount and tax % — the same
// arithmetic handleAddItem and the grid's live edits use.
// Every line's ₹ figures go through utils/billMath.js — the twin of the server's bill_math.py,
// which re-prices the bill on save — so what the grid shows is what gets stored. A service with
// Tax Type INCLUSIVE carries taxInclusive (its price already contains the tax).
const priceLine = (row, qty, price, disc, taxPercent) => lineAmounts({
  qty, price, discount: disc, rate: taxPercent, inclusive: Boolean(row.taxInclusive),
});

const withLineAmounts = (row) => {
  const qty = parseInt(row.qty) || 0;
  const price = parseFloat(row.price) || 0;
  const taxPercent = effectiveTaxPercent(row.taxPercent);
  const gross = qty * price;
  const { discMode, discValue, disc, discPercent } = resolveDiscount(row, gross);
  const amt = priceLine(row, qty, price, disc, taxPercent);
  return { ...row, qty, price, taxPercent, gross: amt.gross, discMode, discValue, disc: amt.discount, discPercent, tax: amt.tax, total: amt.total };
};

const money2 = (n) => `${formatCurrency(Number(n) || 0)}`;

// Compact Pair / Single Lens control + prescription summary shown in a lens row's "Unit · Power"
// cell. Full labels live in the tooltips and in the row's edit window (Edit Rx).
const SEG_SX = {
  '& .MuiToggleButton-root': {
    py: 0.1, px: 0.8, fontSize: '0.62rem', fontWeight: 900, textTransform: 'none', lineHeight: 1.4, whiteSpace: 'nowrap',
    borderColor: '#93c5fd', color: '#1e3a8a',
    '&.Mui-selected': { bgcolor: '#1e3a8a', color: '#facc15', '&:hover': { bgcolor: '#1e40af' } },
  },
};
// Short status for the grid cell; the full message is in the tooltip and the edit window.
const lensErrorShort = (msg) => {
  if (/Only one eye/.test(msg)) return 'Only one eye entered';
  if (/both eyes/.test(msg)) return 'Rx missing for both eyes';
  if (/select the eye/.test(msg)) return 'Select RE or LE';
  if (/SPH is required/.test(msg)) return 'SPH missing';
  return 'Check prescription';
};
const RX_COLS = ['sph', 'cyl', 'axis', 'add'];
const RX_GRID = { display: 'grid', gridTemplateColumns: '24px repeat(4, minmax(38px, 1fr))', columnGap: '4px', alignItems: 'center' };

// The whole card is ONE keyboard stop in the screen's Enter / ↑ / ↓ chain (data-nav-stop
// "advance": Enter moves on to Qty). While it has focus:
//   ← / P = Both Eyes (Pair)   → / S = Single Lens (Piece)   Space = switch
//   R / L = Single Lens for the Right / Left eye   E = Edit Rx (the row's edit window)
function LensLineCell({ rowId, lens, errors, onUnit, onEye, onEditRx }) {
  const isPiece = lens.sellingUnit === PIECE;
  const eyes = isPiece ? (lens.eye === RE || lens.eye === LE ? [lens.eye] : []) : [RE, LE];
  const shown = (v) => (v === null || v === undefined || String(v).trim() === '' ? '—' : String(v).trim());
  const onKeyDown = (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.target !== e.currentTarget) return;
    const k = e.key.toLowerCase();
    if (k === 'arrowleft' || k === 'p') onUnit(PAIR);
    else if (k === 'arrowright' || k === 's') onUnit(PIECE);
    else if (k === ' ') onUnit(isPiece ? PAIR : PIECE);
    else if (k === 'r' || k === 'l') {
      const eye = k === 'r' ? RE : LE;
      if (isPiece) onEye(eye); else onUnit(PIECE, eye);
    } else if (k === 'e') onEditRx();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <Box
      tabIndex={0}
      role="group"
      aria-label="Lens unit and prescription. Left/P pair, Right/S single, R or L eye, E edit prescription"
      data-nav-stop="advance"
      data-lens-card={rowId}
      onKeyDown={onKeyDown}
      sx={{
        width: 248, border: '1px solid', borderColor: errors.length ? '#fecaca' : '#dbeafe', borderRadius: 1.5,
        bgcolor: errors.length ? '#fff7f7' : '#f8fbff', p: 0.6, outline: 'none', cursor: 'default',
        '&:focus': { borderColor: '#2563eb', boxShadow: '0 0 0 2px rgba(37,99,235,0.35)' },
        '& .lens-keys': { display: 'none' },
        '&:focus .lens-keys': { display: 'block' },
      }}
    >
      {/* Selling unit (+ eye for a single lens) */}
      <Stack direction="row" spacing={0.5} alignItems="center">
        <ToggleButtonGroup size="small" exclusive fullWidth value={lens.sellingUnit} onChange={(e, v) => v && onUnit(v)} sx={{ ...SEG_SX, width: 182, flex: 'none' }}>
          <ToggleButton tabIndex={-1} title="Both Eyes – 1 Pair (2 Lenses)" value={PAIR} data-lens-unit={PAIR}>Both Eyes · Pair</ToggleButton>
          <ToggleButton tabIndex={-1} title="Single Lens – 1 Piece (right or left eye only)" value={PIECE} data-lens-unit={PIECE}>Single · Piece</ToggleButton>
        </ToggleButtonGroup>
        {isPiece && (
          <ToggleButtonGroup size="small" exclusive value={lens.eye || null} onChange={(e, v) => v && onEye(v)} sx={SEG_SX}>
            <ToggleButton tabIndex={-1} title="Right eye (RE / OD)" value={RE}>RE</ToggleButton>
            <ToggleButton tabIndex={-1} title="Left eye (LE / OS)" value={LE}>LE</ToggleButton>
          </ToggleButtonGroup>
        )}
      </Stack>

      {/* Prescription: one aligned row per eye on this line */}
      <Box sx={{ mt: 0.6, fontSize: '0.64rem', fontWeight: 700, lineHeight: 1.5 }}>
        <Box sx={{ ...RX_GRID, color: 'text.secondary', fontSize: '0.56rem', fontWeight: 900, letterSpacing: 0.3 }}>
          <span />
          {RX_COLS.map(c => <Box key={c} sx={{ textAlign: 'center' }}>{c.toUpperCase()}</Box>)}
        </Box>
        {eyes.map((k) => {
          const eye = (k === RE ? lens.rx?.re : lens.rx?.le) || {};
          const color = k === RE ? '#2563eb' : '#059669';
          const entered = formatEyeRx(eye) !== '';
          return (
            <Box key={k} sx={{ ...RX_GRID, borderTop: '1px dashed #e2e8f0' }}>
              <Box sx={{ fontWeight: 900, color }}>{k}</Box>
              {entered
                ? RX_COLS.map(c => <Box key={c} sx={{ textAlign: 'center', color: shown(eye[c]) === '—' ? '#94a3b8' : '#0f172a' }}>{shown(eye[c])}</Box>)
                : <Box sx={{ gridColumn: '2 / span 4', color: '#dc2626', textAlign: 'center' }}>not entered</Box>}
            </Box>
          );
        })}
        {isPiece && !eyes.length && (
          <Box sx={{ borderTop: '1px dashed #e2e8f0', color: '#dc2626', textAlign: 'center' }}>Choose RE or LE</Box>
        )}
      </Box>

      {/* Actions + status */}
      <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ mt: 0.5, pt: 0.4, borderTop: '1px solid #e2e8f0' }}>
        <Stack direction="row" spacing={0.6} alignItems="center">
          <Box component="button" type="button" tabIndex={-1} onClick={onEditRx}
            sx={{ border: 0, p: 0, bgcolor: 'transparent', color: '#2563eb', fontWeight: 900, fontSize: '0.64rem', cursor: 'pointer', textDecoration: 'underline' }}>
            Edit Rx
          </Box>
          {lens.rxLinked && <Box component="span" sx={{ fontSize: '0.56rem', color: 'text.secondary', fontWeight: 700 }}>from Rx grid</Box>}
        </Stack>
        {errors.length > 0 ? (
          <Tooltip title={errors.join(' ')}>
            <Box component="span" sx={{ fontSize: '0.6rem', fontWeight: 900, color: '#b91c1c', bgcolor: '#fee2e2', px: 0.6, borderRadius: 1, whiteSpace: 'nowrap' }}>
              ⚠ {lensErrorShort(errors[0])}
            </Box>
          </Tooltip>
        ) : (
          <Box component="span" sx={{ fontSize: '0.6rem', fontWeight: 900, color: '#15803d', bgcolor: '#dcfce7', px: 0.6, borderRadius: 1 }}>✓ Rx OK</Box>
        )}
      </Stack>
      <Box className="lens-keys" sx={{ mt: 0.4, fontSize: '0.56rem', fontWeight: 800, color: '#1e3a8a', bgcolor: '#e0e7ff', borderRadius: 1, px: 0.6, py: 0.2 }}>
        ⌨ ←/P Pair · →/S Single · R/L eye · E Edit Rx · Enter next
      </Box>
    </Box>
  );
}

// The switch that flips a discount field between % and ₹. Sized so it never makes the
// field it sits in taller than its neighbours — a fixed-height inline square.
const DiscModeToggle = ({ mode, onChange, size = 'sm' }) => {
  const isAmt = mode === 'AMT';
  const small = size === 'sm';
  const sym = getCurrencySymbol();
  // Letter codes ("QAR") widen the square into a pill instead of overflowing it.
  const code = isAmt && sym.length > 1;
  return (
    <Tooltip title={isAmt ? `Discount is a flat ${getCurrencySymbol()} amount — click to switch to %` : `Discount is a % of gross — click to switch to ${getCurrencySymbol()}`}>
      <Box
        component="button"
        type="button"
        tabIndex={-1}
        onClick={() => onChange(isAmt ? 'PCT' : 'AMT')}
        sx={{
          flex: '0 0 auto',
          cursor: 'pointer',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          p: 0,
          px: code ? 0.4 : 0,
          height: small ? 18 : 22,
          minWidth: small ? 18 : 22,
          width: code ? 'auto' : (small ? 18 : 22),
          border: '1px solid',
          borderColor: isAmt ? '#0f766e' : '#dc2626',
          color: isAmt ? '#0f766e' : '#dc2626',
          bgcolor: isAmt ? '#ecfdf5' : '#fef2f2',
          borderRadius: 1,
          fontWeight: 900,
          lineHeight: 1,
          fontSize: code ? (small ? '0.56rem' : '0.64rem') : (small ? '0.72rem' : '0.82rem'),
          '&:hover': { bgcolor: isAmt ? '#d1fae5' : '#fee2e2' },
        }}
      >
        {isAmt ? sym : '%'}
      </Box>
    </Tooltip>
  );
};

// Shared sx for the two toolbar discount inputs: kill the native number spinners (they
// steal width and shove the value off-centre) and keep the toggle snug to the edge.
const DISC_FIELD_SX = {
  '& input[type=number]': { MozAppearance: 'textfield' },
  '& input::-webkit-outer-spin-button, & input::-webkit-inner-spin-button': {
    WebkitAppearance: 'none', margin: 0,
  },
  '& .MuiInputBase-root': { pr: 0.5 },
};

// Blank values for one sale's worth of form state. Used both as the initial useState() values and
// by "Add New Details", so the reset always lands on exactly what a freshly opened New Sale shows.
// (Always spread a copy into state — never hand these shared objects to a setter directly.)
const EMPTY_CUSTOMER = { id: '', name: '', phone: '', age: '', gender: 'MALE', address: '', gstin: '' };
// The prescription's own details, saved with the order / bill and in the customer's Prescription
// History (backend sales/prescriptions.py). rxData.notes stays the Diagnosis box.
const EMPTY_RX_EXTRAS = {
  prescriptionDate: '', doctorName: '', professional: '', nearPd: '', distancePd: '', nextReviewDate: '', notes: '',
};
const EMPTY_RX = {
  sphOD: '', cylOD: '', axisOD: '', vaOD: '',
  sphOD_NV: '', cylOD_NV: '', axisOD_NV: '', vaOD_NV: '',
  ipdOD: '', addOD: '', prismOD: '', baseOD: '',
  sphOS: '', cylOS: '', axisOS: '', vaOS: '',
  sphOS_NV: '', cylOS_NV: '', axisOS_NV: '', vaOS_NV: '',
  ipdOS: '', addOS: '', prismOS: '', baseOS: '',
  notes: ''
};
// Rx -> the power description carried on a billing line and printed on the bill.
// Each eye is only included when a value was actually entered for it, so a prescription with
// only a right eye prints only RE, only a left eye prints only LE, both prints both, and an
// empty prescription yields '' (no power text anywhere — grid, saved document, or bill).
const formatEyePower = (sph, cyl, axis, add) => {
  const val = (v) => (v ?? '').toString().trim();
  const parts = [];
  if (val(sph)) parts.push(`SPH ${val(sph)}`);
  if (val(cyl)) parts.push(`CYL ${val(cyl)}`);
  if (val(axis)) parts.push(`AXIS ${val(axis)}`);
  if (val(add)) parts.push(`ADD ${val(add)}`);
  return parts.join(' ');
};

const buildRxPowerText = (rx = {}, lensIndex = '') => {
  const re = formatEyePower(rx.sphOD, rx.cylOD, rx.axisOD, rx.addOD);
  const le = formatEyePower(rx.sphOS, rx.cylOS, rx.axisOS, rx.addOS);
  if (!re && !le) return '';
  const eyes = [];
  if (re) eyes.push(`RE: ${re}`);
  if (le) eyes.push(`LE: ${le}`);
  const idx = (lensIndex ?? '').toString().trim();
  return `${eyes.join(' | ')}${idx ? ` [Idx: ${idx}]` : ''}`;
};

const EMPTY_ENTRY = {
  productId: '', barcode: '', item: '', modelNo: '', color: '', size: '',
  brand: '', supplier: '', rack: '', stock: null,
  category: 'FRAME', group: 'GENERIC', power: '',
  qty: 1, price: '', discMode: 'PCT', discValue: 0, discPercent: 0, incTax: 0, taxPercent: 0
};
const EMPTY_SERVICE_INPUT = {
  serviceId: '', code: '', name: '', description: '',
  qty: 1, price: '', discMode: 'PCT', discValue: 0, discPercent: 0, taxPercent: 0
};
const EMPTY_SERVICE_REPAIR = {
  customerItem: '', problemDescription: '', estimatedDelivery: '', technician: '', serviceStatus: 'RECEIVED'
};
const EMPTY_MULTI_PAY = { cash: '', cards: '', gpay: '', bank: '' };
// Bank picked for the Card / UPI / Bank Transfer boxes, keyed like payment_banks ({card, upi, bank}),
// and the optional Reference / UTR typed with each (payment_references).
const EMPTY_PAY_BANKS = { card: '', upi: '', bank: '' };
const EMPTY_PAY_REFS = { card: '', upi: '', bank: '' };

// Document number for a new bill, e.g. INV-2026-4821 / ORD-… / QTN-….
const DOC_NUMBER_PREFIX = { Order: 'ORD', Quotation: 'QTN', Invoice: 'INV' };
const generateDocNumber = (type) =>
  `${DOC_NUMBER_PREFIX[type] || 'INV'}-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;

const docTypeLabel = (type) =>
  type === 'Order' ? 'Spectacle Sales Order' : type === 'Quotation' ? 'Price Quotation / Estimate' : 'Invoice';

// --- Editing a saved document (Sales > Orders → ✏️ Edit) ---
const isBackendUuid = (id) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id || ''));

// Every localStorage bucket a completed sale is mirrored into (see saveCompletedSale).
const SALES_STORAGE_KEYS = ['optical_sales_invoices', 'optical_sales_orders', 'optical_sales_quotations'];

// 'ORDER' / 'Order' / … → the wizard's docType value.
const toWizardDocType = (t) => {
  const u = String(t || 'INVOICE').toUpperCase();
  return u === 'ORDER' ? 'Order' : u === 'QUOTATION' ? 'Quotation' : 'Invoice';
};

// saveCompletedSale records a bill with no patient as "Walk-in Customer". Never load that back
// into the name field — saving the edit would then register a patient literally called that.
// Also what a bill needs before it can be saved (see handleCompleteBilling).
const realCustomerName = (n) => (isRealCustomerName(n) ? String(n).trim().replace(/\s+/g, ' ') : '');

// --- Patient directory (searched by the New Sale patient field) ---
const phoneKey = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const isExamRow = (c) => !!(c.test_no || c.testNo || c.patient_name || c.subjectiveRefraction || 'sub_sph_od' in c);
// The permanent "P-1001" patient code. Local exam cache entries use "P-1001_1003" (code_testNo)
// as their id, so an id is only taken as a code when it is neither a UUID nor that compound key.
const patientCodeOf = (c) => String(
  c.patient_code || c.patient_id || c.patientId || c.patientData?.id
  || (!isBackendUuid(c.id) && !String(c.id || '').includes('_') ? c.id : '') || ''
).trim();
const examTimeOf = (e) => Date.parse(e.examination_date || e.date || '') || 0;
// Which exam's Rx to auto-fill: a synced backend row beats a cache-only copy, then the newest.
const examRankOf = (e) => [isBackendUuid(e.id) || isBackendUuid(e.backendId) ? 1 : 0, examTimeOf(e)];
const outranks = (a, b) => { const [ra, rb] = [examRankOf(a), examRankOf(b)]; return ra[0] !== rb[0] ? ra[0] > rb[0] : ra[1] >= rb[1]; };

// One entry per patient, merged from Customer rows and every eye exam (API + local caches).
// Previously each exam was its own entry keyed by its exam UUID, so a patient with an exam showed
// up twice, and picking the exam copy linked the bill to an exam id instead of the Customer.
// Each entry carries the real Customer UUID as `id` when known, its patient code, every Test No
// on file (for search) and the latest exam's fields (for the Rx auto-fill).
const buildPatientDirectory = (pool) => {
  const byKey = new Map();
  pool.forEach((c) => {
    if (!c) return;
    const name = String(c.name || c.patient_name || c.patientName || '').trim();
    if (!name) return;
    const exam = isExamRow(c);
    const code = patientCodeOf(c);
    const phone = c.phone || c.mobile || '';
    const key = (code || phoneKey(phone) || name).toLowerCase();
    const uuid = exam
      ? (isBackendUuid(c.customer) ? c.customer : isBackendUuid(c.customerId) ? c.customerId : '')
      : (isBackendUuid(c.id) ? c.id : isBackendUuid(c.customerId) ? c.customerId : '');

    let entry = byKey.get(key);
    if (!entry) {
      entry = { name, phone, age: '', gender: '', address: '', gstin: '', diagnosis: '', icd_code: '', patientCode: code, customerId: '', testNos: [], exam: null, prescription: null, nameFromCustomer: false };
      byKey.set(key, entry);
    }
    if (uuid && !entry.customerId) entry.customerId = uuid;
    if (code && !entry.patientCode) entry.patientCode = code;
    // The Customer record's name/phone win over an exam's snapshot of them.
    if (!exam && !entry.nameFromCustomer) { entry.name = name; entry.nameFromCustomer = true; }
    if (!entry.phone && phone) entry.phone = phone;
    ['age', 'gender', 'address', 'gstin', 'diagnosis', 'icd_code'].forEach((f) => { if (!entry[f] && c[f]) entry[f] = c[f]; });
    if (!exam && !entry.prescription && c.prescription && Object.keys(c.prescription).length) {
      entry.prescription = c.prescription;
    }
    if (exam) {
      const tno = String(c.test_no || c.testNo || '').trim();
      if (tno && !entry.testNos.includes(tno)) entry.testNos.push(tno);
      if (!entry.exam || outranks(c, entry.exam)) entry.exam = c;
    }
  });
  // Lens power typed at Sales > Register Customer fills the Rx only when there's no eye exam.
  // [Patient] = has an eye test on file; [Customer] = registered customer record only.
  return Array.from(byKey.values()).map(({ exam, prescription, nameFromCustomer, ...p }) => ({
    ...(exam || prescription || {}),
    ...p,
    id: p.customerId || p.patientCode || `${p.name}|${phoneKey(p.phone)}`,
    gender: p.gender || 'MALE',
    entityType: exam || p.testNos.length ? 'Patient' : 'Customer',
  }));
};

// Unified Patient / Customer search: nothing until something is typed.
// A number (or "P-1001") matches Patient / Customer ID, Test No (exact or prefix) and any part of
// the phone (3+ digits); anything else is a case-insensitive name match. Best matches come first.
const searchPatientsAndCustomers = (options, rawQuery) => {
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!q) return [];
  const byName = (a, b) => String(a.name).localeCompare(String(b.name));
  if (/^(p-?)?\d+$/.test(q)) {
    const digits = q.replace(/\D/g, '');
    const codeOnly = q.startsWith('p');
    const rank = (o) => {
      const code = String(o.patientCode || '').replace(/\D/g, '');
      const tests = (o.testNos || []).map((t) => String(t).replace(/\D/g, ''));
      if (code === digits || (!codeOnly && tests.includes(digits))) return 0;
      if (code.startsWith(digits) || (!codeOnly && tests.some((t) => t.startsWith(digits)))) return 1;
      if (!codeOnly && digits.length >= 3 && String(o.phone || '').replace(/\D/g, '').includes(digits)) return 2;
      return -1;
    };
    return options
      .map((o) => [o, rank(o)])
      .filter(([, r]) => r >= 0)
      .sort((a, b) => a[1] - b[1] || byName(a[0], b[0]))
      .map(([o]) => o);
  }
  const nameOf = (o) => String(o.name || '').trim().toLowerCase();
  return options
    .filter((o) => nameOf(o).includes(q))
    .sort((a, b) => (nameOf(b).startsWith(q) - nameOf(a).startsWith(q)) || byName(a, b));
};

const ENTITY_BADGE = {
  Patient: { color: '#1d4ed8', bg: '#dbeafe' },
  Customer: { color: '#047857', bg: '#d1fae5' },
};

// Search-as-you-type patient / customer picker. Blank by default — the list only opens once the user types.
function PatientSearchField({
  options, value, onSelect, label = 'Search Patient / Customer', inputRef, fieldKey, autoFocus,
  search = searchPatientsAndCustomers,
  placeholder = 'Search by Name, Phone, Test No, Patient ID, or Customer ID',
  noOptionsText = 'No matching patient or customer',
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const selected = value
    ? options.find((o) => String(o.id) === String(value) || (o.patientCode && String(o.patientCode) === String(value))) || null
    : null;
  return (
    <Autocomplete
      fullWidth size="small"
      options={options}
      value={selected}
      inputValue={query}
      onInputChange={(e, v) => setQuery(v)}
      open={open && !!query.trim()}
      onOpen={() => setOpen(true)}
      onClose={() => setOpen(false)}
      filterOptions={(opts, state) => search(opts, state.inputValue)}
      getOptionLabel={(o) => o?.name || ''}
      isOptionEqualToValue={(a, b) => String(a.id) === String(b.id)}
      onChange={(e, o) => onSelect(o || null)}
      noOptionsText={noOptionsText}
      renderOption={(props, o) => (
        <li {...props} key={o.id}>
          <Box sx={{ minWidth: 0 }}>
            <Stack direction="row" spacing={0.75} alignItems="center">
              <Typography variant="body2" fontWeight={800} noWrap>{o.name}</Typography>
              {o.entityType && (
                <Box component="span" sx={{
                  px: 0.75, py: 0.1, borderRadius: 1, fontSize: '0.65rem', fontWeight: 800, lineHeight: 1.6,
                  color: ENTITY_BADGE[o.entityType].color, bgcolor: ENTITY_BADGE[o.entityType].bg,
                }}>
                  {o.entityType}
                </Box>
              )}
            </Stack>
            <Typography variant="caption" color="text.secondary">
              {[o.patientCode, o.phone, o.testNos?.length ? `Test No ${o.testNos.join(', ')}` : ''].filter(Boolean).join(' · ')}
            </Typography>
          </Box>
        </li>
      )}
      renderInput={(params) => (
        <TextField
          {...params} label={label} placeholder={placeholder} autoFocus={autoFocus}
          inputRef={inputRef}
          inputProps={{ ...params.inputProps, ...(fieldKey ? { 'data-ns-field': fieldKey } : {}), style: { fontWeight: 800, color: '#2563eb', fontSize: '0.85rem' } }}
        />
      )}
    />
  );
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const localDateISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// --- Split advance (footer pay-mode boxes) ---
// Wizard state key, `payment_splits` key sent to the backend (one receipt per mode), the label
// saved as the payment method, and the row caption.
const PAY_MODES = [
  { key: 'cash', apiKey: 'cash', label: 'Cash', caption: 'Cash' },
  { key: 'cards', apiKey: 'card', label: 'Card', caption: 'Cards' },
  { key: 'gpay', apiKey: 'upi', label: 'UPI', caption: 'GPAY / UPI' },
  { key: 'bank', apiKey: 'bank', label: 'Bank Transfer', caption: 'Bank Transfer' },
];
// Change is handed back out of cash first, then refunded from Bank / UPI / Card.
const CHANGE_ORDER = ['cash', 'bank', 'gpay', 'cards'];

const payAmount = (v) => Math.max(0, round2(parseFloat(v) || 0));

// Keep a pay-mode box to a plain positive amount with at most two decimals — no minus sign, so a
// typo can never subtract from what has been paid.
const cleanAmountInput = (raw) => {
  const s = String(raw ?? '').replace(/[^\d.]/g, '');
  const dot = s.indexOf('.');
  return dot < 0 ? s : `${s.slice(0, dot + 1)}${s.slice(dot + 1).replace(/\./g, '').slice(0, 2)}`;
};

// Tendered = the sum of the pay-mode boxes. Anything over the net payable is change / refund
// handed back, so `recorded` (what's saved against the bill) is the split less that excess.
const settlePaySplit = (multiPay, net) => {
  const recorded = {};
  PAY_MODES.forEach(m => { recorded[m.key] = payAmount(multiPay[m.key]); });
  const tendered = round2(PAY_MODES.reduce((s, m) => s + recorded[m.key], 0));
  const change = round2(Math.max(0, tendered - round2(net)));
  let left = change;
  CHANGE_ORDER.forEach(k => {
    const back = Math.min(left, recorded[k]);
    recorded[k] = round2(recorded[k] - back);
    left = round2(left - back);
  });
  return { recorded, tendered, change, paid: round2(tendered - change) };
};

// "Cash + UPI" — the bill's payment method, from the modes actually used.
const paySplitLabel = (recorded) =>
  PAY_MODES.filter(m => recorded[m.key] > 0).map(m => m.label).join(' + ');

// Typing a total into the Advance Paid box: Card / UPI / Bank keep what they hold and the rest
// goes under Cash; a total below those trims Bank, then UPI, then Card. So Advance Paid always
// stays the sum of the pay-mode boxes — never a second figure added on top of them.
const applyAdvanceTotal = (multiPay, rawTotal) => {
  const target = payAmount(rawTotal);
  const { recorded, tendered } = settlePaySplit({ ...multiPay, cash: 0 }, target);
  recorded.cash = round2(Math.max(0, target - tendered));
  return Object.fromEntries(PAY_MODES.map(m => [m.key,
    recorded[m.key] === payAmount(multiPay[m.key]) ? multiPay[m.key]
      : (recorded[m.key] > 0 ? recorded[m.key].toFixed(2) : '')]));
};

// The pay-mode box a saved payment-method label belongs to (blank / unknown counts as cash).
const payModeKeyFor = (method) => {
  const m = String(method || '').toLowerCase();
  if (!m || m.includes('cash')) return 'cash';
  if (/upi|gpay/.test(m)) return 'gpay';
  if (/bank|transfer/.test(m)) return 'bank';
  if (m.includes('card')) return 'cards';
  return 'cash';
};

export default function NewSaleWizard({
  customers = [],
  // True while Sales is still loading the patient list it passes in as `customers`.
  customersLoading = false,
  products = [],
  services = [],
  onCheckoutComplete,
  onNavigateToEyeTest,
  // + beside Search Customer opens the parent's Register Customer dialog; the customer it saves
  // comes back as registeredCustomer ({ customer, at }) and is loaded into this bill.
  onRegisterCustomer,
  registeredCustomer = null,
  // Called with the saved Customer row after New Sale's inline Save (or a walk-in registered on
  // Complete), so the parent's customer list — and every later search — includes them.
  onCustomerSaved,
  // Set when Sales > Orders sends a saved Order / Invoice / Quotation here to be edited: the form
  // loads it, and "Complete" then updates that same record instead of creating a new bill.
  editDocumentId = null,
  // With editDocumentId: open that document as this type instead ("Bill this order" on a lens
  // order whose lenses are in stock opens the Order as the tax invoice it becomes).
  editConvertTo = null,
  prefillTestNo = null,
  onExitEdit,
  onCancelEdit,
  // "Bill this order" on a ready lens order of the selected patient (id of the saved Order).
  onBillLensOrder
}) {
  // View Mode Selection: 'single-page' (Easy All-in-One Method) vs 'wizard' (5-Step Guided Wizard)
  const { isTaxEnabled, taxLabel, taxRegLabel } = useTaxSettings();
  const [viewMode, setViewMode] = useState('single-page');
  const [activeStep, setActiveStep] = useState(0);

  // Dynamic Patient List Aggregation (Combines props, API, and Local Storage)
  const [dbCustomers, setDbCustomers] = useState([]);

  useEffect(() => {
    let pool = Array.isArray(customers) ? [...customers] : [];

    try {
      const localCust = JSON.parse(localStorage.getItem('optical_sales_customers') || '[]');
      const localExams = JSON.parse(localStorage.getItem('optical_eye_tests') || '[]');
      const localPats = JSON.parse(localStorage.getItem('optical_patients') || '[]');
      pool = [...pool, ...localCust, ...localExams, ...localPats];
    } catch (e) {}

    setDbCustomers(buildPatientDirectory(pool));

    // Fallback only: Sales loads the patient list once and passes it in (customers). Fetching it
    // here too while that load was still running downloaded every patient — and every eye exam —
    // a second time on each New Sale open. Every page — /api/sales/* lists are paginated.
    if (!customersLoading && (!customers || customers.length === 0)) {
      Promise.all([
        fetchAllPages('/api/sales/customers/').catch(() => null),
        fetchAllPages('/api/sales/eye-examinations/').catch(() => null)
      ]).then(([custData, exData]) => {
        if (Array.isArray(custData) || Array.isArray(exData)) {
          const updatedPool = [...pool, ...(Array.isArray(custData) ? custData : []), ...(Array.isArray(exData) ? exData : [])];
          setDbCustomers(buildPatientDirectory(updatedPool));
        }
      });
    }
  }, [customers, customersLoading]);

  // Real patients only — no demo patient when the database has none.
  const baseCustomerOptions = dbCustomers.length > 0 ? dbCustomers : (Array.isArray(customers) ? customers : []);
  // The patient on a document being edited isn't always in the lists above (e.g. a soft-deleted
  // or not-yet-loaded customer). Keep it selectable so the patient select shows who the bill is for.
  const [editCustomerOption, setEditCustomerOption] = useState(null);
  const customerOptions = editCustomerOption && !baseCustomerOptions.some(c => String(c.id) === String(editCustomerOption.id))
    ? [editCustomerOption, ...baseCustomerOptions]
    : baseCustomerOptions;

  // --- PART 1: MASTER SALES HEADER & CUSTOMER DETAILS STATE ---
  const [docType, setDocType] = useState('Invoice');
  const [billNo, setBillNo] = useState(() => generateDocNumber('Invoice'));
  const [testNo, setTestNo] = useState('');
  const [testLookupOpen, setTestLookupOpen] = useState(false);
  
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [customerInput, setCustomerInput] = useState({ ...EMPTY_CUSTOMER });
  // Set when Complete is pressed without a customer name — flags the field until it's filled.
  const [customerNameError, setCustomerNameError] = useState(false);
  const customerNameRef = useRef(null);
  
  const [paymentMode, setPaymentMode] = useState('Cash');
  const todayISO = () => new Date().toISOString().split('T')[0];
  // Document date (invoice / order / quotation) — editable, defaults to today. Shown above the
  // Order/Invoice/Quotation pills and is what gets persisted as the invoice_date.
  const [invoiceDate, setInvoiceDate] = useState(todayISO());
  const [deliveryDate, setDeliveryDate] = useState(todayISO());
  const [salesman, setSalesman] = useState('ADMIN');
  // Staff accounts (Administration → User Accounts) by name, so the Sales Report shows who served
  // the customer; the generic roles stay for shops that bill under one shared login. A bill
  // reopened with a name no longer in the list keeps it.
  const salesmanOptions = useMemo(() => {
    let staff = [];
    try {
      const users = JSON.parse(localStorage.getItem('optical_users_db') || '[]');
      if (Array.isArray(users)) {
        staff = users.filter(u => u && u.name && String(u.status || 'Active').toLowerCase() !== 'inactive')
          .map(u => String(u.name).trim());
      }
    } catch (e) { /* ignore malformed cache */ }
    return [...new Set([...staff, 'ADMIN', 'OPTOMETRIST', 'SALES STAFF', salesman].filter(Boolean))];
  }, [salesman]);
  const [remark, setRemark] = useState('');
  // Diagnosis text lives in rxData.notes (auto-filled from the patient's last eye exam when one
  // is on file — see handleSelectCustomer); icdCode has no equivalent history to pull from since
  // it was never persisted by the Eye Test module, so it's always staff-entered here.
  const [icdCode, setIcdCode] = useState('');

  // --- PART 2: REFRACTION PRESCRIPTION GRID & PRODUCT ENTRY TOOLBAR ---
  const [showRx, setShowRx] = useState(true);
  const [activeRxTab, setActiveRxTab] = useState('prescription');
  const [rxData, setRxData] = useState({ ...EMPTY_RX });
  const [rxExtras, setRxExtras] = useState({ ...EMPTY_RX_EXTRAS });
  // Doctor / Optometrist names for the Rx details picker (Doctors & Optometrists Master).
  const [rxDoctorNames, setRxDoctorNames] = useState(() => readCachedProfessionals().map((p) => p.display_name).filter(Boolean));
  useEffect(() => {
    let live = true;
    loadProfessionals().then((rows) => { if (live) setRxDoctorNames(rows.map((p) => p.display_name).filter(Boolean)); }).catch(() => {});
    return () => { live = false; };
  }, []);

  const [powerChecked, setPowerChecked] = useState(false);
  const [lensIndex, setLensIndex] = useState('1.56');
  const [entryInput, setEntryInput] = useState({ ...EMPTY_ENTRY });
  // Full product record for the currently-selected Optical DB item, shown as a detail strip
  // (barcode/brand/category/stock/price) under the selector so staff can confirm they picked
  // the right one before it goes into the billing grid.
  const [selectedProductDetail, setSelectedProductDetail] = useState(null);
  // Raw text currently typed into the Optical DB Product Selector. Drives a live preview row in
  // the billing grid for the best-matching product even before the user commits a selection.
  const [productSearchText, setProductSearchText] = useState('');
  // Highlighted search-match row in the billing grid (keyboard ↑/↓ or mouse hover).
  const [matchIndex, setMatchIndex] = useState(-1);

  // --- ITEM CATEGORY MODE: Product | Lens | Services ---
  // Drives the middle entry toolbar: 'product' shows the Optical DB selector, 'lens' opens the
  // existing "+ NEW Lens" quick creator, 'service' shows the compact Services panel. All three
  // feed the SAME billing grid / totals / checkout — services are never a separate invoice.
  const [itemMode, setItemMode] = useState('product');
  // Working copy of the Service Master so a service created from the inline dialog on THIS page
  // shows up in the picker / search immediately, without waiting for a parent refetch.
  const [serviceCatalog, setServiceCatalog] = useState(services);
  const [serviceMasterOpen, setServiceMasterOpen] = useState(false);
  useEffect(() => { setServiceCatalog(services); }, [services]);
  const [serviceInput, setServiceInput] = useState({ ...EMPTY_SERVICE_INPUT });
  // Optional repair job-card fields — only shown when the Repair card (or the toggle) is on, so
  // Fitting / Adjustment stay one-click.
  const [showServiceRepair, setShowServiceRepair] = useState(false);
  const [serviceRepair, setServiceRepair] = useState({ ...EMPTY_SERVICE_REPAIR });

  // --- PART 3: BILLING ITEMS TABLE & FINANCIAL FOOTER ---
  const [itemsList, setItemsList] = useState([]);
  const [sendWhatsapp, setSendWhatsapp] = useState(true);
  const [sendSms, setSendSms] = useState(true);
  // The most recently saved sale. Set only after "Complete Tax Invoice" has persisted the
  // invoice — this is the "data" the Alt+W WhatsApp shortcut shares. Nothing is shared until
  // this exists, so the sale is always in the database before any message goes out.
  const [lastCompletedOrder, setLastCompletedOrder] = useState(null);
  // Post-completion lockout: the form is frozen while the sale is being saved and stays frozen
  // once it's saved, until the front-desk explicitly starts the next one via "Add New Details"
  // (click, F2 or Alt+N). The ref guards against a double-click firing two saves before React
  // re-renders the disabled button.
  const [isSaving, setIsSaving] = useState(false);
  const savingRef = useRef(false);
  // The saved document being edited, or null for a new sale: { id, invoiceNumber, docType,
  // isBackend }. Cleared only by resetSaleForm (i.e. "Add New Details" / leaving edit mode).
  const [editingDoc, setEditingDoc] = useState(null);

  // With Settings → Numbering Sequences in charge, show the number the configured sequence
  // will issue (a preview — the server assigns the real one on save and the bill prints that).
  useEffect(() => {
    if (editingDoc || lastCompletedOrder) return undefined;
    let alive = true;
    const seq = { Invoice: 'SALES_INVOICE', Order: 'SALES_ORDER', Quotation: 'QUOTATION' }[docType] || 'SALES_INVOICE';
    peekDocumentNumber(seq).then((preview) => { if (alive && preview) setBillNo(preview); });
    return () => { alive = false; };
  }, [docType, editingDoc, lastCompletedOrder]);
  const [loadingEdit, setLoadingEdit] = useState(false);
  // Sales > Orders → "Convert to Invoice" (or "Bill this order"): the saved Order is shown strictly
  // read-only and its balance is collected in the Payment & Delivery pop-up, which bills it as a tax
  // invoice and marks it delivered. { orderNumber, advance } while active; cleared by resetSaleForm.
  const [settleOrder, setSettleOrder] = useState(null);
  const [settleOpen, setSettleOpen] = useState(false);
  // A saved document's figures while it is still loading for edit: a placeholder, never ₹0.00
  // from the empty form that is about to be filled.
  const billFigure = (value) => (loadingEdit ? <Skeleton variant="text" width={64} sx={{ display: 'inline-block' }} data-testid="bill-figure-loading" /> : formatCurrency(value));
  const formLocked = isSaving || loadingEdit || Boolean(lastCompletedOrder) || Boolean(settleOrder);

  // Deferred eye test fees ("Pay during frame / lens purchase" on the Eye Test payment screen):
  // picking a patient adds each of their pending fees to the bill as an Eye Test Fee service
  // line, and saving the bill marks them billed (backend apps/sales/eye_test_fees.py). Switching
  // to another patient drops the previous patient's fee lines; a line removed by hand stays
  // removed for this patient. Never while editing a saved bill — that would silently grow it.
  const eyeFeePatientRef = useRef('');
  useEffect(() => {
    if (editingDoc || formLocked) return;
    const id = String(selectedCustomerId || '');
    if (id === eyeFeePatientRef.current) return;
    eyeFeePatientRef.current = id;
    setItemsList(prev => (prev.some(isEyeTestFeeLine) ? prev.filter(i => !isEyeTestFeeLine(i)) : prev));
    if (!id) return;
    // Older exams may carry only the patient code, so ask by both identities.
    const entry = (dbCustomers || []).find(c => String(c.id) === id);
    const params = { fee_status: 'PENDING', page_size: 100 };
    if (isBackendUuid(id)) params.customer = id;
    const code = entry?.patientCode || (isBackendUuid(id) ? '' : id);
    if (code) params.patient_id = code;
    axios.get('/api/sales/eye-examinations/', { params }).then(res => {
      // A different patient was picked while this was in flight.
      if (eyeFeePatientRef.current !== id) return;
      const pending = (res.data?.results || res.data || []).filter(e => Number(e.fee_amount) > 0);
      if (!pending.length) return;
      setItemsList(prev => {
        const have = new Set(prev.filter(isEyeTestFeeLine).map(i => String(i.serviceDetails.eye_examination_id)));
        const add = pending.filter(e => !have.has(String(e.id))).map(eyeTestFeeLine);
        return add.length ? [...prev, ...add] : prev;
      });
      const total = pending.reduce((t, e) => t + (Number(e.fee_amount) || 0), 0);
      notify(`Pending eye test fee ${formatCurrency(total)} (Test No ${pending.map(e => e.test_no).join(', ')}) added to this bill.`);
    }).catch(() => { /* no pending fee shown — the sale itself is unaffected */ });
  }, [selectedCustomerId, editingDoc, formLocked]);
  // The selected patient's lens special orders (Sales > Orders > Lenses): one whose lenses are on
  // the shelf for them is offered for billing right here. Not while editing a saved document.
  const [patientLensOrders, setPatientLensOrders] = useState([]);
  useEffect(() => {
    const id = String(selectedCustomerId || '');
    if (editingDoc || !isBackendUuid(id)) { setPatientLensOrders([]); return undefined; }
    let alive = true;
    axios.get(LENS_QUEUE_API, { params: { customer: id } })
      .then(res => { if (alive) setPatientLensOrders(Array.isArray(res.data) ? res.data : []); })
      .catch(() => { if (alive) setPatientLensOrders([]); });
    return () => { alive = false; };
  }, [selectedCustomerId, editingDoc, lastCompletedOrder]);

  // Stock held for not-yet-billed orders. A lens (kind LENS) belongs to its order: another sale
  // becomes a Customer Order of its own (effect below), and the server refuses it on an invoice.
  // A frame (kind FRAME) can still be sold, with a warning that it leaves that order short.
  const [reservedLenses, setReservedLenses] = useState([]);
  // Settings for this device: print the Order / Rx straight after an Order is saved.
  const [autoPrintOrder, setAutoPrintOrder] = useState(() => readAutoPrintOrder());
  useEffect(() => {
    if (lastCompletedOrder) return undefined;
    let alive = true;
    const load = () => axios.get(RESERVED_LENS_API)
      .then(res => { if (alive) setReservedLenses(Array.isArray(res.data) ? res.data : []); })
      .catch(() => {});
    load();
    window.addEventListener('optical_stock_updated', load);
    return () => { alive = false; window.removeEventListener('optical_stock_updated', load); };
  }, [lastCompletedOrder, selectedCustomerId]);
  const warnHeldFrame = (productId) => {
    if (!productId) return;
    const held = reservedLenses.filter(r => r.kind === 'FRAME' && String(r.product) === String(productId)
      && String(r.sales_order) !== String(editingDoc?.id || '')
      && String(r.customer || '') !== String(selectedCustomerId || ''));
    if (!held.length) return;
    // A frame only matters when the shelf can't cover both this sale and the orders holding it.
    const heldUnits = held.reduce((a, r) => a + (Number(r.units) || 0), 0);
    const onHand = Number(liveStock(productId, 0)) || 0;
    if (onHand - heldUnits >= 1) return;
    notify(`Held stock: ${held.map(r => `${r.units} unit(s) of ${r.product_name} are reserved for ${r.sales_order_number} (${r.customer_name || 'customer'})`).join('; ')}. Selling it here leaves that order short.`, 'warning');
  };

  // First field of the form — "Add New Details" focuses it so the next sale can be typed at once.
  const firstFieldRef = useRef(null);
  const [focusRequest, setFocusRequest] = useState(0);

  const [couponCode, setCouponCode] = useState('');
  const [couponDisc, setCouponDisc] = useState(0);
  // Bill-level discount restored when an older bill with one is edited (no input on screen).
  const [overallDisc, setOverallDisc] = useState('');
  // "Apply Discount to All Products": the method + amount being typed, and the last operation
  // applied ({method, amount, lines}) — rows carry the result in bulkDisc (see resolveDiscount).
  const [bulkMethod, setBulkMethod] = useState(BULK_PER_LINE);
  const [bulkAmount, setBulkAmount] = useState('');
  const [bulkApplied, setBulkApplied] = useState(null);
  // Settings → Pricing Rules & Offers: the floors / running offer of this bill's products
  // ({productId: info}, while the below-cost lock or Offers & Clearance is on) and the manager-approval dialog ({lines, resolve} while open).
  const [priceFloors, setPriceFloors] = useState({ settings: null, floors: {}, canOverride: false });
  // Running offers (with offer units left) — search badges + offer-barcode scans ("1001-0001").
  const liveOffers = useLiveOffers();
  const [priceApproval, setPriceApproval] = useState(null);
  const floorsFetched = useRef(new Set());
  const [outRx, setOutRx] = useState('');
  
  const [multiPay, setMultiPay] = useState({ ...EMPTY_MULTI_PAY });
  // Editing a saved bill: money it got after billing (later receipts, an applied advance). It has
  // its own records, so it lowers the balance but never goes into a pay-mode box.
  const [receivedLater, setReceivedLater] = useState(0);
  const [payBanks, setPayBanks] = useState({ ...EMPTY_PAY_BANKS });
  const [payRefs, setPayRefs] = useState({ ...EMPTY_PAY_REFS });
  // Cash marked Unpaid = no cash taken on this bill: the Cash box is ignored (kept, not wiped,
  // so flipping back to Paid restores it) and the amount stays in Balance Due.
  const [cashStatus, setCashStatus] = useState(CASH_PAID);
  const cashUnpaid = cashStatus === CASH_UNPAID;
  // Advance Paid box text while it's being typed in (null otherwise) — see applyAdvanceTotal.
  const [advanceDraft, setAdvanceDraft] = useState(null);

  // --- NEW LENS CREATOR ---
  // "+ NEW Lens" opens the full Product Master dialog (the same "Add Optical Stock / Product"
  // form used on Inventory → Products), forced into 🔬 Lens Mode. The saved lens is written to
  // the products database by that dialog and then dropped straight into this sale's billing grid
  // via onCreated → handleLensCreated.
  const [lensDialogOpen, setLensDialogOpen] = useState(false);
  // A new lens isn't on the shelf yet, so it is a special order: on a new tax invoice "+ NEW Lens"
  // switches the bill to a Customer Order (patient, Rx and lines stay). Saving it books the order
  // for the supplier purchase (Sales > Orders > Lenses); it is billed once the lens arrives.
  const openNewLens = () => {
    if (!editingDoc && docType === 'Invoice') {
      handleDocTypeChange('Order');
      notify('Switched to Customer Order — the lens will be ordered from the supplier and billed when it arrives.');
    }
    setLensDialogOpen(true);
  };

  // A lens just saved from ProductMasterDialog — map its record onto an entry line and push it
  // into the billing grid (same computeEntryLine + handleAddItem path as any product).
  const handleLensCreated = (record) => {
    if (!record) return;
    const taxPercent = parseFloat(String(record.gst ?? '').replace('%', '').trim()) || 0;
    handleAddItem({
      productId: record.id || null,
      // Just created, so not in `products` yet — its lens pricing / stock settings come from here.
      lensProduct: record,
      itemType: 'PRODUCT',
      barcode: String(record.barcode || record.code || ''),
      item: record.name || 'Lens',
      modelNo: record.modelNo || '',
      color: record.color || record.colour || '',
      size: record.size || '',
      brand: record.brand || '',
      supplier: record.supplier || '',
      rack: record.rack || '',
      stock: record.stock ?? null,
      category: 'LENS',
      group: record.group || 'GENERIC',
      power: '',
      qty: 1,
      price: record.salePrice || record.sellingPrice || record.mrp || 0,
      discMode: 'PCT',
      discValue: 0,
      taxPercent,
    });
    setLensDialogOpen(false);
    if (itemMode === 'lens') setItemMode('product');
  };

  // 1️⃣ PART 1 HANDLER: Test No Auto-Lookup in PostgreSQL Eye Exams DB & LocalStorage
  const testNoQueryRef = useRef('');
  const handleTestNoChange = async (val) => {
    setTestNo(val);
    testNoQueryRef.current = val;
    if (!val.trim()) return;

    const q = val.trim().toLowerCase();

    // 1. Gather all eye examinations from local storage & API database
    let allExams = [];
    try {
      const localTests = JSON.parse(localStorage.getItem('optical_eye_tests') || '[]');
      const localExams = JSON.parse(localStorage.getItem('optical_eye_exams') || '[]');
      allExams = [...localTests, ...localExams];
    } catch (e) {}

    const digitsQ = q.replace(/\D/g, '');
    if (!digitsQ) return;
    try {
      const res = await axios.get('/api/sales/eye-examinations/', { params: { test_no: digitsQ } });
      const data = res.data?.results || res.data || [];
      if (Array.isArray(data)) {
        allExams = [...allExams, ...data];
      }
    } catch (e) {}
    // A newer keystroke has changed the field while this lookup was in flight — drop it.
    if (testNoQueryRef.current !== val) return;

    // 2. Find the examination with exactly this Test No. No partial / name / "nth exam" matching:
    // the field updates on every keystroke, so typing "1003" used to load whichever patient
    // matched "1" first. Several copies of one visit (cache + API) → prefer the backend row.
    const hits = digitsQ ? allExams.filter(e => e && String(e.test_no || e.testNo || '').replace(/\D/g, '') === digitsQ) : [];
    const matched = hits.find(e => isBackendUuid(e.customer)) || hits[0];

    // 4. Apply matched exam details to Customer Details & Prescription Grid
    if (matched) {
      const raw = matched.raw_data || {};
      const subRef = matched.subjectiveRefraction || raw.subjectiveRefraction || matched.subRefraction || {};
      const subOd = subRef.od || matched.od || {};
      const subOs = subRef.os || matched.os || {};

      // Only what the exam / patient record actually holds — no demo patient or made-up Rx
      // standing in for missing values (those printed on real bills).
      const custName = matched.patient_name || matched.name || raw.name || customerInput.name || '';
      const custPhone = matched.phone || raw.phone || customerInput.phone || '';
      const custAge = matched.age || raw.age || customerInput.age || '';
      const custGender = matched.gender || raw.gender || customerInput.gender || 'MALE';
      const custAddr = matched.address || raw.address || customerInput.address || '';
      // The Customer row this exam belongs to (so the bill links to it), else its patient code.
      const custId = (isBackendUuid(matched.customer) && matched.customer) || matched.patient_id || matched.patientId || '';

      setCustomerInput({
        id: custId,
        name: custName,
        phone: custPhone,
        age: custAge,
        gender: String(custGender).toUpperCase(),
        address: custAddr,
        gstin: matched.gstin || customerInput.gstin || ''
      });

      setSelectedCustomerId(custId);

      const sphOD = matched.sub_sph_od || subOd.sph || matched.sphRight || raw.sphRight || '';
      const cylOD = matched.sub_cyl_od || subOd.cyl || matched.cylRight || raw.cylRight || '';
      const axisOD = matched.sub_axis_od || subOd.axis || matched.axisRight || raw.axisRight || '';
      const vaOD = matched.sub_va_od || subOd.va || matched.vaOD || raw.vaOD || '';

      const sphOS = matched.sub_sph_os || subOs.sph || matched.sphLeft || raw.sphLeft || '';
      const cylOS = matched.sub_cyl_os || subOs.cyl || matched.cylLeft || raw.cylLeft || '';
      const axisOS = matched.sub_axis_os || subOs.axis || matched.axisLeft || raw.axisLeft || '';
      const vaOS = matched.sub_va_os || subOs.va || matched.vaOS || raw.vaOS || '';

      const nearAdd = matched.sub_add_od || matched.sub_add_os || subRef.nearAdd || subRef.add || matched.nearAdd || raw.nearAdd || '';
      const ipd = matched.distance_pd || subRef.pd || matched.distancePD || matched.pd || raw.distancePD || '';

      setRxData({
        sphOD: sphOD,
        cylOD: cylOD,
        axisOD: axisOD,
        vaOD: vaOD,
        sphOD_NV: matched.sub_nv_sph_od || rxData.sphOD_NV || '',
        cylOD_NV: matched.sub_nv_cyl_od || rxData.cylOD_NV || '',
        axisOD_NV: matched.sub_nv_axis_od || rxData.axisOD_NV || '',
        vaOD_NV: matched.sub_nv_va_od || '',
        ipdOD: ipd,
        addOD: nearAdd,
        prismOD: matched.sub_prism_od || subOd.prism || '',
        baseOD: '',
        sphOS: sphOS,
        cylOS: cylOS,
        axisOS: axisOS,
        vaOS: vaOS,
        sphOS_NV: matched.sub_nv_sph_os || rxData.sphOS_NV || '',
        cylOS_NV: matched.sub_nv_cyl_os || rxData.cylOS_NV || '',
        axisOS_NV: matched.sub_nv_axis_os || rxData.axisOS_NV || '',
        vaOS_NV: matched.sub_nv_va_os || '',
        ipdOS: ipd,
        addOS: nearAdd,
        prismOS: matched.sub_prism_os || subOs.prism || '',
        baseOS: '',
        notes: matched.primary_diagnosis || matched.diagnosis || raw.diagnosis || ''
      });
    }
  };

  // Arrived from the Eye Test's "Go to Sales" (Pay After Sale): look the visit up by its Test No,
  // exactly as if it had been typed, once per hand-over.
  const prefilledTestNoRef = useRef(null);
  useEffect(() => {
    if (!prefillTestNo || editDocumentId || prefilledTestNoRef.current === prefillTestNo) return;
    prefilledTestNoRef.current = prefillTestNo;
    handleTestNoChange(String(prefillTestNo));
  }, [prefillTestNo, editDocumentId]);

  // 1️⃣ PART 1 HANDLER: Select Customer from Optical DB Dropdown
  const handleSelectCustomer = (cust) => {
    if (!cust) return;
    setSelectedCustomerId(cust.id);
    setCustomerNameError(false);
    setCustomerInput({
      id: cust.id || '',
      name: cust.name || '',
      phone: cust.phone || '',
      age: cust.age || '',
      gender: String(cust.gender || 'MALE').toUpperCase(),
      address: cust.address || '',
      gstin: cust.gstin || ''
    });

    const subOd = cust.subjectiveRefraction?.od || cust.od || {};
    const subOs = cust.subjectiveRefraction?.os || cust.os || {};

    // The patient's own Rx only — never made-up values for a patient with no exam on file.
    const sphOD = cust.sphRight || cust.sub_sph_od || subOd.sph || '';
    const cylOD = cust.cylRight || cust.sub_cyl_od || subOd.cyl || '';
    const axisOD = cust.axisRight || cust.sub_axis_od || subOd.axis || '';
    const vaOD = cust.vaOD || subOd.va || '';

    const sphOS = cust.sphLeft || cust.sub_sph_os || subOs.sph || '';
    const cylOS = cust.cylLeft || cust.sub_cyl_os || subOs.cyl || '';
    const axisOS = cust.axisLeft || cust.sub_axis_os || subOs.axis || '';
    const vaOS = cust.vaOS || subOs.va || '';

    const nearAdd = cust.nearAdd || cust.sub_add_od || cust.subjectiveRefraction?.nearAdd || '';
    const ipd = cust.distancePD || cust.pd || cust.distance_pd || '';

    setRxData({
      sphOD: sphOD,
      cylOD: cylOD,
      axisOD: axisOD,
      vaOD: vaOD,
      sphOD_NV: cust.sphRight_NV || '',
      cylOD_NV: cust.cylRight_NV || '',
      axisOD_NV: cust.axisRight_NV || '',
      vaOD_NV: cust.vaOD_NV || '',
      ipdOD: ipd,
      addOD: nearAdd,
      prismOD: cust.sub_prism_od || subOd.prism || '',
      baseOD: '',
      sphOS: sphOS,
      cylOS: cylOS,
      axisOS: axisOS,
      vaOS: vaOS,
      sphOS_NV: cust.sphLeft_NV || '',
      cylOS_NV: cust.cylLeft_NV || '',
      axisOS_NV: cust.axisLeft_NV || '',
      vaOS_NV: cust.vaOS_NV || '',
      ipdOS: ipd,
      addOS: nearAdd,
      prismOS: cust.sub_prism_os || subOs.prism || '',
      baseOS: '',
      notes: cust.primary_diagnosis || cust.diagnosis || cust.notes || ''
    });
    setIcdCode(cust.icd_code || '');
  };

  // Register Customer (from the + beside Search Customer) just saved someone — load them. Prefer
  // the directory entry, which carries their latest eye exam if they already had one.
  const loadedRegistrationRef = useRef(null);
  useEffect(() => {
    if (!registeredCustomer || loadedRegistrationRef.current === registeredCustomer.at) return;
    loadedRegistrationRef.current = registeredCustomer.at;
    const saved = registeredCustomer.customer;
    handleSelectCustomer(customerOptions.find(o => String(o.id) === String(saved.id)) || saved);
  }, [registeredCustomer]);

  // Patient search field: a pick loads that patient; clearing the field clears the patient
  // details and Rx it had filled, back to the blank default.
  const handlePatientPicked = (cust) => {
    if (cust) { handleSelectCustomer(cust); return; }
    setSelectedCustomerId('');
    setCustomerInput({ ...EMPTY_CUSTOMER });
    setRxData({ ...EMPTY_RX });
  };

  // "New Customer" (beside the customer details, like the Eye Test's "New Patient"): clears the
  // patient picked for this bill — name/phone/age/gender/address, GSTIN, diagnosis, ICD code,
  // Test No and the Rx it filled — so a walk-in's details can be typed straight in. Items already
  // on the bill, salesman, dates and payment stay as they are.
  const handleNewCustomer = () => {
    setSelectedCustomerId('');
    setCustomerInput({ ...EMPTY_CUSTOMER });
    setCustomerNameError(false);
    setTestNo('');
    setRxData({ ...EMPTY_RX });
    setIcdCode('');
    setTimeout(() => customerNameRef.current?.focus(), 30);
  };

  // The Customer row as typed on this screen. Lens power typed into the Rx grid goes on
  // Customer.prescription (the walk-in-with-an-outside-prescription case) only for someone with
  // no eye test on file — an exam's Rx already lives on the exam and always wins over it.
  const customerPayloadFromForm = ({ withRx = true } = {}) => {
    const payload = {
      name: realCustomerName(customerInput.name),
      phone: String(customerInput.phone || '').trim(),
      age: String(customerInput.age || '').trim(),
      gender: customerInput.gender || 'MALE',
      address: String(customerInput.address || '').trim(),
      gstin: String(customerInput.gstin || '').trim(),
      diagnosis: String(rxData.notes || '').trim(),
      icd_code: String(icdCode || '').trim(),
    };
    if (withRx) {
      const rx = {
        sphRight: rxData.sphOD, cylRight: rxData.cylOD, axisRight: rxData.axisOD,
        sphLeft: rxData.sphOS, cylLeft: rxData.cylOS, axisLeft: rxData.axisOS,
        distancePD: rxData.ipdOD || rxData.ipdOS,
      };
      const prescription = Object.fromEntries(
        Object.entries(rx).map(([k, v]) => [k, String(v ?? '').trim()]).filter(([, v]) => v)
      );
      if (Object.keys(prescription).length) payload.prescription = prescription;
    }
    return payload;
  };

  // Inline "Save" (after Patient Address): writes the typed customer to the database and keeps
  // them selected on this bill — nothing is cleared. A customer already picked is updated in
  // place; a new name + mobile that's already registered (the server's duplicate guard answers
  // 200 with that row) loads that customer and fills in what was typed. The parent adds the
  // saved row to its customer list, so it's searchable at once here and on the next sale.
  const [savingCustomer, setSavingCustomer] = useState(false);
  const selectedOption = customerOptions.find(o => String(o.id) === String(selectedCustomerId)) || null;
  const hasExamOnFile = Boolean(selectedOption && (selectedOption.entityType === 'Patient'));
  const existingCustomerId = isBackendUuid(selectedCustomerId) ? selectedCustomerId : '';
  const handleSaveCustomer = async () => {
    if (savingCustomer) return;
    const payload = customerPayloadFromForm({ withRx: !hasExamOnFile });
    if (!payload.name) {
      setCustomerNameError(true);
      customerNameRef.current?.focus();
      notify('Enter the customer name first.');
      return;
    }
    if (!payload.phone && !existingCustomerId) {
      notify('Enter the mobile number first — it is how this customer is found again.');
      focusNsField('customerPhone');
      return;
    }
    setSavingCustomer(true);
    try {
      let res;
      let message;
      if (existingCustomerId) {
        res = await axios.patch(`/api/sales/customers/${existingCustomerId}/`, payload);
        message = `✔ ${res.data.name} updated.`;
      } else {
        res = await axios.post('/api/sales/customers/', payload);
        if (res.status === 200) {
          // Same name + mobile already registered: keep that record, add what was typed now.
          const fill = Object.fromEntries(Object.entries(payload).filter(([k, v]) =>
            k !== 'name' && k !== 'phone' && (k === 'prescription' ? Object.keys(v).length : v)));
          if (Object.keys(fill).length) res = await axios.patch(`/api/sales/customers/${res.data.id}/`, fill);
          message = `${res.data.name} is already registered${res.data.patient_code ? ` (${res.data.patient_code})` : ''} — details updated and loaded.`;
        } else {
          message = `✔ Customer ${res.data.name}${res.data.patient_code ? ` (${res.data.patient_code})` : ''} saved.`;
        }
      }
      const saved = { ...res.data, ...(res.data.prescription || {}) };
      onCustomerSaved?.(saved);
      // Keep what's on screen (incl. Rx typed in the grid) — only adopt the saved identity.
      setSelectedCustomerId(saved.id);
      setCustomerInput(prev => ({ ...prev, id: saved.id }));
      setCustomerNameError(false);
      notify(message);
    } catch (e) {
      notify(`Could not save the customer — ${apiErrorMessage(e)}`);
    } finally {
      setSavingCustomer(false);
    }
  };

  // 2️⃣ PART 2 HANDLER: Product Select from DB
  const handleProductSelect = (selectedProd) => {
    if (!selectedProd) {
      setSelectedProductDetail(null);
      setProductSearchText('');
      setEntryInput(prev => ({ ...prev, productId: '', barcode: '' }));
      return;
    }
    // model_no/color/size aren't first-class Product fields — they only exist for products
    // that came in through an Excel import with those columns, parked in extra_data. sku
    // doubles as a Model No fallback since the importer itself falls back to it the same way
    // (see import_engine.py: sku = get('sku') or get('model_no')).
    const extra = selectedProd.extra_data || {};
    setEntryInput({
      ...entryInput,
      // productId is the real DB identity used to link the eventual InvoiceItem back to this
      // Product; barcode is purely a display/search value and previously did double duty as
      // BOTH (falling back to the product's own id when no barcode existed) — which broke the
      // moment a product actually HAD a barcode, since then this field held the barcode string
      // instead of the id the backend needs.
      productId: selectedProd.id || '',
      barcode: String(selectedProd.barcode || selectedProd.id || selectedProd.code || ''),
      item: selectedProd.name || '',
      modelNo: extra.model_no || extra.modelNo || selectedProd.sku || '',
      color: selectedProd.colour || selectedProd.color || extra.color_code || extra.color || '',
      size: selectedProd.size || extra.size || '',
      brand: selectedProd.brand || 'Generic',
      supplier: selectedProd.supplier || selectedProd.supplier_name || extra.supplier || '',
      rack: selectedProd.rack || selectedProd.rack_location || extra.rack || extra.rack_location || '',
      stock: selectedProd.stock ?? selectedProd.qty ?? null,
      category: (selectedProd.type || selectedProd.category || 'FRAME').toUpperCase(),
      ...lensEntryPricing(selectedProd, selectedProd.price || selectedProd.sellingPrice || 0),
      price: lensEntryPricing(selectedProd, selectedProd.price || selectedProd.sellingPrice || 0).price
        ?? (selectedProd.price || selectedProd.sellingPrice || 0),
      discMode: entryInput.discMode || 'PCT',
      discValue: 0,
      discPercent: 0,
      // Tax % is fixed at 0 for this entry row regardless of the product's tax master.
      taxPercent: 0
    });
    // Shown as a detail strip under the selector so the user can see exactly what they're
    // about to add (barcode, brand, stock, ...) before committing it to the billing grid.
    setSelectedProductDetail(selectedProd);
  };

  // Clears the pending Optical DB selection (and the live preview row it drives in the
  // billing grid) without committing anything to the bill.
  const handleClearEntrySelection = () => {
    setEntryInput(prev => ({
      ...prev,
      productId: '', barcode: '', item: '', modelNo: '', color: '', size: '',
      supplier: '', rack: '', stock: null,
      power: '', price: '', qty: 1, discValue: 0, discPercent: 0, taxPercent: 0
    }));
    setSelectedProductDetail(null);
    setProductSearchText('');
  };

  // Maps a raw Optical DB product record onto the entryInput shape so the billing-grid preview
  // row and handleAddItem can consume a search match the same way they consume a real selection.
  const buildEntryFromProduct = (p) => {
    const extra = p.extra_data || {};
    const basePrice = p.price || p.sellingPrice || 0;
    return {
      ...lensEntryPricing(p, basePrice),
      productId: p.id || '',
      barcode: String(p.barcode || p.id || p.code || ''),
      item: p.name || '',
      modelNo: extra.model_no || extra.modelNo || p.sku || '',
      color: p.colour || p.color || extra.color_code || extra.color || '',
      size: p.size || extra.size || '',
      brand: p.brand || 'Generic',
      supplier: p.supplier || p.supplier_name || extra.supplier || '',
      rack: p.rack || p.rack_location || extra.rack || extra.rack_location || '',
      stock: p.stock ?? p.qty ?? null,
      category: (p.type || p.category || 'FRAME').toString().toUpperCase(),
      group: entryInput.group || 'GENERIC',
      power: '',
      qty: 1,
      price: lensEntryPricing(p, basePrice).price ?? basePrice,
      discMode: 'PCT',
      discValue: 0,
      discPercent: 0,
      taxPercent: 0
    };
  };

  // ---- SPECTACLE LENS UNITS (Both Eyes = 1 Pair / Single Lens = 1 Piece) -------------------
  // A lens line carries `lens` = {sellingUnit, eye, rx {re, le}, pricing, ...}. qty is the
  // commercial quantity in that unit and price is per unit; the server works out the lenses and
  // the stock to move (see utils/lensUnits.js + apps/sales/lens_units.py). Every other line has
  // no `lens` and behaves exactly as before.
  const singlePiecePercent = () => getBusinessPrefs()?.lens_single_piece_percent;
  // A lens picked from the DB is offered as 1 Pair: its entry price is the configured pair price.
  // `lensBase` keeps the product's own price so the line can price either unit from it.
  function lensEntryPricing(p, basePrice) {
    if (!isPairSellable(p)) return {};
    return { lensBase: basePrice, price: lensPricing(p, basePrice, singlePiecePercent()).pairPrice };
  }
  const lensProductFor = (src) =>
    (src.productId && products.find(x => String(x.id) === String(src.productId))) || src.lensProduct || null;
  const isLensSource = (src) => {
    if ((src.itemType === 'SERVICE') || src.category === 'SERVICE') return false;
    const product = lensProductFor(src);
    return product ? isPairSellable(product) : isSpectacleLensCategory(src.category);
  };
  // New lens line state: defaults to Both Eyes – 1 Pair, prescription taken (and kept in step)
  // from the prescription grid until it is edited on the line itself.
  const makeLensState = (product, basePrice) => {
    const extra = product?.extra_data || {};
    return {
      sellingUnit: PAIR,
      eye: BOTH,
      rx: rxFromGrid(rxData),
      rxLinked: true,
      rxSource: testNo ? `Test No ${testNo}` : (selectedCustomerId ? 'Patient prescription' : 'Prescription grid'),
      lensIndex: extra.refractive_index || (powerChecked ? lensIndex : ''),
      specs: { design: extra.lens_design || '', index: extra.refractive_index || '', coating: extra.coating || '' },
      pricing: lensPricing(product, basePrice, singlePiecePercent()),
    };
  };
  const lensErrorsFor = (row) => (row?.lens
    ? validateLensLine(row.lens, { requireComplete: docType !== 'Quotation' }).errors
    : []);

  // Pair ↔ Single Lens on a line: the qty stays, the unit price switches to the product's
  // configured price for the new unit (never edits the product), and the cashier is told.
  const setLensUnit = (id, unit, eyeChoice) => {
    const row = itemsList.find(r => r.id === id);
    if (!row?.lens || row.lens.sellingUnit === unit) {
      // Already that unit: R / L on the card still just picks the eye.
      if (row?.lens && eyeChoice) setLensEye(id, eyeChoice);
      return;
    }
    const { re, le } = row.lens.rx || {};
    const onlyEye = eyeEntered(re) !== eyeEntered(le) ? (eyeEntered(re) ? RE : LE) : '';
    const lens = { ...row.lens, sellingUnit: unit, eye: unit === PAIR ? BOTH : (eyeChoice || onlyEye) };
    const pricing = lens.pricing || lensPricing(null, row.price, singlePiecePercent());
    const price = unitPrice(pricing, unit);
    setItemsList(prev => prev.map(r => (r.id === id
      ? withLineAmounts({ ...r, lens: { ...lens, pricing }, price, power: lensPowerText(lens) })
      : r)));
    notify(`${row.item}: ${unit === PAIR ? 'Both Eyes' : 'Single Lens'} — ${qtyLabel(unit, row.qty)} at ${money2(price)} per ${unitWord(unit)} (${priceBasis(pricing, unit)}).`);
  };
  const setLensEye = (id, eye) => {
    setItemsList(prev => prev.map(r => {
      if (r.id !== id || !r.lens) return r;
      const lens = { ...r.lens, eye };
      return { ...r, lens, power: lensPowerText(lens) };
    }));
  };
  // A prescription value typed on the line itself unlinks it from the prescription grid.
  const setLensRx = (id, eyeKey, field, value) => {
    setItemsList(prev => prev.map(r => {
      if (r.id !== id || !r.lens) return r;
      const rx = { ...r.lens.rx, [eyeKey]: { ...(r.lens.rx?.[eyeKey] || {}), [field]: value } };
      const lens = { ...r.lens, rx, rxLinked: false, rxSource: 'Entered on the line' };
      return { ...r, lens, power: lensPowerText(lens) };
    }));
  };
  const relinkLensRx = (id) => {
    setItemsList(prev => prev.map(r => {
      if (r.id !== id || !r.lens) return r;
      const lens = { ...r.lens, rx: rxFromGrid(rxData), rxLinked: true, rxSource: testNo ? `Test No ${testNo}` : 'Prescription grid' };
      return { ...r, lens, power: lensPowerText(lens) };
    }));
  };
  // Lines still linked to the prescription grid follow it as it is typed / loaded.
  useEffect(() => {
    setItemsList(prev => {
      let changed = false;
      const rx = rxFromGrid(rxData);
      const next = prev.map(r => {
        if (!r.lens?.rxLinked || JSON.stringify(r.lens.rx) === JSON.stringify(rx)) return r;
        changed = true;
        const lens = { ...r.lens, rx };
        return { ...r, lens, power: lensPowerText(lens) };
      });
      return changed ? next : prev;
    });
  }, [rxData]);

  // Maps a Service Master record onto the entryInput shape so a service flows through the exact
  // same computeEntryLine + handleAddItem path as a product — no parallel code, no separate bill.
  const buildEntryFromService = (s) => ({
    productId: '',
    serviceId: s.id || '',
    itemType: 'SERVICE',
    barcode: s.code || 'SRV',
    item: s.name || 'Service',
    modelNo: '', color: '', size: '',
    brand: 'SERVICE',
    supplier: '', rack: '', stock: null,
    category: 'SERVICE',
    group: 'SERVICE',
    power: '',
    qty: 1,
    price: s.price || 0,
    discMode: 'PCT',
    discValue: 0,
    discPercent: 0,
    // The Service Master decides the tax (Tax Applicable OFF = 0%); the server applies the same.
    taxPercent: serviceTaxConfig(s).rate,
    taxInclusive: serviceTaxConfig(s).taxType === TAX_INCLUSIVE,
  });

  // Product / Lens / Services switch. 'lens' opens the full Product Master dialog in Lens Mode.
  const handleItemModeChange = (mode) => {
    setItemMode(mode);
    if (mode === 'lens') openNewLens();
    else setLensDialogOpen(false);
    if (mode !== 'service') {
      setShowServiceRepair(false);
    }
  };

  // Clicking a quick-service card: pull that service's defaults from the Service Master when it
  // exists there, otherwise open blank fields for a one-off custom charge.
  const handleSelectServiceCard = (card) => {
    const master = (serviceCatalog || []).find(
      s => s.name && card.match && s.name.toLowerCase() === card.match.toLowerCase()
    );
    if (master) {
      setServiceInput({
        serviceId: master.id || '',
        code: master.code || '',
        name: master.name || '',
        description: master.description || '',
        qty: 1,
        price: master.price ?? '',
        discMode: serviceInput.discMode || 'PCT',
        discValue: 0,
        discPercent: 0,
        taxPercent: serviceTaxConfig(master).rate,
        taxInclusive: serviceTaxConfig(master).taxType === TAX_INCLUSIVE,
      });
    } else {
      setServiceInput({
        serviceId: '', code: '', name: card.match || '', description: '',
        qty: 1, price: '', discMode: serviceInput.discMode || 'PCT', discValue: 0, discPercent: 0, taxPercent: 0, taxInclusive: false,
      });
    }
    setShowServiceRepair(!!card.repair);
  };

  // Add the current service panel entry to the billing grid (same grid as products & lenses).
  const handleAddService = () => {
    if (!serviceInput.name.trim()) {
      alert('Please choose a service or enter a service name first.');
      return;
    }
    const repairFilled = showServiceRepair && Object.values(serviceRepair).some(v => v && String(v).trim());
    const src = {
      productId: '',
      serviceId: serviceInput.serviceId || null,
      itemType: 'SERVICE',
      barcode: serviceInput.code || 'SRV',
      item: serviceInput.name.trim(),
      modelNo: '', color: '', size: '',
      brand: 'SERVICE',
      category: 'SERVICE',
      group: 'SERVICE',
      power: '',
      qty: serviceInput.qty,
      price: serviceInput.price,
      discMode: serviceInput.discMode || 'PCT',
      discValue: serviceInput.discValue,
      taxPercent: serviceInput.taxPercent,
      taxInclusive: Boolean(serviceInput.serviceId && serviceInput.taxInclusive),
      serviceDescription: serviceInput.description || '',
      serviceDetails: repairFilled ? { ...serviceRepair } : null,
    };
    handleAddItem(src);
    setServiceInput({ serviceId: '', code: '', name: '', description: '', qty: 1, price: '', discMode: serviceInput.discMode || 'PCT', discValue: 0, discPercent: 0, taxPercent: 0, taxInclusive: false });
    setServiceRepair({ customerItem: '', problemDescription: '', estimatedDelivery: '', technician: '', serviceStatus: 'RECEIVED' });
    setShowServiceRepair(false);
  };

  // A service saved from the inline Service Master dialog: merge it into the working catalog and
  // pre-load the service panel with it so it's one click away from the bill.
  const handleServiceSaved = (record) => {
    if (!record) return;
    setServiceCatalog(prev => {
      const rest = (prev || []).filter(s => String(s.id) !== String(record.id));
      return [...rest, record];
    });
    setServiceInput({
      serviceId: record.id || '',
      code: record.code || '',
      name: record.name || '',
      description: record.description || '',
      qty: 1,
      price: record.price ?? '',
      discMode: 'PCT',
      discValue: 0,
      discPercent: 0,
      taxPercent: serviceTaxConfig(record).rate,
      taxInclusive: serviceTaxConfig(record).taxType === TAX_INCLUSIVE,
    });
    setItemMode('service');
  };

  // Line-item math shared by handleAddItem and the billing-grid preview row so the numbers
  // the user sees before adding match exactly what gets committed.
  const computeEntryLine = (src) => {
    const qty = parseInt(src.qty) || 1;
    const price = parseFloat(src.price) || 0;
    const taxPercent = effectiveTaxPercent(src.taxPercent);
    const { discMode, discValue, disc: rawDisc, discPercent } = resolveDiscount(src, qty * price);
    const { gross, discount: disc, tax, total } = priceLine(src, qty, price, rawDisc, taxPercent);

    // No default description: a line only carries power text when a power value was actually
    // entered. A lens picked with its own power string still wins over the prescription grid;
    // otherwise the text is built per-eye, so RE-only / LE-only / both each print exactly what
    // was prescribed, and a blank prescription leaves this empty.
    let power = '';
    if (powerChecked) {
      const idx = (lensIndex ?? '').toString().trim();
      power = src.power
        ? `${src.power}${idx ? ` [Idx: ${idx}]` : ''}`
        : buildRxPowerText(rxData, lensIndex);
    }

    return { qty, price, discMode, discValue, discPercent, taxPercent, gross, disc, tax, total, power };
  };

  // 2️⃣ PART 2 HANDLER: Add Item to Billing Grid
  const handleAddItem = (srcOverride) => {
    // srcOverride is passed by the "Add to bill" button on a search-driven preview row, before
    // the product has been formally selected in the Autocomplete. A DOM click event (which has
    // no `.item`) falls through to the live entryInput, same as the toolbar's "+ Add Item".
    const src = srcOverride && srcOverride.item ? srcOverride : entryInput;
    if (!src.item) {
      alert("Please select or enter an item description first.");
      return;
    }

    // Spectacle lens → a Both Eyes – 1 Pair line priced at the configured pair price, with the
    // prescription from the grid. (A typed price on a manual lens entry is taken as the pair price.)
    const lens = isLensSource(src)
      ? makeLensState(lensProductFor(src), src.lensBase ?? src.price)
      : null;
    const lineSrc = lens ? { ...src, price: lens.pricing.pairPrice } : src;
    const { qty, price, discMode, discValue, discPercent, taxPercent, gross, disc, tax, total, power: rxPower } = computeEntryLine(lineSrc);
    const power = lens ? lensPowerText(lens) : rxPower;

    const isService = (src.itemType === 'SERVICE') || src.category === 'SERVICE';
    const newItem = {
      lens,
      id: `ITEM-${Date.now()}`,
      productId: src.productId || null,
      serviceId: src.serviceId || null,
      itemType: isService ? 'SERVICE' : (lens ? 'LENS' : (src.itemType || 'PRODUCT')),
      serviceDetails: src.serviceDetails || null,
      barcode: src.barcode || `BC-${Math.floor(1000 + Math.random() * 9000)}`,
      item: src.item,
      // Keep the item's real attributes as-is — fall back to a plain dash rather than
      // fake placeholders (M-01 / STANDARD / 50-18 / OPTICAL) that made a freshly added
      // row look like it carried stale details from a previous product.
      modelNo: src.modelNo || '—',
      color: src.color || '—',
      size: src.size || '—',
      brand: src.brand || (isService ? 'SERVICE' : '—'),
      supplier: src.supplier || '',
      rack: src.rack || '',
      stock: src.stock ?? null,
      category: src.category || 'FRAME',
      group: src.group || (isService ? 'SERVICE' : 'GENERIC'),
      power: isService ? (src.serviceDescription || '') : power,
      serviceDescription: isService ? (src.serviceDescription || '') : undefined,
      qty,
      price,
      disc,
      gross,
      discMode,
      discValue,
      discPercent,
      tax,
      taxPercent,
      taxInclusive: Boolean(src.taxInclusive),
      total
    };

    setItemsList([...itemsList, newItem]);
    warnHeldFrame(newItem.productId);
    setEntryInput({
      ...entryInput,
      productId: '', barcode: '', item: '', modelNo: '', color: '', size: '',
      supplier: '', rack: '', stock: null, qty: 1, price: '', power: '',
      discValue: 0, discPercent: 0, taxPercent: 0
    });
    setSelectedProductDetail(null);
    setProductSearchText('');
    return newItem.id;
  };

  // Hardware barcode scanner: looks up the product and adds it directly to the
  // grid. Builds the line item straight from the found product rather than
  // going through handleProductSelect()+handleAddItem() — those read/write
  // entryInput state, and calling both back-to-back in the same handler would
  // read a stale (pre-update) entryInput due to React's async state batching.
  const handleBarcodeScan = (code) => {
    // The scanner listens on the whole window, so the `inert` form lock doesn't stop it.
    if (formLocked) {
      notify('This bill is locked after completion — press F2 (Add New Details) to start a new sale, then scan again.');
      return;
    }
    const normalized = code.trim().toLowerCase();
    // A promotional offer tag ("1001-0001") → its product, billed at the offer price.
    const scannedOffer = liveOffers.enabled ? offerForBarcode(liveOffers.index, normalized) : null;
    const found = scannedOffer
      ? products.find(p => String(p.id) === String(scannedOffer.product))
      : products.find(p =>
        barcodeMatchesProduct(p, normalized) ||
        (p.code && String(p.code).toLowerCase() === normalized) ||
        (p.sku && String(p.sku).toLowerCase() === normalized)
      );
    if (!found) {
      if (scannedOffer) {
        alert(`"${code}" is the offer tag of ${scannedOffer.product_name || 'a product'}, which is not loaded on this screen yet — refresh and scan again.`);
        return;
      }
      // Not a code this screen knows yet (e.g. an offer tag scanned before the running offers
      // loaded): ask the server, which resolves product barcodes and offer tags alike.
      axios.get('/api/products/items/resolve_barcode/', { params: { code: code.trim() } })
        .then(({ data }) => {
          const local = data?.found && data.product && products.find(p => String(p.id) === String(data.product.id));
          if (!local) { alert(`No product found for barcode "${code}"`); return; }
          if (data.offer_ended) notify(`"${code}" is an old offer tag — that offer has ended. ${local.name} added at the regular price.`, 'warning');
          addScannedProduct(local, data.offer || null);
          if (data.offer) liveOffers.refresh();
        })
        .catch(() => alert(`No product found for barcode "${code}"`));
      return;
    }
    addScannedProduct(found, scannedOffer);
  };

  // One scanned unit → a new bill line (sold on `scannedOffer` when its tag was scanned).
  const addScannedProduct = (found, scannedOffer = null) => {
    const price = parseFloat(found.price || found.sellingPrice || 0);
    const scanTaxPercent = resolveProductTaxPercent(found);
    const scanTaxVal = (price * scanTaxPercent) / 100;
    const newItem = {
      id: `ITEM-${Date.now()}`,
      productId: found.id || null,
      barcode: String(found.barcode || found.id || found.code || ''),
      item: found.name || '',
      modelNo: found.modelNo || found.model_no || found.sku || '—',
      color: found.colour || found.color || '—',
      size: found.size || '—',
      brand: found.brand || '—',
      supplier: found.supplier || found.supplier_name || '',
      rack: found.rack || found.rack_location || '',
      stock: found.stock ?? found.qty ?? null,
      category: (found.type || found.category || 'FRAME').toUpperCase(),
      group: found.group || 'GENERIC',
      power: '',
      qty: 1,
      price,
      disc: 0,
      discMode: 'PCT',
      discValue: 0,
      discPercent: 0,
      gross: price,
      tax: scanTaxVal,
      taxPercent: scanTaxPercent,
      total: price + scanTaxVal
    };
    // A scanned spectacle lens becomes a Both Eyes – 1 Pair line at the configured pair price.
    const line = isPairSellable(found)
      ? (() => {
        const lens = makeLensState(found, price);
        return withLineAmounts({ ...newItem, itemType: 'LENS', lens, price: lens.pricing.pairPrice, power: lensPowerText(lens) });
      })()
      : newItem;
    setItemsList(prev => [...prev, line]);
    if (scannedOffer) {
      if (applyOfferToRow(line.id, scannedOffer, [...itemsList, line])) {
        notify(`${found.name}: ${offerBadgeText(scannedOffer, { left: offerUnitsLeft(scannedOffer, itemsList) - 1 })} — "${scannedOffer.tag}" offer price applied.`, 'success');
      }
      return;
    }
    // The regular barcode of an item that is on offer: say so (the line's badge applies it).
    const offer = liveOffers.enabled ? offerForProduct(liveOffers.index, found) : null;
    if (offer) notify(`${found.name} is ${offerBadgeText(offer, { left: offerUnitsLeft(offer, itemsList) })} — click the line's offer badge to apply it.`, 'info');
  };

  // Capture phase: the keyboard-nav chain stops Enter from bubbling while a dropdown has focus,
  // which would otherwise swallow a scan's final Enter.
  useBarcodeScanner(handleBarcodeScan, { capture: true });

  // 3️⃣ PART 3 HANDLER: Remove Item from Grid
  const handleRemoveItem = (id) => {
    setItemsList(itemsList.filter(item => item.id !== id));
  };

  // 3️⃣ PART 3 HANDLER: Edit an already-added billing row. Every cell in the grid is a live
  // input — no "edit mode" toggle — and there's also a 🗔 popup with the same fields. Edits
  // write straight into itemsList; amounts (disc / gross / tax / total) recompute live the
  // same way handleAddItem does. Blur / closing the popup runs coerceItemRow to tidy up.
  const [editDialogId, setEditDialogId] = useState(null);
  const editDialogRow = itemsList.find(r => r.id === editDialogId) || null;

  const recalcLine = (next) => {
    const qty = parseInt(next.qty) || 0;
    const price = parseFloat(next.price) || 0;
    const taxPercent = effectiveTaxPercent(next.taxPercent);
    const { disc: rawDisc, discPercent } = resolveDiscount(next, qty * price);
    const amt = priceLine(next, qty, price, rawDisc, taxPercent);
    return { ...next, gross: amt.gross, disc: amt.discount, discPercent, tax: amt.tax, total: amt.total };
  };
  const updateItemField = (id, field, value) => {
    setItemsList(prev => prev.map(item => {
      if (item.id !== id) return item;
      const next = { ...item, [field]: value };
      return ['qty', 'price', 'discMode', 'discValue', 'taxPercent', 'bulkDisc'].includes(field) ? recalcLine(next) : next;
    }));
  };

  // "Apply Discount to All Products". Applying always REPLACES the previous bulk discount on every
  // line (never adds to it), so pressing Apply twice can't double it. Each line's own typed
  // discount is left alone; the bulk share is worked out on what that leaves (utils/bulkDiscount.js).
  const applyBulkDiscount = () => {
    const amount = parseFloat(bulkAmount);
    const lines = itemsList.map(r => {
      const gross = (parseInt(r.qty) || 0) * (parseFloat(r.price) || 0);
      return { gross, own: resolveOwnDiscount(r, gross).disc, eligible: isBulkEligibleRow(r) };
    });
    const plan = planBulkDiscount(lines, { method: bulkMethod, amount });
    if (plan.error) {
      notify({
        amount: 'Enter a discount amount above zero.',
        no_lines: 'No product line to discount — services and zero-price lines take no bulk discount.',
        exceeds: `Total discount ${formatCurrency(amount)} is more than the products' remaining amount ${formatCurrency(plan.room)}.`,
      }[plan.error], 'warning');
      return;
    }
    const shareById = Object.fromEntries(itemsList.map((r, i) => [r.id, plan.shares[i] || 0]));
    const replacing = !!bulkApplied || itemsList.some(r => (parseFloat(r.bulkDisc) || 0) > 0);
    setItemsList(prev => prev.map(r => recalcLine({ ...r, bulkDisc: shareById[r.id] || 0 })));
    setBulkApplied({ method: bulkMethod, amount, lineIds: itemsList.filter((r, i) => plan.shares[i] > 0).map(r => r.id), total: plan.total });
    const how = bulkMethod === BULK_DISTRIBUTE
      ? `${formatCurrency(plan.total)} spread over ${plan.eligibleCount} product line(s)`
      : `${formatCurrency(amount)} on each of ${plan.eligibleCount} product line(s) — ${formatCurrency(plan.total)} in all`;
    notify(`${replacing ? 'Bulk discount replaced: ' : 'Bulk discount applied: '}${how}.`
      + (plan.cappedCount ? ` ${plan.cappedCount} line(s) had less left than that and got their full remaining amount.` : ''), 'success');
  };
  const clearBulkDiscount = () => {
    setItemsList(prev => prev.map(r => ((parseFloat(r.bulkDisc) || 0) > 0 ? recalcLine({ ...r, bulkDisc: 0 }) : r)));
    setBulkApplied(null);
  };

  // Settings → Pricing Rules & Offers: sell a line under its running offer — the offer price, and
  // the line tagged (`pricingOfferId` → InvoiceItem.pricing_offer) so it takes from the offer
  // quantity. A partial offer with too few units left for the line is refused here (the server
  // refuses it too). `rows` = the bill as it stands (pass the freshest copy you have).
  const applyOfferToRow = (rowId, offer, rows = itemsList, { qty } = {}) => {
    if (!offer) return false;
    const row = rows.find(r => r.id === rowId);
    const units = parseInt(qty ?? row?.qty, 10) || 1;
    const left = offerUnitsLeft(offer, rows, rowId);
    if (left < units) {
      notify(left > 0
        ? `Only ${left} unit(s) left on the "${offer.tag}" offer — lower the quantity to apply the offer price.`
        : `The "${offer.tag}" offer quantity is sold out — billed at the regular price.`, 'warning');
      return false;
    }
    setItemsList(prev => prev.map(item => {
      if (item.id !== rowId) return item;
      const info = priceFloors.floors[item.productId] || { lens_stock_unit: undefined };
      const offerPrice = offer.offer_price == null ? null : offerUnitPrice(item, { ...info, offer });
      return recalcLine({
        ...item,
        pricingOfferId: offer.id,
        regularPrice: item.regularPrice ?? item.price,
        price: offerPrice ?? item.price,
      });
    }));
    return true;
  };
  // Back to the regular price, off the offer quantity.
  const removeOfferFromRow = (rowId) => setItemsList(prev => prev.map(item => (item.id !== rowId ? item
    : recalcLine({ ...item, pricingOfferId: null, price: item.regularPrice ?? item.price, regularPrice: undefined }))));
  // The offer to badge a bill line with: the live list (fresh units left) first, then the floors'.
  const offerForRow = (row) => {
    if (!row.productId) return null;
    const live = liveOffers.enabled ? offerForProduct(liveOffers.index, { id: row.productId }) : null;
    return live || priceFloors.floors[row.productId]?.offer || null;
  };

  // Leaving edit mode (inline or popup): tidy any blank descriptive cell back to a dash so a
  // saved row never shows an empty gap, coerce the number inputs (which leave strings behind)
  // so the read-only renderer's .toFixed() calls don't blow up, and mirror a service row's
  // Power text into serviceDescription.
  const coerceItemRow = (id) => {
    if (!id) return;
    const target = itemsList.find(r => r.id === id);
    if (target && ownDiscountOverGross(target)) {
      notify(`Discount on "${target.item}" can't be more than the line amount ${formatCurrency((parseInt(target.qty) || 0) * (parseFloat(target.price) || 0))} — reduced to that.`, 'warning');
    }
    setItemsList(prev => prev.map(item => {
      if (item.id !== id) return item;
      const isSvc = (item.itemType === 'SERVICE') || item.category === 'SERVICE';
      const clean = (v, fallback) => (v ?? '').toString().trim() || fallback;
      const qty = parseInt(item.qty) || 0;
      const price = parseFloat(item.price) || 0;
      const taxPercent = effectiveTaxPercent(item.taxPercent);
      // A ₹ discount over the line amount is cut back to it when the cell is left (negative
      // amounts are already dropped by resolveDiscount).
      const capped = ownDiscountOverGross(item) ? { ...item, discValue: round2(qty * price) } : item;
      const { discMode, discValue, disc: rawDisc, discPercent } = resolveDiscount(capped, qty * price);
      const { gross, discount: disc, tax, total } = priceLine(item, qty, price, rawDisc, taxPercent);
      return {
        ...item,
        qty, price, discMode, discValue, discPercent, taxPercent,
        gross, disc, tax, total,
        modelNo: clean(item.modelNo, '—'),
        color: clean(item.color, '—'),
        size: clean(item.size, '—'),
        brand: clean(item.brand, isSvc ? 'SERVICE' : '—'),
        category: clean(item.category, item.category).toUpperCase(),
        power: clean(item.power, ''),
        serviceDescription: isSvc ? clean(item.power, item.serviceDescription || '') : item.serviceDescription,
      };
    }));
  };

  const closeEditDialog = () => {
    coerceItemRow(editDialogId);
    setEditDialogId(null);
  };

  // "Show Bill" — a read-only invoice preview of the current billing grid before the sale is
  // completed/persisted. Reuses the same PrintInvoiceModal the post-checkout flow uses, fed a
  // snapshot object built from live state (no backend write, no localStorage, no stock move).
  const [showBillOpen, setShowBillOpen] = useState(false);

  const buildInvoiceSnapshot = () => ({
    id: billNo,
    invoiceNumber: billNo,
    date: invoiceDate || todayISO(),
    deliveryDate,
    customerName: customerInput.name || 'Walk-in Customer',
    phone: customerInput.phone || '',
    customerPhone: customerInput.phone || '',
    customerAge: customerInput.age,
    customerGender: customerInput.gender,
    customerAddress: customerInput.address,
    diagnosis: rxData.notes || '',
    icdCode,
    docType,
    items: itemsList,
    totalQty,
    grossTotal,
    itemDiscounts,
    billDiscount,
    totalDiscount,
    discount_amount: totalDiscount,
    totalTax,
    netTotal,
    advancePaid: recordedPaidAmount,
    balanceDue,
    paidAmount: recordedPaidAmount,
    totalPaidAmount: recordedPaidAmount,
    amountTendered: round2(totalPaidAmount + receivedLater),
    changeReturned: changeDue,
    paymentStatusLabel,
    paymentMode: paymentMethodLabel,
    paymentMethod: paymentMethodLabel,
    multiPay: paySettlement.recorded,
    salesman,
    rxData
  });

  const handleShowBill = () => {
    if (itemsList.length === 0 && !lastCompletedOrder) {
      notify('Please add at least one item to the billing grid before showing the bill.');
      return;
    }
    setShowBillOpen(true);
  };

  // Alt + W → share the receipt on WhatsApp. Only fires once real invoice data exists: a
  // just-completed sale (lastCompletedOrder), otherwise the live billing grid so the shortcut
  // still works from the "Show Bill" preview. Nothing to share = a gentle nudge, not a no-op.
  useEffect(() => {
    const handleKey = (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      if ((e.key || '').toLowerCase() !== 'w') return;
      e.preventDefault();
      // A saved sale: the panel's "Send to WhatsApp" (receipt PDF + summary through the shop's
      // WhatsApp Integration, else the share sheet / chat). While building a bill: the text share.
      if (showBillOpen) return;   // the open print preview handles Alt+W itself
      const pdfButton = lastCompletedOrder
        ? document.querySelector('[data-ns-action="whatsapp-pdf"] button') : null;
      if (pdfButton) {
        if (!pdfButton.disabled) pdfButton.click();
        return;
      }
      const order = lastCompletedOrder || (itemsList.length > 0 ? buildInvoiceSnapshot() : null);
      if (!order) {
        alert('Nothing to share yet — complete a sale (or add items to the bill) first, then press Alt + W.');
        return;
      }
      sendInvoiceWhatsApp(order);
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [lastCompletedOrder, itemsList, showBillOpen]);

  // "Add New Details" — unlock the form and reset it for the next customer. Everything that
  // belongs to the sale just saved goes back to the fresh-screen defaults (including document type
  // and date, so a Quotation or back-dated entry never silently carries over to the next bill);
  // workstation preferences (view mode, salesman, WhatsApp/SMS ticks, Rx panel) are kept.
  // This is also the only thing that clears lastCompletedOrder, so Alt+W / "Show Bill" keep
  // pointing at the saved sale for as long as the lock screen is up.
  // Prescription History → "Use this Rx": an earlier prescription fills this sale's grid and its
  // details (a new record is saved with this sale; the earlier one is left as it was).
  const applySavedPrescription = (rec) => {
    if (!rec) return;
    const eye = (e = {}, k) => ({
      [`sph${k}`]: e.sph || '', [`cyl${k}`]: e.cyl || '', [`axis${k}`]: e.axis || '', [`va${k}`]: e.va || '',
      [`add${k}`]: e.add || '', [`prism${k}`]: e.prism || '', [`base${k}`]: e.base || '', [`ipd${k}`]: e.pd || '',
    });
    setRxData((prev) => ({ ...prev, ...eye(rec.re, 'OD'), ...eye(rec.le, 'OS') }));
    setRxExtras((prev) => ({
      ...prev,
      doctorName: rec.doctor_name || prev.doctorName,
      distancePd: rec.distance_pd || prev.distancePd,
      nearPd: rec.near_pd || prev.nearPd,
      notes: rec.notes || prev.notes,
    }));
    setActiveRxTab('prescription');
    notify(`Prescription of ${rec.prescription_date || 'the earlier visit'} loaded — check it before saving.`, 'info');
  };

  const resetSaleForm = () => {
    setDocType('Invoice');
    setBillNo(generateDocNumber('Invoice'));
    setTestNo('');
    setSelectedCustomerId('');
    setCustomerInput({ ...EMPTY_CUSTOMER });
    setCustomerNameError(false);
    setPaymentMode('Cash');
    setInvoiceDate(todayISO());
    setDeliveryDate(todayISO());
    setRemark('');
    setIcdCode('');
    setActiveRxTab('prescription');
    setRxData({ ...EMPTY_RX });
    setRxExtras({ ...EMPTY_RX_EXTRAS });
    setPowerChecked(false);
    setLensIndex('1.56');
    setEntryInput({ ...EMPTY_ENTRY });
    setSelectedProductDetail(null);
    setProductSearchText('');
    setItemMode('product');
    setServiceInput({ ...EMPTY_SERVICE_INPUT });
    setShowServiceRepair(false);
    setServiceRepair({ ...EMPTY_SERVICE_REPAIR });
    setItemsList([]);
    setCouponCode('');
    setCouponDisc(0);
    setOverallDisc('');
    setBulkMethod(BULK_PER_LINE);
    setBulkAmount('');
    setBulkApplied(null);
    setOutRx('');
    setMultiPay({ ...EMPTY_MULTI_PAY });
    setReceivedLater(0);
    setPayBanks({ ...EMPTY_PAY_BANKS });
    setPayRefs({ ...EMPTY_PAY_REFS });
    setCashStatus(CASH_PAID);
    setAdvanceDraft(null);
    setEditDialogId(null);
    setShowBillOpen(false);
    setLensDialogOpen(false);
    setServiceMasterOpen(false);
    setActiveStep(0);
    setLastCompletedOrder(null);
    setEditingDoc(null);
    setEditCustomerOption(null);
    setSettleOrder(null);
    setSettleOpen(false);
  };

  const handleStartNewSale = () => {
    resetSaleForm();
    // Finishing (or abandoning) an edit also drops the edit request from the route, so the next
    // bill is a genuinely new one.
    if (editingDoc) onExitEdit?.();
    setFocusRequest(n => n + 1);
  };

  // "Cancel Edit" — back to the Orders list without saving (or, standalone, a blank new sale).
  const handleCancelEdit = () => {
    if (onCancelEdit) onCancelEdit();
    else handleStartNewSale();
  };

  // F2 / Alt+N = "Add New Details". Only listens while a completed sale is locking the form, so
  // it can never wipe a bill that's still being built.
  useEffect(() => {
    if (!lastCompletedOrder) return;
    const handleKey = (e) => {
      const isF2 = e.key === 'F2' && !e.altKey && !e.ctrlKey && !e.metaKey;
      const isAltN = e.altKey && !e.ctrlKey && !e.metaKey && (e.key || '').toLowerCase() === 'n';
      if (!isF2 && !isAltN) return;
      e.preventDefault();
      if (e.repeat) return;
      handleStartNewSale();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [lastCompletedOrder]);

  // Runs after the reset has committed (so the `inert` lock is already off) and puts the cursor
  // in the first field of the fresh form.
  useEffect(() => {
    if (focusRequest) firstFieldRef.current?.focus();
  }, [focusRequest]);

  // ---- EDIT A SAVED DOCUMENT (Sales > Orders → ✏️ Edit) ------------------------------------
  // The bill is rebuilt from the backend record. InvoiceItem has no per-line discount / brand /
  // colour columns and the Invoice stores no Rx, so this device's localStorage copy of the sale
  // (written by saveCompletedSale) fills those in when there is one.
  const findLocalCopy = (id, invoiceNumber) => {
    const matches = (r) => r && ((id && r.id === id) ||
      (invoiceNumber && (r.invoiceNumber === invoiceNumber || r.id === invoiceNumber)));
    let best = null;
    for (const key of SALES_STORAGE_KEYS) {
      try {
        const list = JSON.parse(localStorage.getItem(key) || '[]');
        const hit = Array.isArray(list) ? list.find(matches) : null;
        // Prefer a full wizard snapshot (it has items) over a trimmed Orders-table row.
        if (hit && (!best || (Array.isArray(hit.items) && !Array.isArray(best.items)))) best = hit;
      } catch (e) { /* ignore malformed bucket */ }
    }
    return best;
  };

  const loadDocumentForEdit = async (docId) => {
    let backend = null;
    if (isBackendUuid(docId)) {
      try {
        backend = (await axios.get(`/api/sales/invoices/${docId}/`)).data;
      } catch (e) {
        console.warn('Could not load the document to edit:', e);
        // A database record that failed to load must not quietly turn into a local-only edit —
        // the save would never reach the database.
        return null;
      }
    }
    const local = findLocalCopy(backend?.id || docId, backend?.invoice_number);
    if (!backend && !local) return null;
    return { backend, local };
  };

  // One saved InvoiceItem → a billing-grid row. `li` is the matching line from the local copy.
  const buildEditLine = (it, li, idx) => {
    const qty = parseInt(it.quantity) || 1;
    const price = parseFloat(it.unit_price) || 0;
    const taxPercent = parseFloat(it.tax_rate) || 0;
    const gross = qty * price;
    const storedTax = parseFloat(it.tax_amount) || 0;
    const storedTotal = parseFloat(it.subtotal) || 0;
    // Lines saved since 2026-12-16 record their own discount (discount_amount). Older ones don't:
    // this wizard saved subtotal = gross − disc + tax, POS Billing the pre-tax gross (its discount
    // is bill-level) — so there "subtotal == gross" means no line discount.
    const savedDisc = it.discount_amount === null || it.discount_amount === undefined ? null : parseFloat(it.discount_amount);
    // discount_amount holds the whole line discount; bulk_discount_share (NULL on older lines) is
    // the part "Apply Discount to All Products" put there, so it comes back as the row's bulkDisc.
    const savedBulk = Math.max(0, parseFloat(it.bulk_discount_share) || 0);
    let discSrc = {
      discMode: 'AMT',
      discValue: savedDisc !== null && Number.isFinite(savedDisc) ? Math.max(0, round2(savedDisc - savedBulk))
        : (Math.abs(storedTotal - gross) < 0.01 ? 0 : Math.max(0, round2(gross + storedTax - storedTotal))),
      bulkDisc: savedDisc !== null && Number.isFinite(savedDisc) ? Math.min(savedBulk, savedDisc) : 0,
    };
    // The local copy knows the exact % / ₹ the user typed — use it while the line is unchanged.
    if (li && li.discMode && (parseInt(li.qty) || 0) === qty && (parseFloat(li.price) || 0) === price) {
      discSrc = { discMode: li.discMode, discValue: li.discValue, disc: li.disc, discPercent: li.discPercent, bulkDisc: discSrc.bulkDisc };
    }
    const taxInclusive = Boolean(it.tax_inclusive);
    const { discMode, discValue, disc: rawDisc, discPercent } = resolveDiscount(discSrc, gross);
    const bulkDisc = discSrc.bulkDisc || 0;
    const { discount: disc, tax, total: lineTotal } = priceLine({ taxInclusive }, qty, price, rawDisc, taxPercent);

    const product = it.product ? products.find(p => String(p.id) === String(it.product)) : null;
    const isService = String(it.item_type || '').toUpperCase() === 'SERVICE';
    const description = it.description || product?.name || li?.item || 'Item';
    // A lens line comes back with its saved unit, eye and prescription (never re-linked to the
    // prescription grid, so reopening a bill can't change what was ordered).
    const lens = lensFromSavedItem(it);
    if (lens && !lens.pricing) {
      lens.pricing = lensPricing(product, product ? (product.price || product.sellingPrice || 0) : price, singlePiecePercent());
    }
    return {
      lens,
      id: `ITEM-${Date.now()}-${idx}`,
      productId: it.product || null,
      serviceId: it.service || null,
      itemType: isService ? 'SERVICE' : (it.item_type || 'PRODUCT'),
      serviceDetails: it.service_details || null,
      barcode: li?.barcode || product?.barcode || '',
      item: description,
      modelNo: li?.modelNo || product?.sku || '—',
      color: li?.color || product?.colour || '—',
      size: li?.size || product?.size || '—',
      brand: li?.brand || product?.brand || (isService ? 'SERVICE' : '—'),
      supplier: li?.supplier || product?.supplier || '',
      rack: li?.rack || product?.rack || '',
      stock: product?.stock ?? li?.stock ?? null,
      category: li?.category || (isService
        ? 'SERVICE'
        : product ? String(product.type || product.category || 'FRAME').toUpperCase()
          : (/lens/i.test(description) ? 'LENS' : 'FRAME')),
      group: li?.group || (isService ? 'SERVICE' : 'GENERIC'),
      power: li?.power || it.power || (isService ? (it.service_details?.problem_description || '') : ''),
      serviceDescription: isService ? (li?.serviceDescription || '') : undefined,
      qty, price, disc, gross, discMode, discValue, discPercent, bulkDisc, tax, taxPercent, taxInclusive,
      total: lineTotal,
      pricingOfferId: it.pricing_offer || null,
      regularPrice: it.pricing_offer && product ? parseFloat(product.price || product.sellingPrice || 0) || undefined : undefined,
    };
  };

  const applyDocumentToForm = ({ backend, local }) => {
    const dt = toWizardDocType(backend?.document_type || local?.documentType || local?.docType);
    const number = backend?.invoice_number || local?.invoiceNumber || local?.id || '';
    const docDate = backend?.invoice_date || local?.date || todayISO();

    resetSaleForm();
    setEditingDoc({ id: backend?.id || local.id, invoiceNumber: number, docType: dt, isBackend: Boolean(backend) });
    setDocType(dt);
    setBillNo(number);
    setInvoiceDate(docDate);
    setDeliveryDate(local?.deliveryDate || docDate);
    // The header select is only Cash / Credit; the bill's real method ("Cash + UPI") comes back
    // through the pay-mode boxes below.
    const savedMethod = backend?.payment_method || local?.paymentMode || local?.paymentMethod || '';
    setPaymentMode(/credit/i.test(savedMethod) ? 'Credit' : 'Cash');
    const savedSalesman = backend?.salesman || local?.salesman;
    if (savedSalesman) setSalesman(savedSalesman);
    // Straight into state, not handleTestNoChange: reopening a bill must not re-load the patient.
    setTestNo(backend?.test_no || local?.testNo || '');
    setIcdCode(local?.icdCode || '');
    // This device's copy of the grid, else the Rx saved with the bill on the server.
    const savedRx = local?.rxData || gridFromPrescription(backend?.prescription);
    setRxData({ ...EMPTY_RX, ...(savedRx || {}), notes: local?.rxData?.notes || local?.diagnosis || '' });
    setRxExtras({ ...EMPTY_RX_EXTRAS, ...(local?.rxExtras || extrasFromPrescription(backend?.prescription)) });

    // Keep the document's own patient link, so saving never re-resolves or creates a customer.
    const custId = backend ? (backend.customer || '') : (local?.customerId || '');
    const opt = custId ? customerOptions.find(c => String(c.id) === String(custId)) : null;
    const custName = realCustomerName(backend?.customer_name || local?.customerName || local?.customer || opt?.name);
    const custPhone = backend?.customer_phone || local?.customerPhone || opt?.phone || '';
    setEditCustomerOption(custId && !opt ? { id: custId, name: custName || 'Patient', phone: custPhone } : null);
    setSelectedCustomerId(custId);
    setCustomerInput({
      id: custId,
      name: custName,
      phone: custPhone,
      age: local?.customerAge || opt?.age || '',
      gender: String(local?.customerGender || opt?.gender || 'MALE').toUpperCase(),
      address: local?.customerAddress || opt?.address || '',
      gstin: opt?.gstin || '',
    });

    // Items — from the database when it has them; a local-only document uses its own snapshot.
    const localItems = Array.isArray(local?.items) ? [...local.items] : [];
    const takeLocalLine = (description) => {
      const i = localItems.findIndex(li => String(li.item || li.name || '') === String(description || ''));
      return i >= 0 ? localItems.splice(i, 1)[0] : null;
    };
    const lines = backend
      ? (backend.items || []).map((it, idx) => buildEditLine(it, takeLocalLine(it.description), idx))
      : localItems.map((li, idx) => ({ ...li, id: `ITEM-${Date.now()}-${idx}` }));
    setItemsList(lines);
    // A saved bulk discount comes back on the lines (bulkDisc); the panel starts empty and
    // "Clear" still removes it. Re-applying replaces it.
    setBulkAmount('');
    setBulkApplied(null);

    // The coupon / overall bill discount: saved on the bill since 2026-12-16 (bill_discount); on an
    // older bill it's whatever separates the lines' total from the saved net amount.
    const savedBillDisc = backend && backend.bill_discount !== null && backend.bill_discount !== undefined
      ? parseFloat(backend.bill_discount) : null;
    const net = backend ? (parseFloat(backend.net_amount) || 0) : (parseFloat(local?.netTotal ?? local?.total) || 0);
    const linesNet = lines.reduce((s, l) => s + (parseFloat(l.gross) || 0) - (parseFloat(l.disc) || 0) + (parseFloat(l.tax) || 0), 0);
    // (The coupon box starts empty on edit, so the whole saved bill discount comes back here and
    // is re-sent once, never added on top.)
    const restoredBillDisc = savedBillDisc !== null && Number.isFinite(savedBillDisc)
      ? savedBillDisc : Math.max(0, round2(linesNet - net));
    setOverallDisc(restoredBillDisc > 0 ? restoredBillDisc.toFixed(2) : '');

    // Payment — the per-mode split saved against the bill (its billing receipts) when the
    // database has one, else this device's copy. Whatever was paid beyond that split (an old bill's
    // separately typed "Advance") goes under the bill's own payment method, so the boxes and what
    // was received later always add up to what the bill says was paid.
    const later = round2(Math.min(parseFloat(backend?.collected_later) || 0, parseFloat(backend?.paid_amount) || 0));
    setReceivedLater(later);
    const paid = round2(backend
      ? (parseFloat(backend.paid_amount) || 0) - later
      : (parseFloat(local?.totalPaidAmount ?? local?.paidAmount) || 0));
    const dbSplit = backend?.payment_splits;
    const dbSplitTotal = dbSplit ? PAY_MODES.reduce((s, m) => s + payAmount(dbSplit[m.apiKey]), 0) : 0;
    const split = {};
    PAY_MODES.forEach(m => {
      split[m.key] = dbSplitTotal > 0 ? payAmount(dbSplit[m.apiKey]) : payAmount(local?.multiPay?.[m.key]);
    });
    let splitTotal = round2(PAY_MODES.reduce((s, m) => s + split[m.key], 0));
    if (splitTotal > paid + 0.009) {
      // The saved split no longer matches the bill — trust the bill's own paid figure.
      PAY_MODES.forEach(m => { split[m.key] = 0; });
      splitTotal = 0;
    }
    const unsplit = round2(paid - splitTotal);
    if (unsplit > 0.009) {
      const k = payModeKeyFor(savedMethod);
      split[k] = round2(split[k] + unsplit);
    }
    setMultiPay(Object.fromEntries(PAY_MODES.map(m => [m.key, split[m.key] > 0 ? split[m.key].toFixed(2) : ''])));
    setPayBanks(Object.fromEntries(Object.keys(EMPTY_PAY_BANKS).map(k => [k, backend?.payment_banks?.[k] || ''])));
    setPayRefs(Object.fromEntries(Object.keys(EMPTY_PAY_REFS).map(k => [k, backend?.payment_references?.[k] || ''])));
    setCashStatus(CASH_PAID);
  };

  useEffect(() => {
    if (!editDocumentId) {
      // Edit request dropped from outside (e.g. the sidebar's New Sale link while editing) —
      // don't leave the old document's bill on screen as if it were a new sale.
      if (editingDoc) resetSaleForm();
      return;
    }
    let cancelled = false;
    setLoadingEdit(true);
    loadDocumentForEdit(editDocumentId).then((doc) => {
      if (cancelled) return;
      setLoadingEdit(false);
      if (!doc) {
        notify('Could not load that document for editing — it may have been deleted, or the server is unreachable.');
        onExitEdit?.();
        return;
      }
      applyDocumentToForm(doc);
      // "Bill this order": the saved Order opens as the tax invoice it becomes; saving converts it
      // in place (the server then takes its lenses out of stock).
      const savedType = toWizardDocType(doc.backend?.document_type || doc.local?.documentType || doc.local?.docType);
      if (editConvertTo && savedType !== editConvertTo) {
        setDocType(editConvertTo);
        setBillNo(generateDocNumber(editConvertTo));
        if (editConvertTo === 'Invoice' && savedType === 'Order' && doc.backend) {
          // Order → Invoice: nothing on the bill changes; only the balance is collected.
          setSettleOrder({
            orderNumber: doc.backend.invoice_number || '',
            advance: round2(parseFloat(doc.backend.paid_amount) || 0),
          });
          setSettleOpen(true);
        } else {
          notify(`${doc.backend?.invoice_number || 'The order'} opened as a ${docTypeLabel(editConvertTo)} — check the payment and press Complete to bill it.`);
        }
      }
    });
    return () => { cancelled = true; setLoadingEdit(false); };
  }, [editDocumentId, editConvertTo]);


  // 3️⃣ PART 3 HANDLER: Coupon Code Auto-Calculation
  const handleCouponChange = (code) => {
    setCouponCode(code);
    const upper = code.trim().toUpperCase();
    if (upper === 'OPTICAL10') setCouponDisc(100);
    else if (upper === 'VIP200') setCouponDisc(200);
    else if (upper === 'DISCOUNT50') setCouponDisc(50);
    else setCouponDisc(0);
  };

  // Live, uncommitted line for a product formally chosen in the Optical DB selector — shown as
  // a highlighted preview row in the billing grid so staff see the full detail line before Add.
  // Stock as the products list has it now (it's reloaded after every sale / stock change), so a
  // line picked before the reload doesn't keep showing the figure from when it was picked.
  const liveStock = (productId, fallback) => {
    if (!productId) return fallback;
    const p = products.find(x => String(x.id) === String(productId));
    return p ? (p.stock ?? p.qty ?? fallback) : fallback;
  };
  const previewSource = entryInput.item ? entryInput : null;
  const previewLine = previewSource ? computeEntryLine(previewSource) : null;

  // Per-line stock status for a spectacle order: frame "In Stock (Ready)" / lens "Lens - To Order".
  // Available = on hand − units held for other customers' open orders. Not shown on a saved tax
  // invoice being edited (its stock already went out) or on a quotation.
  const showLineStatus = docType !== 'Quotation' && editingDoc?.docType !== 'Invoice';
  const availableFor = (row) => {
    const onHand = liveStock(row.productId, row.stock);
    if (onHand == null || onHand === '') return null;
    return (Number(onHand) || 0) - heldForOthers(reservedLenses, row.productId, { orderId: editingDoc?.id, customerId: selectedCustomerId });
  };
  const lineStatusFor = (row) => lineFulfilment(row, availableFor(row));
  // A lens this customer can't be handed now (held for another order, or not on the shelf) makes a
  // new tax invoice a Customer Order of their own — however the line got here (search, scan,
  // + Add Item, a raised quantity). Once per line, so staff can still choose Invoice again; the
  // server has the last word on a reserved lens.
  const orderedLensRows = useRef(new Set());
  useEffect(() => {
    if (editingDoc || lastCompletedOrder) return;
    if (!itemsList.length) { orderedLensRows.current.clear(); return; }
    if (docType !== 'Invoice') return;
    for (const row of itemsList) {
      if (!row.productId || orderedLensRows.current.has(row.id)) continue;
      const holds = reservedLenses.filter(r => r.kind === 'LENS' && String(r.product) === String(row.productId));
      // A product held as a lens is one, whatever its category says.
      if (!isLensLine(row) && !holds.length) continue;
      const mine = holds.length && selectedCustomerId
        && holds.every(r => String(r.customer || '') === String(selectedCustomerId));
      const why = lensNeedsOrder({
        qty: row.qty, onHand: liveStock(row.productId, row.stock),
        held: heldForOthers(reservedLenses, row.productId, { customerId: selectedCustomerId }),
        ownOrder: mine ? holds[0].sales_order_number : '',
      });
      if (!why) continue;
      orderedLensRows.current.add(row.id);
      handleDocTypeChange('Order');
      notify(`${why} This sale is now a Customer Order.`, 'warning');
      return;
    }
  }, [itemsList, reservedLenses, docType, editingDoc, lastCompletedOrder, selectedCustomerId]); // eslint-disable-line react-hooks/exhaustive-deps
  const orderMix = spectacleOrderSummary(showLineStatus ? itemsList.map(lineStatusFor) : []);

  // While the user is still typing in the Optical DB selector (nothing selected/added yet),
  // surface the matching products straight in the billing grid as ready-to-add rows — the same
  // list the dropdown shows — so the details are visible right where the line will land and a
  // single click on the row's ＋ drops it into the bill.
  const searchQuery = productSearchText.trim().toLowerCase();
  const searchedOffer = liveOffers.enabled ? offerForBarcode(liveOffers.index, searchQuery) : null;
  const searchMatches = (() => {
    if (entryInput.item || searchQuery.length < 2) return [];
    return products.filter(p => productHaystack(p).includes(searchQuery)
      || (searchedOffer && String(p.id) === String(searchedOffer.product))).slice(0, 8);
  })();
  // Same live search, extended to the Service Master so one box finds Products, Lenses & Services.
  const serviceMatches = (() => {
    if (entryInput.item || searchQuery.length < 2) return [];
    return (serviceCatalog || [])
      .filter(s => s.isActive !== false &&
        `${s.name || ''} ${s.code || ''} ${s.description || ''}`.toLowerCase().includes(searchQuery))
      .slice(0, 6);
  })();
  // Products then services, in the order the grid shows them — the list ↑/↓ walk and Enter adds
  // from while the cursor is in the Optical DB selector. -1 = nothing highlighted.
  const matchEntries = [
    ...searchMatches.map(p => buildEntryFromProduct(p)),
    ...serviceMatches.map(s => buildEntryFromService(s)),
  ];
  // Stock is a browsing aid: the grid's Stock column exists only while search matches are listed
  // and is filled only on those match rows — once an item is picked it's gone from the line.
  const showStockCol = matchEntries.length > 0;
  const gridCols = (showStockCol ? 16 : 15) - (isTaxEnabled ? 0 : 1);
  const activeMatch = matchIndex >= 0 && matchIndex < matchEntries.length ? matchIndex : -1;
  const hasNoStock = (src) => {
    if (!src || src.itemType === 'SERVICE' || src.category === 'SERVICE') return false;
    const stock = liveStock(src.productId, src.stock);
    if (stock == null || stock === '') return false;
    const n = parseFloat(stock);
    return Number.isFinite(n) && n <= 0;
  };
  // A spectacle lens is made / bought to order: zero stock never blocks picking one. Only lenses —
  // frames, accessories, contact lenses and solutions keep the out-of-stock block.
  const isLensMatch = (src) => !!src && src.itemType !== 'SERVICE' && src.category !== 'SERVICE'
    && (isLensProduct(lensProductFor(src)) || isLensSource(src));
  const isOutOfStockMatch = (src) => hasNoStock(src) && !isLensMatch(src);
  const isLensToOrderMatch = (src) => isLensMatch(src)
    && lensAvailability(liveStock(src.productId, src.stock)) === 'TO_ORDER';
  // Picking a match (click or Enter) drops the line into the bill and puts the cursor straight in
  // that line's Qty cell, so the count can be typed without reaching for the mouse.
  const addMatch = (src) => {
    // A product with no stock can't be picked from the search list (Enter or click): warn and
    // leave the cursor in the search box with the typed text intact. Zero-stock back-orders go
    // through the "+ Add Item" / "+ NEW Lens" custom-item workflow instead. Services (no stock
    // figure) and products whose stock is unknown are not blocked.
    if (isOutOfStockMatch(src)) {
      notify('This product is currently out of stock (0 Qty).', 'warning');
      focusNsFieldSoon('search');
      return;
    }
    const rowId = handleAddItem(src);
    setMatchIndex(-1);
    // Found by typing its offer barcode: sell it on that offer, like a scan of the tag.
    // (Its update is queued after the add's, so it finds the new row.)
    if (rowId && searchedOffer && String(src.productId) === String(searchedOffer.product)) {
      applyOfferToRow(rowId, searchedOffer, itemsList, { qty: src.qty });
    }
    if (rowId) focusGridQtySoon(rowId);
  };
  const focusGridQtySoon = (rowId) => setTimeout(() => {
    const el = posRootRef.current?.querySelector(`[data-item-row="${rowId}"] [data-grid-field="qty"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'nearest' });
    el.focus();
  }, 30);
  const handleSearchKeyDown = (e) => {
    const count = matchEntries.length;
    if (e.key === 'ArrowDown' && count) {
      e.preventDefault();
      setMatchIndex(activeMatch < 0 || activeMatch >= count - 1 ? 0 : activeMatch + 1);
    } else if (e.key === 'ArrowUp' && count) {
      e.preventDefault();
      setMatchIndex(activeMatch <= 0 ? count - 1 : activeMatch - 1);
    } else if (e.key === 'Enter' && activeMatch >= 0) {
      e.preventDefault();
      addMatch(matchEntries[activeMatch]);
    } else if (e.key === 'Enter' && count) {
      // Matches listed but none picked yet — highlight the first; the next Enter adds it.
      e.preventDefault();
      setMatchIndex(0);
    } else if (e.key === 'Escape' && activeMatch >= 0) {
      setMatchIndex(-1);
    }
  };
  // Keep the highlighted row on screen while ↑/↓ walk a list taller than the viewport.
  useEffect(() => {
    if (activeMatch < 0) return;
    document.querySelector(`[data-match-idx="${activeMatch}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [activeMatch]);

  // ---- KEYBOARD (single-screen POS) --------------------------------------------------------
  // The whole screen is one keyboardNav chain (Enter / ↑ / ↓ = next / previous field). On top of
  // that, NEW_SALE_SHORTCUTS jumps between sections (Ctrl+/ lists them). Fields are found by
  // `data-ns-field` so the shortcuts don't need a ref per input.
  const posRootRef = useRef(null);
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const focusNsField = (key) => {
    const el = posRootRef.current?.querySelector(`[data-ns-field="${key}"]`);
    if (!el || el.disabled) return false;
    el.scrollIntoView({ block: 'nearest' });
    return focusField(el);
  };
  // Focus after React has rendered whatever the key just revealed (a tab, the Rx grid…).
  const focusNsFieldSoon = (key) => setTimeout(() => focusNsField(key), 30);
  const switchItemMode = (mode) => {
    handleItemModeChange(mode);
    if (mode !== 'service') focusNsFieldSoon('search');
  };
  const nsShortcutsActive = viewMode === 'single-page' && !formLocked;
  // The lens line whose cell has the cursor, else the last lens line on the bill.
  const targetLensRow = () => {
    const rowId = document.activeElement?.closest?.('[data-item-row]')?.getAttribute('data-item-row');
    const focused = rowId ? itemsList.find(r => r.id === rowId && r.lens) : null;
    return focused || [...itemsList].reverse().find(r => r.lens) || null;
  };
  const nsShortcuts = {
    customerName: () => focusNsField('customerName'),
    patient: () => {
      const el = posRootRef.current?.querySelector('[data-ns-field="patient"]');
      if (!el) return false;
      // A search box now — focus it ready to type (the list opens once something is typed).
      el.focus();
      if (el.select) el.select();
      return true;
    },
    testNo: () => focusNsField('testNo'),
    testLookup: () => { if (formLocked) return false; setTestLookupOpen(true); return true; },
    docOrder: () => handleDocTypeChange('Order'),
    docInvoice: () => handleDocTypeChange('Invoice'),
    docQuotation: () => handleDocTypeChange('Quotation'),
    rxGrid: () => { setShowRx(true); setActiveRxTab('prescription'); focusNsFieldSoon('rx'); },
    rxTab: () => setActiveRxTab('prescription'),
    historyTab: () => setActiveRxTab('history'),
    rxToggle: () => setShowRx(v => !v),
    tabProduct: () => switchItemMode('product'),
    tabLens: () => switchItemMode('lens'),
    tabService: () => switchItemMode('service'),
    search: () => {
      if (itemMode === 'service') { switchItemMode('product'); return; }
      focusNsField('search');
    },
    power: () => setPowerChecked(v => !v),
    newLens: () => openNewLens(),
    removeRow: () => {
      const rowEl = document.activeElement?.closest?.('[data-item-row]');
      if (!rowEl || !posRootRef.current?.contains(rowEl)) return false;
      handleRemoveItem(rowEl.getAttribute('data-item-row'));
      focusNsFieldSoon('search');
      return true;
    },
    lensUnit: () => {
      const row = targetLensRow();
      if (!row) { notify('No lens line on the bill yet.'); return true; }
      setLensUnit(row.id, row.lens.sellingUnit === PAIR ? PIECE : PAIR);
      return true;
    },
    lensFocus: () => {
      const row = targetLensRow();
      const el = row && posRootRef.current?.querySelector(`[data-lens-card="${row.id}"]`);
      if (!el) { notify('No lens line on the bill yet.'); return true; }
      el.scrollIntoView({ block: 'nearest' });
      el.focus();
      return true;
    },
    lensEye: () => {
      const row = targetLensRow();
      if (!row || row.lens.sellingUnit !== PIECE) { notify('Alt+E switches the eye of a Single Lens line.'); return true; }
      setLensEye(row.id, row.lens.eye === RE ? LE : RE);
      return true;
    },
    coupon: () => focusNsField('coupon'),
    advance: () => focusNsField('advance'),
    payment: () => focusNsField('pay-cash'),
    preview: () => handleShowBill(),
    // A typed-but-uncommitted Advance Paid is already in paySettlement, so no blur is needed.
    complete: () => { if (!isSaving) handleCompleteBilling(); },
    help: () => setShortcutHelpOpen(true),
  };
  useNewSaleShortcuts(posRootRef, Object.fromEntries(Object.entries(nsShortcuts).map(([id, run]) => [
    id,
    (e) => (nsShortcutsActive || id === 'help' ? run(e) : false),
  ])));

  // Prescription grid: arrows move like a spreadsheet. Each input carries data-rx-cell="row:col" —
  // rows 0 = DV, 1 = NV, 2 = IPD/ADD; cols 0-3 = RE SPH/CYL/AXIS/VA, 4-7 = LE. IPD/ADD sit under
  // SPH (0 / 4) and AXIS (2 / 6). Enter keeps the screen-wide order (next field).
  const handleRxGridKeyDown = (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const el = e.target;
    const pos = el.getAttribute?.('data-rx-cell');
    if (!pos) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      focusRelative(el, e.shiftKey ? -1 : 1);
      return;
    }
    const [row, col] = pos.split(':').map(Number);
    const cells = Array.from(e.currentTarget.querySelectorAll('[data-rx-cell]')).map(c => {
      const [r, k] = c.getAttribute('data-rx-cell').split(':').map(Number);
      return { el: c, r, k };
    });
    const inRow = (r) => cells.filter(c => c.r === r).sort((a, b) => a.k - b.k);
    let target;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const down = e.key === 'ArrowDown';
      const rowCells = inRow(row + (down ? 1 : -1));
      if (!rowCells.length) {
        // Off the top / bottom edge: carry on to the field before / after the grid.
        e.preventDefault();
        focusRelative(down ? cells[cells.length - 1].el : cells[0].el, down ? 1 : -1);
        return;
      }
      target = [...rowCells].reverse().find(c => c.k <= col) || rowCells[0];
    } else if (e.key === 'ArrowRight' && el.selectionEnd === el.value.length) {
      target = inRow(row).find(c => c.k > col) || inRow(row + 1)[0];
    } else if (e.key === 'ArrowLeft' && el.selectionStart === 0) {
      target = [...inRow(row)].reverse().find(c => c.k < col) || inRow(row - 1).slice(-1)[0];
    }
    if (!target) return;
    e.preventDefault();
    focusField(target.el);
  };

  // 3️⃣ PART 3 FINANCIAL CALCULATIONS
  // The coupon / overall discount is spread over the lines (billMath.computeBill) so tax is
  // charged on the discounted amount, and Discount = line discounts + that bill discount — the same
  // figures the server stores and books (Discount Allowed in the journal).
  const totalQty = itemsList.reduce((sum, item) => sum + (parseInt(item.qty) || 0), 0);
  const billLines = itemsList.map(item => ({
    qty: parseInt(item.qty) || 0,
    price: parseFloat(item.price) || 0,
    discount: parseFloat(item.disc) || 0,
    rate: parseFloat(item.taxPercent) || 0,
    inclusive: Boolean(item.taxInclusive),
  }));
  // Coupon + any bill discount restored on edit; computeBill caps it at what the lines leave after
  // their own (product / bulk) discounts, so nothing is discounted twice.
  const couponAmount = Math.max(0, parseFloat(couponDisc) || 0);
  const invoiceDiscAmount = Math.max(0, parseFloat(overallDisc) || 0);
  const billCalc = computeBill(billLines, couponAmount + invoiceDiscAmount);
  const grossTotal = billCalc.totals.gross;
  const itemDiscounts = billCalc.totals.lineDiscount;
  const billDiscount = billCalc.totals.billDiscount;
  const totalTax = billCalc.totals.tax;
  const netTotal = billCalc.totals.net;

  const totalDiscount = billCalc.totals.discount;
  // Each line's discount split into what was typed on it and what "Apply Discount to All
  // Products" put there — two parts of the one line discount above, so the summary rows add up to
  // Gross Discount without counting the bulk part twice. bulk_discount on the save payload too.
  const lineDiscParts = itemsList.map((item, idx) => {
    const gross = billCalc.lines[idx]?.gross || 0;
    const own = resolveOwnDiscount(item, gross).disc;
    return splitLineDiscount({ gross, own, bulk: item.bulkDisc });
  });
  const bulkDiscountTotal = round2(lineDiscParts.reduce((s, p) => s + p.bulk, 0));
  const productDiscountTotal = round2(itemDiscounts - bulkDiscountTotal);
  const bulkEligibleCount = itemsList.filter(isBulkEligibleRow).length;
  // Product lines added (or emptied) since the last Apply — they don't have the bulk discount yet.
  const bulkMissingCount = bulkApplied
    ? itemsList.filter(r => isBulkEligibleRow(r) && !((parseFloat(r.bulkDisc) || 0) > 0)).length : 0;

  // Lines priced under their cost / minimum margin / offer price. The server makes the same check
  // and refuses the save without a manager's approval; this only flags them as they are typed.
  const productIdsKey = [...new Set(itemsList.map(r => r.productId).filter(Boolean))].sort().join(',');
  useEffect(() => {
    const missing = (productIdsKey ? productIdsKey.split(',') : []).filter(id => !floorsFetched.current.has(id));
    if (!missing.length && priceFloors.settings) return;
    axios.post(PRICING_FLOORS_API, { products: missing })
      .then(res => {
        missing.forEach(id => floorsFetched.current.add(id));
        setPriceFloors(prev => ({ settings: res.data.settings, canOverride: !!res.data.can_override,
          floors: { ...prev.floors, ...res.data.floors } }));
      })
      .catch(() => { /* the server still checks on save */ });
  }, [productIdsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const priceViolations = useMemo(
    () => findPriceViolations(itemsList, priceFloors.floors, couponAmount + invoiceDiscAmount),
    [itemsList, priceFloors.floors, couponAmount, invoiceDiscAmount]
  );
  const violationRows = itemsList.filter(r => priceViolations[r.id]);
  const requestPriceApproval = (lines) => new Promise(resolve => setPriceApproval({ lines, resolve }));

  // Split advance: Advance Paid (= Total Paid) is always Cash + Card + UPI + Bank. It can be typed
  // as a total (applyAdvanceTotal spreads it over the boxes) or built up in the pay-mode table,
  // but it is never a second figure added on top of them. Balance Due = Net Payable − Advance
  // Paid. The footer, the bill preview and the saved bill all read these same figures.
  // While the Advance Paid box is being typed in, everything previews the split it will produce.
  const draftPay = advanceDraft === null ? multiPay : applyAdvanceTotal(multiPay, advanceDraft);
  const effectivePay = cashUnpaid ? { ...draftPay, cash: '' } : draftPay;
  const paySettlement = settlePaySplit(effectivePay, Math.max(0, round2(netTotal - receivedLater)));
  const commitAdvanceDraft = () => {
    if (advanceDraft === null) return;
    const draft = advanceDraft;
    setMultiPay(prev => applyAdvanceTotal(prev, draft));
    setAdvanceDraft(null);
  };
  const totalPaidAmount = paySettlement.tendered;
  const changeDue = paySettlement.change;
  // Paid as recorded against the bill: the tendered sum less any change handed back.
  const recordedPaidAmount = round2(paySettlement.paid + receivedLater);
  const balanceDue = round2(Math.max(0, netTotal - totalPaidAmount - receivedLater));
  const paymentMethodLabel = paySplitLabel(paySettlement.recorded) || paymentMode;
  // PAID once nothing is owed, PARTIAL while some money is in, UNPAID when nothing is.
  const paymentStatusLabel = balanceDue <= 0.009
    ? 'PAID'
    : (recordedPaidAmount > 0 ? 'PARTIALLY PAID' : 'UNPAID');

  const completeLabel = editingDoc
    ? (docType === 'Order' ? 'Update Spectacle Order' : docType === 'Quotation' ? 'Update Quotation' : 'Update Tax Invoice')
    : (docType === 'Order' ? 'Complete Spectacle Order' : docType === 'Quotation' ? 'Generate Quotation' : 'Complete Tax Invoice');

  // 3️⃣ PART 3 HANDLER: Complete & Print Invoice (F10)
  // Handle Document Type Switch (Order vs Invoice vs Quotation)
  const handleDocTypeChange = (type) => {
    setDocType(type);
    // While editing, switching back to the document's own type restores its original number; a
    // different type gets a fresh number with the matching prefix (ORD- / INV- / QTN-).
    setBillNo(editingDoc && type === editingDoc.docType ? editingDoc.invoiceNumber : generateDocNumber(type));
  };

  // Entry point for every "Complete …" button. Refuses to run twice for one bill (a double-click,
  // or a click while the saved sale is locked) and keeps the form frozen while the save runs.
  // `settle` (from the Order settlement pop-up): { receipts, collected, change } — the balance
  // collected at delivery. The bill itself is read-only then, so nothing here may open an editor.
  const handleCompleteBilling = async (settle = null) => {
    if (savingRef.current || lastCompletedOrder) return;
    // A button's click event is not a settlement; only the pop-up may complete a locked order.
    if (!settle?.receipts) settle = null;
    if (settleOrder && !settle) return;
    if (itemsList.length === 0) {
      notify('Please add at least one item to the billing grid before completing.');
      return;
    }
    // Every Order / Invoice / Quotation must say who it's for (the backend refuses it otherwise).
    if (!realCustomerName(customerInput.name)) {
      if (settle) {
        notify('This order has no customer name. Cancel, open it with ✏️ Edit to add one, then convert it.', 'error');
        return;
      }
      setCustomerNameError(true);
      notify("Customer name is required — select the patient or type the customer's name before saving.");
      customerNameRef.current?.focus();
      return;
    }
    // Lens lines: an Order / Invoice can't go out with a missing, one-eyed (on a pair) or invalid
    // prescription — open the first such line to fix it. A Quotation may be an estimate made before
    // the prescription is known: invalid values still block it, an incomplete one asks first.
    const badLens = itemsList.map(r => ({ r, errors: lensErrorsFor(r) })).find(x => x.errors.length);
    if (badLens) {
      if (settle) {
        notify(`${badLens.r.item}: ${badLens.errors[0]} Open the order with ✏️ Edit to fix it before billing.`, 'error');
        return;
      }
      notify(`${badLens.r.item}: ${badLens.errors[0]}`);
      setEditDialogId(badLens.r.id);
      return;
    }
    if (docType === 'Quotation') {
      const incomplete = itemsList.filter(r => r.lens && validateLensLine(r.lens).errors.length);
      if (incomplete.length && !window.confirm(
        `${incomplete.map(r => r.item).join(', ')}: the lens prescription is not complete.\n\n`
        + 'OK: save the quotation as an estimate anyway (it must be completed before it becomes an order or invoice).\n'
        + 'Cancel: go back and complete the prescription.'
      )) return;
    }
    // A single lens of a lens counted in pairs takes a whole pair out of stock — say so first.
    if (docType === 'Invoice') {
      // Counted per product across the bill, as the server does (RE + LE single lenses = 1 pair).
      const lensesByProduct = {};
      itemsList.forEach(r => {
        if (!r.lens || !r.productId || r.lens.pricing?.stockUnit === PIECE) return;
        lensesByProduct[r.productId] = (lensesByProduct[r.productId] || 0) + physicalQty(r.lens.sellingUnit, r.qty);
      });
      const broken = itemsList.filter(r => r.lens && lensesByProduct[r.productId] % 2 === 1);
      if (broken.length && !window.confirm(
        `${broken.map(r => `${r.item} (${qtyLabel(r.lens.sellingUnit, r.qty)})`).join(', ')}\n\n`
        + 'This lens stock is counted in pairs, so selling a single lens takes 1 whole pair out of stock.\n'
        + "OK: continue.   Cancel: go back (set the product's stock unit to Pieces to count single lenses)."
      )) return;
    }
    // Card / UPI / Bank Transfer money must say which bank account it was deposited into.
    const unbanked = PAY_MODES.find(m => needsBank(m.label) && paySettlement.recorded[m.key] > 0 && !payBanks[m.apiKey]);
    if (unbanked) {
      notify(`Select the bank account for the ${unbanked.caption} payment before completing the sale.`, 'error');
      document.querySelector(`[data-ns-field="pay-${unbanked.key}"]`)?.focus();
      return;
    }
    // More tendered than the bill: go ahead only once the cashier confirms the excess is being
    // handed back as change / refund. The bill then records just what the shop keeps.
    if (changeDue > 0.009) {
      const kept = PAY_MODES
        .filter(m => paySettlement.recorded[m.key] > 0)
        .map(m => `${m.label} ${formatCurrency(paySettlement.recorded[m.key])}`)
        .join(' + ') || 'no payment';
      const ok = window.confirm(
        `Total Paid ${formatCurrency(round2(totalPaidAmount + receivedLater))} is more than the Net Payable ${formatCurrency(round2(netTotal))}.\n\n` +
        `OK: return ${formatCurrency(changeDue)} to the customer as change / refund, and record ${kept} against this bill.\n` +
        'Cancel: go back and correct the amounts.'
      );
      if (!ok) return;
    }
    // Settings → "Require Confirmation Before Posting": an invoice moves stock and the books.
    if (docType === 'Invoice' && !confirmPosting(`${editingDoc ? 'the changes to ' : ''}this sales invoice`)) return;
    savingRef.current = true;
    setIsSaving(true);
    try {
      // Below-cost lines can't go to payment without a manager's approval.
      let priceExtra = {};
      if (violationRows.length) {
        const approved = await requestPriceApproval(violationRows.map(r => ({ name: r.item, text: violationText(priceViolations[r.id]) })));
        if (!approved) {
          notify(`The ${docType.toLowerCase()} was NOT saved — a price is below the cost price. Change it or get a manager's approval.`);
          return;
        }
        const { approvedBy, ...fields } = approved; // eslint-disable-line no-unused-vars
        priceExtra = fields;
      }
      await saveCompletedSale(priceExtra, settle);
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  };

  const saveCompletedSale = async (priceExtra = {}, settle = null) => {

    // Resolve-or-create the real backend Customer this sale belongs to — same pattern as
    // handleSaveCustomer/Appointments.jsx, so a walk-in typed directly here still lands in the
    // shared Customer table instead of only existing as a name string on this one invoice.
    const customerName = realCustomerName(customerInput.name);
    // Only a real database id can be linked. A patient this browser only knows by a legacy local id
    // (e.g. "P-1003") used to fail the whole save with "Invalid pk"; it's now looked up / registered
    // by phone and name like a typed walk-in.
    let customerId = isBackendUuid(selectedCustomerId) ? selectedCustomerId : '';
    if (!customerId && customerName) {
      const existingMatch = customerInput.phone
        ? customers.find(c => isBackendUuid(c.id) && c.phone && c.phone === customerInput.phone)
        : null;
      if (existingMatch) {
        customerId = existingMatch.id;
      } else {
        try {
          const res = await axios.post('/api/sales/customers/', customerPayloadFromForm());
          customerId = res.data.id;
          onCustomerSaved?.({ ...res.data, ...(res.data.prescription || {}) });
        } catch (e) {
          // Continue without a linked patient record rather than blocking the sale — the bill
          // still carries the customer's name (customer_name).
        }
      }
    }

    let backendInvoiceId = null;
    let backendInvoiceNumber = billNo;
    let backendOrderStatus = '';
    let serverPaid = NaN;
    // All three document types now persist to the backend Invoice/InvoiceItem tables (one
    // table backs Quotation/Order/Invoice so a quote can later be converted in place from the
    // Orders section). Only a completed INVOICE actually commits stock + the accounting
    // journal entry — the backend gates that on document_type. A quotation stays DRAFT.
    //
    // Invoice.customer is nullable, so a walk-in with no resolved customer must still reach the
    // backend — otherwise the sale (and its stock deduction) never leaves this browser.
    // A new Order with a lens that isn't on the shelf (a New Lens, or stock short of the line)
    // waits for the supplier purchase; anything else starts at "Order Received".
    const needsLensPurchase = itemsList.some(r => r.lens && lineStatusFor(r)?.code === 'LENS_TO_ORDER');
    const newOrderStage = needsLensPurchase ? 'Pending Supplier Purchase' : 'Order Received';
    {
      try {
        const status = docType === 'Quotation'
          ? 'DRAFT'
          : (balanceDue > 0 ? (recordedPaidAmount > 0 ? 'PARTIAL' : 'UNPAID') : 'PAID');
        const payload = {
          invoice_number: billNo,
          document_type: docType.toUpperCase(),
          // An edited Order keeps its lab-pipeline stage; only a new (or newly converted) Order
          // gets a starting stage.
          fulfillment_status: docType === 'Order' && editingDoc?.docType !== 'Order' ? newOrderStage : undefined,
          customer: customerId || null,
          // Who the bill is for — required by the backend, and kept on the bill even when no
          // patient record could be linked.
          customer_name: customerName,
          invoice_date: invoiceDate || todayISO(),
          status,
          // Who served the customer and the eye test this sale was dispensed against — shown on
          // Reports → Sales Report.
          salesman: salesman || '',
          test_no: String(testNo || '').trim(),
          // The Rx grid as it stands — printed in the bill's Prescription box on any device.
          prescription: prescriptionPayload(rxData, { testNo, extras: rxExtras }),
          total_amount: grossTotal,
          tax_amount: totalTax,
          // ALL discounts (lines' + bill-level); bill_discount is the bill-level part. Sending
          // bill_discount also tells the server to re-price the bill with its own copy of the rules.
          discount_amount: totalDiscount,
          bill_discount: billDiscount,
          net_amount: netTotal,
          paid_amount: recordedPaidAmount,
          payment_method: paymentMethodLabel,
          // Each pay mode's amount — the backend records one receipt per mode against this bill
          // (and sets paid_amount to their sum).
          payment_splits: Object.fromEntries(PAY_MODES.map(m => [m.apiKey, paySettlement.recorded[m.key]])),
          // Which bank each Card / UPI / Bank Transfer amount went into — required for any
          // amount; the receipt's debit posts straight to that bank ledger.
          payment_banks: Object.fromEntries(PAY_MODES.filter(m => needsBank(m.label)).map(m =>
            [m.apiKey, paySettlement.recorded[m.key] > 0 ? (payBanks[m.apiKey] || null) : null])),
          payment_references: Object.fromEntries(PAY_MODES.filter(m => needsBank(m.label)).map(m =>
            [m.apiKey, paySettlement.recorded[m.key] > 0 ? String(payRefs[m.apiKey] || '').trim() : ''])),
        };
        if (settle) {
          // Order settlement: the advance receipts stay exactly as booked (no split / paid figure
          // is re-sent, so receipts recorded since are never folded in twice); the balance
          // collected now becomes today's receipts in the same transaction, and the order is
          // handed over.
          delete payload.paid_amount;
          delete payload.prescription;   // settling hands the order over; its Rx stays as saved
          delete payload.payment_splits;
          delete payload.payment_banks;
          delete payload.payment_references;
          const used = new Set([
            ...String(paymentMethodLabel || '').split(' + ').filter(l => l && l !== 'Credit'),
            ...PAY_MODES.filter(m => settle.receipts[m.apiKey]).map(m => m.label),
          ]);
          payload.payment_method = PAY_MODES.filter(m => used.has(m.label)).map(m => m.label).join(' + ') || paymentMethodLabel;
          payload.balance_receipts = settle.receipts;
          payload.fulfillment_status = 'Delivered';
          payload.delivered_at = localDateISO();
        }
        Object.assign(payload, {
          items: itemsList.map((i, idx) => ({
            product: i.productId || null,
            // Codes the server re-links the line by if `product` turns out not to be one of this
            // store's products (an out-of-date picker copy) — instead of dropping its stock move.
            barcode: i.productId ? (i.barcode || '') : '',
            sku: i.productId ? (i.modelNo || '') : '',
            service: i.serviceId || null,
            item_type: i.itemType || (i.category === 'SERVICE' ? 'SERVICE' : 'PRODUCT'),
            service_details: i.serviceDetails || null,
            description: i.item,
            // Prescribed power for this line — empty unless a power was actually entered, so
            // the bill can print it (per eye) only where it exists.
            power: i.power || '',
            quantity: i.qty,
            unit_price: i.price,
            // The line's own discount — the server's below-cost check prices the line net of it.
            discount: i.disc || 0,
            // The part of `discount` that came from "Apply Discount to All Products" (kept so
            // the bill reopens with the same split; the money is all in `discount`).
            bulk_discount: lineDiscParts[idx]?.bulk || 0,
            bill_discount_share: billCalc.lines[idx]?.billShare || 0,
            tax_inclusive: Boolean(i.taxInclusive),
            // Sold under a running offer (offer tag scanned / offer price applied): takes from
            // that offer's quantity, and its price may go down to the offer price.
            pricing_offer: i.pricingOfferId || null,
            tax_rate: i.taxPercent,
            tax_amount: billCalc.lines[idx]?.tax ?? i.tax,
            subtotal: billCalc.lines[idx]?.total ?? i.total,
            // Lens lines: selling unit (Pair / Piece), eye, lens count and the per-eye prescription.
            ...lensToPayload(i.lens, i.qty)
          }))
        });
        // Editing updates the same record in place (the backend swaps its items and moves stock
        // by the difference). A local-only document has no database row to update.
        const send = (extra = {}) => (editingDoc
          ? (editingDoc.isBackend ? axios.patch(`/api/sales/invoices/${editingDoc.id}/`, { ...payload, ...extra }) : null)
          : axios.post('/api/sales/invoices/', { ...payload, ...extra }));
        let res;
        let extra = { ...priceExtra };
        for (let attempt = 0; ; attempt += 1) {
          try {
            res = await send(extra);
            break;
          } catch (err) {
            const code = err?.response?.data?.code;
            // The lens is another order's. Never overridable when it was bought for that order.
            if (code === 'lens_reserved' && !editingDoc) {
              window.dispatchEvent(new Event('optical_stock_updated'));
              if (docType === 'Invoice') handleDocTypeChange('Order');
              notify(`The invoice was NOT saved. ${err.response.data.detail} This sale is now a Customer Order: check it and complete it again.`, 'warning');
              return;
            }
            if (attempt >= 2 || !['insufficient_stock', 'below_cost', 'lens_committed'].includes(code)) throw err;
            if (code === 'below_cost') {
              // The server found a line under its floor the grid didn't flag (rules changed since
              // the lines were added): a manager approves it, or the bill goes back for a new price.
              const lines = (err.response.data.violations || []).map(v => ({
                name: v.name,
                text: violationText({ netUnit: v.net_unit, floorUnit: v.floor_unit, costUnit: v.cost_unit ?? null,
                  offer: v.offer, marginApplied: v.margin_applied }),
              }));
              const approved = await requestPriceApproval(lines);
              if (!approved) {
                notify(`The ${docType.toLowerCase()} was NOT saved — a price is below the cost price.`);
                return;
              }
              const { approvedBy, ...fields } = approved; // eslint-disable-line no-unused-vars
              extra = { ...extra, ...fields };
              continue;
            }
            // Negative stock is switched off and a line is short: say which, and let a Super Admin /
            // Administrator post it anyway (the server checks the role).
            const ok = window.confirm(
              `${err.response.data.detail}\n\nOK: override and post anyway (Super Admin / Administrator only).\n`
              + 'Cancel: go back and change the quantities.'
            );
            if (!ok) {
              if (code === 'lens_committed' && !editingDoc && docType === 'Invoice') {
                handleDocTypeChange('Order');
                notify('The invoice was NOT saved. This sale is now a Customer Order: check it and complete it again.', 'warning');
              } else {
                notify(`The ${docType.toLowerCase()} was NOT saved — not enough stock.`);
              }
              return;
            }
            extra = { ...extra, override_negative_stock: true };
          }
        }
        if (res) {
          serverPaid = parseFloat(res.data.paid_amount);
          backendInvoiceId = res.data.id;
          backendInvoiceNumber = res.data.invoice_number || billNo;
          backendOrderStatus = res.data.order_status || '';
          // The server moved stock in the same transaction: open stock screens re-read it now.
          window.dispatchEvent(new Event('optical_stock_updated'));
        }
      } catch (e) {
        // Never fall back to a browser-only "saved offline" copy: it never reached the database, so
        // the bill was missing from every other screen and device while this one said it was saved
        // (an edit would leave the old bill in the database). Say why, and leave the form open to
        // fix / retry.
        console.warn('Invoice did not save to the database:', e);
        if (String(e?.response?.data?.code || '').startsWith('offer_')) liveOffers.refresh();
        // A line pointed at a product this store doesn't have (out-of-date picker copy): reload
        // the product list so it can be re-picked.
        if (e?.response?.data?.code === 'unknown_product') window.dispatchEvent(new Event('optical_stock_updated'));
        notify(editingDoc
          ? `Could not update ${editingDoc.invoiceNumber} — the changes were NOT saved. ${apiErrorMessage(e)}`
          : `The ${docType.toLowerCase()} was NOT saved. ${apiErrorMessage(e)}`);
        return;
      }
    }

    // A settled order's bill shows the advance plus the balance just collected (the server's
    // Total Paid when it sent one back).
    let paidOut = { paid: recordedPaidAmount, balance: balanceDue, status: paymentStatusLabel,
      method: paymentMethodLabel, multiPay: paySettlement.recorded, tendered: round2(totalPaidAmount + receivedLater), change: changeDue };
    if (settle) {
      const paid = round2(Number.isFinite(serverPaid) ? serverPaid : recordedPaidAmount + settle.collected);
      const multi = { ...paySettlement.recorded };
      PAY_MODES.forEach(m => { multi[m.key] = round2((multi[m.key] || 0) + (settle.receipts[m.apiKey]?.amount || 0)); });
      const owed = round2(Math.max(0, netTotal - paid));
      paidOut = {
        paid, balance: owed, status: owed <= 0.009 ? 'PAID' : (paid > 0 ? 'PARTIALLY PAID' : 'UNPAID'),
        method: paySplitLabel(multi) || paymentMethodLabel, multiPay: multi,
        tendered: round2(paid + settle.change), change: settle.change,
      };
    }

    const completedOrder = {
      id: backendInvoiceId || editingDoc?.id || billNo,
      invoiceNumber: backendInvoiceNumber,
      isEdit: Boolean(editingDoc),
      previousInvoiceNumber: editingDoc?.invoiceNumber,
      customerId,
      date: invoiceDate || todayISO(),
      deliveryDate,
      customerName,
      customerPhone: customerInput.phone || '',
      customerAge: customerInput.age,
      customerGender: customerInput.gender,
      customerAddress: customerInput.address,
      diagnosis: rxData.notes || '',
      icdCode,
      docType,
      fulfillmentStatus: settle ? 'Delivered'
        : (docType === 'Order' && editingDoc?.docType !== 'Order' ? newOrderStage : undefined),
      items: itemsList,
      totalQty,
      grossTotal,
      itemDiscounts,
      billDiscount,
      totalDiscount,
      discount_amount: totalDiscount,
      totalTax,
      netTotal,
      advancePaid: paidOut.paid,
      balanceDue: paidOut.balance,
      paidAmount: paidOut.paid,
      totalPaidAmount: paidOut.paid,
      amountTendered: paidOut.tendered,
      changeReturned: paidOut.change,
      paymentStatusLabel: paidOut.status,
      paymentMode: paidOut.method,
      paymentMethod: paidOut.method,
      multiPay: paidOut.multiPay,
      salesman,
      testNo,
      rxData,
      rxExtras,
      documentType: { Invoice: 'INVOICE', Order: 'ORDER', Quotation: 'QUOTATION' }[docType] || 'INVOICE',
      orderStatus: backendOrderStatus,
    };

    try {
      const storedKey = docType === 'Quotation'
        ? 'optical_sales_quotations'
        : docType === 'Order'
          ? 'optical_sales_orders'
          : 'optical_sales_invoices';

      // Editing: drop the document's old copies from every bucket first (a type change moves it
      // to a different bucket), so it's replaced rather than listed twice.
      if (editingDoc) {
        const wasEdited = (r) => r && (r.id === editingDoc.id ||
          r.invoiceNumber === editingDoc.invoiceNumber || r.id === editingDoc.invoiceNumber);
        SALES_STORAGE_KEYS.forEach((key) => {
          try {
            const list = JSON.parse(localStorage.getItem(key) || '[]');
            if (Array.isArray(list)) localStorage.setItem(key, JSON.stringify(list.filter(r => !wasEdited(r))));
          } catch (e) { /* ignore malformed bucket */ }
        });
      }

      const stored = JSON.parse(localStorage.getItem(storedKey) || '[]');
      localStorage.setItem(storedKey, JSON.stringify([completedOrder, ...stored]));

      // Also record in master sales invoices
      const masterStored = JSON.parse(localStorage.getItem('optical_sales_invoices') || '[]');
      localStorage.setItem('optical_sales_invoices', JSON.stringify([completedOrder, ...masterStored]));
    } catch (e) {}

    // WhatsApp is NO LONGER auto-opened here. The sale is saved first, the front-desk is told it
    // saved, and only then can they share it — via the "Show Bill" dialog (which previews the
    // exact message) or the Alt+W shortcut. This keeps a new browser tab from stealing focus the
    // instant the invoice is completed.
    setLastCompletedOrder(completedOrder);

    // An edit is a correction, not a new sale — don't queue a second SMS for it.
    if (sendSms && !editingDoc) {
      try {
        const logs = JSON.parse(localStorage.getItem('optical_sms_logs') || '[]');
        logs.unshift({
          date: new Date().toISOString(),
          phone: completedOrder.customerPhone,
          patient: completedOrder.customerName,
          invoiceId: completedOrder.id,
          amount: completedOrder.netTotal,
          status: 'Queued'
        });
        localStorage.setItem('optical_sms_logs', JSON.stringify(logs));
      } catch (e) {}
    }

    // Settled order: straight to the invoice print / share dialog.
    if (settle) {
      setSettleOpen(false);
      setShowBillOpen(true);
    }

    const docLabel = docTypeLabel(docType);
    const savedMsg = settle
      ? `✔ ${settleOrder?.orderNumber || 'Order'} billed as Invoice ${backendInvoiceNumber} and marked delivered — collected ${formatCurrency(settle.collected)}, balance due ${formatCurrency(paidOut.balance)}.`
      : editingDoc
      ? `✔ ${docLabel} ${backendInvoiceNumber} updated${editingDoc.isBackend ? ' in the database' : ' (offline copy)'} — Net Total: ${formatCurrency(netTotal)}.`
      : backendInvoiceId
        ? `✔ ${docLabel} ${backendInvoiceNumber} saved to database successfully! Net Total: ${formatCurrency(netTotal)}.`
        : `✔ ${docLabel} ${billNo} saved successfully (offline copy) — Net Total: ${formatCurrency(netTotal)}.`;
    alert(sendWhatsapp
      ? `${savedMsg}\n\nPress Alt + W (or "Send to WhatsApp") to send the receipt PDF on WhatsApp.`
      : savedMsg);

    if (itemsList.some(i => i.pricingOfferId)) liveOffers.refresh();
    if (onCheckoutComplete) {
      onCheckoutComplete(completedOrder);
    }
  };

  const stepsList = [
    { label: 'Patient Selection', icon: <PersonIcon fontSize="small" /> },
    { label: 'Optical Prescription', icon: <EyeIcon fontSize="small" /> },
    { label: 'Frame Selection', icon: <SparkleIcon fontSize="small" /> },
    { label: 'Lens & Coatings', icon: <CartIcon fontSize="small" /> },
    { label: 'Review & Billing', icon: <PaymentIcon fontSize="small" /> }
  ];

  return (
    <Box sx={{ pb: 4 }}>
      
      {/* 🚀 TOP MODE SWITCHER TOOLBAR */}
      <Card variant="outlined" sx={{ p: 2, mb: 2.5, borderRadius: 3, bgcolor: '#ffffff', borderColor: '#cbd5e1' }}>
        <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 1.5 }}>
          
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
            <Avatar sx={{ bgcolor: '#2563eb', width: 40, height: 40 }}>
              <SpeedIcon />
            </Avatar>
            <Box>
              <Typography variant="h6" fontWeight={900} color="primary.main">
                Optical Spectacle Dispensing & Sales Core
              </Typography>
              <Typography variant="caption" color="text.secondary" fontWeight={600}>
                Connected to Optical Database • DRF Cloud Live 🟢
              </Typography>
            </Box>
          </Box>

          <Paper variant="outlined" sx={{ p: 0.5, display: 'flex', gap: 0.5, bgcolor: '#f8fafc', borderRadius: 2.5 }}>
            <Button 
              size="small"
              variant={viewMode === 'single-page' ? 'contained' : 'text'}
              onClick={() => setViewMode('single-page')}
              startIcon={<SpeedIcon />}
              sx={{ 
                px: 2, py: 0.6, fontSize: '0.82rem', fontWeight: 900, borderRadius: 2, textTransform: 'none',
                bgcolor: viewMode === 'single-page' ? '#0f172a' : 'transparent',
                color: viewMode === 'single-page' ? '#facc15' : 'text.primary'
              }}
            >
              ⚡ All-in-One Single Screen POS (Easy Method)
            </Button>
            <Button 
              size="small"
              variant={viewMode === 'wizard' ? 'contained' : 'text'}
              onClick={() => setViewMode('wizard')}
              startIcon={<CartIcon />}
              sx={{ 
                px: 2, py: 0.6, fontSize: '0.82rem', fontWeight: 900, borderRadius: 2, textTransform: 'none',
                bgcolor: viewMode === 'wizard' ? '#0f172a' : 'transparent',
                color: viewMode === 'wizard' ? '#facc15' : 'text.primary'
              }}
            >
              📋 5-Step Guided Wizard
            </Button>
          </Paper>

          {viewMode === 'single-page' && (
            <Button
              size="small" variant="outlined" onClick={() => setShortcutHelpOpen(true)}
              sx={{ fontWeight: 800, fontSize: '0.75rem', textTransform: 'none', borderRadius: 2, gap: 0.75 }}
            >
              ⌨ Shortcuts <Kbd>Ctrl+/</Kbd>
            </Button>
          )}

        </Box>
      </Card>

      {/* Order settlement banner — the bill below is read-only; payment happens in the pop-up. */}
      {settleOrder && !lastCompletedOrder && (
        <Alert
          severity="info"
          icon={<LockIcon />}
          sx={{ mb: 2, borderRadius: 2.5, alignItems: 'center', border: '1px solid', borderColor: 'info.light' }}
          action={
            <Stack direction="row" spacing={1}>
              <Button
                color="success" size="small" variant="contained"
                onClick={() => setSettleOpen(true)} disabled={isSaving}
                sx={{ fontWeight: 800, textTransform: 'none' }}
              >
                Collect Payment
              </Button>
              <Button
                color="inherit" size="small" variant="outlined"
                onClick={handleCancelEdit} disabled={isSaving}
                sx={{ fontWeight: 800, textTransform: 'none' }}
              >
                Back to Orders
              </Button>
            </Stack>
          }
        >
          <Typography variant="body2" fontWeight={700}>
            Billing Order <b>{settleOrder.orderNumber}</b> as a Tax Invoice — the order is locked (read-only).
            Collect the balance in the Payment &amp; Delivery pop-up to generate the invoice.
          </Typography>
        </Alert>
      )}

      {/* Edit-mode banner — outside the lock container so "Cancel Edit" works while loading. */}
      {(editingDoc || loadingEdit) && !lastCompletedOrder && !settleOrder && (
        <Alert
          severity="warning"
          icon={<EditIcon />}
          sx={{ mb: 2, borderRadius: 2.5, alignItems: 'center', border: '1px solid', borderColor: 'warning.light' }}
          action={
            <Button
              color="inherit" size="small" variant="outlined"
              onClick={handleCancelEdit} disabled={isSaving}
              sx={{ fontWeight: 800, textTransform: 'none' }}
            >
              Cancel Edit
            </Button>
          }
        >
          {loadingEdit || !editingDoc ? (
            <Typography variant="body2" fontWeight={800}>Loading the saved document for editing…</Typography>
          ) : (
            <Typography variant="body2" fontWeight={700}>
              Editing {docTypeLabel(editingDoc.docType)} <b>{editingDoc.invoiceNumber}</b> — change anything below
              and press <b>{completeLabel}</b>. The existing record is updated; no new bill is created.
            </Typography>
          )}
        </Alert>
      )}

      {/* The patient's lens special orders — a ready one is billed from here (opens the Order as
          the tax invoice). */}
      {!editingDoc && !loadingEdit && !lastCompletedOrder && patientLensOrders.length > 0 && (
        <Alert
          severity={patientLensOrders.some(canBillOrder) ? 'success' : 'info'}
          sx={{ mb: 2, borderRadius: 2.5, border: '1px solid', borderColor: 'divider', '& .MuiAlert-message': { width: '100%' } }}
        >
          <Typography variant="body2" fontWeight={900} sx={{ mb: 0.5 }}>
            🔬 Lens orders for {customerInput.name || 'this patient'}
          </Typography>
          <Stack spacing={0.75}>
            {patientLensOrders.map(o => {
              const meta = queueStatusMeta(o.queue_status);
              return (
                <Box key={o.id} sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                  <Typography variant="body2" fontWeight={900}>{o.invoice_number}</Typography>
                  <Chip size="small" color={meta.color} label={o.billed ? `${meta.label} · Billed` : meta.label} sx={{ fontWeight: 800 }} />
                  <Typography variant="caption" color="text.secondary" sx={{ flex: 1, minWidth: 200 }}>{lensQueueSummary(o)}</Typography>
                  {canBillOrder(o) && (
                    <Button
                      size="small" variant="contained" color="success"
                      onClick={() => onBillLensOrder?.(o.id)}
                      sx={{ fontWeight: 800, textTransform: 'none' }}
                    >
                      Bill this order
                    </Button>
                  )}
                </Box>
              );
            })}
          </Stack>
        </Alert>
      )}

      {/* Frame from the shelf + lens to order: one Spectacle Order now, one invoice when the lens arrives. */}
      {showLineStatus && orderMix.lensToOrder && !lastCompletedOrder && !settleOrder && (
        <Alert
          severity={docType === 'Order' ? 'info' : 'warning'}
          data-spectacle-order-hint={orderMix.mixed ? 'mixed' : 'lens'}
          sx={{ mb: 2, borderRadius: 2.5, alignItems: 'center', border: '1px solid', borderColor: 'divider' }}
          action={docType !== 'Order' ? (
            <Button size="small" variant="contained" color="primary" onClick={() => handleDocTypeChange('Order')}
              sx={{ fontWeight: 800, textTransform: 'none', whiteSpace: 'nowrap' }}>
              Save as Spectacle Order
            </Button>
          ) : undefined}
        >
          <Typography variant="body2" fontWeight={800}>
            {orderMix.mixed ? MIXED_ORDER_MESSAGE : 'Lens on order — it is bought from the supplier and billed when it arrives.'}
          </Typography>
          <Typography variant="caption" color="text.secondary" display="block">
            {docType === 'Order'
              ? 'Saving books one Order Receipt with every item, the prescription and the advance. Only the lens goes to Orders › Lenses for purchase; the frame stays held from stock until the order is billed.'
              : 'A lens that is not on the shelf can\'t go on a tax invoice yet — save this bill as a Spectacle Order.'}
          </Typography>
        </Alert>
      )}

      {/* Both entry modes sit inside one lock container: `inert` blocks every click, keystroke
          and Tab stop inside it while a sale is saving or saved. The "Add New Details" card sits
          outside the inert box (so it stays usable) and is the only way back into the form. */}
      <Box
        inert={formLocked}
        aria-readonly={settleOrder && !lastCompletedOrder ? true : undefined}
        sx={settleOrder && !lastCompletedOrder && !isSaving
          // Read-only order under settlement: stays legible (it's what is being billed), just inert.
          ? { opacity: 0.85, userSelect: 'none', cursor: 'not-allowed', transition: 'opacity 0.2s' }
          : formLocked ? { opacity: 0.5, filter: 'grayscale(0.35)', userSelect: 'none', transition: 'opacity 0.2s' } : undefined}
      >

      {/* ========================================================================= */}
      {/* MODE 1: ALL-IN-ONE SINGLE SCREEN POS TERMINAL (EASY METHOD) */}
      {/* ========================================================================= */}
      {viewMode === 'single-page' && (
        <Box ref={posRootRef} {...navScopeProps}>
          
          {/* 🔴 PART 1: TOP PANEL (PATIENT & SALES HEADER DETAILS CARD) */}
          <Paper variant="outlined" sx={{ p: 2, mb: 2, borderRadius: 3, bgcolor: '#ffffff', borderColor: '#cbd5e1' }}>
            <Grid container spacing={1.5} alignItems="center">
              
              {/* Row 1: Bill No, Test No Auto-Lookup, Customer DB Lookup */}
              <Grid item xs={12} sm={3} md={2}>
                <Typography variant="caption" fontWeight={900} color="text.secondary">
                  {docType === 'Order' ? 'Order No.' : docType === 'Quotation' ? 'Quotation No.' : 'Bill No.'}
                </Typography>
                <Paper elevation={0} sx={{ p: 0.8, bgcolor: '#0f172a', color: '#facc15', fontWeight: 900, textAlign: 'center', borderRadius: 2, fontSize: '0.9rem' }}>
                  {billNo}
                </Paper>
              </Grid>

              <Grid item xs={12} sm={3} md={2}>
                <TextField 
                  fullWidth size="small" label="Test No" placeholder="e.g. 1002"
                  inputRef={firstFieldRef}
                  value={testNo} onChange={(e) => handleTestNoChange(e.target.value)}
                  inputProps={{ 'data-ns-field': 'testNo', style: { fontWeight: 800, fontSize: '0.85rem' } }}
                  InputProps={{
                    endAdornment: (
                      <InputAdornment position="end">
                        <Tooltip title="Browse eye tests (Alt+K)">
                          <IconButton size="small" edge="end" onClick={() => setTestLookupOpen(true)} aria-label="Browse eye tests">
                            <SearchIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                      </InputAdornment>
                    ),
                  }}
                />
                <TestNoLookupDialog
                  open={testLookupOpen}
                  onClose={() => setTestLookupOpen(false)}
                  onSelect={(row) => handleTestNoChange(String(row.test_no || ''))}
                />
              </Grid>

              <Grid item xs={12} sm={6} md={5}>
                <Stack direction="row" spacing={1} alignItems="center">
                  <PatientSearchField
                    options={customerOptions}
                    value={selectedCustomerId}
                    onSelect={handlePatientPicked}
                    fieldKey="patient"
                  />
                  <Tooltip title="Register Customer">
                    <span>
                      <Button
                        variant="contained" color="primary" size="small"
                        onClick={() => onRegisterCustomer?.()}
                        disabled={!onRegisterCustomer}
                        aria-label="Register Customer"
                        sx={{ minWidth: 38, height: 38, px: 1, fontWeight: 900, fontSize: '1.2rem', borderRadius: 2 }}
                      >
                        +
                      </Button>
                    </span>
                  </Tooltip>
                  <Tooltip title="Clear the customer details to enter a new walk-in customer">
                    <Button
                      variant="outlined" color="primary" size="small"
                      startIcon={<NewCustomerIcon />}
                      onClick={handleNewCustomer}
                      data-ns-action="newCustomer"
                      sx={{ height: 38, px: 1.25, fontWeight: 800, whiteSpace: 'nowrap', flexShrink: 0, borderRadius: 2, textTransform: 'none' }}
                    >
                      New Customer
                    </Button>
                  </Tooltip>
                </Stack>
              </Grid>

              {/* Document Date + Document Type Pills */}
              <Grid item xs={12} md={3} sx={{ alignSelf: 'flex-start' }}>
                <Stack spacing={0.75}>
                  <TextField
                    type="date" fullWidth size="small"
                    label={docType === 'Order' ? 'Order Date' : docType === 'Quotation' ? 'Quotation Date' : 'Invoice Date'}
                    value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value || todayISO())}
                    InputLabelProps={{ shrink: true }}
                    inputProps={{ style: { fontWeight: 700, fontSize: '0.82rem' } }}
                  />
                  <Paper variant="outlined" sx={{ p: 0.4, display: 'flex', gap: 0.5, bgcolor: '#f8fafc', borderRadius: 2 }}>
                    {['Order', 'Invoice', 'Quotation'].map(type => (
                      <Button
                        key={type} size="small"
                        variant={docType === type ? 'contained' : 'text'}
                        onClick={() => handleDocTypeChange(type)}
                        sx={{
                          flexGrow: 1, py: 0.4, fontSize: '0.78rem', fontWeight: 900, borderRadius: 1.5,
                          bgcolor: docType === type ? '#0f172a' : 'transparent',
                          color: docType === type ? '#facc15' : 'text.primary'
                        }}
                      >
                        {type}
                      </Button>
                    ))}
                  </Paper>
                </Stack>
              </Grid>

              {/* Row 2: Customer Name, Mobile, Age, Gender, Patient Address, [Save] */}
              <Grid item xs={12} sm={6} md={3}>
                <TextField
                  fullWidth size="small" label="Customer Name" placeholder="Patient / customer name" required
                  inputRef={customerNameRef}
                  error={customerNameError}
                  helperText={customerNameError ? 'Required — select a patient or type a name' : undefined}
                  value={customerInput.name}
                  onChange={(e) => {
                    setCustomerInput({ ...customerInput, name: e.target.value });
                    if (customerNameError) setCustomerNameError(false);
                  }}
                  inputProps={{ 'data-ns-field': 'customerName', style: { fontWeight: 700, fontSize: '0.85rem' } }}
                />
              </Grid>

              <Grid item xs={12} sm={6} md={2}>
                <TextField
                  fullWidth size="small" label="Mobile Number" placeholder="+91 Phone"
                  value={customerInput.phone} onChange={(e) => setCustomerInput({ ...customerInput, phone: e.target.value })}
                  inputProps={{ 'data-ns-field': 'customerPhone', inputMode: 'tel', style: { fontWeight: 700, fontSize: '0.85rem' } }}
                />
              </Grid>

              <Grid item xs={6} sm={2} md={1}>
                <TextField
                  fullWidth size="small" label="Age" placeholder="20"
                  value={customerInput.age} onChange={(e) => setCustomerInput({ ...customerInput, age: e.target.value })}
                  inputProps={{ style: { fontWeight: 800, textAlign: 'center', fontSize: '0.85rem' } }}
                />
              </Grid>

              <Grid item xs={6} sm={2} md={1.5}>
                <TextField
                  select fullWidth size="small" label="Gender"
                  value={customerInput.gender} onChange={(e) => setCustomerInput({ ...customerInput, gender: e.target.value })}
                  SelectProps={{ style: { fontWeight: 800, fontSize: '0.85rem' } }}
                >
                  <MenuItem value="MALE">MALE</MenuItem>
                  <MenuItem value="FEMALE">FEMALE</MenuItem>
                  <MenuItem value="OTHER">OTHER</MenuItem>
                </TextField>
              </Grid>

              <Grid item xs={12} sm={5} md={3}>
                <TextField
                  fullWidth size="small" label="Patient Address" placeholder="City & Address"
                  value={customerInput.address} onChange={(e) => setCustomerInput({ ...customerInput, address: e.target.value })}
                  inputProps={{ style: { fontSize: '0.82rem' } }}
                />
              </Grid>

              <Grid item xs={12} sm={3} md={1.5}>
                <Tooltip title={existingCustomerId
                  ? 'Save changes to this customer (incl. GST No, diagnosis and ICD code)'
                  : 'Save this customer to the database and keep them on this bill'}>
                  <span>
                    <Button
                      fullWidth variant="contained" color="success" size="small"
                      startIcon={<SaveIcon />}
                      onClick={handleSaveCustomer}
                      disabled={savingCustomer}
                      data-nav-stop=""
                      data-ns-action="saveCustomer"
                      sx={{ height: 38, fontWeight: 900, borderRadius: 2, textTransform: 'none' }}
                    >
                      {savingCustomer ? 'Saving…' : existingCustomerId ? 'Update' : 'Save'}
                    </Button>
                  </span>
                </Tooltip>
              </Grid>

              {/* Row 3: Salesman, GST Number, Delivery Date, Remarks */}
              <Grid item xs={12} sm={6} md={2.5}>
                <TextField
                  select fullWidth size="small" label="Salesman"
                  value={salesman} onChange={(e) => setSalesman(e.target.value)}
                  SelectProps={{ style: { fontWeight: 800, fontSize: '0.82rem' } }}
                >
                  {salesmanOptions.map((name) => <MenuItem key={name} value={name}>{name}</MenuItem>)}
                </TextField>
              </Grid>

              <Grid item xs={12} sm={6} md={2.5}>
                <TextField
                  fullWidth size="small" label={taxRegLabel === 'GSTIN' ? 'GST Number' : taxRegLabel} placeholder={taxRegLabel === 'GSTIN' ? '07AAAAA0000A1Z5' : ''}
                  value={customerInput.gstin} onChange={(e) => setCustomerInput({ ...customerInput, gstin: e.target.value })}
                  inputProps={{ style: { fontSize: '0.82rem' } }}
                />
              </Grid>

              <Grid item xs={12} sm={6} md={2.5}>
                <TextField
                  type="date" fullWidth size="small" label="Delivery Date"
                  value={deliveryDate} onChange={(e) => setDeliveryDate(e.target.value)}
                  InputLabelProps={{ shrink: true }}
                  inputProps={{ style: { fontWeight: 700, fontSize: '0.82rem' } }}
                />
              </Grid>

              <Grid item xs={12} sm={6} md={4.5}>
                <TextField
                  fullWidth size="small" label="Remarks" placeholder="Notes for this bill"
                  value={remark} onChange={(e) => setRemark(e.target.value)}
                  inputProps={{ style: { fontSize: '0.82rem' } }}
                />
              </Grid>

              {/* Row 4: Diagnosis & ICD Code — printed on the invoice alongside patient details and
                  saved on the customer by Save. Diagnosis auto-fills from the patient's last eye
                  exam when one is on file. Payment Mode sits last. */}
              <Grid item xs={12} md={6}>
                <TextField
                  fullWidth size="small" label="Diagnosis / Patient Issue" placeholder="e.g. Blurred distance vision, Compound Myopic Astigmatism"
                  value={rxData.notes} onChange={(e) => setRxData({ ...rxData, notes: e.target.value })}
                  inputProps={{ style: { fontSize: '0.82rem' } }}
                />
              </Grid>

              <Grid item xs={12} sm={6} md={3}>
                <TextField
                  fullWidth size="small" label="ICD Code (optional)" placeholder="e.g. H52.13"
                  value={icdCode} onChange={(e) => setIcdCode(e.target.value)}
                  inputProps={{ style: { fontSize: '0.82rem' } }}
                />
              </Grid>

              <Grid item xs={12} sm={6} md={3}>
                <TextField
                  select fullWidth size="small" label="Payment Mode"
                  value={paymentMode} onChange={(e) => setPaymentMode(e.target.value)}
                  SelectProps={{ style: { fontWeight: 800, fontSize: '0.85rem' } }}
                >
                  <MenuItem value="Cash">Cash</MenuItem>
                  <MenuItem value="Credit">Credit</MenuItem>
                </TextField>
              </Grid>

            </Grid>
          </Paper>

          {/* 🟡 PART 2: REFRACTION PRESCRIPTION GRID DIRECTLY UNDER PATIENT DETAILS */}
          <Paper variant="outlined" sx={{ mb: 2, border: '2.5px solid #0f172a', borderRadius: 3.5, overflow: 'hidden', bgcolor: '#ffffff', boxShadow: '0 4px 16px rgba(15, 23, 42, 0.08)' }}>
            
            {/* Header Bar */}
            <Box sx={{ bgcolor: '#0f172a', px: 2.5, py: 1.2, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <Stack direction="row" spacing={2} alignItems="center">
                <FormControlLabel 
                  control={
                    <Checkbox 
                      size="small" checked={showRx} onChange={(e) => setShowRx(e.target.checked)} 
                      sx={{ color: '#facc15', '&.Mui-checked': { color: '#facc15' } }} 
                    />
                  }
                  label={<Typography variant="subtitle1" fontWeight={900} color="#facc15">Prescription Grid</Typography>}
                />
                <Button 
                  size="small" variant={activeRxTab === 'prescription' ? 'contained' : 'text'}
                  onClick={() => setActiveRxTab('prescription')}
                  sx={{ 
                    bgcolor: activeRxTab === 'prescription' ? '#2563eb' : 'transparent',
                    color: activeRxTab === 'prescription' ? '#ffffff' : '#94a3b8',
                    fontWeight: 900, fontSize: '0.85rem', py: 0.5, px: 2.5, borderRadius: 2, textTransform: 'none'
                  }}
                >
                  Prescription
                </Button>
                <Button 
                  size="small" variant={activeRxTab === 'history' ? 'contained' : 'text'}
                  onClick={() => setActiveRxTab('history')}
                  sx={{ 
                    bgcolor: activeRxTab === 'history' ? '#2563eb' : 'transparent',
                    color: activeRxTab === 'history' ? '#ffffff' : '#94a3b8',
                    fontWeight: 900, fontSize: '0.85rem', py: 0.5, px: 2.5, borderRadius: 2, textTransform: 'none'
                  }}
                >
                  Power History
                </Button>
              </Stack>
              <Typography variant="subtitle2" fontWeight={900} color="#facc15">
                📅 Date: {invoiceDate ? new Date(invoiceDate).toLocaleDateString('en-GB') : new Date().toLocaleDateString('en-GB')}
              </Typography>
            </Box>

            {showRx && activeRxTab === 'prescription' ? (
              <Box sx={{ p: 2.5, bgcolor: '#f8fafc' }} data-nav-own onKeyDown={handleRxGridKeyDown}>
                <Grid container spacing={2} alignItems="flex-start">
                  
                  {/* Left Margin DV & NV Pills */}
                  <Grid item xs={12} sm={1} sx={{ display: 'flex', flexDirection: { xs: 'row', sm: 'column' }, gap: 1.5, pt: { xs: 0, sm: 4.5 } }}>
                    <Paper elevation={0} sx={{ flexGrow: 1, bgcolor: '#0f172a', color: '#facc15', fontWeight: 900, py: 1.2, textAlign: 'center', borderRadius: 2, fontSize: '0.9rem' }}>
                      DV
                    </Paper>
                    <Paper elevation={0} sx={{ flexGrow: 1, bgcolor: '#0f172a', color: '#facc15', fontWeight: 900, py: 1.2, textAlign: 'center', borderRadius: 2, fontSize: '0.9rem' }}>
                      NV
                    </Paper>
                  </Grid>

                  {/* RIGHT (OD) EYE BLOCK */}
                  <Grid item xs={12} sm={5.5}>
                    <Paper variant="outlined" sx={{ border: '2.5px solid #2563eb', borderRadius: 2.5, overflow: 'hidden', bgcolor: '#ffffff', boxShadow: '0 2px 8px rgba(37, 99, 235, 0.12)' }}>
                      <Box sx={{ bgcolor: '#2563eb', color: '#ffffff', py: 0.75, textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', letterSpacing: 0.5 }}>
                        RIGHT (OD)
                      </Box>
                      <Table size="small">
                        <TableHead sx={{ bgcolor: '#eff6ff' }}>
                          <TableRow>
                            <TableCell align="center" sx={{ fontWeight: 900, py: 0.75, fontSize: '0.82rem' }}>SPH</TableCell>
                            <TableCell align="center" sx={{ fontWeight: 900, py: 0.75, fontSize: '0.82rem' }}>CYL</TableCell>
                            <TableCell align="center" sx={{ fontWeight: 900, py: 0.75, fontSize: '0.82rem' }}>AXIS</TableCell>
                            <TableCell align="center" sx={{ fontWeight: 900, py: 0.75, fontSize: '0.82rem' }}>VA</TableCell>
                          </TableRow>
                        </TableHead>
                        <TableBody>
                          <TableRow>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.sphOD} onChange={(e) => setRxData({ ...rxData, sphOD: e.target.value })} placeholder="0.00" inputProps={{ 'data-rx-cell': '0:0', 'data-ns-field': 'rx', style: { textAlign: 'center', fontWeight: 900, color: '#2563eb', fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.cylOD} onChange={(e) => setRxData({ ...rxData, cylOD: e.target.value })} placeholder="0.00" inputProps={{ 'data-rx-cell': '0:1', style: { textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.axisOD} onChange={(e) => setRxData({ ...rxData, axisOD: e.target.value })} placeholder="0" inputProps={{ 'data-rx-cell': '0:2', style: { textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.vaOD} onChange={(e) => setRxData({ ...rxData, vaOD: e.target.value })} placeholder="6/6" inputProps={{ 'data-rx-cell': '0:3', style: { textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                          </TableRow>
                          <TableRow>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.sphOD_NV} onChange={(e) => setRxData({ ...rxData, sphOD_NV: e.target.value })} placeholder="0.00" inputProps={{ 'data-rx-cell': '1:0', style: { textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.cylOD_NV} onChange={(e) => setRxData({ ...rxData, cylOD_NV: e.target.value })} placeholder="0.00" inputProps={{ 'data-rx-cell': '1:1', style: { textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.axisOD_NV} onChange={(e) => setRxData({ ...rxData, axisOD_NV: e.target.value })} placeholder="0" inputProps={{ 'data-rx-cell': '1:2', style: { textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.vaOD_NV} onChange={(e) => setRxData({ ...rxData, vaOD_NV: e.target.value })} placeholder="N6" inputProps={{ 'data-rx-cell': '1:3', style: { textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                          </TableRow>
                        </TableBody>
                      </Table>

                      {/* Bottom Row: IPD & ADD with clean floating labels */}
                      <Box sx={{ p: 1.2, bgcolor: '#f1f5f9', borderTop: '1.5px solid #cbd5e1', display: 'flex', gap: 1.5 }}>
                        <TextField 
                          fullWidth size="small" label="IPD (mm)" placeholder="62" 
                          value={rxData.ipdOD} onChange={(e) => setRxData({ ...rxData, ipdOD: e.target.value })} 
                          InputLabelProps={{ shrink: true, style: { fontWeight: 800, fontSize: '0.8rem' } }}
                          inputProps={{ 'data-rx-cell': '2:0', style: { fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} 
                        />
                        <TextField 
                          fullWidth size="small" label="ADD" placeholder="+1.00" 
                          value={rxData.addOD} onChange={(e) => setRxData({ ...rxData, addOD: e.target.value })} 
                          InputLabelProps={{ shrink: true, style: { fontWeight: 800, fontSize: '0.8rem', color: '#2563eb' } }}
                          inputProps={{ 'data-rx-cell': '2:2', style: { fontWeight: 900, color: '#2563eb', fontSize: '0.9rem', padding: '6px' } }} 
                        />
                        <TextField
                          fullWidth size="small" label="PRISM" placeholder="0.5"
                          value={rxData.prismOD} onChange={(e) => setRxData({ ...rxData, prismOD: e.target.value })}
                          InputLabelProps={{ shrink: true, style: { fontWeight: 800, fontSize: '0.8rem' } }}
                          inputProps={{ 'data-rx-cell': '2:3', style: { fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }}
                        />
                        <TextField
                          fullWidth size="small" label="BASE" placeholder="IN/OUT/UP/DOWN"
                          value={rxData.baseOD} onChange={(e) => setRxData({ ...rxData, baseOD: e.target.value.toUpperCase() })}
                          InputLabelProps={{ shrink: true, style: { fontWeight: 800, fontSize: '0.8rem' } }}
                          inputProps={{ style: { fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }}
                        />
                      </Box>
                    </Paper>
                  </Grid>

                  {/* LEFT (OS) EYE BLOCK */}
                  <Grid item xs={12} sm={5.5}>
                    <Paper variant="outlined" sx={{ border: '2.5px solid #059669', borderRadius: 2.5, overflow: 'hidden', bgcolor: '#ffffff', boxShadow: '0 2px 8px rgba(5, 150, 105, 0.12)' }}>
                      <Box sx={{ bgcolor: '#059669', color: '#ffffff', py: 0.75, textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', letterSpacing: 0.5 }}>
                        LEFT (OS)
                      </Box>
                      <Table size="small">
                        <TableHead sx={{ bgcolor: '#ecfdf5' }}>
                          <TableRow>
                            <TableCell align="center" sx={{ fontWeight: 900, py: 0.75, fontSize: '0.82rem' }}>SPH</TableCell>
                            <TableCell align="center" sx={{ fontWeight: 900, py: 0.75, fontSize: '0.82rem' }}>CYL</TableCell>
                            <TableCell align="center" sx={{ fontWeight: 900, py: 0.75, fontSize: '0.82rem' }}>AXIS</TableCell>
                            <TableCell align="center" sx={{ fontWeight: 900, py: 0.75, fontSize: '0.82rem' }}>VA</TableCell>
                          </TableRow>
                        </TableHead>
                        <TableBody>
                          <TableRow>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.sphOS} onChange={(e) => setRxData({ ...rxData, sphOS: e.target.value })} placeholder="0.00" inputProps={{ 'data-rx-cell': '0:4', style: { textAlign: 'center', fontWeight: 900, color: '#059669', fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.cylOS} onChange={(e) => setRxData({ ...rxData, cylOS: e.target.value })} placeholder="0.00" inputProps={{ 'data-rx-cell': '0:5', style: { textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.axisOS} onChange={(e) => setRxData({ ...rxData, axisOS: e.target.value })} placeholder="0" inputProps={{ 'data-rx-cell': '0:6', style: { textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.vaOS} onChange={(e) => setRxData({ ...rxData, vaOS: e.target.value })} placeholder="6/6" inputProps={{ 'data-rx-cell': '0:7', style: { textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                          </TableRow>
                          <TableRow>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.sphOS_NV} onChange={(e) => setRxData({ ...rxData, sphOS_NV: e.target.value })} placeholder="0.00" inputProps={{ 'data-rx-cell': '1:4', style: { textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.cylOS_NV} onChange={(e) => setRxData({ ...rxData, cylOS_NV: e.target.value })} placeholder="0.00" inputProps={{ 'data-rx-cell': '1:5', style: { textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.axisOS_NV} onChange={(e) => setRxData({ ...rxData, axisOS_NV: e.target.value })} placeholder="0" inputProps={{ 'data-rx-cell': '1:6', style: { textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                            <TableCell sx={{ p: 0.5 }}><TextField size="small" value={rxData.vaOS_NV} onChange={(e) => setRxData({ ...rxData, vaOS_NV: e.target.value })} placeholder="N6" inputProps={{ 'data-rx-cell': '1:7', style: { textAlign: 'center', fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} /></TableCell>
                          </TableRow>
                        </TableBody>
                      </Table>

                      {/* Bottom Row: IPD & ADD with clean floating labels */}
                      <Box sx={{ p: 1.2, bgcolor: '#f1f5f9', borderTop: '1.5px solid #cbd5e1', display: 'flex', gap: 1.5 }}>
                        <TextField 
                          fullWidth size="small" label="IPD (mm)" placeholder="62" 
                          value={rxData.ipdOS} onChange={(e) => setRxData({ ...rxData, ipdOS: e.target.value })} 
                          InputLabelProps={{ shrink: true, style: { fontWeight: 800, fontSize: '0.8rem' } }}
                          inputProps={{ 'data-rx-cell': '2:4', style: { fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }} 
                        />
                        <TextField 
                          fullWidth size="small" label="ADD" placeholder="+1.00" 
                          value={rxData.addOS} onChange={(e) => setRxData({ ...rxData, addOS: e.target.value })} 
                          InputLabelProps={{ shrink: true, style: { fontWeight: 800, fontSize: '0.8rem', color: '#059669' } }}
                          inputProps={{ 'data-rx-cell': '2:6', style: { fontWeight: 900, color: '#059669', fontSize: '0.9rem', padding: '6px' } }} 
                        />
                        <TextField
                          fullWidth size="small" label="PRISM" placeholder="0.5"
                          value={rxData.prismOS} onChange={(e) => setRxData({ ...rxData, prismOS: e.target.value })}
                          InputLabelProps={{ shrink: true, style: { fontWeight: 800, fontSize: '0.8rem' } }}
                          inputProps={{ 'data-rx-cell': '2:7', style: { fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }}
                        />
                        <TextField
                          fullWidth size="small" label="BASE" placeholder="IN/OUT/UP/DOWN"
                          value={rxData.baseOS} onChange={(e) => setRxData({ ...rxData, baseOS: e.target.value.toUpperCase() })}
                          InputLabelProps={{ shrink: true, style: { fontWeight: 800, fontSize: '0.8rem' } }}
                          inputProps={{ style: { fontWeight: 900, fontSize: '0.9rem', padding: '6px' } }}
                        />
                      </Box>
                    </Paper>
                  </Grid>

                </Grid>

                {/* Prescription details — saved with the order / bill and in the customer's
                    Prescription History, printed on the Prescription / Order prints. */}
                <Box sx={{ mt: 1.2, p: 1.2, borderRadius: 2, bgcolor: '#f8fafc', border: '1px dashed #cbd5e1' }} data-ns-rx-details="1">
                  <Grid container spacing={1} alignItems="center">
                    <Grid item xs={6} sm={4} md={1.7}>
                      <TextField type="date" fullWidth size="small" label="Rx Date" value={rxExtras.prescriptionDate}
                        onChange={(e) => setRxExtras({ ...rxExtras, prescriptionDate: e.target.value })}
                        InputLabelProps={{ shrink: true }} inputProps={{ 'data-rx-extra': 'date', style: { fontSize: '0.8rem' } }} />
                    </Grid>
                    <Grid item xs={6} sm={8} md={2.6}>
                      <TextField fullWidth size="small" label="Doctor / Optometrist" value={rxExtras.doctorName}
                        onChange={(e) => setRxExtras({ ...rxExtras, doctorName: e.target.value })}
                        InputLabelProps={{ shrink: true }} inputProps={{ list: 'ns-rx-doctors', 'data-rx-extra': 'doctor', style: { fontSize: '0.8rem' } }} />
                      <datalist id="ns-rx-doctors">{rxDoctorNames.map((n) => <option key={n} value={n} />)}</datalist>
                    </Grid>
                    <Grid item xs={4} sm={3} md={1.1}>
                      <TextField fullWidth size="small" label="Distance PD" value={rxExtras.distancePd}
                        onChange={(e) => setRxExtras({ ...rxExtras, distancePd: e.target.value })}
                        InputLabelProps={{ shrink: true }} inputProps={{ 'data-rx-extra': 'distance-pd', style: { fontSize: '0.8rem' } }} />
                    </Grid>
                    <Grid item xs={4} sm={3} md={1.1}>
                      <TextField fullWidth size="small" label="Near PD" value={rxExtras.nearPd}
                        onChange={(e) => setRxExtras({ ...rxExtras, nearPd: e.target.value })}
                        InputLabelProps={{ shrink: true }} inputProps={{ 'data-rx-extra': 'near-pd', style: { fontSize: '0.8rem' } }} />
                    </Grid>
                    <Grid item xs={4} sm={6} md={1.7}>
                      <TextField type="date" fullWidth size="small" label="Next Review" value={rxExtras.nextReviewDate}
                        onChange={(e) => setRxExtras({ ...rxExtras, nextReviewDate: e.target.value })}
                        InputLabelProps={{ shrink: true }} inputProps={{ 'data-rx-extra': 'next-review', style: { fontSize: '0.8rem' } }} />
                    </Grid>
                    <Grid item xs={12} sm={9} md={2.6}>
                      <TextField fullWidth size="small" label="Prescription Notes" value={rxExtras.notes}
                        onChange={(e) => setRxExtras({ ...rxExtras, notes: e.target.value })}
                        InputLabelProps={{ shrink: true }} inputProps={{ 'data-rx-extra': 'notes', style: { fontSize: '0.8rem' } }} />
                    </Grid>
                    <Grid item xs={12} sm={3} md={1.2}>
                      <Button fullWidth size="small" variant="outlined" onClick={() => setActiveRxTab('history')}
                        disabled={!selectedCustomerId} data-ns-action="previous-rx"
                        sx={{ textTransform: 'none', fontWeight: 800, whiteSpace: 'nowrap' }}>Previous Rx</Button>
                    </Grid>
                  </Grid>
                </Box>
              </Box>
            ) : showRx && activeRxTab === 'history' ? (
              // The customer's earlier prescriptions: "Use this Rx" fills the grid and its details.
              <Box sx={{ p: 1.5 }} data-ns-rx-history="1">
                <PrescriptionHistoryPanel customerId={selectedCustomerId} mode="pick" compact onUse={applySavedPrescription} />
              </Box>
            ) : (
              <Box sx={{ p: 3, textAlign: 'center' }}>
                <Typography variant="body2" color="text.secondary" fontWeight={600}>
                  Prescription grid hidden.
                </Typography>
              </Box>
            )}
          </Paper>

          {/* 🟡 PART 2 BAR: MIDDLE PRODUCT / LENS / SERVICE QUICK ENTRY TOOLBAR */}
          <Paper variant="outlined" sx={{ p: 1.2, mb: 1.5, borderRadius: 2.5, bgcolor: '#eff6ff', borderColor: '#bfdbfe' }}>

            {/* Item category switch — Product | Lens | Services all feed the same billing grid */}
            <Box sx={{ display: 'flex', gap: 0.75, mb: 1, flexWrap: 'wrap' }}>
              {[
                { key: 'product', label: '📦 Product' },
                { key: 'lens', label: '👓 Lens' },
                { key: 'service', label: '🔧 Services' },
              ].map(m => (
                <Button
                  key={m.key}
                  size="small"
                  variant={itemMode === m.key ? 'contained' : 'outlined'}
                  onClick={() => handleItemModeChange(m.key)}
                  sx={{
                    px: 2, py: 0.35, fontWeight: 900, fontSize: '0.75rem', borderRadius: 2, textTransform: 'none',
                    bgcolor: itemMode === m.key ? '#0f172a' : 'transparent',
                    color: itemMode === m.key ? '#facc15' : '#0f172a',
                    borderColor: '#0f172a',
                    '&:hover': { bgcolor: itemMode === m.key ? '#1e293b' : 'rgba(15,23,42,0.06)', borderColor: '#0f172a' }
                  }}
                >
                  {m.label}
                </Button>
              ))}
            </Box>

            {itemMode !== 'service' && (
            <Grid container spacing={1} alignItems="center">

              <Grid item xs={12} sm={0.8} md={0.8}>
                <FormControlLabel 
                  control={<Checkbox size="small" checked={powerChecked} onChange={(e) => setPowerChecked(e.target.checked)} color="primary" />}
                  label={<Typography variant="caption" fontWeight={900}>Power</Typography>}
                  sx={{ mr: 0 }}
                />
              </Grid>

              <Grid item xs={12} sm={1.1} md={1.0}>
                <TextField 
                  select fullWidth size="small" label="Index" disabled={!powerChecked}
                  value={lensIndex} onChange={(e) => setLensIndex(e.target.value)}
                  SelectProps={{ style: { fontSize: '0.78rem', fontWeight: 800 } }}
                >
                  <MenuItem value="1.56">1.56 CR39</MenuItem>
                  <MenuItem value="1.61">1.61 Hi-Index</MenuItem>
                  <MenuItem value="1.67">1.67 Ultra</MenuItem>
                  <MenuItem value="1.74">1.74 Super</MenuItem>
                </TextField>
              </Grid>

              {/* Select Item from Optical Database — search matches name, barcode, SKU, brand,
                  category, and (for imported products) model no / color / size, so staff can
                  find an item by typing whichever detail they actually have on hand. */}
              <Grid item xs={12} sm={6.7} md={6.7}>
                {/* Plain search box — no results popup. Typing here filters the product
                    matches shown as rows in the billing grid below; ↑/↓ highlight a row and
                    Enter adds it, or click the row. */}
                <TextField
                  fullWidth
                  size="small"
                  label="Optical DB Selector"
                  placeholder="🔍 Search Products, Lenses & Services..."
                  value={productSearchText}
                  onChange={(e) => { setProductSearchText(e.target.value); setMatchIndex(-1); }}
                  onKeyDown={handleSearchKeyDown}
                  onBlur={() => setMatchIndex(-1)}
                  data-own-enter={activeMatch >= 0 ? 'true' : undefined}
                  // While matches are listed, ↑/↓/Enter belong to them (handleSearchKeyDown), not
                  // to the screen's next/previous-field chain.
                  data-nav-own={matchEntries.length > 0 ? '' : undefined}
                  inputProps={{ 'data-ns-field': 'search' }}
                  InputProps={{ style: { fontSize: '0.78rem', fontWeight: 800, color: '#2563eb' } }}
                />
              </Grid>

              <Grid item xs={12} sm={1.0} md={1.1}>
                <TextField
                  select fullWidth size="small" label="Category"
                  value={entryInput.category} onChange={(e) => setEntryInput({ ...entryInput, category: e.target.value })}
                  SelectProps={{ style: { fontSize: '0.78rem', fontWeight: 800 } }}
                >
                  <MenuItem value="FRAME">FRAME</MenuItem>
                  <MenuItem value="LENS">LENS</MenuItem>
                  <MenuItem value="CONTACT LENS">CONTACT LENS</MenuItem>
                  <MenuItem value="ACCESSORY">ACCESSORY</MenuItem>
                </TextField>
              </Grid>

              <Grid item xs={12} sm={1.2} md={1.2}>
                <Button
                  fullWidth variant="contained" size="small" color="primary"
                  // In the Enter chain after Category: Enter adds the item, then the cursor goes back
                  // to the search box for the next one.
                  data-nav-stop=""
                  onClick={() => { handleAddItem(); focusNsFieldSoon('search'); }} startIcon={<AddIcon />}
                  sx={{ fontWeight: 900, py: 0.8, borderRadius: 2, textTransform: 'none', fontSize: '0.75rem', whiteSpace: 'nowrap' }}
                >
                  + Add Item
                </Button>
              </Grid>

              <Grid item xs={12} sm={1.2} md={1.2}>
                <Button
                  fullWidth variant="contained" size="small"
                  onClick={openNewLens} startIcon={<AddIcon />}
                  sx={{
                    fontWeight: 900, py: 0.8, borderRadius: 2, textTransform: 'none', fontSize: '0.75rem',
                    bgcolor: '#0f172a', color: '#facc15',
                    whiteSpace: 'nowrap',
                    '&:hover': { bgcolor: '#2a351a' }
                  }}
                >
                  + NEW Lens
                </Button>
              </Grid>

            </Grid>
            )}

            {/* 🔧 SERVICES PANEL — compact, same navy/gold/blue styling as the rest of New Sale */}
            {itemMode === 'service' && (
              <Box sx={{ pt: 0.5 }}>
                <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 1, mb: 1 }}>
                  <Typography variant="caption" fontWeight={900} color="text.secondary">
                    🔧 Quick services — click a card, or manage the Service Master
                  </Typography>
                  <Button
                    size="small" variant="outlined"
                    onClick={() => setServiceMasterOpen(true)} startIcon={<AddIcon />}
                    sx={{ borderColor: '#7c3aed', color: '#7c3aed', fontWeight: 900, fontSize: '0.72rem', textTransform: 'none',
                          '&:hover': { borderColor: '#6d28d9', bgcolor: 'rgba(124,58,237,0.06)' } }}
                  >
                    New Service (Service Master)
                  </Button>
                </Box>
                <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap', mb: 1.2 }}>
                  {QUICK_SERVICE_CARDS.filter(card => {
                    // Respect the Service Master ON/OFF switch: hide a quick card whose matching
                    // service has been turned OFF. Cards with no match (Custom Service) or with no
                    // Service Master entry at all stay visible.
                    if (!card.match) return true;
                    const master = (serviceCatalog || []).find(
                      s => s.name && s.name.toLowerCase() === card.match.toLowerCase()
                    );
                    return !master || master.isActive !== false;
                  }).map(card => {
                    const active = serviceInput.name && card.match &&
                      serviceInput.name.toLowerCase() === card.match.toLowerCase();
                    return (
                      <Button
                        key={card.label}
                        onClick={() => handleSelectServiceCard(card)}
                        variant={active ? 'contained' : 'outlined'}
                        sx={{
                          px: 1.6, py: 0.7, borderRadius: 2, textTransform: 'none', fontWeight: 800, fontSize: '0.78rem',
                          bgcolor: active ? '#2563eb' : '#ffffff',
                          color: active ? '#ffffff' : '#0f172a',
                          borderColor: '#bfdbfe',
                          boxShadow: '0 1px 3px rgba(15,23,42,0.08)',
                          '&:hover': { bgcolor: active ? '#1d4ed8' : '#eff6ff', borderColor: '#2563eb' }
                        }}
                      >
                        <span style={{ marginRight: 6 }}>{card.icon}</span>{card.label}
                      </Button>
                    );
                  })}
                </Box>

                <Grid container spacing={1} alignItems="center">
                  <Grid item xs={12} sm={6} md={2.9}>
                    <Autocomplete
                      freeSolo
                      options={(serviceCatalog || []).filter(s => s.isActive !== false).map(s => s.name)}
                      value={serviceInput.name}
                      onChange={(e, val) => {
                        const master = (serviceCatalog || []).find(s => s.name === val);
                        if (master) {
                          setServiceInput({
                            serviceId: master.id || '', code: master.code || '', name: master.name || '',
                            description: master.description || '', qty: 1, price: master.price ?? '',
                            discMode: serviceInput.discMode || 'PCT', discValue: 0, discPercent: 0,
                            taxPercent: master.taxRate || 0,
                          });
                        } else {
                          setServiceInput({ ...serviceInput, serviceId: '', code: '', name: val || '' });
                        }
                      }}
                      onInputChange={(e, val) => setServiceInput(prev => ({ ...prev, name: val }))}
                      renderInput={(params) => (
                        <TextField {...params} size="small" label="Service Name"
                          placeholder="e.g. Frame Repair"
                          inputProps={{ ...params.inputProps, style: { fontWeight: 800, fontSize: '0.8rem' } }} />
                      )}
                    />
                  </Grid>

                  <Grid item xs={12} sm={6} md={3.3}>
                    <TextField
                      fullWidth size="small" label="Service Description"
                      placeholder="e.g. Repair broken hinge"
                      value={serviceInput.description}
                      onChange={(e) => setServiceInput({ ...serviceInput, description: e.target.value })}
                      inputProps={{ style: { fontSize: '0.8rem' } }}
                    />
                  </Grid>

                  <Grid item xs={4} sm={2} md={0.8}>
                    <TextField
                      fullWidth size="small" label="Qty" type="number"
                      value={serviceInput.qty}
                      onChange={(e) => setServiceInput({ ...serviceInput, qty: e.target.value })}
                      sx={{ '& input[type=number]': { MozAppearance: 'textfield' }, '& input::-webkit-outer-spin-button, & input::-webkit-inner-spin-button': { WebkitAppearance: 'none', margin: 0 } }}
                      inputProps={{ style: { fontWeight: 800, textAlign: 'center', fontSize: '0.8rem' } }}
                    />
                  </Grid>

                  <Grid item xs={4} sm={3} md={1.2}>
                    <TextField
                      fullWidth size="small" label={`Price (${getCurrencySymbol()})`} placeholder="0.00"
                      value={serviceInput.price}
                      onChange={(e) => setServiceInput({ ...serviceInput, price: e.target.value })}
                      inputProps={{ style: { fontWeight: 800, fontSize: '0.8rem' } }}
                    />
                  </Grid>

                  <Grid item xs={4} sm={3} md={1.4}>
                    <TextField
                      fullWidth size="small" type="number" placeholder="0"
                      label={serviceInput.discMode === 'AMT' ? `Disc ${getCurrencySymbol()}` : 'Disc %'}
                      value={serviceInput.discValue}
                      onChange={(e) => setServiceInput({ ...serviceInput, discValue: e.target.value })}
                      sx={DISC_FIELD_SX}
                      inputProps={{ min: 0, max: serviceInput.discMode === 'AMT' ? undefined : 100, style: { fontWeight: 800, textAlign: 'center', fontSize: '0.8rem', color: '#dc2626' } }}
                      InputProps={{
                        endAdornment: (
                          <InputAdornment position="end" sx={{ ml: 0.25 }}>
                            <DiscModeToggle
                              mode={serviceInput.discMode}
                              onChange={(mode) => setServiceInput({ ...serviceInput, discMode: mode })}
                            />
                          </InputAdornment>
                        ),
                      }}
                    />
                  </Grid>

                  {isTaxEnabled && serviceInput.serviceId && (
                  <Grid item xs={6} sm={3} md={0.9}>
                    {/* A Service Master service is taxed as the master says (Tax Applicable OFF =
                        0%) — the server applies the same, so it isn't editable here. */}
                    <Tooltip title="Tax for this service is set in Administration → Service Master" placement="top">
                      <TextField
                        fullWidth size="small" label={taxLabel} data-service-tax
                        value={serviceTaxLabel({ taxApplicable: Number(serviceInput.taxPercent) > 0, taxRate: serviceInput.taxPercent,
                          taxType: serviceInput.taxInclusive ? TAX_INCLUSIVE : 'EXCLUSIVE' })}
                        InputProps={{ readOnly: true }}
                        inputProps={{ style: { fontWeight: 900, textAlign: 'center', fontSize: '0.72rem' } }}
                      />
                    </Tooltip>
                  </Grid>
                  )}
                  {isTaxEnabled && !serviceInput.serviceId && (
                  <Grid item xs={6} sm={3} md={0.9}>
                    <Autocomplete
                      freeSolo
                      options={taxRateList().map(String)}
                      value={String(serviceInput.taxPercent ?? 0)}
                      onChange={(e, val) => setServiceInput({ ...serviceInput, taxPercent: val == null ? 0 : val })}
                      onInputChange={(e, val) => setServiceInput({ ...serviceInput, taxPercent: val })}
                      renderInput={(params) => (
                        <TextField {...params} fullWidth size="small" label={`${taxLabel} %`}
                          inputProps={{ ...params.inputProps, inputMode: 'decimal', style: { fontWeight: 900, textAlign: 'center', fontSize: '0.8rem' } }} />
                      )}
                    />
                  </Grid>
                  )}

                  <Grid item xs={6} sm={3} md={1.5}>
                    <Button
                      fullWidth variant="contained" size="small" color="primary"
                      onClick={handleAddService} startIcon={<AddIcon />}
                      sx={{ fontWeight: 900, py: 0.8, borderRadius: 2, textTransform: 'none', fontSize: '0.75rem', whiteSpace: 'nowrap' }}
                    >
                      + Add Service
                    </Button>
                  </Grid>
                </Grid>

                {/* Optional repair job card — collapsed by default so Fitting/Adjustment stay quick */}
                <Box sx={{ mt: 1 }}>
                  <FormControlLabel
                    control={<Checkbox size="small" checked={showServiceRepair} onChange={(e) => setShowServiceRepair(e.target.checked)} color="primary" />}
                    label={<Typography variant="caption" fontWeight={900} color="text.secondary">Add repair / job-card details (optional)</Typography>}
                  />
                  {showServiceRepair && (
                    <Grid container spacing={1} sx={{ mt: 0.2 }}>
                      <Grid item xs={12} sm={6} md={2.4}>
                        <TextField fullWidth size="small" label="Customer Item"
                          placeholder="e.g. Gold-rim frame"
                          value={serviceRepair.customerItem}
                          onChange={(e) => setServiceRepair({ ...serviceRepair, customerItem: e.target.value })}
                          inputProps={{ style: { fontSize: '0.8rem' } }} />
                      </Grid>
                      <Grid item xs={12} sm={6} md={3.2}>
                        <TextField fullWidth size="small" label="Problem Description"
                          placeholder="e.g. Broken hinge, loose temple"
                          value={serviceRepair.problemDescription}
                          onChange={(e) => setServiceRepair({ ...serviceRepair, problemDescription: e.target.value })}
                          inputProps={{ style: { fontSize: '0.8rem' } }} />
                      </Grid>
                      <Grid item xs={6} sm={4} md={2}>
                        <TextField fullWidth size="small" type="date" label="Est. Delivery"
                          InputLabelProps={{ shrink: true }}
                          value={serviceRepair.estimatedDelivery}
                          onChange={(e) => setServiceRepair({ ...serviceRepair, estimatedDelivery: e.target.value })}
                          inputProps={{ style: { fontSize: '0.8rem' } }} />
                      </Grid>
                      <Grid item xs={6} sm={4} md={2}>
                        <TextField fullWidth size="small" label="Technician"
                          value={serviceRepair.technician}
                          onChange={(e) => setServiceRepair({ ...serviceRepair, technician: e.target.value })}
                          inputProps={{ style: { fontSize: '0.8rem' } }} />
                      </Grid>
                      <Grid item xs={12} sm={4} md={2.2}>
                        <TextField select fullWidth size="small" label="Service Status"
                          value={serviceRepair.serviceStatus}
                          onChange={(e) => setServiceRepair({ ...serviceRepair, serviceStatus: e.target.value })}
                          SelectProps={{ style: { fontWeight: 800, fontSize: '0.8rem' } }}>
                          {SERVICE_STATUS_OPTIONS.map(s => <MenuItem key={s} value={s}>{s}</MenuItem>)}
                        </TextField>
                      </Grid>
                    </Grid>
                  )}
                </Box>
              </Box>
            )}

            {/* Selected product's DB details — item name, brand, stock — shown so staff can
                confirm they picked the right item before adding it to the bill (barcode, model
                no, color, size, brand ... are all searchable directly in the selector above). */}
            {selectedProductDetail && (
              <Box sx={{ mt: 1.2, p: 1, borderRadius: 2, bgcolor: '#ffffff', border: '1px dashed #93c5fd', display: 'flex', flexWrap: 'wrap', gap: 0.75, alignItems: 'center' }}>
                <Typography variant="caption" fontWeight={900} color="text.secondary" sx={{ mr: 0.5 }}>
                  SELECTED ITEM:
                </Typography>
                <Chip size="small" label={entryInput.item || selectedProductDetail.name} color="primary" sx={{ fontWeight: 800, fontSize: '0.7rem' }} />
                <Chip size="small" label={`Brand: ${selectedProductDetail.brand || 'Generic'}`} variant="outlined" sx={{ fontWeight: 700, fontSize: '0.7rem' }} />
                {(selectedProductDetail.supplier || selectedProductDetail.supplier_name) && (
                  <Chip size="small" label={`Supplier: ${selectedProductDetail.supplier || selectedProductDetail.supplier_name}`} variant="outlined" sx={{ fontWeight: 700, fontSize: '0.7rem' }} />
                )}
                {(selectedProductDetail.category || selectedProductDetail.type) && (
                  <Chip size="small" label={`Category: ${(selectedProductDetail.category || selectedProductDetail.type).toString().toUpperCase()}`} variant="outlined" sx={{ fontWeight: 700, fontSize: '0.7rem' }} />
                )}
                <Chip size="small" label={`Price: ${currencyPrefix()}${selectedProductDetail.price || selectedProductDetail.sellingPrice || 0}`} variant="outlined" sx={{ fontWeight: 700, fontSize: '0.7rem' }} />
                {selectedProductDetail.barcode && (
                  <Chip size="small" label={`Barcode: ${selectedProductDetail.barcode}`} variant="outlined" sx={{ fontWeight: 700, fontSize: '0.7rem' }} />
                )}
                {entryInput.modelNo && (
                  <Chip size="small" label={`Model: ${entryInput.modelNo}`} variant="outlined" sx={{ fontWeight: 700, fontSize: '0.7rem' }} />
                )}
                {entryInput.color && (
                  <Chip size="small" label={`Colour: ${entryInput.color}`} variant="outlined" sx={{ fontWeight: 700, fontSize: '0.7rem' }} />
                )}
                {entryInput.size && (
                  <Chip size="small" label={`Size: ${entryInput.size}`} variant="outlined" sx={{ fontWeight: 700, fontSize: '0.7rem' }} />
                )}
                {selectedProductDetail.sku && (
                  <Chip size="small" label={`SKU: ${selectedProductDetail.sku}`} variant="outlined" sx={{ fontWeight: 700, fontSize: '0.7rem' }} />
                )}
                {selectedProductDetail.hsn_code && (
                  <Chip size="small" label={`HSN: ${selectedProductDetail.hsn_code}`} variant="outlined" sx={{ fontWeight: 700, fontSize: '0.7rem' }} />
                )}
                {selectedProductDetail.rack && (
                  <Chip size="small" label={`Rack: ${selectedProductDetail.rack}`} variant="outlined" sx={{ fontWeight: 700, fontSize: '0.7rem' }} />
                )}
                {isTaxEnabled && (
                <Chip
                  size="small"
                  label={`${taxLabel}: ${entryInput.taxPercent || 0}%`}
                  color="warning"
                  variant="outlined"
                  sx={{ fontWeight: 700, fontSize: '0.7rem' }}
                />
                )}
              </Box>
            )}
          </Paper>


          {/* 🟢 PART 3: CENTER BILLING ITEMS DATA GRID */}
          <Card variant="outlined" sx={{ borderRadius: 3, overflow: 'hidden', mb: 1.5, borderColor: '#cbd5e1' }}>
            <TableContainer sx={{ maxHeight: 340 }}>
              <Table size="small" stickyHeader>
                <TableHead sx={{ bgcolor: '#0f172a' }}>
                  <TableRow>
                    <TableCell sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem' }}>Barcode</TableCell>
                    <TableCell sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem' }}>Item Description</TableCell>
                    {showStockCol && <TableCell align="center" sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem' }}>Stock</TableCell>}
                    <TableCell sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem' }}>Model No</TableCell>
                    <TableCell sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem' }}>Color</TableCell>
                    <TableCell sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem' }}>Size</TableCell>
                    <TableCell sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem' }}>Brand</TableCell>
                    <TableCell sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem' }}>Category</TableCell>
                    <TableCell sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem', minWidth: 264 }}>Unit · Power (Rx)</TableCell>
                    <TableCell align="center" sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem' }}>Qty</TableCell>
                    <TableCell align="right" sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem' }}>Price</TableCell>
                    <TableCell align="right" sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem' }}>Disc.</TableCell>
                    <TableCell align="right" sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem' }}>Gross</TableCell>
                    {isTaxEnabled && <TableCell align="right" sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem' }}>{taxLabel}</TableCell>}
                    <TableCell align="right" sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem' }}>Total</TableCell>
                    <TableCell align="center" sx={{ bgcolor: '#0f172a', color: '#ffffff', fontWeight: 900, py: 0.8, fontSize: '0.75rem' }}>Action</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {itemsList.length === 0 && !previewLine && searchMatches.length === 0 && serviceMatches.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={gridCols} align="center" sx={{ py: 4 }}>
                        <Typography variant="body2" color="text.secondary" fontWeight={600}>
                          Billing grid is blank. Search Products, Lenses &amp; Services in the Optical DB selector above — matches appear here — or enter details to add.
                        </Typography>
                      </TableCell>
                    </TableRow>
                  )}

                  {searchMatches.length > 0 && (
                    <TableRow sx={{ bgcolor: '#e0f2fe' }}>
                      <TableCell colSpan={gridCols} sx={{ py: 0.4, fontWeight: 900, fontSize: '0.68rem', letterSpacing: 0.5, color: '#0f172a' }}>
                        📦 PRODUCTS &amp; 👓 LENSES
                      </TableCell>
                    </TableRow>
                  )}

                  {searchMatches.map((p, i) => {
                    const src = matchEntries[i];
                    const line = computeEntryLine(src);
                    const stock = p.stock ?? p.qty;
                    const active = activeMatch === i;
                    const outOfStock = isOutOfStockMatch(src);
                    return (
                      <TableRow
                        key={`match-${p.id || p.barcode || src.item}`}
                        data-match-idx={i}
                        data-out-of-stock={outOfStock ? 'true' : undefined}
                        onMouseEnter={() => setMatchIndex(i)}
                        onClick={() => addMatch(src)}
                        sx={{
                          cursor: outOfStock ? 'not-allowed' : 'pointer',
                          bgcolor: outOfStock ? (active ? '#fecaca' : '#fef2f2') : (active ? '#bfdbfe' : '#f0f9ff'),
                          outline: active ? `2px solid ${outOfStock ? '#dc2626' : '#2563eb'}` : 'none', outlineOffset: -2,
                          '& td': { borderBottom: '1px dashed #bfdbfe' },
                        }}
                      >
                        <TableCell sx={{ fontWeight: 800, color: 'primary.main', fontSize: '0.8rem' }}>{src.barcode || '—'}</TableCell>
                        <TableCell sx={{ fontWeight: 700, fontSize: '0.8rem' }}>
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.6, flexWrap: 'wrap' }}>
                            <Chip label="MATCH" size="small" color="info" variant="outlined" sx={{ fontWeight: 900, height: 18, fontSize: '0.6rem' }} />
                            {src.item}
                            {(() => {
                              const offer = liveOffers.enabled ? offerForProduct(liveOffers.index, p) : null;
                              if (!offer) return null;
                              const left = offerUnitsLeft(offer, itemsList);
                              return (
                                <Tooltip title={`${offer.tag}${offer.end_date ? ` · until ${offer.end_date}` : ''}${offer.offer_barcode ? ` · scan ${offer.offer_barcode} to bill at the offer price` : ''}`}>
                                  <Chip size="small" icon={<DiscountIcon />} data-offer-badge="search"
                                    label={offerBadgeText(offer, { left: left === Infinity ? undefined : left })}
                                    color={left > 0 ? 'success' : 'default'}
                                    sx={{ height: 18, fontSize: '0.6rem', fontWeight: 900, '& .MuiChip-icon': { fontSize: 12 } }} />
                                </Tooltip>
                              );
                            })()}
                          </Box>
                          {(src.supplier || src.rack) && (
                            <Box sx={{ fontSize: '0.62rem', fontWeight: 700, color: 'text.secondary', mt: 0.2 }}>
                              {src.supplier ? `Supplier: ${src.supplier}` : ''}
                              {src.supplier && src.rack ? '  ·  ' : ''}
                              {src.rack ? `Rack: ${src.rack}` : ''}
                            </Box>
                          )}
                        </TableCell>
                        <TableCell align="center"><StockBadge stock={stock} lens={isLensMatch(src)} /></TableCell>
                        <TableCell sx={{ fontSize: '0.8rem' }}>{src.modelNo || '—'}</TableCell>
                        <TableCell sx={{ fontSize: '0.8rem' }}>{src.color || '—'}</TableCell>
                        <TableCell sx={{ fontSize: '0.8rem' }}>{src.size || '—'}</TableCell>
                        <TableCell sx={{ fontSize: '0.8rem' }}>{src.brand || '—'}</TableCell>
                        <TableCell sx={{ fontSize: '0.8rem' }}>
                          <Chip label={src.category} size="small" color="primary" variant="outlined" sx={{ fontWeight: 800, height: 20, fontSize: '0.65rem' }} />
                        </TableCell>
                        <TableCell sx={{ fontSize: '0.8rem', color: '#2563eb', fontWeight: 700 }}>
                          {isLensSource(src) ? <Box component="span" sx={{ fontSize: '0.68rem' }}>Both Eyes · 1 Pair (2 Lenses)</Box> : line.power}
                        </TableCell>
                        <TableCell align="center" sx={{ fontWeight: 900, fontSize: '0.85rem' }}>
                          {line.qty}{isLensSource(src) ? <Box component="span" sx={{ display: 'block', fontSize: '0.6rem', color: 'text.secondary' }}>Pair</Box> : null}
                        </TableCell>
                        <TableCell align="right" sx={{ fontWeight: 700, fontSize: '0.8rem' }}>
                          {formatCurrency(line.price)}{isLensSource(src) ? <Box component="span" sx={{ display: 'block', fontSize: '0.6rem', color: 'text.secondary' }}>per Pair</Box> : null}
                        </TableCell>
                        <TableCell align="right" sx={{ color: 'error.main', fontSize: '0.8rem' }}>{formatCurrency(line.disc)}</TableCell>
                        <TableCell align="right" sx={{ fontWeight: 700, fontSize: '0.8rem' }}>{formatCurrency(line.gross)}</TableCell>
                        {isTaxEnabled && <TableCell align="right" sx={{ fontSize: '0.8rem', color: '#0f766e' }}>{formatCurrency(line.tax)} ({line.taxPercent || 0}%)</TableCell>}
                        <TableCell align="right" sx={{ fontWeight: 900, color: 'primary.main', fontSize: '0.85rem' }}>{formatCurrency(line.total)}</TableCell>
                        <TableCell align="center">
                          <Tooltip title={outOfStock ? 'Out of stock — use + Add Item for a back-order' : isLensToOrderMatch(src) ? 'Add — lens to order from the supplier' : 'Add to bill'}>
                            <IconButton size="small" color={outOfStock ? 'error' : 'success'} data-add-match={i} onClick={(e) => { e.stopPropagation(); addMatch(src); }}>
                              {outOfStock ? <BlockIcon fontSize="small" /> : <AddIcon fontSize="small" />}
                            </IconButton>
                          </Tooltip>
                        </TableCell>
                      </TableRow>
                    );
                  })}

                  {serviceMatches.length > 0 && (
                    <TableRow sx={{ bgcolor: '#fef3c7' }}>
                      <TableCell colSpan={gridCols} sx={{ py: 0.4, fontWeight: 900, fontSize: '0.68rem', letterSpacing: 0.5, color: '#0f172a' }}>
                        🔧 SERVICES
                      </TableCell>
                    </TableRow>
                  )}

                  {serviceMatches.map((s, j) => {
                    const idx = searchMatches.length + j;
                    const src = matchEntries[idx];
                    const line = computeEntryLine(src);
                    const active = activeMatch === idx;
                    return (
                      <TableRow
                        key={`svc-${s.id || s.code || s.name}`}
                        data-match-idx={idx}
                        onMouseEnter={() => setMatchIndex(idx)}
                        onClick={() => addMatch(src)}
                        sx={{
                          cursor: 'pointer',
                          bgcolor: active ? '#fde68a' : '#fffbeb',
                          outline: active ? '2px solid #b45309' : 'none', outlineOffset: -2,
                          '& td': { borderBottom: '1px dashed #fcd34d' },
                        }}
                      >
                        <TableCell sx={{ fontWeight: 800, color: '#b45309', fontSize: '0.8rem' }}>{src.barcode || '—'}</TableCell>
                        <TableCell sx={{ fontWeight: 700, fontSize: '0.8rem' }}>
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.6, flexWrap: 'wrap' }}>
                            <Chip label="SERVICE" size="small" color="warning" variant="outlined" sx={{ fontWeight: 900, height: 18, fontSize: '0.6rem' }} />
                            {src.item}
                          </Box>
                        </TableCell>
                        <TableCell align="center"><StockBadge stock={null} /></TableCell>
                        <TableCell sx={{ fontSize: '0.8rem' }}>—</TableCell>
                        <TableCell sx={{ fontSize: '0.8rem' }}>—</TableCell>
                        <TableCell sx={{ fontSize: '0.8rem' }}>—</TableCell>
                        <TableCell sx={{ fontSize: '0.8rem' }}>SERVICE</TableCell>
                        <TableCell sx={{ fontSize: '0.8rem' }}>
                          <Chip label="SERVICE" size="small" color="warning" variant="outlined" sx={{ fontWeight: 800, height: 20, fontSize: '0.65rem' }} />
                        </TableCell>
                        <TableCell sx={{ fontSize: '0.8rem', color: '#92400e', fontWeight: 700 }}>{s.description || '—'}</TableCell>
                        <TableCell align="center" sx={{ fontWeight: 900, fontSize: '0.85rem' }}>{line.qty}</TableCell>
                        <TableCell align="right" sx={{ fontWeight: 700, fontSize: '0.8rem' }}>{formatCurrency(line.price)}</TableCell>
                        <TableCell align="right" sx={{ color: 'error.main', fontSize: '0.8rem' }}>{formatCurrency(line.disc)}</TableCell>
                        <TableCell align="right" sx={{ fontWeight: 700, fontSize: '0.8rem' }}>{formatCurrency(line.gross)}</TableCell>
                        {isTaxEnabled && <TableCell align="right" sx={{ fontSize: '0.8rem', color: '#0f766e' }}>{formatCurrency(line.tax)} ({line.taxPercent || 0}%)</TableCell>}
                        <TableCell align="right" sx={{ fontWeight: 900, color: '#b45309', fontSize: '0.85rem' }}>{formatCurrency(line.total)}</TableCell>
                        <TableCell align="center">
                          <Tooltip title="Add service to bill">
                            <IconButton size="small" color="success" onClick={(e) => { e.stopPropagation(); addMatch(src); }}>
                              <AddIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                        </TableCell>
                      </TableRow>
                    );
                  })}

                  {previewLine && (
                    <TableRow sx={{ bgcolor: '#eff6ff', '& td': { borderBottom: '2px solid #bfdbfe' } }}>
                      <TableCell sx={{ fontWeight: 800, color: 'primary.main', fontSize: '0.8rem' }}>
                        {previewSource.barcode || '—'}
                      </TableCell>
                      <TableCell sx={{ fontWeight: 700, fontSize: '0.8rem' }}>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.6, flexWrap: 'wrap' }}>
                          <Chip label="PREVIEW" size="small" color="info" sx={{ fontWeight: 900, height: 18, fontSize: '0.6rem' }} />
                          {previewSource.item}
                        </Box>
                        {(previewSource.supplier || previewSource.rack) && (
                          <Box sx={{ fontSize: '0.62rem', fontWeight: 700, color: 'text.secondary', mt: 0.2 }}>
                            {previewSource.supplier ? `Supplier: ${previewSource.supplier}` : ''}
                            {previewSource.supplier && previewSource.rack ? '  ·  ' : ''}
                            {previewSource.rack ? `Rack: ${previewSource.rack}` : ''}
                          </Box>
                        )}
                      </TableCell>
                      {showStockCol && <TableCell />}
                      <TableCell sx={{ fontSize: '0.8rem' }}>{previewSource.modelNo || '—'}</TableCell>
                      <TableCell sx={{ fontSize: '0.8rem' }}>{previewSource.color || '—'}</TableCell>
                      <TableCell sx={{ fontSize: '0.8rem' }}>{previewSource.size || '—'}</TableCell>
                      <TableCell sx={{ fontSize: '0.8rem' }}>{previewSource.brand || '—'}</TableCell>
                      <TableCell sx={{ fontSize: '0.8rem' }}>
                        <Chip label={previewSource.category} size="small" color="primary" variant="outlined" sx={{ fontWeight: 800, height: 20, fontSize: '0.65rem' }} />
                      </TableCell>
                      <TableCell sx={{ fontSize: '0.8rem', color: '#2563eb', fontWeight: 700 }}>
                        {isLensSource(previewSource) ? <Box component="span" sx={{ fontSize: '0.68rem' }}>Both Eyes · 1 Pair (2 Lenses)</Box> : previewLine.power}
                      </TableCell>
                      <TableCell align="center" sx={{ fontWeight: 900, fontSize: '0.85rem' }}>
                        {previewLine.qty}{isLensSource(previewSource) ? <Box component="span" sx={{ display: 'block', fontSize: '0.6rem', color: 'text.secondary' }}>Pair</Box> : null}
                      </TableCell>
                      <TableCell align="right" sx={{ fontWeight: 700, fontSize: '0.8rem' }}>
                        {formatCurrency(previewLine.price)}{isLensSource(previewSource) ? <Box component="span" sx={{ display: 'block', fontSize: '0.6rem', color: 'text.secondary' }}>per Pair</Box> : null}
                      </TableCell>
                      <TableCell align="right" sx={{ color: 'error.main', fontSize: '0.8rem' }}>
                        {formatCurrency(previewLine.disc)}{previewLine.disc ? ` (${previewLine.discPercent.toFixed(2)}%)` : ''}
                      </TableCell>
                      <TableCell align="right" sx={{ fontWeight: 700, fontSize: '0.8rem' }}>{formatCurrency(previewLine.gross)}</TableCell>
                      {isTaxEnabled && (
                      <TableCell align="right" sx={{ fontSize: '0.8rem', color: '#0f766e' }}>
                        {formatCurrency(previewLine.tax)} ({previewLine.taxPercent || 0}%)
                      </TableCell>
                      )}
                      <TableCell align="right" sx={{ fontWeight: 900, color: 'primary.main', fontSize: '0.85rem' }}>{formatCurrency(previewLine.total)}</TableCell>
                      <TableCell align="center">
                        <Tooltip title="Add to bill">
                          <IconButton size="small" color="success" onClick={() => { const id = handleAddItem(previewSource); if (id) focusGridQtySoon(id); }}>
                            <AddIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                        <Tooltip title="Clear selection">
                          <IconButton size="small" color="error" onClick={handleClearEntrySelection}>
                            <DeleteIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                      </TableCell>
                    </TableRow>
                  )}

                  {itemsList.map((row, rowIdx) => {
                      const isSvcRow = (row.itemType === 'SERVICE') || row.category === 'SERVICE';
                      const set = (field) => (val) => updateItemField(row.id, field, val);
                      const tidy = () => coerceItemRow(row.id);
                      // Only the pricing block is editable in-grid (Qty / Price / Disc % / Tax %).
                      // Everything descriptive is read-only here — use the 🗔 popup to change it.
                      const cellInput = (field, opts = {}) => (
                        <GridCellInput value={row[field]} onChange={set(field)} onBlur={tidy} {...opts} />
                      );
                      const belowCost = priceViolations[row.id];
                      const floorInfo = row.productId ? priceFloors.floors[row.productId] : null;
                      const rowOffer = isSvcRow ? null : offerForRow(row);
                      const offerPrice = rowOffer ? offerUnitPrice(row, { ...(floorInfo || {}), offer: rowOffer }) : null;
                      const offersOn = !!priceFloors.settings?.offers_enabled || liveOffers.enabled;
                      const onOffer = !!rowOffer && row.pricingOfferId === rowOffer.id;
                      const offerLeft = rowOffer ? offerUnitsLeft(rowOffer, itemsList, row.id) : Infinity;
                      const overOffer = onOffer && offerLeft < (parseInt(row.qty, 10) || 0);
                      return (
                      <TableRow key={row.id} data-item-row={row.id} data-below-cost={belowCost ? 'true' : undefined} hover sx={{ '&:nth-of-type(even)': { bgcolor: '#f8fafc' }, ...(isSvcRow ? { bgcolor: '#fffbeb' } : {}), ...(belowCost ? { bgcolor: '#fef2f2 !important', boxShadow: 'inset 4px 0 0 #dc2626' } : {}) }}>
                        <TableCell sx={{ fontWeight: 800, color: isSvcRow ? '#b45309' : 'primary.main', fontSize: '0.8rem' }}>{row.barcode}</TableCell>
                        <TableCell sx={{ fontWeight: 700, fontSize: '0.8rem' }}>
                          {row.item}
                          {showLineStatus && !isSvcRow && (() => {
                            const st = lineStatusFor(row);
                            return st && (
                              <Chip size="small" data-line-status={st.code} label={st.label} color={st.color}
                                variant={st.code === 'LENS_TO_ORDER' || st.code === 'OUT_OF_STOCK' ? 'filled' : 'outlined'}
                                sx={{ ml: 0.75, height: 18, fontSize: '0.6rem', fontWeight: 900, verticalAlign: 'middle' }} />
                            );
                          })()}
                          {!isSvcRow && (row.supplier || row.rack) && (
                            <Box sx={{ fontSize: '0.62rem', fontWeight: 700, color: 'text.secondary', mt: 0.2 }}>
                              {row.supplier ? `Supplier: ${row.supplier}` : ''}
                              {row.supplier && row.rack ? '  ·  ' : ''}
                              {row.rack ? `Rack: ${row.rack}` : ''}
                            </Box>
                          )}
                          {offersOn && !isSvcRow && (floorInfo || rowOffer) && (rowOffer ? (
                            <Tooltip title={[
                              `On Offer — ${rowOffer.tag}`,
                              offerPrice != null ? `offer price ${formatCurrency(offerPrice)}` : 'may sell at any price',
                              rowOffer.apply_to_all === false ? `${Math.max(0, offerLeft === Infinity ? 0 : offerLeft)} offer unit(s) left besides this line` : '',
                              rowOffer.end_date ? `until ${rowOffer.end_date}` : '',
                              onOffer ? 'sold on the offer — ✕ for the regular price' : 'click to sell this line on the offer',
                            ].filter(Boolean).join(' · ')}>
                              <Chip size="small" icon={<DiscountIcon />} data-offer-status="on"
                                data-offer-applied={onOffer ? 'true' : 'false'}
                                label={onOffer
                                  ? `Offer applied · ${rowOffer.tag}${offerPrice != null ? ` ${formatCurrency(offerPrice)}` : ''}${overOffer ? ` · only ${offerLeft} left` : ''}`
                                  : offerBadgeText(rowOffer, { left: offerLeft === Infinity ? undefined : offerLeft })}
                                color={overOffer ? 'warning' : 'success'}
                                variant={onOffer ? 'filled' : 'outlined'}
                                onClick={onOffer ? undefined : () => applyOfferToRow(row.id, rowOffer)}
                                onDelete={onOffer ? () => removeOfferFromRow(row.id) : undefined}
                                sx={{ mt: 0.3, height: 18, fontSize: '0.6rem', fontWeight: 800, '& .MuiChip-icon': { fontSize: 12 }, '& .MuiChip-deleteIcon': { fontSize: 13 } }} />
                            </Tooltip>
                          ) : (
                            <Chip size="small" data-offer-status="off" label="Not on Offer" variant="outlined"
                              sx={{ mt: 0.3, height: 18, fontSize: '0.6rem', fontWeight: 700, color: 'text.secondary', borderColor: '#cbd5e1' }} />
                          ))}
                        </TableCell>
                        {showStockCol && <TableCell />}
                        <TableCell sx={{ fontSize: '0.8rem' }}>{row.modelNo}</TableCell>
                        <TableCell sx={{ fontSize: '0.8rem' }}>{row.color}</TableCell>
                        <TableCell sx={{ fontSize: '0.8rem' }}>{row.size}</TableCell>
                        <TableCell sx={{ fontSize: '0.8rem' }}>{row.brand}</TableCell>
                        <TableCell sx={{ fontSize: '0.8rem' }}>
                          <Chip label={isSvcRow ? 'SERVICE' : row.category} size="small" color={isSvcRow ? 'warning' : 'primary'} variant="outlined" sx={{ fontWeight: 800, height: 20, fontSize: '0.65rem' }} />
                        </TableCell>
                        <TableCell sx={{ fontSize: '0.8rem', color: '#2563eb', fontWeight: 700 }}>
                          {row.lens ? (
                            <LensLineCell
                              lens={row.lens}
                              errors={lensErrorsFor(row)}
                              onUnit={(u, eye) => setLensUnit(row.id, u, eye)}
                              onEye={(e) => setLensEye(row.id, e)}
                              onEditRx={() => setEditDialogId(row.id)}
                              rowId={row.id}
                            />
                          ) : row.power}
                        </TableCell>
                        <TableCell align="center" sx={{ fontWeight: 900, fontSize: '0.85rem' }}>
                          {cellInput('qty', { type: 'number', width: 44, align: 'center', field: 'qty' })}
                          {row.lens && (
                            <Box component="span" data-lens-qty={row.id} sx={{ display: 'block', fontSize: '0.6rem', fontWeight: 800, color: '#1e3a8a', whiteSpace: 'nowrap' }}>
                              {unitWord(row.lens.sellingUnit, row.qty)} · {physicalQty(row.lens.sellingUnit, row.qty)} {physicalQty(row.lens.sellingUnit, row.qty) === 1 ? 'lens' : 'lenses'}
                            </Box>
                          )}
                        </TableCell>
                        <TableCell align="right" sx={{ fontWeight: 700, fontSize: '0.8rem', ...(belowCost ? { '& input': { color: '#dc2626', fontWeight: 900 }, '& .MuiInput-underline:before, & .MuiInput-underline:after': { borderBottomColor: '#dc2626' } } : {}) }}>
                          {cellInput('price', { type: 'number', width: 64, align: 'right' })}
                          {row.lens && (
                            <Box component="span" sx={{ display: 'block', fontSize: '0.6rem', fontWeight: 800, color: '#1e3a8a', whiteSpace: 'nowrap' }}>
                              per {unitWord(row.lens.sellingUnit)}
                            </Box>
                          )}
                          {belowCost && (
                            <Tooltip title={violationText(belowCost)}>
                              <Box component="span" data-price-floor={row.id} sx={{ display: 'block', fontSize: '0.6rem', fontWeight: 900, color: '#dc2626', whiteSpace: 'nowrap' }}>
                                Min {formatCurrency(belowCost.floorUnit)}
                              </Box>
                            </Tooltip>
                          )}
                        </TableCell>
                        <TableCell align="right" sx={{ color: 'error.main', fontSize: '0.8rem' }}>
                          {/* % of gross or a flat ₹ off — the chip switches the mode, the caption
                              always shows the discount in the OTHER unit so both are visible. */}
                          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 0.4 }}>
                            <DiscModeToggle mode={row.discMode} onChange={set('discMode')} />
                            {cellInput('discValue', { type: 'number', width: 46, align: 'right' })}
                          </Box>
                          {(() => {
                            const parts = lineDiscParts[rowIdx] || { own: 0, bulk: 0, total: 0 };
                            const over = ownDiscountOverGross(row);
                            return (<>
                              <Box component="span" data-own-disc={row.id} sx={{ fontSize: '0.62rem', color: over ? '#dc2626' : 'text.secondary', fontWeight: over ? 900 : 400, display: 'block' }}>
                                {over
                                  ? `Max ${formatCurrency(row.gross || 0)}`
                                  : row.discMode === 'AMT'
                                    ? `${(row.discPercent || 0).toFixed(2)}%`
                                    : `${formatCurrency(parts.own)}`}
                              </Box>
                              {parts.bulk > 0 && (
                                <Tooltip title="From “Apply Discount to All Products”. Click × to take it off this line only.">
                                  <Chip size="small" data-bulk-disc={row.id} label={`+${formatCurrency(parts.bulk)} bulk`}
                                    onDelete={() => set('bulkDisc')(0)}
                                    sx={{ height: 16, mt: 0.25, fontSize: '0.58rem', fontWeight: 800, bgcolor: '#fef3c7', color: '#92400e', '& .MuiChip-deleteIcon': { fontSize: 12, color: '#92400e' } }} />
                                </Tooltip>
                              )}
                              {parts.bulk > 0 && (
                                <Box component="span" data-final-disc={row.id} sx={{ fontSize: '0.62rem', fontWeight: 900, color: 'error.main', display: 'block' }}>
                                  = {formatCurrency(parts.total)}
                                </Box>
                              )}
                            </>);
                          })()}
                        </TableCell>
                        <TableCell align="right" sx={{ fontWeight: 700, fontSize: '0.8rem' }}>{formatCurrency(row.gross || 0)}</TableCell>
                        {isTaxEnabled && (
                        <TableCell align="right" sx={{ fontSize: '0.8rem', color: '#0f766e' }}>
                          {isSvcRow && row.serviceId
                            ? (<Tooltip title="Set in Service Master"><Box component="span" data-service-tax-cell sx={{ fontWeight: 800 }}>{`${row.taxPercent || 0}%${row.taxInclusive ? ' incl.' : ''}`}</Box></Tooltip>)
                            : cellInput('taxPercent', { type: 'number', width: 44, align: 'right' })}
                          <Box component="span" sx={{ fontSize: '0.62rem', color: 'text.secondary', display: 'block' }}>{formatCurrency(row.tax || 0)}</Box>
                        </TableCell>
                        )}
                        <TableCell align="right" sx={{ fontWeight: 900, color: 'primary.main', fontSize: '0.85rem' }}>{formatCurrency(row.total || 0)}</TableCell>
                        <TableCell align="center" sx={{ whiteSpace: 'nowrap' }}>
                          <Tooltip title="Edit in a window">
                            <IconButton size="small" color="primary" onClick={() => setEditDialogId(row.id)}>
                              <WindowEditIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                          <IconButton size="small" color="error" onClick={() => handleRemoveItem(row.id)}>
                            <DeleteIcon fontSize="small" />
                          </IconButton>
                        </TableCell>
                      </TableRow>
                      );
                  })}
                </TableBody>
              </Table>
            </TableContainer>
            {/* Apply Discount to All Products — one entry, written into every eligible product
                line's discount (each line stays editable). Apply again = replace, never add. */}
            {itemsList.length > 0 && (
              <Box data-bulk-discount-panel sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, px: 1.5, py: 1, borderTop: '1px solid #e2e8f0', bgcolor: '#fffbeb' }}>
                <Typography variant="caption" fontWeight={900} sx={{ color: '#92400e', mr: 0.5 }}>
                  Apply Discount to All Products
                </Typography>
                <ToggleButtonGroup size="small" exclusive value={bulkMethod}
                  onChange={(_, v) => { if (v) setBulkMethod(v); }}
                  sx={{ '& .MuiToggleButton-root': { py: 0.25, px: 1, fontSize: '0.68rem', fontWeight: 800, textTransform: 'none' } }}>
                  <ToggleButton value={BULK_PER_LINE} data-bulk-method="per-line">
                    <Tooltip title={`The amount comes off EACH product line (10 lines × ${formatCurrency(100)} = ${formatCurrency(1000)} off).`}><span>Same per product</span></Tooltip>
                  </ToggleButton>
                  <ToggleButton value={BULK_DISTRIBUTE} data-bulk-method="distribute">
                    <Tooltip title={`The amount is ONE total, shared over the product lines in proportion to their amounts (${formatCurrency(1000)} in all).`}><span>Split one total</span></Tooltip>
                  </ToggleButton>
                </ToggleButtonGroup>
                <TextField size="small" placeholder="0.00" value={bulkAmount}
                  label={bulkMethod === BULK_DISTRIBUTE ? 'Total discount' : 'Discount per product'}
                  onChange={(e) => setBulkAmount(cleanAmountInput(e.target.value))}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); applyBulkDiscount(); } }}
                  InputProps={{ startAdornment: <InputAdornment position="start">{getCurrencySymbol()}</InputAdornment> }}
                  inputProps={{ inputMode: 'decimal', 'data-ns-field': 'bulk-discount', 'aria-label': 'Bulk discount amount', style: { width: 80, fontWeight: 800, padding: '4px 6px', fontSize: '0.8rem' } }}
                  sx={{ bgcolor: '#fff' }}
                />
                <Button size="small" variant="contained" color="warning" data-bulk-apply
                  disabled={!bulkEligibleCount || !(parseFloat(bulkAmount) > 0)}
                  onClick={applyBulkDiscount} sx={{ fontWeight: 800, textTransform: 'none' }}>
                  {bulkApplied || bulkDiscountTotal > 0 ? 'Re-apply (replaces)' : 'Apply'}
                </Button>
                <Button size="small" variant="outlined" color="inherit" data-bulk-clear
                  disabled={!(bulkDiscountTotal > 0) && !bulkApplied}
                  onClick={clearBulkDiscount} sx={{ fontWeight: 800, textTransform: 'none' }}>
                  Clear
                </Button>
                <Typography variant="caption" data-bulk-status sx={{ color: '#92400e', fontWeight: 700 }}>
                  {bulkDiscountTotal > 0
                    ? `Bulk discount on bill: ${formatCurrency(bulkDiscountTotal)}${bulkApplied
                      ? (bulkApplied.method === BULK_DISTRIBUTE
                        ? ` (${formatCurrency(bulkApplied.amount)} split over ${bulkApplied.lineIds.length} line(s))`
                        : ` (${formatCurrency(bulkApplied.amount)} × ${bulkApplied.lineIds.length} line(s))`)
                      : ''}`
                    : `${bulkEligibleCount} product line(s) eligible · services and zero-price lines are left out`}
                  {bulkMissingCount > 0 && ` · ${bulkMissingCount} line(s) not included — Re-apply to include`}
                </Typography>
              </Box>
            )}
            {violationRows.length > 0 && (
              <Alert severity="error" icon={<PriceLockIcon />} data-price-lock-banner sx={{ m: 1.5, borderRadius: 2, fontWeight: 600 }}>
                <b>Selling price cannot be less than the cost price.</b>{' '}
                {violationRows.map(r => `${r.item}: ${violationText(priceViolations[r.id])}`).join(' · ')}.
                {' '}Change the price — or a manager must approve it when you complete the sale.
              </Alert>
            )}
          </Card>

          <PriceApprovalDialog
            open={!!priceApproval}
            lines={priceApproval?.lines || []}
            canSelfApprove={priceFloors.canOverride}
            onResolve={(value) => { priceApproval?.resolve(value); setPriceApproval(null); }}
          />

          {/* Popup editor — same live row data as the inline ✏️, just in a window */}
          <Dialog open={!!editDialogRow} onClose={closeEditDialog} maxWidth={editDialogRow?.lens ? 'md' : 'sm'} fullWidth PaperProps={{ sx: { borderRadius: 3 } }}>
            <DialogTitle sx={{ fontWeight: 800 }}>Edit Item — {editDialogRow?.item}</DialogTitle>
            {editDialogRow && (() => {
              const isSvc = (editDialogRow.itemType === 'SERVICE') || editDialogRow.category === 'SERVICE';
              const fld = (field) => (e) => updateItemField(editDialogId, field, e.target.value);
              return (
                <DialogContent>
                  <Stack spacing={2} sx={{ mt: 1 }}>
                    <Typography variant="caption" fontWeight={900} color="text.secondary">ITEM DETAILS</Typography>
                    <Grid container spacing={2}>
                      <Grid item xs={12} sm={8}>
                        <TextField fullWidth size="small" label="Item Description" value={editDialogRow.item || ''} onChange={fld('item')} />
                      </Grid>
                      <Grid item xs={12} sm={4}>
                        <TextField fullWidth size="small" label="Barcode" value={editDialogRow.barcode || ''} onChange={fld('barcode')} />
                      </Grid>
                      <Grid item xs={6} sm={4}>
                        <TextField fullWidth size="small" label="Model No" value={editDialogRow.modelNo || ''} onChange={fld('modelNo')} />
                      </Grid>
                      <Grid item xs={6} sm={4}>
                        <TextField fullWidth size="small" label="Color" value={editDialogRow.color || ''} onChange={fld('color')} />
                      </Grid>
                      <Grid item xs={6} sm={4}>
                        <TextField fullWidth size="small" label="Size" value={editDialogRow.size || ''} onChange={fld('size')} />
                      </Grid>
                      <Grid item xs={6} sm={4}>
                        <TextField fullWidth size="small" label="Brand" value={editDialogRow.brand || ''} onChange={fld('brand')} />
                      </Grid>
                      <Grid item xs={6} sm={4}>
                        <TextField fullWidth size="small" label="Category" value={editDialogRow.category || ''} onChange={fld('category')} />
                      </Grid>
                      <Grid item xs={6} sm={4}>
                        {editDialogRow.lens ? (
                          <TextField fullWidth size="small" label="Power (from the prescription below)" value={editDialogRow.power || ''}
                            InputProps={{ readOnly: true }} />
                        ) : (
                          <TextField fullWidth size="small" label="Power" value={editDialogRow.power || ''} onChange={fld('power')} />
                        )}
                      </Grid>
                      {!isSvc && (
                        <>
                          <Grid item xs={6} sm={6}>
                            <TextField fullWidth size="small" label="Supplier" value={editDialogRow.supplier || ''} onChange={fld('supplier')} />
                          </Grid>
                          <Grid item xs={6} sm={6}>
                            <TextField fullWidth size="small" label="Rack No" value={editDialogRow.rack || ''} onChange={fld('rack')} />
                          </Grid>
                        </>
                      )}
                    </Grid>

                    {editDialogRow.lens && (() => {
                      const lens = editDialogRow.lens;
                      const isPiece = lens.sellingUnit === PIECE;
                      const errors = lensErrorsFor(editDialogRow);
                      const rowId = editDialogRow.id;
                      const eyeRow = (key, label, color) => {
                        const eye = lens.rx?.[key] || {};
                        const off = isPiece && lens.eye !== (key === 're' ? RE : LE);
                        const cell = (field, ph, width, dioptre) => (
                          <TableCell sx={{ p: 0.4 }}>
                            <TextField size="small" value={eye[field] ?? ''} placeholder={ph} disabled={off}
                              onChange={(e) => setLensRx(rowId, key, field, e.target.value)}
                              onBlur={dioptre ? (e) => { const f = formatDioptre(e.target.value); if (f !== e.target.value) setLensRx(rowId, key, field, f); } : undefined}
                              inputProps={{ 'data-lens-rx': `${key}-${field}`, style: { textAlign: 'center', fontWeight: 800, fontSize: '0.82rem', padding: '5px', width } }} />
                          </TableCell>
                        );
                        return (
                          <TableRow sx={{ opacity: off ? 0.45 : 1 }}>
                            <TableCell sx={{ fontWeight: 900, color, whiteSpace: 'nowrap', fontSize: '0.78rem' }}>{label}</TableCell>
                            {cell('sph', '-2.50', 62, true)}
                            {cell('cyl', '-0.75', 62, true)}
                            {cell('axis', '90', 44)}
                            {cell('add', '+2.00', 58, true)}
                            {cell('prism', '0.5', 44)}
                            <TableCell sx={{ p: 0.4 }}>
                              <TextField select size="small" value={eye.base || ''} disabled={off}
                                onChange={(e) => setLensRx(rowId, key, 'base', e.target.value)}
                                SelectProps={{ displayEmpty: true, style: { fontSize: '0.78rem', fontWeight: 800, minWidth: 64 } }}>
                                <MenuItem value="">—</MenuItem>
                                {BASE_OPTIONS.map(b => <MenuItem key={b} value={b}>{b}</MenuItem>)}
                              </TextField>
                            </TableCell>
                          </TableRow>
                        );
                      };
                      return (
                        <>
                          <Divider />
                          <Typography variant="caption" fontWeight={900} color="text.secondary">LENS TYPE & PRESCRIPTION</Typography>
                          <RadioGroup row value={lens.sellingUnit} onChange={(e) => setLensUnit(rowId, e.target.value)}>
                            <FormControlLabel value={PAIR} control={<Radio size="small" />}
                              label={<Typography variant="body2" fontWeight={800}>Both Eyes – 1 Pair (2 Lenses)</Typography>} />
                            <FormControlLabel value={PIECE} control={<Radio size="small" />}
                              label={<Typography variant="body2" fontWeight={800}>Single Lens – 1 Piece</Typography>} />
                          </RadioGroup>
                          {isPiece && (
                            <RadioGroup row value={lens.eye || ''} onChange={(e) => setLensEye(rowId, e.target.value)}>
                              <Typography variant="body2" fontWeight={800} sx={{ alignSelf: 'center', mr: 1.5 }}>Eye:</Typography>
                              <FormControlLabel value={RE} control={<Radio size="small" />} label={<Typography variant="body2" fontWeight={800}>Right (RE / OD)</Typography>} />
                              <FormControlLabel value={LE} control={<Radio size="small" />} label={<Typography variant="body2" fontWeight={800}>Left (LE / OS)</Typography>} />
                            </RadioGroup>
                          )}
                          <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2 }}>
                            <Table size="small">
                              <TableHead sx={{ bgcolor: '#f1f5f9' }}>
                                <TableRow>
                                  {['Eye', 'SPH', 'CYL', 'AXIS', 'ADD', 'PRISM', 'BASE'].map(h => (
                                    <TableCell key={h} align={h === 'Eye' ? 'left' : 'center'} sx={{ fontWeight: 900, fontSize: '0.72rem', py: 0.5 }}>{h}</TableCell>
                                  ))}
                                </TableRow>
                              </TableHead>
                              <TableBody>
                                {eyeRow('re', 'Right (RE / OD)', '#2563eb')}
                                {eyeRow('le', 'Left (LE / OS)', '#059669')}
                              </TableBody>
                            </Table>
                          </TableContainer>
                          <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                            <Button size="small" variant="outlined" onClick={() => relinkLensRx(rowId)} sx={{ textTransform: 'none', fontWeight: 800 }}>
                              Use the patient prescription (Rx grid)
                            </Button>
                            <Typography variant="caption" color="text.secondary" fontWeight={700}>
                              {lens.rxLinked ? 'Following the prescription grid.' : `Prescription: ${lens.rxSource || 'entered on this line'}.`}
                              {' '}Unentered values stay blank — they are never taken as 0.
                            </Typography>
                          </Stack>
                          {errors.length > 0 && (
                            <Alert severity="warning" sx={{ py: 0.25 }}>
                              {errors.map((e, i) => <div key={i}>{e}</div>)}
                            </Alert>
                          )}
                          <Alert severity="info" icon={false} sx={{ py: 0.25, fontWeight: 700 }}>
                            Quantity: <b>{qtyLabel(lens.sellingUnit, editDialogRow.qty)}</b> · Unit price: <b>{money2(editDialogRow.price)} per {unitWord(lens.sellingUnit)}</b>
                            {lens.pricing && <> (configured: {priceBasis(lens.pricing, lens.sellingUnit)})</>}
                            {lens.pricing && <> · Stock: {stockHint(lens.sellingUnit, editDialogRow.qty, lens.pricing.stockUnit)}</>}
                          </Alert>
                        </>
                      );
                    })()}

                    <Divider />
                    <Typography variant="caption" fontWeight={900} color="text.secondary">PRICING</Typography>
                    <Grid container spacing={2}>
                      <Grid item xs={6}>
                        <TextField fullWidth size="small" type="number" value={editDialogRow.qty} onChange={fld('qty')}
                          label={editDialogRow.lens ? `Qty (${unitWord(editDialogRow.lens.sellingUnit, 2)})` : 'Qty'}
                          helperText={editDialogRow.lens ? qtyLabel(editDialogRow.lens.sellingUnit, editDialogRow.qty) : undefined} />
                      </Grid>
                      <Grid item xs={6}>
                        <TextField fullWidth size="small" type="number" value={editDialogRow.price} onChange={fld('price')}
                          label={editDialogRow.lens ? `Price per ${unitWord(editDialogRow.lens.sellingUnit)} (${getCurrencySymbol()})` : `Price (${getCurrencySymbol()})`} />
                      </Grid>
                      <Grid item xs={6}>
                        <TextField
                          fullWidth size="small" type="number"
                          label={editDialogRow.discMode === 'AMT' ? `Discount ${getCurrencySymbol()} (flat)` : 'Discount % (of gross)'}
                          value={editDialogRow.discValue ?? editDialogRow.discPercent ?? 0}
                          onChange={fld('discValue')}
                          inputProps={{ min: 0, max: editDialogRow.discMode === 'AMT' ? undefined : 100 }}
                          InputProps={{
                            endAdornment: (
                              <InputAdornment position="end">
                                <DiscModeToggle
                                  mode={editDialogRow.discMode}
                                  size="md"
                                  onChange={(mode) => updateItemField(editDialogRow.id, 'discMode', mode)}
                                />
                              </InputAdornment>
                            ),
                          }}
                        />
                      </Grid>
                      {isTaxEnabled && (
                      <Grid item xs={6}>
                        <TextField select fullWidth size="small" label={`${taxLabel} %`} value={editDialogRow.taxPercent} onChange={fld('taxPercent')}
                          disabled={Boolean(editDialogRow.serviceId && editDialogRow.itemType === 'SERVICE')}
                          helperText={editDialogRow.serviceId && editDialogRow.itemType === 'SERVICE' ? 'Set in Service Master' : undefined}>
                          {taxSlabItems(editDialogRow.taxPercent)}
                        </TextField>
                      </Grid>
                      )}
                    </Grid>

                    <Box sx={{ display: 'flex', justifyContent: 'space-between', bgcolor: '#f8fafc', borderRadius: 2, p: 1.2 }}>
                      <Typography variant="body2" fontWeight={700} color="text.secondary">
                        Gross {formatCurrency(editDialogRow.gross || 0)} · Disc {formatCurrency(editDialogRow.disc || 0)} ({(editDialogRow.discPercent || 0).toFixed(2)}%{(parseFloat(editDialogRow.bulkDisc) || 0) > 0 ? ` own + ${formatCurrency(editDialogRow.disc - resolveOwnDiscount(editDialogRow, editDialogRow.gross || 0).disc)} bulk` : ''}) · Tax {formatCurrency(editDialogRow.tax || 0)}
                      </Typography>
                      <Typography variant="body2" fontWeight={900} color="primary.main">
                        Total {formatCurrency(editDialogRow.total || 0)}
                      </Typography>
                    </Box>
                  </Stack>
                </DialogContent>
              );
            })()}
            <DialogActions sx={{ p: 2 }}>
              <Button variant="contained" onClick={closeEditDialog}>Done</Button>
            </DialogActions>
          </Dialog>

          {/* 🟢 PART 3 FOOTER: BOTTOM MULTI-PAYMODE, CRM TOGGLES & SUMMARY FOOTER */}
          <Paper variant="outlined" sx={{ p: 1.8, borderRadius: 3, bgcolor: '#f8fafc', borderColor: '#cbd5e1' }}>
            <Grid container spacing={1.5} alignItems="center">
              
              {/* Box 1: Quantities & Item Price Breakdown */}
              <Grid item xs={12} sm={6} md={2.4}>
                <Paper variant="outlined" sx={{ p: 1.2, borderRadius: 2, bgcolor: '#ffffff' }}>
                  <Grid container spacing={0.8}>
                    <Grid item xs={6}><Typography variant="caption" color="text.secondary" fontWeight={700}>Total Qty</Typography></Grid>
                    <Grid item xs={6}><Typography variant="body2" fontWeight={900} align="right">{totalQty}</Typography></Grid>
                    
                    <Grid item xs={6}><Typography variant="caption" color="text.secondary" fontWeight={700}>Gross Amount</Typography></Grid>
                    <Grid item xs={6}><Typography variant="body2" fontWeight={900} align="right">{billFigure(grossTotal)}</Typography></Grid>

                    {/* The three parts of Gross Discount (Box 2) — each counted once. */}
                    <Grid item xs={6}><Typography variant="caption" color="text.secondary" fontWeight={700}>Product Discount</Typography></Grid>
                    <Grid item xs={6}><Typography variant="body2" fontWeight={900} color="error.main" align="right" data-summary="product-discount">{billFigure(productDiscountTotal)}</Typography></Grid>

                    <Grid item xs={6}><Typography variant="caption" color="text.secondary" fontWeight={700}>Bulk Discount</Typography></Grid>
                    <Grid item xs={6}><Typography variant="body2" fontWeight={900} color="error.main" align="right" data-summary="bulk-discount">{billFigure(bulkDiscountTotal)}</Typography></Grid>

                    {billDiscount > 0 && (<>
                    <Grid item xs={6}><Typography variant="caption" color="text.secondary" fontWeight={700}>Coupon / Bill</Typography></Grid>
                    <Grid item xs={6}><Typography variant="body2" fontWeight={900} color="error.main" align="right" data-summary="bill-discount">{billFigure(billDiscount)}</Typography></Grid>
                    </>)}

                    {isTaxEnabled && (<>
                    <Grid item xs={6}><Typography variant="caption" color="text.secondary" fontWeight={700}>Tax ({taxLabel})</Typography></Grid>
                    <Grid item xs={6}><Typography variant="body2" fontWeight={900} sx={{ color: '#0f766e' }} align="right">{billFigure(totalTax)}</Typography></Grid>
                    </>)}
                  </Grid>
                </Paper>
              </Grid>

              {/* Box 2: Net Payable, Advance Paid (sum of the pay modes) & Balance */}
              <Grid item xs={12} sm={6} md={2.4}>
                <Paper variant="outlined" sx={{ p: 1.2, borderRadius: 2, bgcolor: '#ffffff', borderLeft: '4px solid #2563eb' }}>
                  <Grid container spacing={0.8}>
                    <Grid item xs={6}><Typography variant="caption" color="text.secondary" fontWeight={700}>Gross Total</Typography></Grid>
                    <Grid item xs={6}><Typography variant="body2" fontWeight={800} align="right" data-summary="gross-total">{billFigure(grossTotal)}</Typography></Grid>

                    {/* Product (own + bulk) discounts on the lines, then any coupon / bill discount. */}
                    {itemDiscounts > 0 && (<>
                    <Grid item xs={6}><Typography variant="caption" color="text.secondary" fontWeight={700}>Product Disc.</Typography></Grid>
                    <Grid item xs={6}><Typography variant="body2" fontWeight={800} color="error.main" align="right" data-summary="line-discount">−{billFigure(itemDiscounts)}</Typography></Grid>
                    </>)}

                    {billDiscount > 0 && (<>
                    <Grid item xs={6}><Typography variant="caption" color="text.secondary" fontWeight={700}>Coupon / Bill Disc.</Typography></Grid>
                    <Grid item xs={6}><Typography variant="body2" fontWeight={800} color="error.main" align="right" data-summary="bill-discount-net">−{billFigure(billDiscount)}</Typography></Grid>
                    </>)}

                    <Grid item xs={6}><Typography variant="caption" fontWeight={900} color="primary.main">Net Payable</Typography></Grid>
                    <Grid item xs={6}><Typography variant="body2" fontWeight={900} color="primary.main" align="right" data-summary="net-payable">{billFigure(netTotal)}</Typography></Grid>

                    {/* Typed as a total; the pay-mode table shows how it splits (whatever Card / UPI /
                        Bank don't hold goes under Cash). */}
                    <Grid item xs={6}><Typography variant="caption" color="text.secondary" fontWeight={700}>Total Paid</Typography></Grid>
                    <Grid item xs={6}>
                      <Tooltip title="Total paid now (advance). Card / UPI / Bank amounts in the pay-mode table are kept; the rest goes under Cash." placement="top">
                        <TextField
                          size="small" placeholder="0.00"
                          value={advanceDraft ?? (totalPaidAmount > 0 ? totalPaidAmount.toFixed(2) : '')}
                          onFocus={(e) => { setAdvanceDraft(totalPaidAmount > 0 ? totalPaidAmount.toFixed(2) : ''); e.target.select(); }}
                          onChange={(e) => setAdvanceDraft(cleanAmountInput(e.target.value))}
                          onBlur={commitAdvanceDraft}
                          onKeyDown={(e) => { if (e.key === 'Enter') e.target.blur(); }}
                          inputProps={{ inputMode: 'decimal', 'aria-label': 'Advance Paid', 'data-ns-field': 'advance', style: { textAlign: 'right', fontWeight: 800, padding: '2px', fontSize: '0.8rem', color: '#15803d' } }}
                        />
                      </Tooltip>
                    </Grid>

                    {receivedLater > 0 && (<>
                    <Grid item xs={6}><Typography variant="caption" color="text.secondary" fontWeight={700} title="Received after this bill was made: later payments, and advances or credit notes applied to it">Received later</Typography></Grid>
                    <Grid item xs={6}><Typography variant="body2" fontWeight={800} color="success.main" align="right" data-summary="received-later">{billFigure(receivedLater)}</Typography></Grid>
                    </>)}

                    <Grid item xs={6}><Typography variant="caption" fontWeight={900} color="error.main">Balance Due</Typography></Grid>
                    <Grid item xs={6}><Typography variant="body2" fontWeight={900} color="error.main" align="right" data-summary="balance-due">{billFigure(balanceDue)}</Typography></Grid>
                  </Grid>
                </Paper>
              </Grid>

              {/* Box 3: Coupon & Multi Paymode Toggle */}
              <Grid item xs={12} sm={6} md={2.4}>
                <Paper variant="outlined" sx={{ p: 1.2, borderRadius: 2, bgcolor: '#ffffff' }}>
                  <TextField 
                    fullWidth size="small" label="Coupon Code" placeholder="e.g. OPTICAL10"
                    value={couponCode} onChange={(e) => handleCouponChange(e.target.value)}
                    sx={{ mb: 1 }}
                    inputProps={{ 'data-ns-field': 'coupon', style: { fontWeight: 800, fontSize: '0.8rem' } }}
                  />
                  <Button
                    fullWidth variant="contained" size="small"
                    onClick={() => {
                      // Quick-fills whatever Card / UPI / Bank don't cover into Cash, so staff
                      // don't have to do the subtraction by hand.
                      // (prev, not the render's multiPay: an Advance Paid edit may commit on this
                      // same click, as the box blurs.)
                      if (cashUnpaid) return;
                      setMultiPay(prev => {
                        const remaining = round2(Math.max(0, netTotal -
                          payAmount(prev.cards) - payAmount(prev.gpay) - payAmount(prev.bank)));
                        return { ...prev, cash: remaining > 0 ? remaining.toFixed(2) : '' };
                      });
                    }}
                    sx={{ bgcolor: '#0f172a', color: '#facc15', fontWeight: 900, textTransform: 'none', py: 0.6 }}
                  >
                    Multi Paymode
                  </Button>
                </Paper>
              </Grid>

              {/* Box 4: Multi Pay Mode Table */}
              <Grid item xs={12} sm={6} md={2.4}>
                <Paper variant="outlined" sx={{ borderRadius: 2, overflow: 'hidden', bgcolor: '#ffffff' }}>
                  <Table size="small">
                    <TableHead sx={{ bgcolor: '#f1f5f9' }}>
                      <TableRow>
                        <TableCell sx={{ fontWeight: 800, py: 0.3, fontSize: '0.68rem' }}>Pay Mode</TableCell>
                        <TableCell align="right" sx={{ fontWeight: 800, py: 0.3, fontSize: '0.68rem' }}>Paid</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {PAY_MODES.map(m => (
                        <React.Fragment key={m.key}>
                        <TableRow>
                          <TableCell sx={{ py: 0.2, fontSize: '0.72rem', fontWeight: 700, borderBottom: (m.key === 'cash' || (needsBank(m.label) && payAmount(effectivePay[m.key]) > 0)) ? 'none' : undefined }}>{m.caption}</TableCell>
                          <TableCell sx={{ p: 0.2, borderBottom: (m.key === 'cash' || (needsBank(m.label) && payAmount(effectivePay[m.key]) > 0)) ? 'none' : undefined }}>
                            <TextField
                              size="small" placeholder={m.key === 'cash' && cashUnpaid ? 'Unpaid' : '0.00'} value={effectivePay[m.key]}
                              disabled={m.key === 'cash' && cashUnpaid}
                              onChange={(e) => {
                                const value = cleanAmountInput(e.target.value);
                                setMultiPay(prev => ({ ...prev, [m.key]: value }));
                              }}
                              inputProps={{ inputMode: 'decimal', 'aria-label': `${m.caption} amount`, 'data-ns-field': `pay-${m.key}`, style: { textAlign: 'center', fontWeight: 800, padding: '2px', fontSize: '0.72rem' } }}
                            />
                          </TableCell>
                        </TableRow>
                        {(m.key === 'cash' || (needsBank(m.label) && payAmount(effectivePay[m.key]) > 0)) && (
                          <TableRow>
                            <TableCell colSpan={2} sx={{ pt: 0, pb: 0.4, px: 0.5 }}>
                              <PaymentModeDetails
                                compact method={m.label}
                                cashStatus={cashStatus} onCashStatusChange={setCashStatus}
                                bankAccount={payBanks[m.apiKey] || ''}
                                onBankAccountChange={(id) => setPayBanks(prev => ({ ...prev, [m.apiKey]: id || '' }))}
                                required
                                reference={payRefs[m.apiKey] || ''}
                                onReferenceChange={(v) => setPayRefs(prev => ({ ...prev, [m.apiKey]: v }))}
                              />
                            </TableCell>
                          </TableRow>
                        )}
                        </React.Fragment>
                      ))}
                    </TableBody>
                  </Table>
                </Paper>
              </Grid>

              {/* Box 5: Out Rx, Total Paid & Complete Button */}
              <Grid item xs={12} sm={12} md={2.4}>
                <Stack spacing={1}>
                  <Box sx={{ display: 'flex', gap: 1, justifyContent: 'space-between' }}>
                    <FormControlLabel control={<Checkbox size="small" checked={sendWhatsapp} onChange={(e) => setSendWhatsapp(e.target.checked)} color="success" />} label={<Typography variant="caption" fontWeight={800} color="success.main" title="Sharing is manual: after saving, press Alt + W or use Show Bill">WhatsApp 🟢</Typography>} />
                    <FormControlLabel control={<Checkbox size="small" checked={sendSms} onChange={(e) => setSendSms(e.target.checked)} color="primary" />} label={<Typography variant="caption" fontWeight={800}>SMS 🟢</Typography>} />
                  </Box>

                  <Box sx={{ px: 1 }}>
                    <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <Typography variant="caption" fontWeight={900}>Total Paid:</Typography>
                      <Typography variant="subtitle1" fontWeight={900} color="success.main">{billFigure(round2(totalPaidAmount + receivedLater))}</Typography>
                    </Box>
                    {changeDue > 0.009 ? (
                      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <Typography variant="caption" fontWeight={900} color="warning.dark">Change to Return:</Typography>
                        <Typography variant="subtitle1" fontWeight={900} color="warning.dark">{billFigure(changeDue)}</Typography>
                      </Box>
                    ) : (
                      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <Typography variant="caption" fontWeight={900} color="error.main">Balance Due:</Typography>
                        <Typography variant="subtitle1" fontWeight={900} color="error.main">{billFigure(balanceDue)}</Typography>
                      </Box>
                    )}
                    <Typography variant="caption" fontWeight={800} sx={{ display: 'block', textAlign: 'right', color: balanceDue <= 0.009 ? 'success.main' : 'warning.main' }}>
                      {paymentStatusLabel}
                    </Typography>
                  </Box>

                  <Button
                    fullWidth variant="outlined"
                    color="primary" size="small"
                    onClick={handleShowBill} startIcon={<BillIcon />}
                    sx={{ fontWeight: 900, py: 0.7, borderRadius: 2.5, textTransform: 'none' }}
                  >
                    Show Bill
                  </Button>

                  <Button
                    fullWidth variant="contained"
                    color={docType === 'Quotation' ? 'warning' : docType === 'Order' ? 'primary' : 'success'}
                    size="medium"
                    onClick={handleCompleteBilling} startIcon={<PrintIcon />} disabled={isSaving}
                    sx={{ fontWeight: 900, py: 1, borderRadius: 2.5, textTransform: 'none' }}
                  >
                    {isSaving ? 'Saving…' : `${completeLabel} (F10)`}
                  </Button>
                  {docType === 'Order' && (
                    <FormControlLabel
                      sx={{ m: 0, '& .MuiFormControlLabel-label': { fontSize: '0.72rem', fontWeight: 700 } }}
                      control={<Checkbox size="small" checked={autoPrintOrder} data-auto-print-order
                        onChange={(e) => { setAutoPrintOrder(e.target.checked); writeAutoPrintOrder(e.target.checked); }} />}
                      label="Auto-print Order / Rx after saving"
                    />
                  )}
                </Stack>
              </Grid>

            </Grid>
          </Paper>
        </Box>
      )}

      {/* MODE 2: 5-STEP GUIDED WIZARD MODE */}
      {viewMode === 'wizard' && (
        <Box>
          <Card elevation={0} sx={{ p: 2.5, mb: 3, border: '1px solid', borderColor: 'divider', borderRadius: 3, bgcolor: 'background.paper' }}>
            <Stepper activeStep={activeStep} alternativeLabel>
              {stepsList.map((step, idx) => (
                <Step key={step.label} onClick={() => setActiveStep(idx)} sx={{ cursor: 'pointer' }}>
                  <StepLabel StepIconProps={{ sx: { fontSize: '1.4rem' } }}>
                    <Typography variant="caption" fontWeight={activeStep === idx ? 800 : 600} color={activeStep === idx ? 'primary.main' : 'text.secondary'}>
                      {step.label}
                    </Typography>
                  </StepLabel>
                </Step>
              ))}
            </Stepper>
          </Card>

          <Grid container spacing={3}>
            <Grid item xs={12} lg={8.5}>
              {activeStep === 0 && (
                <Card elevation={0} sx={{ p: 3, border: '1px solid', borderColor: 'divider', borderRadius: 3 }}>
                  <Typography variant="h6" fontWeight={800} color="primary.main" gutterBottom>Step 1: Select Patient from Database</Typography>
                  <Box sx={{ mb: 2 }}>
                    <PatientSearchField
                      options={customerOptions}
                      value={selectedCustomerId}
                      onSelect={handlePatientPicked}
                      label="Search Registered Patient (Name / Test No / Patient ID)"
                      inputRef={firstFieldRef}
                    />
                  </Box>
                  <Button variant="contained" onClick={handleSaveCustomer} disabled={savingCustomer}>Save Patient</Button>
                </Card>
              )}

              {activeStep === 1 && (
                <Card elevation={0} sx={{ p: 3, border: '1px solid', borderColor: 'divider', borderRadius: 3 }}>
                  <Typography variant="h6" fontWeight={800} color="primary.main" gutterBottom>Step 2: Optical Prescription</Typography>
                  <Typography variant="body2" color="text.secondary">Rx Power details synced from optical examination or entered manually.</Typography>
                </Card>
              )}

              {activeStep === 2 && (
                <Card elevation={0} sx={{ p: 3, border: '1px solid', borderColor: 'divider', borderRadius: 3 }}>
                  <Typography variant="h6" fontWeight={800} color="primary.main" gutterBottom>Step 3: Spectacle Frame Selection</Typography>
                  <Typography variant="body2" color="text.secondary">Select frame from optical inventory items.</Typography>
                </Card>
              )}

              {activeStep === 3 && (
                <Card elevation={0} sx={{ p: 3, border: '1px solid', borderColor: 'divider', borderRadius: 3 }}>
                  <Typography variant="h6" fontWeight={800} color="primary.main" gutterBottom>Step 4: Lens & Coatings</Typography>
                  <Typography variant="body2" color="text.secondary">Select optical lens index and coating options.</Typography>
                </Card>
              )}

              {activeStep === 4 && (
                <Card elevation={0} sx={{ p: 3, border: '1px solid', borderColor: 'divider', borderRadius: 3 }}>
                  <Typography variant="h6" fontWeight={800} color="primary.main" gutterBottom>Step 5: Review & Billing Checkout</Typography>
                  <Stack direction="row" spacing={1.5}>
                    <Button variant="outlined" color="primary" startIcon={<BillIcon />} onClick={handleShowBill}>Show Bill</Button>
                    <Button variant="contained" color="success" onClick={handleCompleteBilling} disabled={isSaving}>{editingDoc ? `${completeLabel} & Print` : 'Complete Order & Print Invoice'}</Button>
                  </Stack>
                </Card>
              )}
            </Grid>

            {/* Live Cart Sidebar in Wizard Mode */}
            <Grid item xs={12} lg={3.5}>
              <Card elevation={0} sx={{ p: 2.5, border: '1px solid', borderColor: 'divider', borderRadius: 3 }}>
                <Typography variant="subtitle1" fontWeight={800} sx={{ mb: 2 }}><CartIcon /> Live Dispensing Cart</Typography>
                <Divider sx={{ mb: 2 }} />
                <Typography variant="caption" color="text.secondary">PATIENT:</Typography>
                <Typography variant="body2" fontWeight={800} sx={{ mb: 2 }}>{customerInput.name || 'No Patient Selected'}</Typography>
                <Typography variant="caption" color="text.secondary">TOTAL PAYABLE:</Typography>
                <Typography variant="h6" fontWeight={900} color="primary.main" sx={{ mb: 2 }}>{currencyPrefix()}{netTotal}</Typography>
                <Stack spacing={1}>
                  {activeStep < stepsList.length - 1 ? (
                    <Button variant="contained" fullWidth onClick={() => setActiveStep(prev => prev + 1)}>Next Step ➔</Button>
                  ) : (
                    <Button variant="contained" color="success" fullWidth onClick={handleCompleteBilling} disabled={isSaving}>{editingDoc ? completeLabel : 'Complete Order'}</Button>
                  )}
                  {activeStep > 0 && (
                    <Button variant="outlined" fullWidth onClick={() => setActiveStep(prev => prev - 1)}>⬅ Back</Button>
                  )}
                </Stack>
              </Card>
            </Grid>
          </Grid>
        </Box>
      )}

      </Box>

      {/* Post-completion lock card. Fixed to the viewport (not placed inside the form) so it's on
          screen wherever the page is scrolled — the Complete button that triggers it sits at the
          bottom of a long form. z-index is above the app bar/sidebar but below MUI modals (1300),
          so the print dialog that opens on completion still stacks on top of it. */}
      {lastCompletedOrder && (
          <Paper
            elevation={8}
            role="alertdialog"
            aria-labelledby="new-sale-locked-title"
            sx={{
              position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', zIndex: 1250,
              width: 'calc(100% - 32px)', maxWidth: 600, p: 3, borderRadius: 3,
              textAlign: 'center', border: '2px solid', borderColor: 'success.main',
            }}
          >
            <DoneIcon color="success" sx={{ fontSize: 48 }} />
            <Typography id="new-sale-locked-title" variant="h6" fontWeight={900}>
              {salesKindLabel(lastCompletedOrder.docType)} {lastCompletedOrder.isEdit ? 'Updated' : 'Saved'}
              {isDeliveredDoc(lastCompletedOrder) ? ' · Delivered' : ''}
            </Typography>
            <Typography variant="body2" fontWeight={800} color="primary.main">
              {lastCompletedOrder.invoiceNumber} · {lastCompletedOrder.customerName}
            </Typography>
            <Typography variant="h5" component="div" fontWeight={900} sx={{ my: 1 }}>
              {formatCurrency(Number(lastCompletedOrder.netTotal || 0))}
              {lastCompletedOrder.docType !== 'Quotation' && (
                <Chip
                  size="small"
                  label={lastCompletedOrder.paymentStatusLabel}
                  color={lastCompletedOrder.paymentStatusLabel === 'PAID' ? 'success' : lastCompletedOrder.paymentStatusLabel === 'UNPAID' ? 'error' : 'warning'}
                  sx={{ ml: 1, verticalAlign: 'middle', fontWeight: 800 }}
                />
              )}
            </Typography>
            {lastCompletedOrder.docType === 'Order' && !isDeliveredDoc(lastCompletedOrder) && (
              // Orders never promise a delivery time — placed, and the customer is told when it arrives.
              <Box sx={{ mb: 1.5, p: 1, borderRadius: 2, bgcolor: '#e0f2fe', border: '1px solid #7dd3fc' }}>
                <Typography variant="body2" fontWeight={800} color="#0369a1">{ORDER_PLACED_STATUS}</Typography>
                <Typography variant="caption" component="div" color="#0c4a6e">{ORDER_PLACED_NOTICE}</Typography>
              </Box>
            )}
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 2 }}>
              This bill is locked so it can't be changed by accident. Start the next sale to unlock the form.
            </Typography>

            <Button
              autoFocus fullWidth size="large" variant="contained" color="success"
              startIcon={<NewSaleIcon />}
              onClick={handleStartNewSale}
              sx={{ fontWeight: 900, py: 1.2, borderRadius: 2.5, textTransform: 'none', fontSize: '1rem' }}
            >
              Add New Details
              <Box
                component="kbd"
                sx={{
                  ml: 1, px: 0.75, borderRadius: 1, fontFamily: 'monospace', fontSize: '0.75rem', fontWeight: 800,
                  bgcolor: 'rgba(255,255,255,0.22)', border: '1px solid rgba(255,255,255,0.55)',
                }}
              >
                F2
              </Box>
            </Button>

            {/* Receipt PDF (ORDER / INVOICE / QUOTATION RECEIPT) + summary to the customer —
                Alt+W clicks it. A settled order (billed on delivery) sends the Delivered message. */}
            <Box data-ns-action="whatsapp-pdf" sx={{ mt: 1.5 }}>
              <SalesWhatsAppButton
                doc={lastCompletedOrder}
                label={`Send ${salesKindLabel(lastCompletedOrder.docType)} to WhatsApp (Alt+W)`}
              />
            </Box>

            <Button
              fullWidth size="small" variant="outlined" startIcon={<PrintIcon />}
              onClick={handleShowBill}
              sx={{ mt: 1, fontWeight: 800, textTransform: 'none' }}
            >
              Print {salesKindLabel(lastCompletedOrder.docType)} Receipt (A4 / A5 / Thermal / PDF)
            </Button>

            {/* Confirm the order, print it / its prescription, view the Rx — straight after saving. */}
            {lastCompletedOrder.docType !== 'Quotation' && isBackendUuid(lastCompletedOrder.id) && (
              <Box sx={{ mt: 1.5, textAlign: 'left' }} data-ns-saved-actions="1">
                <OrderPrintActions
                  variant="buttons"
                  order={{ ...lastCompletedOrder, invoice_number: lastCompletedOrder.invoiceNumber }}
                  onChanged={(inv) => setLastCompletedOrder((prev) => (prev ? { ...prev, orderStatus: inv.order_status || '' } : prev))}
                />
              </Box>
            )}

            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1.5 }}>
              Shortcut: <b>F2</b> or <b>Alt + N</b>
            </Typography>
          </Paper>
      )}

      {/* Orders → Convert to Invoice: collect the balance and bill the locked order. */}
      <OrderSettlementDialog
        open={Boolean(settleOrder) && settleOpen && !lastCompletedOrder}
        saving={isSaving}
        orderNumber={settleOrder?.orderNumber || ''}
        customerName={realCustomerName(customerInput.name) || ''}
        total={netTotal}
        advance={settleOrder?.advance || 0}
        onConfirm={(settle) => handleCompleteBilling(settle)}
        onClose={() => setSettleOpen(false)}
      />

      {/* Read-only invoice preview of the current billing grid (no save / no stock move) */}
      <PrintInvoiceModal
        open={showBillOpen}
        onClose={() => setShowBillOpen(false)}
        invoice={showBillOpen ? (lastCompletedOrder || buildInvoiceSnapshot()) : null}
        showWhatsappPreview
      />

      {/* Inline Service Master — register a new service without leaving the bill */}
      <ServiceMasterDialog
        open={serviceMasterOpen}
        onClose={() => setServiceMasterOpen(false)}
        onSaved={handleServiceSaved}
      />

      <ShortcutHelpDialog
        open={shortcutHelpOpen} onClose={() => setShortcutHelpOpen(false)}
        shortcuts={NEW_SALE_SHORTCUTS} title="New Sale"
      />

      {/* "+ NEW Lens" — full Product Master form, forced into Lens Mode. Saves the lens to the
          products DB and drops it straight into this sale's billing grid via handleLensCreated. */}
      <ProductMasterDialog
        open={lensDialogOpen}
        onClose={() => {
          setLensDialogOpen(false);
          if (itemMode === 'lens') setItemMode('product');
        }}
        defaultCategory="Prescription Lenses"
        onCreated={handleLensCreated}
      />

    </Box>
  );
}
