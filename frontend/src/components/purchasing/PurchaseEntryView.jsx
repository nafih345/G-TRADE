import React, { useState, useEffect, useRef, useMemo, useCallback, startTransition } from 'react';
import axios from 'axios';
import {
  Box, Grid, Card, Typography, TextField, Button, MenuItem,
  Table, TableBody, TableCell, TableContainer, TableHead, TableRow,
  Paper, IconButton, Stack, Divider, Chip, Autocomplete, Alert, Tooltip,
  Dialog, DialogTitle, DialogContent, DialogActions, Badge,
  Menu, Checkbox, FormControlLabel, Skeleton
} from '@mui/material';
import {
  Add as AddIcon,
  Delete as DeleteIcon,
  Search as SearchIcon,
  Business as SupplierIcon,
  Print as PrintIcon,
  Save as SaveIcon,
  Close as CloseIcon,
  AttachFile as AttachFileIcon,
  Inbox as EmptyIcon,
  NoteAdd as DraftIcon,
  ListAlt as ListAltIcon,
  ViewColumn as ViewColumnIcon,
  LibraryAdd as MultiItemsIcon,
  QrCode2 as LabelIcon,
  Visibility as LensIcon,
  ExpandMore as ExpandMoreIcon,
  ExpandLess as ExpandLessIcon
} from '@mui/icons-material';
import { LensPOEditor, useLensProducts, UUID_RE } from './LensPurchaseOrderView';
import { lensItemsFromRequirements } from '../../utils/lensPurchaseOrders';
import { printLensPO } from '../../utils/printLensPO';
import { poQtyLabel } from '../../utils/lensPurchaseOrders';
import { notify } from '../../utils/notify';
import { isPairSellable } from '../../utils/lensUnits';
import { purchaseGroupTotals } from '../../utils/purchaseGroups';
import { useBranch } from '../../context/BranchContext';
import { PURCHASE_ENTRY_SHORTCUTS } from './lensPoShortcuts';
import { navScopeProps, navDialogProps, enterOpensSelectProps, focusNextAfterRender } from '../../pages/wholesale/keyboardNav';
import { ShortcutHelpDialog } from '../../pages/wholesale/WholesaleDialogs';
import QuickDatePickerField from '../common/QuickDatePickerField';
import PaymentModeDetails from '../common/PaymentModeDetails';
import { CASH_PAID, CASH_UNPAID, needsBank } from '../../utils/paymentModes';
import ProductMasterDialog from '../inventory/ProductMasterDialog';
import ProductVariantMaster from '../inventory/variants/ProductVariantMaster';
import BarcodePrintDialog from '../inventory/BarcodePrintDialog';
import PurchaseBarcodePrinting from './PurchaseBarcodePrinting';
import { useDebounce } from '../../hooks/useDebounce';
import useBarcodeScanner from '../../hooks/useBarcodeScanner';
import { printPurchaseReceipt } from '../../utils/printPurchase';
import { barcodeMatchesProduct } from '../../utils/barcodeMatch';
import { useStoreProfile } from '../../utils/storeProfile';
import { confirmPosting, peekDocumentNumber } from '../../utils/businessPrefs';
import { formatCurrency, currencyPrefix, isTaxEnabled, getTaxLabel, getTaxRegLabel, isGstSplit } from '../../utils/localeFormat.js';

const todayStr = () => new Date().toISOString().split('T')[0];
const dmy = (iso) => (iso ? String(iso).slice(0, 10).split('-').reverse().join('-') : '');
// Sales > Orders > Lenses queue states that still have lenses to bring in.
const OPEN_LENS_ORDER_STATES = 'PENDING_PURCHASE,PURCHASE_PLACED,PARTIALLY_RECEIVED,RECEIVED_NOT_STOCKED';
const genInvoiceNumber = () => `PINV-${Date.now().toString().slice(-8)}`;

// Backend product PKs are UUIDs. Products that only ever lived in the browser's
// localStorage inventory carry throwaway ids ("102", a timestamp, a barcode) that
// the API rejects as a foreign key — those rows need a real Product created first.
const isBackendId = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));

const EDIT_ORDER = ['batchNumber', 'hsnCode', 'expiryDate', 'quantity', 'freeQuantity', 'purchaseRate', 'discountPercent', 'discountAmount', 'gstPercent', 'cessPercent', 'vatPercent', 'mrp', 'sellingPrice'];

// First two digits of a GSTIN are the state code. Comparing the company's and the
// supplier's tells us whether a purchase is intra-state (CGST+SGST) or inter-state (IGST).
const gstinStateCode = (gstin) => {
  const clean = (gstin || '').trim();
  return clean.length >= 2 ? clean.slice(0, 2) : null;
};

const blankRow = (product, overrides = {}, defaultGstPercent = 0, defaultCessPercent = 0, defaultVatPercent = 0) => {
  const rate = parseFloat(overrides.purchaseRate ?? product.costPrice ?? product.price ?? 0) || 0;
  const gstPercent = parseFloat(overrides.gstPercent ?? product.taxRate) || defaultGstPercent;
  // Prefer the product's own MRP / selling price (e.g. just entered in Product Master);
  // the 40% markup is only a fallback for products that have none on record.
  const knownMrp = parseFloat(overrides.mrp ?? product.mrp) || 0;
  const knownSelling = parseFloat(overrides.sellingPrice ?? product.sellingPrice ?? product.retailPrice) || 0;
  const mrp = knownMrp > 0 ? knownMrp : (knownSelling > 0 ? knownSelling : +(rate * 1.4).toFixed(2));
  const sellingPrice = knownSelling > 0 ? knownSelling : mrp;
  return {
    rowId: `row-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    productId: product.id,
    productName: product.name,
    barcode: product.barcode || product.sku || '',
    currentStock: parseFloat(product.stock) || 0,
    lastRate: null,
    batchNumber: '',
    hsnCode: overrides.hsnCode ?? product.hsnCode ?? product.hsn_code ?? '',
    expiryDate: '',
    quantity: overrides.quantity ?? 1,
    freeQuantity: 0,
    purchaseRate: rate,
    discountPercent: 0,
    discountAmount: 0,
    gstPercent,
    gstAmount: 0,
    cessPercent: parseFloat(overrides.cessPercent ?? defaultCessPercent) || 0,
    cessAmount: 0,
    vatPercent: parseFloat(overrides.vatPercent ?? defaultVatPercent) || 0,
    vatAmount: 0,
    cgstPercent: 0,
    cgstAmount: 0,
    sgstPercent: 0,
    sgstAmount: 0,
    igstPercent: 0,
    igstAmount: 0,
    mrp,
    sellingPrice,
    marginPercent: rate > 0 ? +(((sellingPrice - rate) / rate) * 100).toFixed(2) : 0,
    lineTotal: 0,
    // Bill section: 'LENS' (prescription lenses) or '' (frames, accessories, everything else).
    lineGroup: overrides.lineGroup ?? (isPairSellable(product) ? 'LENS' : ''),
    // Set on lines pulled in by Search Order Number: the customer order they belong to.
    lensOrderId: overrides.lensOrderId || '',
    lensNote: overrides.lensNote || ''
  };
};

// Keeps discount/gst/margin/total consistent regardless of which cell was just edited
function recalcRow(row, changedField, gstType, isInterstate) {
  const r = { ...row };
  const qty = parseFloat(r.quantity) || 0;
  const rate = parseFloat(r.purchaseRate) || 0;
  const base = qty * rate;

  if (changedField === 'discountAmount') {
    r.discountPercent = base > 0 ? +((r.discountAmount / base) * 100).toFixed(2) : 0;
  } else {
    r.discountAmount = +((base * (parseFloat(r.discountPercent) || 0)) / 100).toFixed(2);
  }

  const taxable = Math.max(0, base - (parseFloat(r.discountAmount) || 0));
  const gstPercent = parseFloat(r.gstPercent) || 0;

  if (gstType === 'NO_GST') {
    r.gstAmount = 0;
    r.cgstPercent = 0; r.cgstAmount = 0;
    r.sgstPercent = 0; r.sgstAmount = 0;
    r.igstPercent = 0; r.igstAmount = 0;
  } else if (gstType === 'INCLUSIVE') {
    r.gstAmount = +((taxable - taxable / (1 + gstPercent / 100))).toFixed(2);
  } else {
    r.gstAmount = +((taxable * gstPercent) / 100).toFixed(2);
  }

  if (gstType !== 'NO_GST') {
    if (isInterstate) {
      r.igstPercent = gstPercent;
      r.igstAmount = r.gstAmount;
      r.cgstPercent = 0; r.cgstAmount = 0;
      r.sgstPercent = 0; r.sgstAmount = 0;
    } else {
      r.cgstPercent = +(gstPercent / 2).toFixed(2);
      r.sgstPercent = +(gstPercent / 2).toFixed(2);
      r.cgstAmount = +(r.gstAmount / 2).toFixed(2);
      r.sgstAmount = +(r.gstAmount - r.cgstAmount).toFixed(2);
      r.igstPercent = 0; r.igstAmount = 0;
    }
  }

  // Cess and VAT are always additive charges on top of the taxable value, regardless of GST type.
  const cessPercent = parseFloat(r.cessPercent) || 0;
  r.cessAmount = +((taxable * cessPercent) / 100).toFixed(2);

  const vatPercent = parseFloat(r.vatPercent) || 0;
  r.vatAmount = +((taxable * vatPercent) / 100).toFixed(2);

  r.lineTotal = gstType === 'INCLUSIVE'
    ? +(taxable + r.cessAmount + r.vatAmount).toFixed(2)
    : +(taxable + r.gstAmount + r.cessAmount + r.vatAmount).toFixed(2);

  if (changedField === 'marginPercent') {
    r.sellingPrice = rate > 0 ? +(rate * (1 + (parseFloat(r.marginPercent) || 0) / 100)).toFixed(2) : r.sellingPrice;
  } else if (changedField === 'sellingPrice' || changedField === 'purchaseRate' || changedField === 'quantity') {
    r.marginPercent = rate > 0 ? +((((parseFloat(r.sellingPrice) || 0) - rate) / rate) * 100).toFixed(2) : 0;
  }

  return r;
}

// Rebuilds an editable grid row from a saved PurchaseInvoiceItem (snake_case, string
// decimals) exactly as it was stored — the "Edit" flow must not silently alter any line.
// {productId: units (qty + free)} for a set of grid rows — matched by product, never by position.
const unitsByProduct = (rows) => {
  const units = {};
  (rows || []).forEach((r) => {
    if (!r?.productId) return;
    const k = String(r.productId);
    units[k] = (units[k] || 0) + (parseFloat(r.quantity) || 0) + (parseFloat(r.freeQuantity) || 0);
  });
  return units;
};

const rowFromInvoiceItem = (it) => {
  const num = (v) => parseFloat(v) || 0;
  return {
    rowId: `row-${it.id || Date.now()}-${Math.floor(Math.random() * 10000)}`,
    productId: it.product,
    productName: it.product_name || 'Product',
    barcode: it.barcode || '',
    currentStock: 0,
    lastRate: null,
    batchNumber: it.batch_number || '',
    hsnCode: it.hsn_code || '',
    expiryDate: it.expiry_date || '',
    quantity: num(it.quantity),
    freeQuantity: num(it.free_quantity),
    purchaseRate: num(it.purchase_rate),
    discountPercent: num(it.discount_percent),
    discountAmount: num(it.discount_amount),
    gstPercent: num(it.gst_percent),
    gstAmount: num(it.gst_amount),
    cessPercent: num(it.cess_percent),
    cessAmount: num(it.cess_amount),
    vatPercent: num(it.vat_percent),
    vatAmount: num(it.vat_amount),
    cgstPercent: num(it.cgst_percent),
    cgstAmount: num(it.cgst_amount),
    sgstPercent: num(it.sgst_percent),
    sgstAmount: num(it.sgst_amount),
    igstPercent: num(it.igst_percent),
    igstAmount: num(it.igst_amount),
    mrp: num(it.mrp),
    sellingPrice: num(it.selling_price),
    marginPercent: num(it.margin_percent),
    lineTotal: num(it.line_total),
    lineGroup: it.item_group || ''
  };
};

export default function PurchaseEntryView({ suppliers = [], suppliersLoading = false, products = [], initialSupplierId = '', initialPurchaseOrderId = '', initialLensPoId = '', initialLensSalesOrder = null, editInvoiceId = '', onSaveComplete, onRequestAddSupplier }) {
  const supplierInputRef = useRef(null);
  const dateInputRef = useRef(null);
  const productSearchRef = useRef(null);
  const paidAmountRef = useRef(null);
  const cellRefs = useRef({});
  // Units per product the entry being edited had already received when it was loaded, so the
  // browser stock cache moves by the edit's difference, not by the whole entry again.
  const postedUnitsRef = useRef({});

  // Header
  // Non-empty only while re-opening a saved entry from Purchase Order Reports → Edit.
  // When set, Save issues a PUT to that record instead of creating a new one.
  const [editingId, setEditingId] = useState('');
  const [editingLabel, setEditingLabel] = useState('');

  // invoiceNumber doubles as the entry's double-submit guard. When Settings → Numbering Sequences
  // numbers purchase bills, the server assigns the real number on save and the field shows a
  // read-only preview (systemNumber) instead.
  const [invoiceNumber, setInvoiceNumber] = useState(genInvoiceNumber());
  const [systemNumber, setSystemNumber] = useState(null);
  useEffect(() => {
    if (editingId) return undefined;
    let alive = true;
    peekDocumentNumber('PURCHASE_BILL').then((n) => { if (alive) setSystemNumber(n); });
    return () => { alive = false; };
  }, [invoiceNumber, editingId]); // a fresh entry gets a fresh token → refresh the preview
  const [supplierInvoiceNumber, setSupplierInvoiceNumber] = useState('');
  const [selectedSupplierId, setSelectedSupplierId] = useState('');
  const [purchaseDate, setPurchaseDate] = useState(todayStr());
  const [dueDate, setDueDate] = useState('');
  const [purchaseType, setPurchaseType] = useState('CASH');
  const [warehouseId, setWarehouseId] = useState('');
  const [branchId, setBranchId] = useState('');
  const [gstType, setGstType] = useState('NO_GST');
  // Tax Configuration: tax switched off → purchases are entered as "No tax" and every tax control
  // is hidden. A saved purchase that was billed with tax still shows its tax so it can be edited.
  const taxOn = isTaxEnabled();
  const taxLabel = getTaxLabel();
  const taxRegLabel = getTaxRegLabel();
  const gstSplit = isGstSplit(); // CGST / SGST / IGST only exist for India's GST
  const taxUi = taxOn || gstType !== 'NO_GST';
  const [defaultGstPercent, setDefaultGstPercent] = useState(0);
  const [defaultCessPercent, setDefaultCessPercent] = useState(0);
  const [defaultVatPercent, setDefaultVatPercent] = useState(0);
  const [supplierVatNumber, setSupplierVatNumber] = useState('');
  const [status, setStatus] = useState('CONFIRMED');
  const [notes, setNotes] = useState('');
  const [poRef, setPoRef] = useState('');
  const [returnRef, setReturnRef] = useState('');
  const [attachment, setAttachment] = useState(null);
  // The saved entry's attachment (P1 Task 2): opened through a 60-second signed link, never /media/.
  const [savedAttachment, setSavedAttachment] = useState(null);
  const [duplicateWarning, setDuplicateWarning] = useState(null);

  const [warehouses, setWarehouses] = useState([]);
  const [branches, setBranches] = useState([]);

  // Purchase Order conversion (PO -> goods received -> Purchase Entry)
  const [openPOs, setOpenPOs] = useState([]);
  const [linkedPO, setLinkedPO] = useState(null);
  // Lens Purchase Order being converted (Purchase → Lens Purchase Order → Convert). Sent as
  // lens_purchase_order on create; the server links it and refuses a second conversion.
  const [linkedLensPO, setLinkedLensPO] = useState(null);

  // Product search
  const [productSearch, setProductSearch] = useState('');
  const debouncedSearch = useDebounce(productSearch, 150);

  // Grid
  const [rows, setRows] = useState([]);
  const [labelPrintOpen, setLabelPrintOpen] = useState(false);
  // Barcode Printing section: the entry being edited, else the last one saved / picked there.
  const [labelInvoiceId, setLabelInvoiceId] = useState('');
  const [labelRefresh, setLabelRefresh] = useState(0);

  // Summary / Payment
  const [otherCharges, setOtherCharges] = useState(0);
  const [paymentMethod, setPaymentMethod] = useState('CASH');
  const [paidAmount, setPaidAmount] = useState(0);
  // BANK / UPI: the bank ledger the supplier was paid from. CASH: Paid now, or still owed.
  const [bankAccount, setBankAccount] = useState('');
  const [cashStatus, setCashStatus] = useState(CASH_PAID);
  const cashUnpaid = paymentMethod === 'CASH' && cashStatus === CASH_UNPAID;

  const [saving, setSaving] = useState(false);
  const [itemsDialogOpen, setItemsDialogOpen] = useState(false);
  const [pendingFocusRow, setPendingFocusRow] = useState(null);
  const [addProductOpen, setAddProductOpen] = useState(false);
  const [multiItemsOpen, setMultiItemsOpen] = useState(false);
  // Lens PO editor (opened from Sales > Orders > Lenses) and the PO it just saved.
  const [lensEditor, setLensEditor] = useState(null);
  const [savedLensPO, setSavedLensPO] = useState(null);
  const { lensProducts, productsLoading: lensProductsLoading } = useLensProducts();
  // Search Order Number: customer orders whose waiting lenses are on this entry. Saving the entry
  // receives those lenses on lensReceivedDate (the actual arrival date) and bills their Lens POs.
  const [linkedOrders, setLinkedOrders] = useState([]);
  const [lensReceivedDate, setLensReceivedDate] = useState(todayStr());
  const [orderSearch, setOrderSearch] = useState('');
  const debouncedOrderSearch = useDebounce(orderSearch, 250);
  const [orderOptions, setOrderOptions] = useState([]);
  const [orderLoading, setOrderLoading] = useState(false);
  const [showSummaryDetails, setShowSummaryDetails] = useState(() => {
    try { return localStorage.getItem('purchaseEntry_summaryDetails') === '1'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('purchaseEntry_summaryDetails', showSummaryDetails ? '1' : '0'); } catch {}
  }, [showSummaryDetails]);
  const orderSearchRef = useRef(null);
  const orderBtnRef = useRef(null);
  // Search Order Number popup: open flag + keyboard-highlighted row.
  const [orderDialogOpen, setOrderDialogOpen] = useState(false);
  const [orderActive, setOrderActive] = useState(0);
  const saveBtnRef = useRef(null);
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);

  const DEFAULT_COLUMN_VISIBILITY = {
    barcode: true, batch: true, hsn: true, expiry: true, free: true,
    discPercent: true, discAmt: true,
    gst: true, cess: true, vat: true,
    mrp: true, selling: true, marginPercent: true
  };
  const [columnMenuAnchor, setColumnMenuAnchor] = useState(null);
  const [colVis, setColVis] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('purchaseEntry_colVis'));
      return saved ? { ...DEFAULT_COLUMN_VISIBILITY, ...saved } : DEFAULT_COLUMN_VISIBILITY;
    } catch {
      return DEFAULT_COLUMN_VISIBILITY;
    }
  });
  useEffect(() => {
    try { localStorage.setItem('purchaseEntry_colVis', JSON.stringify(colVis)); } catch {}
  }, [colVis]);
  const toggleCol = (key) => setColVis(prev => ({ ...prev, [key]: !prev[key] }));

  const allSuppliers = useMemo(() => {
    const map = new Map();
    suppliers.forEach(s => map.set(s.id, s));
    return Array.from(map.values());
  }, [suppliers]);

  const selectedSupplier = allSuppliers.find(s => String(s.id) === String(selectedSupplierId));

  const supplierNames = useMemo(
    () => Array.from(new Set(allSuppliers.map(s => s.name || s.company_name).filter(Boolean))),
    [allSuppliers]
  );

  // A product just created through the inline Product Master dialog — drop it straight
  // into the purchase grid so the user can carry on entering the invoice line.
  const handleProductMasterCreated = (p) => {
    if (!p) return;
    addProductToGrid({
      id: String(p.id),
      name: p.name,
      sku: p.code || '',
      barcode: p.barcode || '',
      costPrice: parseFloat(p.purchasePrice) || 0,
      price: parseFloat(p.sellingPrice) || 0,
      mrp: parseFloat(p.mrp) || 0,
      sellingPrice: parseFloat(p.sellingPrice) || 0,
      stock: parseInt(p.stock) || 0,
      taxRate: parseFloat(p.gst) || defaultGstPercent,
      hsnCode: p.hsnCode || ''
    }, { openDialog: true });
  };

  // Rows coming back from the shared Add Multiple Items / Product Variant Master dialog. Every
  // line already references a saved Product (new variants were created there, without stock);
  // stock only moves when this purchase is saved as Confirmed, like any other line.
  const handleMultiItemsAdded = (lines) => {
    if (!lines?.length) return;
    setRows(prev => {
      const next = [...prev];
      lines.forEach(l => {
        const idx = next.findIndex(r => String(r.productId) === String(l.id));
        if (idx !== -1) {
          next[idx] = recalcRow({ ...next[idx], quantity: (parseFloat(next[idx].quantity) || 0) + l.quantity }, 'quantity', gstType, isInterstate);
          return;
        }
        const base = blankRow(
          { id: l.id, name: l.name, sku: l.sku, barcode: l.barcode, costPrice: l.costPrice, stock: l.stock, taxRate: l.taxRate, hsnCode: l.hsnCode },
          { quantity: l.quantity, purchaseRate: l.costPrice, gstPercent: l.taxRate, hsnCode: l.hsnCode },
          defaultGstPercent, defaultCessPercent, defaultVatPercent
        );
        const mrp = l.mrp > 0 ? l.mrp : base.mrp;
        const selling = l.sellingPrice > 0 ? l.sellingPrice : mrp;
        next.push(recalcRow({ ...base, mrp, sellingPrice: selling }, 'sellingPrice', gstType, isInterstate));
      });
      return next;
    });
    setItemsDialogOpen(true);
  };

  // Our GSTIN comes from Settings → Store & Clinic Profile.
  const companyGstin = useStoreProfile().gstin || '';
  const supplierGstin = selectedSupplier?.gstin || '';
  // Interstate (IGST) vs intra-state (CGST+SGST) is derived from the GSTIN state-code
  // prefix; if either GSTIN is missing we can't tell, so default to intra-state.
  const isInterstate = Boolean(gstSplit &&
    gstinStateCode(companyGstin) && gstinStateCode(supplierGstin) &&
    gstinStateCode(companyGstin) !== gstinStateCode(supplierGstin)
  );

  // GST/CGST/SGST/IGST/Cess columns only make sense when GST actually applies to this
  // purchase — hide them entirely for No GST rather than showing empty/zero columns.
  // Also respects the manual per-column tick boxes (colVis) on top of that.
  const showGst = gstType !== 'NO_GST' && colVis.gst;
  const showCess = taxUi && colVis.cess;
  const showVat = taxUi && colVis.vat;
  const splitCols = gstSplit ? (isInterstate ? 1 : 2) : 0;
  const columnCount = 4 // #, Product, Qty, Rate — always shown
    + (colVis.barcode ? 1 : 0) + (colVis.batch ? 1 : 0) + (colVis.hsn ? 1 : 0) + (colVis.expiry ? 1 : 0) + (colVis.free ? 1 : 0)
    + (colVis.discPercent ? 1 : 0) + (colVis.discAmt ? 1 : 0)
    + (showGst ? 2 + splitCols : 0)
    + (showCess ? 2 : 0)
    + (showVat ? 2 : 0)
    + (colVis.mrp ? 1 : 0) + (colVis.selling ? 1 : 0) + (colVis.marginPercent ? 1 : 0)
    + 2; // Line Total + action column

  useEffect(() => {
    if (initialSupplierId) {
      setSelectedSupplierId(initialSupplierId);
      setTimeout(() => productSearchRef.current?.focus(), 50);
    }
  }, [initialSupplierId]);

  // Re-split every existing row's tax whenever the GST Type or the
  // intra/inter-state detection changes (e.g. supplier switched).
  useEffect(() => {
    setRows(prev => prev.map(r => recalcRow(r, null, gstType, isInterstate)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gstType, isInterstate]);

  const fetchOpenPOs = useCallback(() => {
    axios.get('/api/purchase/orders/', { params: { status: 'SENT' } })
      .then(res => setOpenPOs(res.data?.results || res.data || []))
      .catch(() => {});
  }, []);

  useEffect(() => { fetchOpenPOs(); }, [fetchOpenPOs]);

  // Pulls in a supplier + item lines from an existing Purchase Order (goods now received);
  // the grid stays fully editable so qty/rate can be corrected against what actually arrived.
  const applyPurchaseOrder = useCallback((po) => {
    if (!po) return;
    setLinkedPO(po);
    setSelectedSupplierId(po.supplier);
    setPoRef(po.order_number);
    const newRows = (po.items || []).map(item => {
      const product = products.find(p => String(p.id) === String(item.product)) || {
        id: item.product, name: 'Unknown Product (removed from catalog)', costPrice: item.unit_price, stock: 0, taxRate: item.tax_rate
      };
      return recalcRow(blankRow(product, { quantity: item.quantity, purchaseRate: item.unit_price, gstPercent: item.tax_rate }), 'quantity', gstType, isInterstate);
    });
    if (newRows.length) setRows(newRows);
  }, [products, gstType, isInterstate]);

  useEffect(() => {
    if (initialPurchaseOrderId) {
      axios.get(`/api/purchase/orders/${initialPurchaseOrderId}/`).then(res => applyPurchaseOrder(res.data)).catch(() => {});
    }
  }, [initialPurchaseOrderId]);

  // Lens PO → Purchase Entry: the received lenses, already in each product's stock unit
  // (pairs or pieces), priced from the PO. Fully editable against the lab's actual bill.
  // `append`: added to lines already in the grid (lenses bought inside an ongoing entry);
  // otherwise the grid is replaced (Lens PO dashboard → Convert opens a fresh entry).
  const applyLensPO = (lensPoId, { append = false } = {}) =>
    axios.get(`/api/purchase/lens-orders/${lensPoId}/invoice-draft/`).then(res => {
      const d = res.data || {};
      if (d.existing) { alert(`This lens order is already billed on Purchase Entry ${d.existing.invoice_number}.`); return; }
      setLinkedPO(null);
      setLinkedLensPO({ id: d.id, po_number: d.po_number, pieces_total: d.pieces_total, pieces_received: d.pieces_received });
      setSelectedSupplierId(d.supplier || '');
      if (d.branch) setBranchId(d.branch);
      setPoRef(d.po_number || '');
      const lensRows = (d.lines || []).map(l => {
        const product = products.find(p => String(p.id) === String(l.product)) || { id: l.product, name: l.product_name, stock: 0 };
        return recalcRow(blankRow(product, {
          quantity: l.quantity, purchaseRate: parseFloat(l.purchase_rate) || 0, gstPercent: parseFloat(l.gst_percent) || 0,
          lineGroup: 'LENS',
        }), 'quantity', gstType, isInterstate);
      });
      setRows(prev => (append ? [...prev, ...lensRows] : lensRows));
    }).catch((err) => alert(err.response?.data?.detail || 'Could not load the lens purchase order.'));

  useEffect(() => {
    if (initialLensPoId) applyLensPO(initialLensPoId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialLensPoId]);

  // Sales > Orders > Lenses → "Create Purchase Entry / Order from Supplier": the Lens PO editor
  // opens with that customer order's outstanding lenses (model, eye, Rx, index, cost) and the
  // order / patient as the reference. Its two buttons are the two ways the lab works: submit the
  // order and receive later, or the lenses arrived with the bill — receive + add to this entry.
  const lensSeedDoneRef = useRef(null);
  useEffect(() => {
    if (!initialLensSalesOrder?.id || lensProductsLoading || lensSeedDoneRef.current === initialLensSalesOrder.at) return;
    lensSeedDoneRef.current = initialLensSalesOrder.at;
    axios.get('/api/purchase/lens-orders/pending-requirements/', { params: { sales_order: initialLensSalesOrder.id } })
      .then(res => {
        const reqs = Array.isArray(res.data) ? res.data : [];
        if (!reqs.length) { alert('Every lens on this order is already on a lens purchase order.'); return; }
        const items = lensItemsFromRequirements(reqs, lensProducts);
        const first = reqs[0];
        setLensEditor({
          seedItems: items,
          remarks: `Customer order ${first.sales_order_number} — ${first.customer_name || 'customer'}${first.patient_code ? ` (${first.patient_code})` : ''}`,
        });
        if (items.some(it => !it.product)) alert('A lens on this order has no product in the master — open it in the editor and pick the lens model.');
      })
      .catch(err => alert(err.response?.data?.detail || 'Could not load the lenses of that order.'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialLensSalesOrder?.at, lensProductsLoading]);

  // --- Search Order Number ---
  useEffect(() => {
    if (!orderDialogOpen) return undefined;
    // Empty search lists every open order still waiting for lenses (newest first).
    const q = debouncedOrderSearch.trim();
    let alive = true;
    setOrderLoading(true);
    axios.get('/api/purchase/lens-orders/sales-queue/', { params: { ...(q ? { search: q } : {}), status: OPEN_LENS_ORDER_STATES } })
      .then(res => { if (alive) { setOrderOptions(Array.isArray(res.data) ? res.data : []); setOrderActive(0); } })
      .catch(() => { if (alive) setOrderOptions([]); })
      .finally(() => { if (alive) setOrderLoading(false); });
    return () => { alive = false; };
  }, [debouncedOrderSearch, orderDialogOpen]);
  const openOrderDialog = () => {
    if (editingId) return;
    setOrderSearch('');
    setOrderActive(0);
    setOrderDialogOpen(true);
  };
  const closeOrderDialog = () => {
    setOrderDialogOpen(false);
    setTimeout(() => orderBtnRef.current?.focus(), 60);
  };
  const pickOrder = (o) => {
    if (!o) return;
    setOrderDialogOpen(false);
    addOrderToEntry(o);
  };
  const onOrderSearchKeys = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOrderActive(i => Math.min(i + 1, Math.max(0, orderOptions.length - 1))); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setOrderActive(i => Math.max(0, i - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); pickOrder(orderOptions[orderActive]); }
  };
  useEffect(() => {
    if (!orderDialogOpen) return;
    document.querySelector(`[data-order-row="${orderActive}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [orderActive, orderDialogOpen]);

  // The order's waiting lenses (not ordered yet, or placed with this supplier) join the grid as
  // Lens lines; frames / accessories are added next to them as usual.
  const addOrderToEntry = async (order) => {
    if (!order || editingId) return;
    setOrderSearch('');
    if (linkedOrders.some(o => o.id === String(order.id))) {
      notify(`Order ${order.invoice_number} is already on this entry.`, 'info');
      return;
    }
    const supplier = UUID_RE.test(String(selectedSupplierId)) ? String(selectedSupplierId) : '';
    try {
      const { data: d } = await axios.get('/api/purchase/lens-orders/order-draft/', {
        params: { sales_order: order.id, ...(supplier ? { supplier } : {}) },
      });
      const skipped = d.skipped || [];
      if (!d.lines?.length) {
        alert(`No lenses of order ${d.sales_order_number} are waiting to be purchased${supplier ? ' from this supplier' : ''}.`
          + (skipped.length ? `\n\n${skipped.join('\n')}` : ''));
        return;
      }
      if (!supplier && d.supplier) setSelectedSupplierId(d.supplier);
      const who = [d.customer_name, d.patient_code && `(${d.patient_code})`].filter(Boolean).join(' ');
      const lensRows = d.lines.map(l => {
        const product = products.find(p => String(p.id) === String(l.product)) || { id: l.product, name: l.product_name, stock: 0 };
        const base = blankRow(product, {
          quantity: l.quantity,
          purchaseRate: parseFloat(l.purchase_rate) || 0,
          ...(l.gst_percent !== null && l.gst_percent !== undefined ? { gstPercent: parseFloat(l.gst_percent) || 0 } : {}),
          lineGroup: 'LENS',
          lensOrderId: String(d.sales_order),
          lensNote: `${d.sales_order_number}${who ? ` · ${who}` : ''} · ${l.note}`,
        }, defaultGstPercent, defaultCessPercent, defaultVatPercent);
        return recalcRow({ ...base, discountPercent: parseFloat(l.discount_percent) || 0 }, 'quantity', gstType, isInterstate);
      });
      setRows(prev => [...prev, ...lensRows]);
      setLinkedOrders(prev => [...prev, {
        id: String(d.sales_order), number: d.sales_order_number, customer: who,
        expected: d.expected_delivery_date || '', poNumbers: (d.purchase_orders || []).map(x => x.po_number),
      }]);
      if (!poRef) setPoRef(d.sales_order_number);
      if (skipped.length) notify(`Order ${d.sales_order_number}: some lenses were left out — ${skipped.join(' ')}`, 'warning');
      else notify(`${d.sales_order_number}: ${lensRows.length} lens line${lensRows.length === 1 ? '' : 's'} added. Add frames or accessories below as usual.`, 'success');
      setTimeout(() => productSearchRef.current?.focus(), 60);
    } catch (err) {
      alert(err.response?.data?.detail || 'Could not load the lenses of that order.');
    }
  };
  const removeLinkedOrder = (id) => {
    setLinkedOrders(prev => prev.filter(o => o.id !== id));
    setRows(prev => prev.filter(r => r.lensOrderId !== id));
  };
  // An order whose lens lines were all deleted from the grid is no longer on the entry.
  useEffect(() => {
    setLinkedOrders(prev => {
      const next = prev.filter(o => rows.some(r => r.lensOrderId === o.id));
      return next.length === prev.length ? prev : next;
    });
  }, [rows]);
  const latestExpected = linkedOrders.map(o => o.expected).filter(Boolean).sort().pop() || '';

  // After lenses join the entry the next step is saving it: Enter on the focused button saves.
  const focusSaveButton = () => setTimeout(() => saveBtnRef.current?.focus(), 60);
  const onLensPOSaved = async (po, { receivedNow, all } = {}) => {
    setLensEditor(null);
    if (receivedNow) await applyLensPO(po.id, { append: true });
    // One PO per supplier: lenses split by eye across suppliers come back as several POs.
    setSavedLensPO({ po, receivedNow, others: (all || []).filter(x => x.id !== po.id) });
  };

  // "Edit" from Purchase Order Reports: pull the whole saved entry back into the form,
  // header + item grid, byte-for-byte as it was stored.
  useEffect(() => {
    if (!editInvoiceId) return;
    let cancelled = false;
    axios.get(`/api/purchase/invoices/${editInvoiceId}/`).then(res => {
      if (cancelled) return;
      const inv = res.data || {};
      setEditingId(inv.id || editInvoiceId);
      setSavedAttachment(inv.has_attachment ? { id: inv.id, name: inv.attachment_name || 'Attachment' } : null);
      setLabelInvoiceId(inv.id || editInvoiceId);
      setEditingLabel(inv.invoice_number || '');
      setInvoiceNumber(inv.invoice_number || genInvoiceNumber());
      setSupplierInvoiceNumber(inv.supplier_invoice_number || '');
      setSelectedSupplierId(inv.supplier || '');
      setPurchaseDate(inv.purchase_date || todayStr());
      setDueDate(inv.due_date || '');
      setPurchaseType(inv.purchase_type || 'CASH');
      setWarehouseId(inv.warehouse || '');
      setBranchId(inv.branch || '');
      setGstType(inv.gst_type || 'EXCLUSIVE');
      setStatus(inv.status === 'CANCELLED' ? 'CONFIRMED' : (inv.status || 'CONFIRMED'));
      setNotes(inv.notes || '');
      setPoRef(inv.purchase_order_ref || '');
      setReturnRef(inv.purchase_return_ref || '');
      setSupplierVatNumber(inv.supplier_vat_number || '');
      setOtherCharges(parseFloat(inv.other_charges) || 0);
      setPaymentMethod(inv.payment_method || 'CASH');
      setPaidAmount(parseFloat(inv.paid_amount) || 0);
      setBankAccount(inv.bank_account || '');
      setCashStatus(inv.payment_status === CASH_UNPAID ? CASH_UNPAID : CASH_PAID);
      const items = Array.isArray(inv.items) ? inv.items : [];
      if (items.length) setDefaultGstPercent(parseFloat(items[0].gst_percent) || 0);
      const loadedRows = items.map(rowFromInvoiceItem);
      postedUnitsRef.current = ['DRAFT', 'CANCELLED'].includes(inv.status) ? {} : unitsByProduct(loadedRows);
      setRows(loadedRows);
      cellRefs.current = {};
    }).catch(() => {
      alert('Could not load this purchase entry for editing.');
    });
    return () => { cancelled = true; };
  }, [editInvoiceId]);

  useEffect(() => {
    Promise.all([
      axios.get('/api/company/warehouses/').catch(() => null),
      axios.get('/api/company/branches/').catch(() => null)
    ]).then(([whRes, brRes]) => {
      const wh = whRes?.data?.results || whRes?.data || [];
      const br = brRes?.data?.results || brRes?.data || [];
      if (Array.isArray(wh)) setWarehouses(wh);
      if (Array.isArray(br)) setBranches(br);
    });
  }, []);

  // No generic "Default" choice: an unpicked Branch is the session's branch (the client's
  // Head Office / the user's assigned branch) and an unpicked Warehouse is that branch's own, so
  // the entry always shows — and saves — the real ones.
  const { activeBranch } = useBranch();
  const effectiveBranchId = branchId
    || (activeBranch && branches.some(b => String(b.id) === String(activeBranch.id)) ? String(activeBranch.id) : '')
    || String((branches.find(b => b.is_default) || branches[0] || {}).id || '');
  const effectiveWarehouseId = warehouseId
    || String((warehouses.find(w => String(w.branch) === effectiveBranchId) || warehouses[0] || {}).id || '');

  // --- Totals ---
  const totals = useMemo(() => {
    const totalItems = rows.length;
    const totalQty = rows.reduce((s, r) => s + (parseFloat(r.quantity) || 0), 0);
    const gross = rows.reduce((s, r) => s + ((parseFloat(r.quantity) || 0) * (parseFloat(r.purchaseRate) || 0)), 0);
    const discount = rows.reduce((s, r) => s + (parseFloat(r.discountAmount) || 0), 0);
    const tax = rows.reduce((s, r) => s + (parseFloat(r.gstAmount) || 0), 0);
    const cgst = rows.reduce((s, r) => s + (parseFloat(r.cgstAmount) || 0), 0);
    const sgst = rows.reduce((s, r) => s + (parseFloat(r.sgstAmount) || 0), 0);
    const igst = rows.reduce((s, r) => s + (parseFloat(r.igstAmount) || 0), 0);
    const cess = rows.reduce((s, r) => s + (parseFloat(r.cessAmount) || 0), 0);
    const vat = rows.reduce((s, r) => s + (parseFloat(r.vatAmount) || 0), 0);
    const preRound = gross - discount + tax + cess + vat + (parseFloat(otherCharges) || 0);
    const grandTotal = Math.round(preRound);
    const roundOff = +(grandTotal - preRound).toFixed(2);
    const groups = purchaseGroupTotals(rows.map(r => ({ group: r.lineGroup, qty: r.quantity, total: r.lineTotal })));
    return { totalItems, totalQty, gross, discount, tax, cgst, sgst, igst, cess, vat, roundOff, grandTotal, groups };
  }, [rows, otherCharges]);

  const balanceAmount = Math.max(0, +(totals.grandTotal - (parseFloat(paidAmount) || 0)).toFixed(2));
  const dueAmount = (purchaseType === 'CREDIT' || cashUnpaid) ? balanceAmount : 0;

  useEffect(() => {
    if (cashUnpaid) {
      setPaidAmount(0);
    } else if (paymentMethod !== 'CREDIT' && purchaseType === 'CASH') {
      setPaidAmount(totals.grandTotal);
    }
  }, [totals.grandTotal, paymentMethod, purchaseType, cashUnpaid]);

  // --- Product search & add ---
  const filteredProducts = useMemo(() => {
    const q = (debouncedSearch || '').toLowerCase().trim();
    if (!q) return [];
    return products.filter(p =>
      (p.barcode && p.barcode.toLowerCase().includes(q)) ||
      (p.name && p.name.toLowerCase().includes(q)) ||
      (p.sku && p.sku.toLowerCase().includes(q))
    ).slice(0, 30);
  }, [products, debouncedSearch]);

  // Looks up the top match against the full (un-debounced) product list, keyed off
  // whatever text is on screen right now. Used as the Enter-key fallback below, since
  // `filteredProducts` lags the input by the search debounce and can still be stale/empty
  // at the instant Enter is pressed, right after typing.
  const findTopProductMatch = useCallback((query) => {
    const q = (query || '').toLowerCase().trim();
    if (!q) return null;
    return products.find(p => (p.barcode && p.barcode.toLowerCase() === q) || (p.sku && p.sku.toLowerCase() === q))
      || products.find(p =>
        (p.barcode && p.barcode.toLowerCase().includes(q)) ||
        (p.name && p.name.toLowerCase().includes(q)) ||
        (p.sku && p.sku.toLowerCase().includes(q))
      ) || null;
  }, [products]);

  // openDialog: pop the item-grid dialog open and land the cursor on the Quantity cell
  // for the row just touched, so the user sees (and can immediately edit) qty/rate/etc
  // instead of the product silently landing in the grid with default values.
  const addProductToGrid = useCallback((product, opts = {}) => {
    if (!product) return;
    setProductSearch('');
    const refocusSearch = () => productSearchRef.current?.focus();
    const existingIdx = rows.findIndex(r => r.productId === product.id);
    if (existingIdx !== -1) {
      setRows(prev => prev.map((r, i) => i === existingIdx ? recalcRow({ ...r, quantity: (parseFloat(r.quantity) || 0) + 1 }, 'quantity', gstType, isInterstate) : r));
      if (opts.openDialog) {
        setPendingFocusRow(existingIdx);
        setItemsDialogOpen(true);
      } else {
        setTimeout(refocusSearch, 50);
      }
      return;
    }
    const newRowIndex = rows.length;
    const newRow = recalcRow(blankRow(product, {}, defaultGstPercent, defaultCessPercent, defaultVatPercent), 'quantity', gstType, isInterstate);
    setRows(prev => [...prev, newRow]);
    if (opts.openDialog) {
      setPendingFocusRow(newRowIndex);
      setItemsDialogOpen(true);
    } else {
      setTimeout(refocusSearch, 50);
    }

    if (!isBackendId(product.id)) return; // local-only product — no purchase history to look up
    axios.get('/api/purchase/invoices/last-rate/', { params: { product: product.id, supplier: selectedSupplierId || undefined } })
      .then(res => {
        if (res.data?.found) {
          setRows(prev => prev.map(r => r.productId === product.id ? { ...r, lastRate: res.data.purchase_rate } : r));
        }
      }).catch(() => {});
  }, [rows, gstType, selectedSupplierId, defaultGstPercent, defaultCessPercent, defaultVatPercent, isInterstate]);

  const processBarcodeCode = useCallback((codeStr) => {
    const code = (codeStr || '').toLowerCase().trim();
    if (!code) return;
    const matched = products.find(p => barcodeMatchesProduct(p, code) || (p.sku || '').toLowerCase() === code);
    if (matched) addProductToGrid(matched);
    setProductSearch('');
  }, [products, addProductToGrid]);

  // Hardware barcode scanner listener (rapid keystrokes ending in Enter)
  useBarcodeScanner(processBarcodeCode, { minLength: 4, exemptRefs: [productSearchRef] });

  // --- Grid cell helpers ---
  const registerCellRef = (rowIndex, field) => (el) => {
    if (!cellRefs.current[rowIndex]) cellRefs.current[rowIndex] = {};
    cellRefs.current[rowIndex][field] = el;
  };

  const focusCell = (rowIndex, field) => {
    const el = cellRefs.current[rowIndex]?.[field];
    if (el) { el.focus(); if (el.select) el.select(); }
  };

  const updateRowField = (rowIndex, field, value) => {
    setRows(prev => prev.map((r, i) => {
      if (i !== rowIndex) return r;
      const updated = { ...r, [field]: value };
      return recalcRow(updated, field, gstType, isInterstate);
    }));
  };

  const deleteRow = (rowIndex) => {
    setRows(prev => prev.filter((_, i) => i !== rowIndex));
    delete cellRefs.current[rowIndex];
  };

  const handleCellKeyDown = (e, rowIndex, field) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const pos = EDIT_ORDER.indexOf(field);
      const nextField = EDIT_ORDER[pos + 1];
      if (nextField) {
        focusCell(rowIndex, nextField);
      } else if (rows[rowIndex + 1]) {
        focusCell(rowIndex + 1, EDIT_ORDER[0]);
      } else {
        productSearchRef.current?.focus();
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (rows[rowIndex + 1]) focusCell(rowIndex + 1, field);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (rows[rowIndex - 1]) focusCell(rowIndex - 1, field);
    }
  };

  // --- Duplicate detection ---
  const checkDuplicate = () => {
    if (!selectedSupplierId || !supplierInvoiceNumber) { setDuplicateWarning(null); return; }
    axios.get('/api/purchase/invoices/check-duplicate/', { params: { supplier: selectedSupplierId, supplier_invoice_number: supplierInvoiceNumber, exclude: editingId || undefined } })
      .then(res => setDuplicateWarning(res.data?.duplicate ? res.data : null))
      .catch(() => {});
  };

  // --- Reset form ---
  const resetForm = () => {
    postedUnitsRef.current = {};
    setEditingId('');
    setSavedAttachment(null);
    setEditingLabel('');
    setInvoiceNumber(genInvoiceNumber());
    setSupplierInvoiceNumber('');
    setSelectedSupplierId('');
    setPurchaseDate(todayStr());
    setDueDate('');
    setPurchaseType('CASH');
    setWarehouseId('');
    setBranchId('');
    setGstType('NO_GST');
    setDefaultGstPercent(0);
    setDefaultCessPercent(0);
    setDefaultVatPercent(0);
    setSupplierVatNumber('');
    setStatus('CONFIRMED');
    setNotes('');
    setPoRef('');
    setReturnRef('');
    setAttachment(null);
    setDuplicateWarning(null);
    setProductSearch('');
    setRows([]);
    setOtherCharges(0);
    setPaymentMethod('CASH');
    setPaidAmount(0);
    setBankAccount('');
    setCashStatus(CASH_PAID);
    setLinkedPO(null);
    setLinkedLensPO(null);
    setLinkedOrders([]);
    setLensReceivedDate(todayStr());
    setOrderSearch('');
    cellRefs.current = {};
  };

  // --- Save ---
  // Any grid row whose product only exists in the browser's local inventory is
  // created in the Product Master first, so "Save Purchase" also saves the item.
  const findBackendProduct = async (r) => {
    const code = String(r.barcode || '').trim().toLowerCase();
    const nameKey = (r.productName || '').trim().toLowerCase();
    const term = code || nameKey;
    if (!term) return null;
    try {
      const res = await axios.get('/api/products/items/', { params: { search: term } });
      const list = res.data?.results || res.data || [];
      return (Array.isArray(list) ? list : []).find(p => isBackendId(p.id) && (code
        ? [p.barcode, p.sku, ...(p.extra_barcodes || [])].some(c => String(c || '').trim().toLowerCase() === code)
        : (p.name || '').trim().toLowerCase() === nameKey)) || null;
    } catch (e) {
      return null;
    }
  };

  const tagProductError = (err, r) => {
    const data = err.response?.data;
    const detail = data && typeof data === 'object'
      ? Object.entries(data).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(' ') : v}`).join('; ')
      : (err.response ? `HTTP ${err.response.status}` : 'server not reachable');
    err.productLabel = `${r.productName || r.barcode || 'item'} (${detail})`;
    return err;
  };

  const resolveProductIds = async (itemRows) => {
    const idMap = {};
    for (const r of itemRows) {
      if (isBackendId(r.productId) || idMap[r.productId]) continue;

      const nameKey = (r.productName || '').trim().toLowerCase();
      const match = products.find(p => isBackendId(p.id) && (
        (r.barcode && (p.barcode === r.barcode || p.sku === r.barcode)) ||
        (nameKey && (p.name || '').trim().toLowerCase() === nameKey)
      ));
      if (match) { idMap[r.productId] = String(match.id); continue; }

      // The in-memory list can be stale or miss products (and their printed label codes), so
      // ask the server before creating — a duplicate barcode/SKU would fail the unique constraint.
      const existing = await findBackendProduct(r);
      if (existing) { idMap[r.productId] = String(existing.id); continue; }

      const newSku = () => `PRD-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
      const body = {
        name: (r.productName || r.barcode || 'Item').slice(0, 255),
        sku: (r.barcode || newSku()).slice(0, 150),
        barcode: r.barcode ? String(r.barcode).slice(0, 150) : null,
        hsn_code: String(r.hsnCode || '').slice(0, 15),
        cost_price: parseFloat(r.purchaseRate) || 0,
        retail_price: parseFloat(r.sellingPrice) || 0,
        wholesale_price: parseFloat(r.mrp) || 0,
        stock: 0,
        opening_stock: 0,
        extra_data: { gst: r.gstPercent != null ? String(r.gstPercent) : '' }
      };
      let res;
      try {
        res = await axios.post('/api/products/items/', body);
      } catch (err) {
        const errs = err.response?.data || {};
        if (err.response?.status !== 400 || !(errs.sku || errs.barcode)) throw tagProductError(err, r);
        // Barcode taken → reuse that product; only the SKU taken → retry with a generated one.
        const taken = errs.barcode ? await findBackendProduct(r) : null;
        if (taken) { idMap[r.productId] = String(taken.id); continue; }
        try {
          res = await axios.post('/api/products/items/', { ...body, sku: newSku(), ...(errs.barcode ? { barcode: null } : {}) });
        } catch (err2) {
          throw tagProductError(err2, r);
        }
      }
      idMap[r.productId] = String(res.data.id);
    }
    if (Object.keys(idMap).length === 0) return itemRows;
    return itemRows.map(r => idMap[r.productId] ? { ...r, productId: idMap[r.productId] } : r);
  };

  const buildPayload = (saveStatus, itemRows) => ({
    invoice_number: invoiceNumber,
    supplier_invoice_number: supplierInvoiceNumber || null,
    supplier: selectedSupplierId,
    purchase_date: purchaseDate,
    due_date: dueDate || null,
    purchase_type: purchaseType,
    warehouse: effectiveWarehouseId || null,
    branch: effectiveBranchId || null,
    gst_type: gstType,
    status: saveStatus,
    purchase_order_ref: poRef || null,
    purchase_return_ref: returnRef || null,
    notes: notes || null,
    gross_amount: totals.gross,
    discount_amount: totals.discount,
    tax_amount: totals.tax,
    other_charges: parseFloat(otherCharges) || 0,
    round_off: totals.roundOff,
    grand_total: totals.grandTotal,
    payment_method: paymentMethod,
    paid_amount: cashUnpaid ? 0 : (parseFloat(paidAmount) || 0),
    balance_amount: balanceAmount,
    bank_account: needsBank(paymentMethod) ? (bankAccount || null) : null,
    payment_status: paymentMethod === 'CASH' ? cashStatus : '',
    is_interstate: isInterstate,
    company_gstin: companyGstin || null,
    supplier_gstin: supplierGstin || null,
    cgst_amount: totals.cgst,
    sgst_amount: totals.sgst,
    igst_amount: totals.igst,
    cess_amount: totals.cess,
    supplier_vat_number: supplierVatNumber || null,
    vat_amount: totals.vat,
    items: itemRows.map(r => ({
      product: r.productId,
      barcode: r.barcode,
      batch_number: r.batchNumber || null,
      hsn_code: r.hsnCode || null,
      expiry_date: r.expiryDate || null,
      quantity: r.quantity,
      free_quantity: r.freeQuantity,
      purchase_rate: r.purchaseRate,
      discount_percent: r.discountPercent,
      discount_amount: r.discountAmount,
      gst_percent: r.gstPercent,
      gst_amount: r.gstAmount,
      cgst_percent: r.cgstPercent,
      cgst_amount: r.cgstAmount,
      sgst_percent: r.sgstPercent,
      sgst_amount: r.sgstAmount,
      igst_percent: r.igstPercent,
      igst_amount: r.igstAmount,
      cess_percent: r.cessPercent,
      cess_amount: r.cessAmount,
      vat_percent: r.vatPercent,
      vat_amount: r.vatAmount,
      mrp: r.mrp,
      selling_price: r.sellingPrice,
      margin_percent: r.marginPercent,
      line_total: r.lineTotal,
      item_group: r.lineGroup || ''
    }))
  });

  const syncLegacyStores = (savedInvoice) => {
    try {
      const existingPOs = JSON.parse(localStorage.getItem('optical_purchase_orders') || '[]');
      const poEntry = {
        id: savedInvoice.invoice_number,
        supplier: selectedSupplier?.name || selectedSupplier?.company_name || 'Supplier',
        item: `${rows.length} item(s)`,
        qty: totals.totalQty,
        total: totals.grandTotal,
        status: status === 'DRAFT' ? 'Draft' : 'Completed',
        paid: balanceAmount <= 0,
        date: purchaseDate
      };
      localStorage.setItem('optical_purchase_orders', JSON.stringify([poEntry, ...existingPOs]));

      // Browser stock cache: move each product by what this save changed — the whole quantity
      // for a new entry, only the difference for an edit (the server does the same). Adding the
      // full quantities again on every edit showed 1001×10 → 20 after an edit that left it at 10.
      const now = status !== 'DRAFT' ? unitsByProduct(rows) : {};
      const was = postedUnitsRef.current || {};
      const changes = Object.keys({ ...was, ...now })
        .map(pid => ({ pid, delta: (now[pid] || 0) - (was[pid] || 0) }))
        .filter(c => c.delta);
      if (changes.length) {
        const existingItems = JSON.parse(localStorage.getItem('optical_inventory_items') || '[]');
        changes.forEach(({ pid, delta }) => {
          const r = rows.find(x => String(x.productId) === pid) || {};
          const idx = existingItems.findIndex(i => String(i.id) === pid
            || (r.barcode && i.barcode === r.barcode) || (r.productName && i.name === r.productName));
          if (idx !== -1) {
            existingItems[idx].stock = (parseInt(existingItems[idx].stock) || 0) + delta;
          }
        });
        localStorage.setItem('optical_inventory_items', JSON.stringify(existingItems));
        window.dispatchEvent(new Event('optical_stock_updated'));
      }
      postedUnitsRef.current = now;

      window.dispatchEvent(new Event('optical_accounts_updated'));
    } catch (e) {}
  };

  const doSave = async (saveStatus, { print = false, andNew = false } = {}) => {
    if (!selectedSupplierId) { alert('Please select a supplier.'); supplierInputRef.current?.focus(); return; }
    // Only enforce "must have items" for brand-new confirmed entries. An existing entry
    // being edited (editingId set) may already have zero items — e.g. PINV-41159240 — and
    // blocking the save here made it impossible to update ANY field (Purchase Type included)
    // on that invoice ever again.
    if (!editingId && saveStatus !== 'DRAFT' && rows.length === 0) { alert('Please add at least one product line.'); productSearchRef.current?.focus(); return; }
    if (linkedOrders.length && saveStatus === 'DRAFT') {
      alert('Lenses pulled in by Order Number are received when the entry is saved — save it as Confirmed, not as a draft.');
      return;
    }
    if (linkedOrders.length && (!lensReceivedDate || lensReceivedDate > todayStr())) {
      alert('Enter the date the lenses were actually received (today or earlier).');
      return;
    }
    // Settings → "Require Confirmation Before Posting": a confirmed entry moves stock and payables.
    if (saveStatus !== 'DRAFT' && !confirmPosting(`${editingId ? 'the changes to ' : ''}this purchase entry`)) return;

    setSaving(true);
    try {
      let itemRows = rows;
      try {
        itemRows = await resolveProductIds(rows);
        if (itemRows !== rows) setRows(itemRows);
      } catch (e) {
        alert(`Couldn't save new product ${e.productLabel || ''} to the Product Master. Fix it via "Add New Product" and try again.`);
        setSaving(false);
        return;
      }
      const payload = buildPayload(saveStatus, itemRows);
      if (linkedLensPO && !editingId) payload.lens_purchase_order = linkedLensPO.id;
      if (linkedOrders.length && !editingId) {
        payload.lens_sales_orders = linkedOrders.map(o => o.id);
        payload.lens_received_date = lensReceivedDate;
      }
      const res = editingId
        ? await axios.put(`/api/purchase/invoices/${editingId}/`, payload)
        : await axios.post('/api/purchase/invoices/', payload);
      let saved = res.data;

      if (attachment) {
        try {
          const fd = new FormData();
          fd.append('attachment', attachment);
          const patchRes = await axios.patch(`/api/purchase/invoices/${saved.id}/`, fd, { headers: { 'Content-Type': 'multipart/form-data' } });
          saved = patchRes.data;
        } catch (e) {}
      }

      syncLegacyStores(saved);
      setLabelInvoiceId(saved.id);
      setLabelRefresh((n) => n + 1);

      if (linkedPO && saveStatus !== 'DRAFT') {
        axios.post(`/api/purchase/orders/${linkedPO.id}/mark-converted/`).then(fetchOpenPOs).catch(() => {});
      }

      const printable = {
        ...saved,
        lensPoNumber: !editingId && linkedLensPO ? linkedLensPO.po_number : '',
        lensOrderNumbers: !editingId ? linkedOrders.map(o => o.number) : [],
        wasEdit: Boolean(editingId),
        supplierName: selectedSupplier?.name || selectedSupplier?.company_name,
        items: rows.map(r => ({ ...r, productName: r.productName, item_group: r.lineGroup || '' }))
      };

      if (print) printPurchaseReceipt(printable);

      onSaveComplete?.(printable);

      // The server reports what the books did with this save (journals post on commit).
      const books = saved.accounting || {};
      const journals = (books.posted || []).map(j => j.entry_number).join(', ');
      if (books.failed?.length) {
        notify(`Purchase Entry ${saved.invoice_number} was saved, but it was NOT posted to the ledgers: ${books.failed[0].error} `
          + 'Fix it under Financial → Accounting Integration, then retry the failed posting.', 'error');
      } else {
        alert(`Purchase Entry ${saved.invoice_number} ${editingId ? 'updated' : 'saved'} successfully!${saveStatus === 'DRAFT' ? ' (Draft)' : ''}`
          + (journals ? ` Posted to ledgers: ${journals}.` : ''));
      }

      if (andNew || saveStatus !== 'DRAFT') resetForm();
    } catch (err) {
      const data = err.response?.data;
      let detail = '';
      if (typeof data === 'string') detail = data;
      else if (data && typeof data === 'object') {
        detail = data.detail || JSON.stringify(data);
      }
      alert(`Failed to save purchase entry. Please check the required fields and try again.${detail ? `\n\n${detail}` : ''}`);
    } finally {
      setSaving(false);
    }
  };

  // --- Keyboard shortcuts ---
  useEffect(() => {
    const handleShortcut = (e) => {
      // The Add Multiple Items dialog and the Lens Purchase Order dialogs / menu have their own
      // keys; nothing here may act behind them (Esc in a lens dialog must not clear this entry).
      if (multiItemsOpen || lensEditor || savedLensPO || shortcutHelpOpen || orderDialogOpen) return;
      // Esc pressed inside any dialog / menu closes that, never this form. Decided from where the
      // key was pressed: the closing dialog has already cleared its state by the time this runs.
      if (e.key === 'Escape' && (e.target?.closest?.('.MuiModal-root') || document.querySelector('.MuiModal-root:not(.MuiModal-hidden)'))) return;
      if (e.altKey && !e.ctrlKey && (e.key === 'l' || e.key === 'L')) { e.preventDefault(); openOrderDialog(); return; }
      if (e.ctrlKey && e.key === '/') { e.preventDefault(); setShortcutHelpOpen(true); return; }
      if (e.key === 'F2') { e.preventDefault(); dateInputRef.current?.focus(); }
      else if (e.key === 'F3') { e.preventDefault(); supplierInputRef.current?.focus(); }
      else if (e.key === 'F4') { e.preventDefault(); onRequestAddSupplier?.(); }
      else if (e.key === 'F5') { e.preventDefault(); setProductSearch(''); productSearchRef.current?.focus(); }
      else if (e.key === 'F6') { e.preventDefault(); productSearchRef.current?.focus(); }
      else if (e.key === 'F7') { e.preventDefault(); if (rows.length) focusCell(rows.length - 1, 'batchNumber'); }
      else if (e.key === 'F8') { e.preventDefault(); if (rows.length) focusCell(rows.length - 1, 'discountPercent'); }
      else if (e.key === 'F9') { e.preventDefault(); if (rows.length) focusCell(rows.length - 1, 'gstPercent'); }
      else if (e.key === 'F10') { e.preventDefault(); paidAmountRef.current?.focus(); }
      else if (e.ctrlKey && (e.key === 's' || e.key === 'S')) { e.preventDefault(); doSave(status); }
      else if (e.ctrlKey && (e.key === 'p' || e.key === 'P')) { e.preventDefault(); doSave(status, { print: true }); }
      else if (e.ctrlKey && (e.key === 'n' || e.key === 'N')) { e.preventDefault(); resetForm(); }
      else if (e.key === 'Escape') { e.preventDefault(); resetForm(); }
    };
    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  });

  const numCell = (rowIndex, field, opts = {}) => (
    <TextField
      inputRef={registerCellRef(rowIndex, field)}
      size="small"
      type={opts.type || 'number'}
      value={rows[rowIndex][field]}
      onChange={(e) => updateRowField(rowIndex, field, e.target.value)}
      onKeyDown={(e) => handleCellKeyDown(e, rowIndex, field)}
      sx={{ width: opts.width || 80, '& input': { py: 0.6, px: 0.8, fontSize: '0.8rem', textAlign: opts.type === 'text' ? 'left' : 'right' } }}
    />
  );

  return (
    <Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2, flexWrap: 'wrap', gap: 1 }}>
        <Box>
          <Stack direction="row" spacing={1} alignItems="center">
            <Typography variant="h5" sx={{ fontWeight: 800, color: 'primary.main' }}>
              Purchase Entry
            </Typography>
            {editingLabel && (
              <Chip
                size="small"
                color="warning"
                label={`Editing ${editingLabel}`}
                onDelete={resetForm}
                sx={{ fontWeight: 700 }}
              />
            )}
          </Stack>
          <Typography variant="caption" color="text.secondary">
            {editingLabel
              ? 'Editing an existing purchase entry — items are loaded exactly as saved. Save to update.'
              : `Single-screen supplier purchase entry with live ${taxOn ? `${taxLabel}, ` : ''}discount & margin calculation`}
          </Typography>
        </Box>
        {selectedSupplier && (
          <Chip
            icon={<SupplierIcon />}
            label={`Outstanding Balance: ${formatCurrency(parseFloat(selectedSupplier.balance ?? selectedSupplier.outstanding_balance ?? 0))}`}
            color={parseFloat(selectedSupplier.balance ?? selectedSupplier.outstanding_balance ?? 0) > 0 ? 'error' : 'success'}
            variant="outlined"
            sx={{ fontWeight: 700 }}
          />
        )}
      </Box>

      {duplicateWarning && (
        <Alert severity="warning" sx={{ mb: 2, borderRadius: 2 }} onClose={() => setDuplicateWarning(null)}>
          Possible duplicate: Supplier Invoice already recorded as <strong>{duplicateWarning.invoice_number}</strong> on {duplicateWarning.purchase_date} for {currencyPrefix()}{duplicateWarning.grand_total}.
        </Alert>
      )}

      {/* 1. Header — one keyboard chain: Enter / ↑ / ↓ walk the fields, Enter in a list picks and
          moves on, Enter on a dropdown opens it; Enter on Notes goes to the product search. */}
      <Card variant="outlined" sx={{ p: 2, mb: 2, borderRadius: 3 }} {...navScopeProps}>
        <Grid container spacing={1.5}>
          <Grid item xs={12} sm={6} md={3}>
            <Autocomplete
              options={allSuppliers}
              getOptionLabel={(o) => o.name || o.company_name || ''}
              value={selectedSupplier || null}
              loading={suppliersLoading}
              loadingText="Loading suppliers…"
              autoHighlight
              onChange={(e, val) => { setSelectedSupplierId(val ? val.id : ''); if (val) focusNextAfterRender(document.activeElement, 60); }}
              renderInput={(params) => (
                <TextField {...params} label="Supplier" size="small" inputRef={supplierInputRef}
                  InputLabelProps={{ ...params.InputLabelProps, ...(suppliersLoading ? { shrink: true } : {}) }}
                  InputProps={{ ...params.InputProps,
                    // First load with nothing cached yet: a shimmer instead of a blank field that
                    // later fills in by itself. The input stays focusable meanwhile (F3).
                    startAdornment: suppliersLoading && !params.inputProps.value
                      ? <Skeleton variant="text" animation="wave" sx={{ flex: 1, minWidth: 80, mr: 1 }} aria-label="Loading suppliers" />
                      : params.InputProps.startAdornment,
                    endAdornment: (
                    <>
                      <Tooltip title="Add Supplier (F4)">
                        <IconButton size="small" tabIndex={-1} onClick={() => onRequestAddSupplier?.()}><AddIcon fontSize="small" /></IconButton>
                      </Tooltip>
                      {params.InputProps.endAdornment}
                    </>
                  ) }}
                />
              )}
            />
          </Grid>
          <Grid item xs={6} sm={3} md={1.5}>
            {systemNumber && !editingId ? (
              <TextField fullWidth size="small" label="Invoice No." value={systemNumber}
                InputProps={{ readOnly: true }} title="Assigned on save from Settings → Numbering Sequences" />
            ) : (
              <TextField fullWidth size="small" label="Invoice No." value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} />
            )}
          </Grid>
          <Grid item xs={6} sm={3} md={1.5}>
            <TextField fullWidth size="small" label="Supplier Inv. No." value={supplierInvoiceNumber}
              onChange={(e) => setSupplierInvoiceNumber(e.target.value)} onBlur={checkDuplicate} />
          </Grid>
          <Grid item xs={6} sm={3} md={1.5}>
            <QuickDatePickerField label="Purchase Date" value={purchaseDate} onChange={setPurchaseDate} sx={{}} />
          </Grid>
          <Grid item xs={6} sm={3} md={1.5}>
            <QuickDatePickerField label="Due Date" value={dueDate} onChange={setDueDate} />
          </Grid>
          <Grid item xs={6} sm={3} md={1.5}>
            <TextField select fullWidth size="small" label="Purchase Type" value={purchaseType} onChange={(e) => setPurchaseType(e.target.value)} SelectProps={{ ...enterOpensSelectProps }}>
              <MenuItem value="CASH">Cash</MenuItem>
              <MenuItem value="CREDIT">Credit</MenuItem>
            </TextField>
          </Grid>

          <Grid item xs={6} sm={3} md={1.5}>
            <TextField select fullWidth size="small" label="Warehouse" InputLabelProps={{ shrink: true }} value={warehouses.some(w => String(w.id) === effectiveWarehouseId) ? effectiveWarehouseId : ''} onChange={(e) => setWarehouseId(e.target.value)} SelectProps={{ ...enterOpensSelectProps }}>
              {warehouses.map(w => <MenuItem key={w.id} value={String(w.id)}>{w.name}</MenuItem>)}
            </TextField>
          </Grid>
          <Grid item xs={6} sm={3} md={1.5}>
            <TextField select fullWidth size="small" label="Branch" InputLabelProps={{ shrink: true }} value={branches.some(b => String(b.id) === effectiveBranchId) ? effectiveBranchId : ''} onChange={(e) => { setBranchId(e.target.value); setWarehouseId(''); }} SelectProps={{ ...enterOpensSelectProps }}>
              {branches.map(b => <MenuItem key={b.id} value={String(b.id)}>{b.name}{b.is_default ? ' (Main)' : ''}</MenuItem>)}
            </TextField>
          </Grid>
          {taxUi && (<>
          <Grid item xs={6} sm={3} md={1.5}>
            <TextField select fullWidth size="small" label={`${taxLabel} Type`} value={gstType} onChange={(e) => setGstType(e.target.value)} SelectProps={{ ...enterOpensSelectProps }}>
              <MenuItem value="EXCLUSIVE">Exclusive</MenuItem>
              <MenuItem value="INCLUSIVE">Inclusive</MenuItem>
              <MenuItem value="NO_GST">No {taxLabel}</MenuItem>
            </TextField>
          </Grid>
          <Grid item xs={6} sm={3} md={1.5}>
            <TextField
              type="number" fullWidth size="small" label={`Default ${taxLabel} %`}
              value={defaultGstPercent} onChange={(e) => setDefaultGstPercent(parseFloat(e.target.value) || 0)}
              disabled={gstType === 'NO_GST'}
              helperText="Applied to newly added items"
            />
          </Grid>
          </>)}
          <Grid item xs={6} sm={3} md={1.5}>
            <TextField select fullWidth size="small" label="Status" value={status} onChange={(e) => setStatus(e.target.value)} SelectProps={{ ...enterOpensSelectProps }}>
              <MenuItem value="CONFIRMED">Confirmed</MenuItem>
              <MenuItem value="DRAFT">Draft</MenuItem>
            </TextField>
          </Grid>
          <Grid item xs={6} sm={3} md={1.5}>
            <Autocomplete
              freeSolo
              options={openPOs}
              getOptionLabel={(o) => (typeof o === 'string' ? o : `${o.order_number} (${o.items?.length || 0} items)`)}
              inputValue={poRef}
              onInputChange={(e, val) => setPoRef(val)}
              onChange={(e, val) => { if (val && typeof val !== 'string') applyPurchaseOrder(val); }}
              renderInput={(params) => <TextField {...params} size="small" label="Convert Purchase Order" placeholder="Select an open PO to convert" />}
            />
            {linkedPO && (
              <Chip size="small" label={`Converting ${linkedPO.order_number}`} onDelete={() => setLinkedPO(null)} color="primary" variant="outlined" sx={{ mt: 0.5, fontWeight: 700 }} />
            )}
            {linkedLensPO && !editingId && (
              <Tooltip title={`${linkedLensPO.pieces_received} of ${linkedLensPO.pieces_total} lenses received. Saving links this entry to the Lens PO; stock comes in only through this entry.`}>
                <Chip size="small" label={`Lens PO ${linkedLensPO.po_number}`} onDelete={() => setLinkedLensPO(null)} color="secondary" variant="outlined" sx={{ mt: 0.5, fontWeight: 700 }} />
              </Tooltip>
            )}
          </Grid>
          <Grid item xs={6} sm={3} md={1.5}>
            <TextField fullWidth size="small" label="Return Reference" value={returnRef} onChange={(e) => setReturnRef(e.target.value)} />
          </Grid>
          <Grid item xs={12} sm={6} md={3}>
            <TextField fullWidth size="small" label="Notes" value={notes} onChange={(e) => setNotes(e.target.value)}
              inputProps={{ 'data-nav-enter': 'input[data-pe-product-search]' }} />
          </Grid>
          <Grid item xs={12} sm={6} md={3}>
            <Button component="label" variant="outlined" size="small" startIcon={<AttachFileIcon />} sx={{ height: 40, textTransform: 'none' }}>
              {attachment ? attachment.name.slice(0, 22) : 'Attach Invoice (PDF/Image)'}
              <input type="file" hidden accept=".pdf,.png,.jpg,.jpeg,.webp" onChange={(e) => setAttachment(e.target.files?.[0] || null)} />
            </Button>
            {savedAttachment && !attachment && (
              <Button size="small" sx={{ ml: 1, height: 40, textTransform: 'none' }}
                onClick={async () => {
                  try {
                    const { data } = await axios.get(`/api/purchase/invoices/${savedAttachment.id}/attachment-link/`);
                    const base = (axios.defaults.baseURL || '').replace(/\/$/, '');
                    window.open(`${base}${data.url}`, '_blank', 'noopener');
                  } catch (e) {
                    notify('The attachment could not be opened.', 'error');
                  }
                }}>
                View {savedAttachment.name.slice(0, 18)}
              </Button>
            )}
          </Grid>
        </Grid>
      </Card>

      {/* 1b. Tax (GST / VAT …) details master section — only relevant once tax actually applies */}
      {gstType !== 'NO_GST' && (
        <Card variant="outlined" sx={{ p: 2, mb: 2, borderRadius: 3, borderColor: '#c7d2fe', bgcolor: '#f5f7ff' }}>
          <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 1.5 }}>
            <Typography variant="subtitle2" fontWeight={800} color="primary.main">{taxLabel} Details</Typography>
            {gstSplit && <Chip
              size="small"
              label={isInterstate ? 'Inter-State — IGST applies' : 'Intra-State — CGST + SGST applies'}
              color={isInterstate ? 'warning' : 'success'}
              sx={{ fontWeight: 700 }}
            />}
          </Stack>
          <Grid container spacing={2}>
            <Grid item xs={6} sm={3} md={2.4}>
              <TextField fullWidth size="small" label={`Company ${taxRegLabel}`} value={companyGstin} placeholder="Not set in Settings" InputProps={{ readOnly: true }} />
            </Grid>
            <Grid item xs={6} sm={3} md={2.4}>
              <TextField fullWidth size="small" label={`Supplier ${taxRegLabel}`} value={supplierGstin} placeholder={`No ${taxRegLabel} on file`} InputProps={{ readOnly: true }} />
            </Grid>
            {gstSplit && (<>
            <Grid item xs={6} sm={3} md={2.4}>
              <TextField fullWidth size="small" label="CGST %" value={isInterstate ? '0.00' : (defaultGstPercent / 2).toFixed(2)} InputProps={{ readOnly: true }} />
            </Grid>
            <Grid item xs={6} sm={3} md={2.4}>
              <TextField fullWidth size="small" label="SGST %" value={isInterstate ? '0.00' : (defaultGstPercent / 2).toFixed(2)} InputProps={{ readOnly: true }} />
            </Grid>
            <Grid item xs={6} sm={3} md={2.4}>
              <TextField fullWidth size="small" label="IGST %" value={isInterstate ? defaultGstPercent : '0.00'} InputProps={{ readOnly: true }} />
            </Grid>
            </>)}
          </Grid>
          <Grid container spacing={2} sx={{ mt: 0.25 }}>
            <Grid item xs={6} sm={3} md={2.4}>
              <TextField
                type="number" fullWidth size="small" label="Default Cess %"
                value={defaultCessPercent} onChange={(e) => setDefaultCessPercent(parseFloat(e.target.value) || 0)}
                helperText="Applied to newly added items"
              />
            </Grid>
          </Grid>

          <Divider sx={{ my: 1.75 }} />
          <Typography variant="subtitle2" fontWeight={800} color="text.secondary" sx={{ mb: 1 }}>{taxLabel === 'VAT' ? 'Additional VAT' : 'VAT Details'}</Typography>
          <Grid container spacing={2}>
            <Grid item xs={6} sm={4} md={2.4}>
              <TextField
                fullWidth size="small" label="Supplier VAT Number"
                value={supplierVatNumber} onChange={(e) => setSupplierVatNumber(e.target.value)}
                placeholder="If applicable"
              />
            </Grid>
            <Grid item xs={6} sm={4} md={2.4}>
              <TextField
                type="number" fullWidth size="small" label="Default VAT %"
                value={defaultVatPercent} onChange={(e) => setDefaultVatPercent(parseFloat(e.target.value) || 0)}
                helperText="Applied to newly added items"
              />
            </Grid>
          </Grid>
        </Card>
      )}

      {/* 2. Product Search */}
      <Paper elevation={0} sx={{ p: '5px 8px 5px 20px', mb: 2, display: 'flex', alignItems: 'center', gap: 1.5, border: '1px solid', borderColor: '#cbd5e1', borderRadius: '32px', bgcolor: '#fff', boxShadow: '0 2px 8px rgba(0,0,0,0.02)' }}>
        <SearchIcon color="primary" />
        <Autocomplete
          fullWidth
          freeSolo
          autoHighlight
          options={filteredProducts}
          getOptionLabel={(o) => (typeof o === 'string' ? o : o.name || '')}
          inputValue={productSearch}
          onInputChange={(e, val, reason) => {
            // MUI fires this again with reason 'reset' right after a selection, syncing the
            // visible text to the picked option's label — ignoring that keeps the box cleared
            // (as addProductToGrid already set it) instead of it snapping back to the product name.
            if (reason === 'input' || reason === 'clear') setProductSearch(val);
          }}
          onChange={(e, val) => {
            if (!val) return;
            // autoHighlight normally makes Enter select the highlighted product object; this
            // is a fallback for when freeSolo still hands back the raw typed text (e.g. Enter
            // pressed before the debounced option list catches up) so the top match still
            // gets added instead of silently doing nothing.
            const product = typeof val !== 'string' ? val : findTopProductMatch(val);
            if (product) addProductToGrid(product, { openDialog: true });
          }}
          renderOption={(props, option) => (
            <li {...props} key={option.id}>
              <Box>
                <Typography variant="body2" fontWeight={700}>{option.name}</Typography>
                <Typography variant="caption" color="text.secondary">SKU: {option.sku || '-'} | Barcode: {option.barcode || '-'} | Stock: {option.stock ?? 0}</Typography>
              </Box>
            </li>
          )}
          renderInput={(params) => (
            <TextField {...params} inputRef={productSearchRef} variant="standard" placeholder="Scan Barcode or Search Product by Name / SKU / Batch (F6)"
              inputProps={{ ...params.inputProps, 'data-pe-product-search': '' }}
              InputProps={{ ...params.InputProps, disableUnderline: true }} />
          )}
          sx={{ flexGrow: 1 }}
        />
        <Tooltip title="Create a new product in the Product Master">
          <Button
            variant="contained"
            size="small"
            startIcon={<AddIcon />}
            onClick={() => setAddProductOpen(true)}
            sx={{ flexShrink: 0, fontWeight: 800, borderRadius: '24px', px: 2, whiteSpace: 'nowrap' }}
          >
            Add New Product
          </Button>
        </Tooltip>
        <Tooltip title="Add several items or variants (colour, size, power…) at once">
          <Button
            variant="outlined"
            size="small"
            startIcon={<MultiItemsIcon />}
            // Transition: mounting the dialog is heavy; let the click paint first (INP).
            onClick={() => startTransition(() => setMultiItemsOpen(true))}
            sx={{ flexShrink: 0, fontWeight: 800, borderRadius: '24px', px: 2, whiteSpace: 'nowrap' }}
          >
            Add Multiple Items
          </Button>
        </Tooltip>
        <Tooltip title={editingId ? 'Customer orders are added to new entries only' : 'Alt+L — find a customer order by Order Number (or patient / Lens PO no.) and add its pending or placed lenses to this purchase'}>
          <span>
            <Button
              ref={orderBtnRef}
              variant="outlined"
              color="secondary"
              size="small"
              startIcon={<SearchIcon />}
              disabled={Boolean(editingId)}
              onClick={openOrderDialog}
              data-testid="pe-order-search-btn"
              sx={{ flexShrink: 0, fontWeight: 800, borderRadius: '24px', px: 2, whiteSpace: 'nowrap' }}
            >
              Search Order Number (Alt+L)
            </Button>
          </span>
        </Tooltip>
      </Paper>
      <Dialog open={orderDialogOpen} onClose={closeOrderDialog} maxWidth="md" fullWidth data-testid="pe-order-dialog">
        <DialogTitle sx={{ fontWeight: 800, pb: 1 }}>
          Search Order Number
          <Typography variant="caption" display="block" color="text.secondary">
            Customer orders with lenses still to purchase. Pick one to add its lenses to this entry — ↑↓ to move, Enter to add, Esc to close.
          </Typography>
        </DialogTitle>
        <DialogContent dividers sx={{ pt: 1.5 }}>
          <TextField
            autoFocus
            fullWidth
            size="small"
            inputRef={orderSearchRef}
            value={orderSearch}
            onChange={(e) => setOrderSearch(e.target.value)}
            onKeyDown={onOrderSearchKeys}
            placeholder="Order number (ORD-…), patient name / code / phone, or Lens PO no. (LPO-…)"
            InputProps={{ startAdornment: <SearchIcon fontSize="small" sx={{ mr: 1, color: 'text.secondary' }} /> }}
            sx={{ mb: 1.5 }}
          />
          <TableContainer component={Paper} variant="outlined" sx={{ maxHeight: 420 }}>
            <Table size="small" stickyHeader>
              <TableHead>
                <TableRow sx={{ '& th': { fontWeight: 800 } }}>
                  <TableCell>Order No</TableCell>
                  <TableCell>Date</TableCell>
                  <TableCell>Customer</TableCell>
                  <TableCell>Status</TableCell>
                  <TableCell align="center">Lenses waiting</TableCell>
                  <TableCell>Lens PO</TableCell>
                  <TableCell align="right" />
                </TableRow>
              </TableHead>
              <TableBody>
                {orderLoading && orderOptions.length === 0 && [0, 1, 2].map(i => (
                  <TableRow key={`sk-${i}`}><TableCell colSpan={7}><Skeleton height={24} /></TableCell></TableRow>
                ))}
                {!orderLoading && orderOptions.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={7} align="center" sx={{ py: 4, color: 'text.secondary' }}>
                      {orderSearch.trim() ? 'No customer order with lenses waiting matches this search.' : 'No customer orders are waiting for lenses.'}
                    </TableCell>
                  </TableRow>
                )}
                {orderOptions.map((o, i) => {
                  const waiting = Math.max(0, (o.totals?.required || 0) - (o.totals?.stocked || 0));
                  const added = linkedOrders.some(x => x.id === String(o.id));
                  return (
                    <TableRow
                      key={o.id}
                      hover
                      selected={i === orderActive}
                      data-order-row={i}
                      onMouseEnter={() => setOrderActive(i)}
                      onClick={() => pickOrder(o)}
                      sx={{ cursor: 'pointer', opacity: added ? 0.55 : 1 }}
                    >
                      <TableCell sx={{ fontWeight: 800, whiteSpace: 'nowrap' }}>{o.invoice_number}</TableCell>
                      <TableCell sx={{ whiteSpace: 'nowrap' }}>{dmy(o.invoice_date)}</TableCell>
                      <TableCell>
                        <Typography variant="body2" fontWeight={700}>{o.customer_name || '—'}</Typography>
                        <Typography variant="caption" color="text.secondary">
                          {[o.patient_code, o.customer_phone].filter(Boolean).join(' · ')}
                        </Typography>
                      </TableCell>
                      <TableCell><Chip size="small" variant="outlined" color="secondary" label={o.queue_status_label} /></TableCell>
                      <TableCell align="center" sx={{ fontWeight: 800 }}>{waiting}</TableCell>
                      <TableCell sx={{ fontSize: '0.75rem' }}>{(o.purchase_orders || []).map(x => x.po_number).join(', ') || 'Not ordered yet'}</TableCell>
                      <TableCell align="right">
                        {added
                          ? <Chip size="small" label="Added" />
                          : <Button size="small" variant={i === orderActive ? 'contained' : 'outlined'} color="secondary" onClick={(e) => { e.stopPropagation(); pickOrder(o); }}>Add</Button>}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </TableContainer>
        </DialogContent>
        <DialogActions>
          <Typography variant="caption" color="text.secondary" sx={{ mr: 'auto', pl: 1 }}>
            {orderLoading ? 'Searching…' : `${orderOptions.length} order${orderOptions.length === 1 ? '' : 's'}`}
          </Typography>
          <Button onClick={closeOrderDialog}>Close (Esc)</Button>
        </DialogActions>
      </Dialog>
      {lensEditor && (
        <LensPOEditor
          open
          entryMode
          seed={{
            supplier: UUID_RE.test(String(selectedSupplierId)) ? selectedSupplierId : '',
            items: lensEditor.seedItems || [],
            remarks: lensEditor.remarks || '',
          }}
          lockSupplier={UUID_RE.test(String(selectedSupplierId))}
          suppliers={suppliers.filter(sp => UUID_RE.test(String(sp.id)))}
          lensProducts={lensProducts}
          productsLoading={lensProductsLoading}
          onClose={() => { setLensEditor(null); setTimeout(() => orderBtnRef.current?.focus(), 60); }}
          onSaved={onLensPOSaved}
        />
      )}
      <Dialog open={Boolean(savedLensPO)} onClose={() => { setSavedLensPO(null); focusSaveButton(); }} maxWidth="xs" fullWidth {...navDialogProps}>
        <DialogTitle sx={{ fontWeight: 800 }}>Lens PO {savedLensPO?.po.po_number}</DialogTitle>
        {savedLensPO?.others?.length > 0 && (
          <Typography variant="body2" sx={{ px: 3, mt: -1, mb: 1 }} color="text.secondary">
            Also ordered: {savedLensPO.others.map(x => `${x.po_number} (${x.supplier_name})`).join(', ')} — print those from Purchase → Lens Purchase Order.
          </Typography>
        )}
        <DialogContent>
          <Typography variant="body2">
            {savedLensPO?.po.supplier_name} · {poQtyLabel(savedLensPO?.po.items || [])}
          </Typography>
          <Typography variant="body2" sx={{ mt: 1 }} color="text.secondary">
            {savedLensPO?.receivedNow
              ? 'All lenses were received and added to this Purchase Entry. Saving the entry brings them into stock and links it to the lens order.'
              : 'Ordered from the lab — no stock or invoice yet. When the lenses arrive, find the customer order here with Search Order Number and save the entry with the actual received date.'}
          </Typography>
        </DialogContent>
        <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
          <Button onClick={() => { setSavedLensPO(null); focusSaveButton(); }}>Close (Esc)</Button>
          <Button startIcon={<PrintIcon />} onClick={() => printLensPO(savedLensPO.po, { variant: 'internal' })}>Internal Copy</Button>
          {/* The cursor starts here: Enter prints, Esc continues with the entry. */}
          <Button variant="contained" startIcon={<PrintIcon />} onClick={() => printLensPO(savedLensPO.po, { variant: 'vendor' })} data-nav-stop="">Print Order Form (Enter)</Button>
        </DialogActions>
      </Dialog>
      <ShortcutHelpDialog open={shortcutHelpOpen} onClose={() => setShortcutHelpOpen(false)} shortcuts={PURCHASE_ENTRY_SHORTCUTS} title="Purchase Entry" />

      {linkedOrders.length > 0 && (
        <Card variant="outlined" sx={{ borderRadius: 3, p: 2, mb: 2, borderColor: 'secondary.light' }} data-testid="pe-linked-orders">
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
            <Box sx={{ flex: '1 1 320px', minWidth: 0 }}>
              <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 0.75 }}>Lenses from customer orders</Typography>
              <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap' }}>
                {linkedOrders.map(o => (
                  <Chip
                    key={o.id}
                    icon={<LensIcon />}
                    color="secondary"
                    variant="outlined"
                    label={`${o.number}${o.customer ? ` · ${o.customer}` : ''}${o.poNumbers.length ? ` · ${o.poNumbers.join(', ')}` : ' · not ordered yet'}`}
                    onDelete={() => removeLinkedOrder(o.id)}
                  />
                ))}
              </Box>
            </Box>
            <Box sx={{ width: 230 }}>
              <TextField
                type="date"
                size="small"
                fullWidth
                label="Actual Received Date"
                value={lensReceivedDate}
                onChange={(e) => setLensReceivedDate(e.target.value)}
                inputProps={{ max: todayStr(), 'data-testid': 'pe-lens-received-date' }}
                InputLabelProps={{ shrink: true }}
                helperText={latestExpected
                  ? (lensReceivedDate && lensReceivedDate !== latestExpected
                    ? `Expected ${dmy(latestExpected)} — arrived ${lensReceivedDate > latestExpected ? 'late' : 'early'}`
                    : `Expected ${dmy(latestExpected)}`)
                  : 'The day the lenses arrived'}
                FormHelperTextProps={{ sx: { color: latestExpected && lensReceivedDate > latestExpected ? 'warning.main' : undefined } }}
              />
            </Box>
          </Box>
        </Card>
      )}

      {/* 3. Item Grid trigger — the grid itself lives in a popup (see Dialog below) */}
      <Card
        variant="outlined"
        sx={{ borderRadius: 3, p: 2, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 2, cursor: 'pointer' }}
        onClick={() => setItemsDialogOpen(true)}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <Badge badgeContent={rows.length} color="primary" showZero>
            <ListAltIcon color="action" />
          </Badge>
          <Box>
            <Typography variant="body2" fontWeight={700}>
              {rows.length === 0 ? 'No items added yet' : `${rows.length} item${rows.length === 1 ? '' : 's'} · Qty ${totals.totalQty}`}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              {rows.length === 0 ? 'Scan a barcode or search a product above to add it here.' : 'Click to view or edit the item grid'}
            </Typography>
          </Box>
        </Box>
        <Stack direction="row" spacing={1} onClick={(e) => e.stopPropagation()}>
          <Button variant="outlined" size="small" startIcon={<ListAltIcon />} onClick={() => setItemsDialogOpen(true)}>
            {rows.length === 0 ? 'Add Items' : 'View / Edit Items'}
          </Button>
          <Button
            variant="contained"
            size="small"
            color="primary"
            startIcon={<SaveIcon />}
            disabled={saving || rows.length === 0}
            onClick={() => doSave(status)}
            sx={{ fontWeight: 800 }}
          >
            Save Item
          </Button>
        </Stack>
      </Card>

      <Dialog
        open={itemsDialogOpen}
        onClose={() => setItemsDialogOpen(false)}
        maxWidth="xl"
        fullWidth
        PaperProps={{ sx: { borderRadius: 3 } }}
        TransitionProps={{
          onEntered: () => {
            if (pendingFocusRow != null) {
              focusCell(pendingFocusRow, 'quantity');
              setPendingFocusRow(null);
            }
          }
        }}
      >
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontWeight: 800 }}>
          Purchase Items
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
            <Button size="small" startIcon={<ViewColumnIcon fontSize="small" />} onClick={(e) => setColumnMenuAnchor(e.currentTarget)} sx={{ fontWeight: 700, textTransform: 'none' }}>
              Columns
            </Button>
            <IconButton size="small" onClick={() => setItemsDialogOpen(false)}><CloseIcon fontSize="small" /></IconButton>
          </Box>
        </DialogTitle>
        <Menu anchorEl={columnMenuAnchor} open={Boolean(columnMenuAnchor)} onClose={() => setColumnMenuAnchor(null)}>
          {[
            ['barcode', 'Barcode'], ['batch', 'Batch'], ['hsn', 'HSN/SAC'], ['expiry', 'Expiry'], ['free', 'Free Qty'],
            ['discPercent', 'Disc %'], ['discAmt', 'Disc Amt'],
            ['gst', gstSplit ? 'GST % / GST Amt / CGST / SGST / IGST' : `${taxLabel} % / ${taxLabel} Amt`], ['cess', 'Cess % / Cess Amt'], ['vat', taxLabel === 'VAT' ? 'Addl. VAT % / Amt' : 'VAT % / VAT Amt'],
            ['mrp', 'MRP'], ['selling', 'Selling Price'], ['marginPercent', 'Margin %']
          ].map(([key, label]) => (
            <MenuItem key={key} dense onClick={() => toggleCol(key)} sx={{ py: 0.25 }}>
              <FormControlLabel
                control={<Checkbox size="small" checked={colVis[key]} onChange={() => toggleCol(key)} onClick={(e) => e.stopPropagation()} />}
                label={<Typography variant="body2">{label}</Typography>}
                sx={{ m: 0, width: '100%' }}
              />
            </MenuItem>
          ))}
        </Menu>
        <DialogContent dividers sx={{ p: 0 }}>
          <TableContainer sx={{ maxHeight: '65vh' }}>
            <Table size="small" stickyHeader>
              <TableHead>
                <TableRow sx={{ '& th': { fontWeight: 700, fontSize: '0.72rem', bgcolor: 'action.hover', whiteSpace: 'nowrap' } }}>
                  <TableCell>#</TableCell>
                  {colVis.barcode && <TableCell>Barcode</TableCell>}
                  <TableCell>Product</TableCell>
                  {colVis.batch && <TableCell>Batch</TableCell>}
                  {colVis.hsn && <TableCell>HSN/SAC</TableCell>}
                  {colVis.expiry && <TableCell>Expiry</TableCell>}
                  <TableCell align="right">Qty</TableCell>
                  {colVis.free && <TableCell align="right">Free</TableCell>}
                  <TableCell align="right">Rate</TableCell>
                  {colVis.discPercent && <TableCell align="right">Disc %</TableCell>}
                  {colVis.discAmt && <TableCell align="right">Disc Amt</TableCell>}
                  {showGst && (
                    <>
                      <TableCell align="right">{taxLabel} %</TableCell>
                      <TableCell align="right">{taxLabel} Amt</TableCell>
                      {!gstSplit ? null : isInterstate ? (
                        <TableCell align="right">IGST Amt</TableCell>
                      ) : (
                        <>
                          <TableCell align="right">CGST Amt</TableCell>
                          <TableCell align="right">SGST Amt</TableCell>
                        </>
                      )}
                    </>
                  )}
                  {showCess && (
                    <>
                      <TableCell align="right">Cess %</TableCell>
                      <TableCell align="right">Cess Amt</TableCell>
                    </>
                  )}
                  {showVat && (
                    <>
                      <TableCell align="right">{taxLabel === 'VAT' ? 'Addl. VAT %' : 'VAT %'}</TableCell>
                      <TableCell align="right">{taxLabel === 'VAT' ? 'Addl. VAT Amt' : 'VAT Amt'}</TableCell>
                    </>
                  )}
                  {colVis.mrp && <TableCell align="right">MRP</TableCell>}
                  {colVis.selling && <TableCell align="right">Selling</TableCell>}
                  {colVis.marginPercent && <TableCell align="right">Margin %</TableCell>}
                  <TableCell align="right">Line Total</TableCell>
                  <TableCell />
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={columnCount} align="center" sx={{ py: 6 }}>
                      <EmptyIcon sx={{ fontSize: 32, color: 'text.disabled', mb: 1 }} />
                      <Typography variant="body2" color="text.secondary">Scan a barcode or search a product above to add it here.</Typography>
                    </TableCell>
                  </TableRow>
                ) : rows.map((row, idx) => (
                  <TableRow key={row.rowId} hover>
                    <TableCell sx={{ fontSize: '0.75rem' }}>{idx + 1}</TableCell>
                    {colVis.barcode && (
                      <TableCell sx={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>{row.barcode || '-'}</TableCell>
                    )}
                    <TableCell sx={{ minWidth: 150 }}>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
                        <Typography variant="body2" fontWeight={700} noWrap>{row.productName}</Typography>
                        <Chip size="small" label={row.lineGroup === 'LENS' ? 'Lens' : 'Other'} color={row.lineGroup === 'LENS' ? 'secondary' : 'default'}
                          variant="outlined" sx={{ height: 18, fontSize: '0.65rem', fontWeight: 700 }} />
                      </Box>
                      {row.lensNote && (
                        <Typography variant="caption" color="secondary.main" noWrap sx={{ display: 'block' }} title={row.lensNote}>{row.lensNote}</Typography>
                      )}
                      <Typography variant="caption" color="text.secondary" noWrap sx={{ display: 'block' }}>
                        Stock: {row.currentStock} → {row.currentStock + (parseFloat(row.quantity) || 0) + (parseFloat(row.freeQuantity) || 0)}
                        {row.lastRate != null && ` | Last Rate: ${currencyPrefix()}${row.lastRate}`}
                      </Typography>
                    </TableCell>
                    {colVis.batch && <TableCell>{numCell(idx, 'batchNumber', { type: 'text', width: 90 })}</TableCell>}
                    {colVis.hsn && <TableCell>{numCell(idx, 'hsnCode', { type: 'text', width: 85 })}</TableCell>}
                    {colVis.expiry && <TableCell>{numCell(idx, 'expiryDate', { type: 'date', width: 130 })}</TableCell>}
                    <TableCell align="right">{numCell(idx, 'quantity', { width: 65 })}</TableCell>
                    {colVis.free && <TableCell align="right">{numCell(idx, 'freeQuantity', { width: 60 })}</TableCell>}
                    <TableCell align="right">{numCell(idx, 'purchaseRate', { width: 80 })}</TableCell>
                    {colVis.discPercent && <TableCell align="right">{numCell(idx, 'discountPercent', { width: 65 })}</TableCell>}
                    {colVis.discAmt && <TableCell align="right">{numCell(idx, 'discountAmount', { width: 75 })}</TableCell>}
                    {showGst && (
                      <>
                        <TableCell align="right">{numCell(idx, 'gstPercent', { width: 60 })}</TableCell>
                        <TableCell align="right" sx={{ fontSize: '0.78rem', fontWeight: 600 }}>{currencyPrefix()}{row.gstAmount}</TableCell>
                        {!gstSplit ? null : isInterstate ? (
                          <TableCell align="right" sx={{ fontSize: '0.78rem' }}>{currencyPrefix()}{row.igstAmount}</TableCell>
                        ) : (
                          <>
                            <TableCell align="right" sx={{ fontSize: '0.78rem' }}>{currencyPrefix()}{row.cgstAmount}</TableCell>
                            <TableCell align="right" sx={{ fontSize: '0.78rem' }}>{currencyPrefix()}{row.sgstAmount}</TableCell>
                          </>
                        )}
                      </>
                    )}
                    {showCess && (
                      <>
                        <TableCell align="right">{numCell(idx, 'cessPercent', { width: 60 })}</TableCell>
                        <TableCell align="right" sx={{ fontSize: '0.78rem' }}>{currencyPrefix()}{row.cessAmount}</TableCell>
                      </>
                    )}
                    {showVat && (
                      <>
                        <TableCell align="right">{numCell(idx, 'vatPercent', { width: 60 })}</TableCell>
                        <TableCell align="right" sx={{ fontSize: '0.78rem' }}>{currencyPrefix()}{row.vatAmount}</TableCell>
                      </>
                    )}
                    {colVis.mrp && <TableCell align="right">{numCell(idx, 'mrp', { width: 75 })}</TableCell>}
                    {colVis.selling && <TableCell align="right">{numCell(idx, 'sellingPrice', { width: 80 })}</TableCell>}
                    {colVis.marginPercent && <TableCell align="right">{numCell(idx, 'marginPercent', { width: 65 })}</TableCell>}
                    <TableCell align="right" sx={{ fontWeight: 800, fontSize: '0.8rem' }}>{currencyPrefix()}{row.lineTotal}</TableCell>
                    <TableCell>
                      <IconButton size="small" color="error" onClick={() => deleteRow(idx)}><DeleteIcon fontSize="small" /></IconButton>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </DialogContent>
        <DialogActions>
          <Typography variant="caption" color="text.secondary" sx={{ mr: 'auto', pl: 1 }}>
            {gstType === 'NO_GST' ? 'GST columns hidden — GST Type is set to No GST' : `GST columns shown — GST Type is ${gstType === 'INCLUSIVE' ? 'Inclusive' : 'Exclusive'}`}
          </Typography>
          <Button variant="contained" color="primary" onClick={() => setItemsDialogOpen(false)} sx={{ fontWeight: 800 }}>Done</Button>
        </DialogActions>
      </Dialog>

      {/* 4 & 5. Summary + Payment — full width, below the item grid */}
      <Card elevation={0} sx={{ mt: 2, p: 2.5, border: '1px solid', borderColor: 'divider', borderRadius: 3 }}>
        <Grid container spacing={3}>
          {/* Amount breakdown */}
          <Grid item xs={12} md={8}>
            <Box sx={{ display: 'flex', alignItems: 'center', mb: 1.5 }}>
              <Typography variant="subtitle1" fontWeight={800}>Purchase Summary</Typography>
              <Button size="small" sx={{ ml: 'auto' }} onClick={() => setShowSummaryDetails(v => !v)}
                endIcon={showSummaryDetails ? <ExpandLessIcon /> : <ExpandMoreIcon />}>
                {showSummaryDetails ? 'Hide tax & charges' : 'Tax & charges'}
              </Button>
            </Box>
            <Grid container spacing={2} sx={{ mb: showSummaryDetails ? 2 : 0 }} data-testid="pe-summary-groups">
              {totals.groups.sections.map(g => (
                <Grid item xs={6} sm={4} key={g.key}>
                  <Typography variant="caption" color="text.secondary" display="block">{g.label}</Typography>
                  <Typography variant="body1" fontWeight={800}>{formatCurrency(g.amount)}</Typography>
                  <Typography variant="caption" color="text.secondary">Qty {g.qty}</Typography>
                </Grid>
              ))}
              <Grid item xs={6} sm={4}>
                <Typography variant="caption" color="text.secondary" display="block">Total Quantity</Typography>
                <Typography variant="body1" fontWeight={800}>{totals.totalQty}</Typography>
                {!showSummaryDetails && (Math.abs(parseFloat(otherCharges) || 0) > 0 || Math.abs(totals.roundOff) > 0) && (
                  <Typography variant="caption" color="text.secondary">
                    {[(parseFloat(otherCharges) || 0) ? `Other charges ${formatCurrency(parseFloat(otherCharges) || 0)}` : '', totals.roundOff ? `Round off ${formatCurrency(totals.roundOff)}` : ''].filter(Boolean).join(' · ')}
                  </Typography>
                )}
              </Grid>
            </Grid>
            {showSummaryDetails && (
              <Grid container spacing={2}>
                <Grid item xs={6} sm={4} md={3}>
                  <Typography variant="caption" color="text.secondary" display="block">Total Items</Typography>
                  <Typography variant="body2" fontWeight={700}>{totals.totalItems}</Typography>
                </Grid>
                <Grid item xs={6} sm={4} md={3}>
                  <Typography variant="caption" color="text.secondary" display="block">Total Qty</Typography>
                  <Typography variant="body2" fontWeight={700}>{totals.totalQty}</Typography>
                </Grid>
                <Grid item xs={6} sm={4} md={3}>
                  <Typography variant="caption" color="text.secondary" display="block">Gross Amount</Typography>
                  <Typography variant="body2" fontWeight={700}>{formatCurrency(totals.gross)}</Typography>
                </Grid>
                <Grid item xs={6} sm={4} md={3}>
                  <Typography variant="caption" color="text.secondary" display="block">Discount</Typography>
                  <Typography variant="body2" fontWeight={700} color="error.main">-{formatCurrency(totals.discount)}</Typography>
                </Grid>
                {taxUi && (
                <Grid item xs={6} sm={4} md={3}>
                  <Typography variant="caption" color="text.secondary" display="block">Tax ({taxLabel})</Typography>
                  <Typography variant="body2" fontWeight={700}>{formatCurrency(totals.tax)}</Typography>
                </Grid>
                )}
                {gstSplit && gstType !== 'NO_GST' && (isInterstate ? (
                  <Grid item xs={6} sm={4} md={3}>
                    <Typography variant="caption" color="text.secondary" display="block">↳ IGST</Typography>
                    <Typography variant="body2" fontWeight={700}>{formatCurrency(totals.igst)}</Typography>
                  </Grid>
                ) : (
                  <>
                    <Grid item xs={6} sm={4} md={3}>
                      <Typography variant="caption" color="text.secondary" display="block">↳ CGST</Typography>
                      <Typography variant="body2" fontWeight={700}>{formatCurrency(totals.cgst)}</Typography>
                    </Grid>
                    <Grid item xs={6} sm={4} md={3}>
                      <Typography variant="caption" color="text.secondary" display="block">↳ SGST</Typography>
                      <Typography variant="body2" fontWeight={700}>{formatCurrency(totals.sgst)}</Typography>
                    </Grid>
                  </>
                ))}
                {totals.cess > 0 && (
                  <Grid item xs={6} sm={4} md={3}>
                    <Typography variant="caption" color="text.secondary" display="block">Cess</Typography>
                    <Typography variant="body2" fontWeight={700}>{formatCurrency(totals.cess)}</Typography>
                  </Grid>
                )}
                {totals.vat > 0 && (
                  <Grid item xs={6} sm={4} md={3}>
                    <Typography variant="caption" color="text.secondary" display="block">VAT</Typography>
                    <Typography variant="body2" fontWeight={700}>{formatCurrency(totals.vat)}</Typography>
                  </Grid>
                )}
                <Grid item xs={6} sm={4} md={3}>
                  <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 0.4 }}>Other Charges</Typography>
                  <TextField size="small" type="number" value={otherCharges} onChange={(e) => setOtherCharges(e.target.value)} sx={{ width: '100%', maxWidth: 120, '& input': { py: 0.4 } }} />
                </Grid>
                <Grid item xs={6} sm={4} md={3}>
                  <Typography variant="caption" color="text.secondary" display="block">Round Off</Typography>
                  <Typography variant="body2" fontWeight={700}>{formatCurrency(totals.roundOff)}</Typography>
                </Grid>
              </Grid>
            )}
          </Grid>

          {/* Grand Total + Payment */}
          <Grid item xs={12} md={4} sx={{ borderLeft: { xs: 'none', md: '1px solid' }, borderTop: { xs: '1px solid', md: 'none' }, borderColor: 'divider', pl: { md: 3 }, pt: { xs: 2, md: 0 } }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', mb: 2 }}>
              <Typography variant="subtitle1" fontWeight={800}>Final Total Amount</Typography>
              <Typography variant="h4" fontWeight={900} color="primary.main">{formatCurrency(totals.grandTotal)}</Typography>
            </Box>

            <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 1 }}>Payment</Typography>
            <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap', mb: 1.5 }}>
              {['CASH', 'BANK', 'UPI', 'CARD', 'CREDIT'].map(m => (
                <Chip key={m} label={m} clickable size="small"
                  color={paymentMethod === m ? 'primary' : 'default'}
                  variant={paymentMethod === m ? 'filled' : 'outlined'}
                  onClick={() => setPaymentMethod(m)}
                  sx={{ fontWeight: paymentMethod === m ? 800 : 500 }}
                />
              ))}
            </Box>
            <PaymentModeDetails
              method={paymentMethod}
              bankAccount={bankAccount} onBankAccountChange={setBankAccount}
              cashStatus={cashStatus} onCashStatusChange={setCashStatus}
              sx={{ mb: 1.5 }}
            />
            <TextField fullWidth size="small" type="number" label="Paid Amount" inputRef={paidAmountRef}
              value={cashUnpaid ? 0 : paidAmount} disabled={cashUnpaid}
              helperText={cashUnpaid ? 'Cash not paid yet — the full amount stays owed to the supplier.' : undefined}
              onChange={(e) => setPaidAmount(e.target.value)} sx={{ mb: 1.5 }} />
            <Box sx={{ display: 'flex', justifyContent: 'space-between', mb: 1 }}>
              <Typography variant="body2" color="text.secondary">Balance</Typography>
              <Typography variant="body2" fontWeight={700} color={balanceAmount > 0 ? 'error.main' : 'success.main'}>{formatCurrency(balanceAmount)}</Typography>
            </Box>
            {((paymentMethod !== 'CASH' || cashUnpaid) && dueAmount > 0) && (
              <>
                <Box sx={{ display: 'flex', justifyContent: 'space-between', mb: 1 }}>
                  <Typography variant="body2" color="text.secondary">Due Amount</Typography>
                  <Typography variant="body2" fontWeight={700} color="error.main">{formatCurrency(dueAmount)}</Typography>
                </Box>
                <QuickDatePickerField label="Due Date" value={dueDate} onChange={setDueDate} size="small" />
              </>
            )}
          </Grid>
        </Grid>
      </Card>

      {/* 5b. Barcode Printing — tracked, resumable label printing for a saved entry */}
      <PurchaseBarcodePrinting invoiceId={labelInvoiceId} refreshKey={labelRefresh} onInvoiceChange={setLabelInvoiceId} />

      {/* 6. Sticky Action Bar */}
      <Box sx={{ position: 'sticky', bottom: 0, mt: 2, py: 1.5, px: 2, bgcolor: 'background.paper', borderTop: '1px solid', borderColor: 'divider', display: 'flex', justifyContent: 'flex-end', gap: 1.5, zIndex: 10 }}>
        <Tooltip title="Print barcode labels for these items — quantity = purchased + free qty, with each row's batch & expiry">
          <span style={{ marginRight: 'auto' }}>
            <Button variant="outlined" startIcon={<LabelIcon />} onClick={() => setLabelPrintOpen(true)} disabled={rows.length === 0} data-testid="purchase-print-labels">Print Labels</Button>
          </span>
        </Tooltip>
        <Button variant="outlined" color="inherit" startIcon={<CloseIcon />} onClick={resetForm} disabled={saving}>Cancel (Esc)</Button>
        <Button variant="outlined" startIcon={<DraftIcon />} onClick={() => doSave('DRAFT')} disabled={saving}>Draft</Button>
        <Button variant="outlined" color="primary" startIcon={<SaveIcon />} onClick={() => doSave(status, { andNew: true })} disabled={saving}>Save & New</Button>
        <Button variant="outlined" color="primary" startIcon={<PrintIcon />} onClick={() => doSave(status, { print: true })} disabled={saving}>Save & Print (Ctrl+P)</Button>
        <Button ref={saveBtnRef} variant="contained" color="primary" startIcon={<SaveIcon />} onClick={() => doSave(status)} disabled={saving} sx={{ fontWeight: 800 }}>{editingId ? 'Update Purchase (Ctrl+S)' : 'Save Purchase (Ctrl+S)'}</Button>
      </Box>

      {/* Inline Product Master — create a brand-new product without leaving Purchase Entry */}
      <ProductMasterDialog
        open={addProductOpen}
        onClose={() => setAddProductOpen(false)}
        suppliers={supplierNames}
        defaultSupplier={selectedSupplier?.name || selectedSupplier?.company_name || ''}
        onCreated={handleProductMasterCreated}
      />

      {/* Barcode labels for the purchased lines (Settings → Barcode Labels templates) */}
      <BarcodePrintDialog
        open={labelPrintOpen}
        onClose={() => setLabelPrintOpen(false)}
        workflow="purchase"
        rows={labelPrintOpen ? rows.map((r) => ({
          product: { id: r.productId, name: r.productName, barcode: r.barcode, sellingPrice: r.sellingPrice, mrp: r.mrp },
          qty: (parseFloat(r.quantity) || 0) + (parseFloat(r.freeQuantity) || 0),
          job: { batch_no: r.batchNumber || '', expiry_date: r.expiryDate || '' },
        })) : []}
      />

      {/* Shared Add Multiple Items / Product Variant Master (same component as Inventory → Products) */}
      <ProductVariantMaster
        open={multiItemsOpen}
        onClose={() => setMultiItemsOpen(false)}
        context="purchase"
        supplierName={selectedSupplier?.name || selectedSupplier?.company_name || ''}
        purchaseGstType={gstType}
        onAddToPurchase={handleMultiItemsAdded}
      />
    </Box>
  );
}
