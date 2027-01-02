import React, { useState, useEffect, useMemo, useRef, lazy, Suspense } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import QuickDatePickerField from '../components/common/QuickDatePickerField';
import PurchaseEntryView from '../components/purchasing/PurchaseEntryView';
import PurchaseLabelQueueView from '../components/purchasing/PurchaseLabelQueueView';
import LensPurchaseOrderView from '../components/purchasing/LensPurchaseOrderView';
import { printPurchaseReceipt } from '../utils/printPurchase';
import { useDebounce } from '../hooks/useDebounce';
import { 
  Box, Card, CardContent, Typography, Button, Tab, Tabs, 
  Grid, Table, TableBody, TableCell, TableContainer, 
  TableHead, TableRow, Paper, Chip, Dialog, 
  DialogTitle, DialogContent, DialogActions, TextField, 
  MenuItem, Stack, IconButton, Divider, Tooltip, InputAdornment, Autocomplete, CircularProgress, Alert
} from '@mui/material';


import {
  Add as AddIcon,
  Search as SearchIcon,
  LocalShipping as ShippingIcon,
  ReceiptLong as POIcon,
  Inventory2 as ReceiveIcon,
  AssignmentReturn as ReturnIcon,
  Business as SupplierIcon,
  Delete as DeleteIcon,
  CheckCircle as SuccessIcon,
  Warning as WarningIcon,
  CloudUpload as CloudUploadIcon,
  Edit as EditIcon,
  Print as PrintIcon,
  Visibility as LensIcon,
  QrCode2 as BarcodeIcon,
  AccountBalanceWallet as OpeningIcon
} from '@mui/icons-material';

import axios from 'axios';
import DeleteActionButton from '../components/common/DeleteActionButton';
import { confirmDelete, confirmLocalDelete, isServerId } from '../utils/deleteManager';
import { fetchAllPages } from '../utils/fetchAllPages';
import { DateRangeBar, GrossTotalRow } from '../components/reports/reportUi';
import { monthStartYmd, todayYmd } from '../utils/salesReportMath.js';
import { getMasterSnapshot, loadMaster } from '../utils/masterDataCache';
import { ensureEditAccess } from '../utils/editPermissions';
import { formatCurrency, getCurrencySymbol, getTaxRegLabel } from '../utils/localeFormat.js';
import { XLSX_SCRIPT_URL } from '../utils/edition';
import { notify } from '../utils/notify';
import {
  blankSupplierInput, toSupplierRow, findDuplicateSupplier, supplierPayloadFromInput,
  describeSupplierApiError as describeSupplierError, mergeSupplierRow,
} from '../utils/supplierQuickAdd';
import { useAuth } from '../context/AuthContext';
import OpeningBalanceDialog, { OpeningBalanceFields } from '../components/accounts/OpeningBalance';
import { announceVouchers, blankOpening, canEnterOpening, openingPayload } from '../utils/openingBalance';

// Purchase → Purchase Return (components/returns, backend apps/inventory/returns.py).
const ReturnEntryView = lazy(() => import('../components/returns/ReturnEntryView'));
const ReturnsReportSection = lazy(() => import('../components/returns/ReturnsReportSection'));

// Pre-cache key of the last supplier list; read once as a seed until the shared master cache
// (utils/masterDataCache.js) has its own copy.
const SUPPLIER_CACHE_KEY = 'optical_suppliers_backend_cache';

export default function Purchases() {
  const location = useLocation();
  const navigate = useNavigate();

  // Tab sync from path
  const getTabFromPath = (pathname) => {
    if (pathname.includes('/purchase/suppliers')) return 'suppliers';
    if (pathname.includes('/purchase/orders')) return 'orders';
    if (pathname.includes('/purchase/receive') || pathname.includes('/purchase/stock-receive')) return 'receive';
    if (pathname.includes('/purchase/returns')) return 'returns';
    if (pathname.includes('/purchase/lens-orders')) return 'lens';
    if (pathname.includes('/purchase/barcode-printing')) return 'labels';
    return 'entry';
  };

  const [activeTab, setActiveTab] = useState(getTabFromPath(location.pathname));
  const [entryPrefillSupplierId, setEntryPrefillSupplierId] = useState('');
  const [entryPrefillPoId, setEntryPrefillPoId] = useState('');
  // Non-empty while the Purchase Entry form is re-opened for an existing entry (Reports → Edit).
  const [entryEditId, setEntryEditId] = useState('');
  // Non-empty while the Purchase Entry form is converting a Lens Purchase Order.
  const [entryLensPoId, setEntryLensPoId] = useState('');
  // Sales > Orders > Lenses → "Create Purchase Entry / Order from Supplier": {id, at} of the
  // customer order whose lenses the entry's Lens PO editor opens pre-filled with.
  const [entryLensSalesOrder, setEntryLensSalesOrder] = useState(null);
  // Sales > Orders > Lenses → "Receive Lenses": {receivePoId, search, at} for the Lens PO tab.
  const [lensDashFocus, setLensDashFocus] = useState(null);

  useEffect(() => {
    setActiveTab(getTabFromPath(location.pathname));
  }, [location.pathname]);

  const handleTabChange = (event, newValue) => {
    setActiveTab(newValue);
    if (newValue === 'entry') navigate('/purchase/entry');
    if (newValue === 'suppliers') navigate('/purchase/suppliers');
    if (newValue === 'orders') navigate('/purchase/orders');
    if (newValue === 'receive') navigate('/purchase/receive');
    if (newValue === 'returns') navigate('/purchase/returns');
    if (newValue === 'lens') navigate('/purchase/lens-orders');
    if (newValue === 'labels') navigate('/purchase/barcode-printing');
  };

  const goToNewPurchaseEntry = (supplierId, poId) => {
    setEntryEditId('');
    setEntryLensPoId('');
    setEntryPrefillSupplierId(supplierId || '');
    setEntryPrefillPoId(poId || '');
    setActiveTab('entry');
    navigate('/purchase/entry');
  };

  // Reports → Edit: reopen a saved Purchase Entry in the entry form with its items intact.
  // Direct Edit 'purchase' OFF: a posted entry opens only once an admin approved an edit request
  // for it (drafts and entries this user just saved are free — the server decides).
  const goToEditPurchaseEntry = async (invoiceId, ref = '') => {
    const ok = await ensureEditAccess({ module: 'purchase', recordId: String(invoiceId || ''), recordRef: ref });
    if (!ok) return;
    setEntryPrefillSupplierId('');
    setEntryPrefillPoId('');
    setEntryLensPoId('');
    setEntryEditId(invoiceId);
    setActiveTab('entry');
    navigate('/purchase/entry');
  };

  // Lens PO → Convert to Purchase Invoice: the ordinary Purchase Entry, prefilled with the
  // received lenses; saving it is what brings them into stock and the supplier's payable.
  const goToConvertLensPO = (lensPoId) => {
    setEntryPrefillSupplierId('');
    setEntryPrefillPoId('');
    setEntryEditId('');
    setEntryLensSalesOrder(null);
    setEntryLensPoId(lensPoId);
    setActiveTab('entry');
    navigate('/purchase/entry');
  };

  // Work handed over from Sales > Orders > Lenses through router state; consumed once, then
  // cleared so a refresh / back doesn't repeat it.
  useEffect(() => {
    const st = location.state || {};
    if (st.lensForSalesOrder) {
      // Straight into the Lens PO screen with the order's lenses — supplier + Pair / Single there.
      setLensDashFocus({ salesOrderId: st.lensForSalesOrder, at: Date.now() });
      setActiveTab('lens');
    } else if (st.convertLensPo) {
      goToConvertLensPO(st.convertLensPo);
      return;
    } else if (st.openPurchaseEntry) {
      // Reports → Purchase Register → "Open entry": the saved entry in the entry form (edit gate applies).
      goToEditPurchaseEntry(st.openPurchaseEntry, st.ref || '');
      return;
    } else if (st.receiveLensPo) {
      setLensDashFocus({ receivePoId: st.receiveLensPo, search: st.search || '', at: Date.now() });
      setActiveTab('lens');
    } else {
      return;
    }
    navigate(location.pathname, { replace: true, state: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.state]);

  // Database State (Starts 100% Blank as requested)
  const [suppliers, setSuppliers] = useState([]);
  const [suppliersLoading, setSuppliersLoading] = useState(true);
  const [purchaseOrders, setPurchaseOrders] = useState([]);
  const [purchaseEntries, setPurchaseEntries] = useState([]);
  const [stockReceives, setStockReceives] = useState([]);
  const [products, setProducts] = useState([]);

  // Search & Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('All');
  // Purchase Order Reports: entries dated inside this range (default: this month).
  const [entryRange, setEntryRange] = useState(() => ({ from: monthStartYmd(), to: todayYmd() }));

  // Modal Dialog States
  const [addSupplierOpen, setAddSupplierOpen] = useState(false);
  const [editSupplierId, setEditSupplierId] = useState(null);
  const canOpening = canEnterOpening(useAuth().user);
  const [openingFor, setOpeningFor] = useState(null);
  const [supplierOpening, setSupplierOpening] = useState(() => blankOpening('supplier'));
  const savingSupplierRef = useRef(false);
  const [savingSupplier, setSavingSupplier] = useState(false);
  // Shown inside the Supplier dialog: a failed save keeps the dialog (and whatever screen opened
  // it, e.g. the Lens PO editor) open with the reason, instead of a notice behind it.
  const [supplierFormError, setSupplierFormError] = useState('');
  // Set while the dialog was opened from another screen (Lens Purchase Order "+ Add Supplier",
  // Purchase Entry F4): called with the saved supplier row so that screen selects it by its id.
  const supplierCreatedCbRef = useRef(null);
  const [supplierQuickAdd, setSupplierQuickAdd] = useState(false);
  const [createPoOpen, setCreatePoOpen] = useState(false);
  const [selectedPo, setSelectedPo] = useState(null);

  // Form Inputs (All start blank)
  const [supplierInput, setSupplierInput] = useState({
    name: '', supplierCode: '', contactPerson: '', phone: '', email: '', gstin: '', address: '', city: '', paymentTerms: 'Net 30', accountNumber: ''
  });


  // New Purchase Order form: an order sent to a supplier, ahead of goods being received
  const [poHeader, setPoHeader] = useState({ supplierId: '', expectedDate: '' });
  const [poItems, setPoItems] = useState([]);
  const [poProductPick, setPoProductPick] = useState(null);

  const isCorruptSupplierName = (name) => {
    if (!name || typeof name !== 'string') return true;
    const s = name.trim();
    if (!s || s.length > 150) return true;
    if (s.startsWith('PK') || s.includes('[Content_Types]') || s.includes('_rels') || s.includes('xl/worksheets') || s.includes('.xml')) return true;
    if (/[\u0000-\u0008\u000E-\u001F]/.test(s)) return true;
    if (s.includes('===') || s.includes('???') || s.includes('�')) return true;
    return false;
  };

  const DUMMY_SAMPLE_NAMES = [
    'Essilor Vision Care India Pvt Ltd',
    'Luxottica India Eyewear Pvt Ltd',
    'Carl Zeiss India Optical Pvt Ltd',
    'Safilo India Pvt Ltd',
    'Hoya Lens India Pvt Ltd',
    'Marchon Eyewear India Pvt Ltd',
    'Johnson & Johnson Vision Care',
    'Bausch & Lomb India Pvt Ltd',
    'Essilor Vision Care',
    'Luxottica India',
    'Carl Zeiss India',
    'Safilo India',
    'Hoya Lens',
    'Marchon Eyewear',
    'Johnson & Johnson',
    'Bausch & Lomb'
  ];

  const isSampleOrCorrupt = (supp) => {
    if (!supp) return true;
    const name = typeof supp === 'string' ? supp : (supp.name || supp.company_name || supp.company || '');
    const id = typeof supp === 'object' ? String(supp.id || '') : '';
    if (isCorruptSupplierName(name)) return true;
    if (id.startsWith('SUP-10')) return true;
    if (DUMMY_SAMPLE_NAMES.some(d => name.trim().toLowerCase().includes(d.toLowerCase()))) return true;
    return false;
  };

  // Helper: Gather all unique supplier names from registered DB, POs & Inventory
  const getDatabaseSupplierNames = () => {
    let invSuppliers = [];
    try {
      const items = JSON.parse(localStorage.getItem('optical_inventory_items') || '[]');
      invSuppliers = items.map(i => i.supplier).filter(Boolean);
    } catch(e) {}
    
    const poSupps = purchaseOrders.map(p => p.supplier).filter(Boolean);
    const grnSupps = stockReceives.map(r => r.supplier).filter(Boolean);
    const regSupps = suppliers.map(s => s.name || s.company_name || s.company).filter(Boolean);
    
    return Array.from(new Set([
      ...regSupps,
      ...poSupps,
      ...grnSupps,
      ...invSuppliers
    ])).filter(name => !isSampleOrCorrupt(name));
  };

  // Backend Sync & LocalStorage Sync
  useEffect(() => {
    // Auto-wipe any leftover legacy sample data from browser localStorage
    try {
      const rawDB = localStorage.getItem('optical_suppliers_db') || '';
      const rawNames = localStorage.getItem('optical_suppliers') || '';
      if (rawDB.includes('SUP-10') || rawDB.includes('Essilor') || rawNames.includes('Essilor') || rawNames.includes('SUP-10')) {
        localStorage.removeItem('optical_suppliers_db');
        localStorage.removeItem('optical_suppliers');
      }
    } catch(e) {}

    const readLocalSuppliers = () => {
      let localSupps = [];
      try {
        const savedDB = JSON.parse(localStorage.getItem('optical_suppliers_db') || '[]');
        if (Array.isArray(savedDB) && savedDB.length > 0) {
          localSupps = savedDB.filter(s => !isSampleOrCorrupt(s));
        } else {
          const savedNames = JSON.parse(localStorage.getItem('optical_suppliers') || '[]');
          if (Array.isArray(savedNames) && savedNames.length > 0) {
            localSupps = savedNames
              .filter(name => !isSampleOrCorrupt(name))
              .map((name, i) => ({ id: `SUP-LOC-${i}`, name, balance: 0 }));
          } else {
            localSupps = [];
          }
        }
      } catch (e) {
        localSupps = [];
      }

      return localSupps.filter(s => !isSampleOrCorrupt(s));
    };

    // Last successful backend list, so the directory and the Purchase Entry supplier picker
    // paint instantly on open instead of waiting on the API (slow on a cold Render instance).
    // Own key: the legacy wipe above matches 'SUP-10', which every real supplier code starts with.
    const readCachedBackendSuppliers = () => {
      const snapshot = getMasterSnapshot('suppliers');
      if (snapshot) return snapshot.filter(s => !isSampleOrCorrupt(s)).map(toSupplierRow);
      try {
        const cached = JSON.parse(localStorage.getItem(SUPPLIER_CACHE_KEY) || '[]');
        return Array.isArray(cached) ? cached : [];
      } catch (e) {
        return [];
      }
    };

    // Paint instantly from whatever suppliers are already cached locally.
    const cachedBackend = readCachedBackendSuppliers();
    const seedSupps = cachedBackend.length ? cachedBackend : readLocalSuppliers();
    if (seedSupps.length) {
      setSuppliers(seedSupps);
      setSuppliersLoading(false);
    }

    const fetchPurchaseData = async ({ force = false } = {}) => {
      const localSupps = readLocalSuppliers();

      // Force clean localStorage from any sample or corrupt data
      try {
        const cleanNames = localSupps.map(s => s.name || s.company);
        localStorage.setItem('optical_suppliers', JSON.stringify(cleanNames));
        localStorage.setItem('optical_suppliers_db', JSON.stringify(localSupps));
      } catch (e) {}

      try {
        // Shared cache: one request for every screen, reused for a short while, and marked stale
        // by any supplier create/edit/delete.
        const rawBackend = await loadMaster('suppliers', { force });
        if (Array.isArray(rawBackend) && rawBackend.length > 0) {
          setSuppliers(rawBackend.filter(s => !isSampleOrCorrupt(s)).map(toSupplierRow));
          try { localStorage.removeItem(SUPPLIER_CACHE_KEY); } catch (e) {}
        } else {
          try { localStorage.removeItem(SUPPLIER_CACHE_KEY); } catch (e) {}
          setSuppliers(localSupps);
        }
      } catch (err) {
        const cached = readCachedBackendSuppliers();
        setSuppliers(cached.length ? cached : localSupps);
      } finally {
        setSuppliersLoading(false);
      }
    };
    fetchPurchaseData();
    const onSuppliersUpdated = () => fetchPurchaseData({ force: true });
    window.addEventListener('optical_suppliers_updated', onSuppliersUpdated);
    return () => window.removeEventListener('optical_suppliers_updated', onSuppliersUpdated);
    // Re-fetch whenever the user switches back to a tab that displays suppliers, not just on
    // first mount — otherwise switching tabs within the SPA (no full page reload) leaves the
    // list frozen at whatever it saw on the very first load, even after suppliers are added.
  }, [activeTab]);

  // Products for the Purchase Entry search bar & grid
  useEffect(() => {
    const fetchProducts = async () => {
      let localProds = [];
      try {
        localProds = JSON.parse(localStorage.getItem('optical_inventory_items') || '[]');
      } catch (e) {}

      const normalize = (p) => ({
        id: String(p.id || p.code || p.barcode),
        name: p.name,
        sku: p.code || p.sku || '',
        barcode: p.barcode || '',
        extra_barcodes: p.extra_barcodes || [],
        costPrice: parseFloat(p.purchasePrice || p.cost_price || p.costPrice || 0) || 0,
        retailPrice: parseFloat(p.sellingPrice || p.retail_price || p.retailPrice || p.price || 0) || 0,
        // Product Master stores MRP in wholesale_price (+ extra_data.mrp)
        mrp: parseFloat(p.mrp || p.extra_data?.mrp || p.wholesale_price || 0) || 0,
        stock: parseInt(p.stock) || 0,
        taxRate: parseFloat(p.taxRate || p.tax_rate) || 18,
        // Lets Purchase Entry tell prescription lenses from frames / accessories (Lens vs Other totals).
        category_name: p.category_name || (typeof p.category === 'string' && !/^[0-9a-f-]{36}$/i.test(p.category) ? p.category : ''),
        type: p.type || '',
        extra_data: p.extra_data || {}
      });

      if (localProds.length > 0) {
        setProducts(localProds.map(normalize));
      }

      try {
        const res = await axios.get('/api/products/products/');
        const raw = res.data?.results || res.data || [];
        if (Array.isArray(raw) && raw.length > 0) {
          // The backend list is authoritative. A localStorage item is kept only when no backend
          // product shares its id, barcode or SKU — otherwise the same item (one barcode) showed
          // up twice in the search, once from the stale browser copy and once from the server.
          const backend = raw.map(p => ({ ...normalize(p), secondaryBarcode: p.secondary_barcode || '' }));
          const codeKey = (v) => String(v || '').trim().toLowerCase();
          const taken = new Set();
          backend.forEach(p => {
            [p.id, p.barcode, p.sku, p.secondaryBarcode, ...(p.extra_barcodes || []).map(b => b?.code ?? b)]
              .map(codeKey).filter(Boolean).forEach(k => taken.add(k));
          });
          const localOnly = localProds.map(normalize).filter(p =>
            ![p.id, p.barcode, p.sku].map(codeKey).some(k => k && taken.has(k))
          );
          setProducts([...backend, ...localOnly]);
        }
      } catch (e) {}
    };
    fetchProducts();
    window.addEventListener('optical_stock_updated', fetchProducts);
    return () => window.removeEventListener('optical_stock_updated', fetchProducts);
  }, []);

  // Purchase Orders sent to suppliers (source list for the "Convert to Purchase" flow)
  const fetchPurchaseOrders = async () => {
    try {
      const res = await axios.get('/api/purchase/orders/');
      const raw = res.data?.results || res.data || [];
      if (Array.isArray(raw)) {
        setPurchaseOrders(raw.map(po => ({
          id: po.order_number,
          poId: po.id,
          supplier: suppliers.find(s => String(s.id) === String(po.supplier))?.name || 'Supplier',
          supplierId: po.supplier,
          item: `${po.items?.length || 0} item(s)`,
          category: 'Purchase Order',
          date: po.order_date,
          expectedDate: po.order_date,
          qty: (po.items || []).reduce((s, it) => s + (parseInt(it.quantity) || 0), 0),
          total: parseFloat(po.total_amount || 0),
          status: po.status === 'RECEIVED' ? 'Completed' : po.status === 'CANCELLED' ? 'Cancelled' : 'Sent to Vendor'
        })));
      }
    } catch (e) {}
  };

  useEffect(() => {
    if (suppliers.length > 0) fetchPurchaseOrders();
  }, [suppliers]);

  // Purchase Order Reports = every saved Purchase Entry (PurchaseInvoice)
  const fetchPurchaseEntries = async () => {
    try {
      // Every page: the list is paged at 20, and reading only the first page left the report short.
      const raw = await fetchAllPages('/api/purchase/invoices/', { pageSize: 200 });
      if (Array.isArray(raw)) {
        setPurchaseEntries(raw.map(inv => ({
          id: inv.id,
          raw: inv,
          invoiceNumber: inv.invoice_number,
          supplierInvoiceNumber: inv.supplier_invoice_number || '',
          supplier: inv.supplier_name
            || suppliers.find(s => String(s.id) === String(inv.supplier))?.name
            || 'Supplier',
          date: inv.purchase_date,
          itemCount: (inv.items || []).length,
          qty: (inv.items || []).reduce((s, it) => s + (parseFloat(it.quantity) || 0), 0),
          grandTotal: parseFloat(inv.grand_total || 0),
          discount: parseFloat(inv.discount_amount || 0),
          paidAmount: parseFloat(inv.paid_amount || 0),
          balance: parseFloat(inv.balance_amount || 0),
          paymentMethod: inv.payment_method || 'CASH',
          bankName: inv.bank_account_name || '',
          status: inv.status,
        })));
      }
    } catch (e) {}
  };

  useEffect(() => {
    fetchPurchaseEntries();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);

  // Handlers
  // `onCreated` (optional): another screen's "add supplier" — called with the supplier row once it
  // is saved (or with the existing one when the name is already registered). Buttons pass their
  // click event here, so only a function counts.
  const openAddSupplier = (onCreated) => {
    supplierCreatedCbRef.current = typeof onCreated === 'function' ? onCreated : null;
    setSupplierQuickAdd(typeof onCreated === 'function');
    setEditSupplierId(null);
    setSupplierFormError('');
    setSupplierInput(blankSupplierInput());
    setSupplierOpening(blankOpening('supplier'));
    setAddSupplierOpen(true);
  };

  const closeSupplierDialog = () => {
    if (savingSupplierRef.current) return;
    supplierCreatedCbRef.current = null;
    setSupplierQuickAdd(false);
    setSupplierFormError('');
    setAddSupplierOpen(false);
    setEditSupplierId(null);
  };

  // Hands the saved supplier to the screen that opened the dialog (once).
  const deliverCreatedSupplier = (row) => {
    const cb = supplierCreatedCbRef.current;
    supplierCreatedCbRef.current = null;
    setSupplierQuickAdd(false);
    if (cb) {
      try { cb(row); } catch (e) { console.warn('Supplier created, but the opening screen could not select it', e); }
    }
  };

  const openEditSupplier = (s) => {
    supplierCreatedCbRef.current = null;
    setSupplierQuickAdd(false);
    setSupplierFormError('');
    setEditSupplierId(s.id);
    setSupplierInput({
      name: s.name || '',
      supplierCode: s.supplierCode || '',
      contactPerson: s.contactPerson || '',
      phone: s.phone || '',
      email: s.email || '',
      gstin: s.gstin || '',
      address: s.address || '',
      city: s.city || '',
      paymentTerms: s.paymentTerms || 'Net 30',
      accountNumber: s.accountNumber || ''
    });
    setAddSupplierOpen(true);
  };

  // DRF returns field errors as { field: ["msg"] } — surface them instead of a generic
  // "could not save", otherwise e.g. an invalid email looks like a server outage.
  const describeSupplierApiError = (e) => describeSupplierError(e, { gstin: getTaxRegLabel() });

  const handleSaveSupplier = async () => {
    if (savingSupplierRef.current) return;
    setSupplierFormError('');
    const { payload, error } = supplierPayloadFromInput(supplierInput);
    if (error) {
      setSupplierFormError(error);
      return;
    }

    // Same company already registered (case/spacing-insensitive): reuse it instead of
    // creating a duplicate row — the backend rejects duplicate names too.
    const existing = findDuplicateSupplier(suppliers, payload.name, editSupplierId);
    if (existing) {
      if (editSupplierId) {
        setSupplierFormError(`Another supplier named '${existing.name}' already exists.`);
        return;
      }
      setEntryPrefillSupplierId(existing.id);
      setSupplierInput(blankSupplierInput());
      setAddSupplierOpen(false);
      deliverCreatedSupplier(existing);
      notify(`Supplier '${existing.name}' already exists — selected the existing supplier.`, 'info');
      return;
    }

    if (!editSupplierId && canOpening) {
      const opening = openingPayload('supplier', supplierOpening);
      if (opening.error) { setSupplierFormError(opening.error); return; }
      if (opening.payload) payload.opening = opening.payload;
    }
    savingSupplierRef.current = true;
    setSavingSupplier(true);
    try {
      await saveSupplierPayload(payload);
    } finally {
      savingSupplierRef.current = false;
      setSavingSupplier(false);
    }
  };

  const saveSupplierPayload = async (payload) => {

    // --- EDIT MODE: update an existing supplier in place ---
    if (editSupplierId) {
      const isLocalOnly = typeof editSupplierId === 'string' && (editSupplierId.startsWith('SUP-LOC') || editSupplierId.startsWith('SUP-EXCEL'));
      let updated = null;
      if (!isLocalOnly) {
        try {
          const res = await axios.patch(`/api/purchase/suppliers/${editSupplierId}/`, payload);
          updated = res.data;
        } catch (e) {
          const why = describeSupplierApiError(e);
          setSupplierFormError(why ? `Could not update the supplier — ${why}` : "Could not update the supplier in the database. Please try again.");
          return;
        }
      }
      const merged = updated ? toSupplierRow(updated) : { ...supplierInput, id: editSupplierId };
      setSuppliers(prev => prev.map(x => (String(x.id) === String(editSupplierId) ? { ...x, ...merged } : x)));
      setSupplierInput(blankSupplierInput());
      setEditSupplierId(null);
      setAddSupplierOpen(false);
      window.dispatchEvent(new Event('optical_suppliers_updated'));
      notify(`Supplier '${merged.name}' updated successfully.`, 'success');
      return;
    }

    let created = null;
    try {
      const res = await axios.post('/api/purchase/suppliers/', payload);
      created = res.data;
    } catch (e) {
      // The dialog stays open with the reason; the screen that opened it is left untouched.
      const why = describeSupplierApiError(e);
      setSupplierFormError(why ? `Could not save the supplier — ${why}` : "Could not save the supplier to the database. Please try again.");
      return;
    }

    if (payload.opening) announceVouchers();
    const newSupp = toSupplierRow(created);
    setSuppliers(prev => mergeSupplierRow(prev, newSupp));
    // So the Purchase Entry tab picks the newly-created supplier as the selected one, whether
    // "Add Supplier" was triggered from there directly or from another tab.
    setEntryPrefillSupplierId(newSupp.id);

    // Save to localStorage for instant sync with Products page
    try {
      const existingSaved = JSON.parse(localStorage.getItem('optical_suppliers') || '[]');
      const newSaved = Array.from(new Set([newSupp.name, ...existingSaved]));
      localStorage.setItem('optical_suppliers', JSON.stringify(newSaved));
    } catch (e) {}

    setSupplierInput(blankSupplierInput());
    setAddSupplierOpen(false);
    deliverCreatedSupplier(newSupp);
    // Re-read the list from the server (bypassing the master cache): a list fetch that was already
    // in flight must not land afterwards and drop the new supplier from the pickers.
    window.dispatchEvent(new Event('optical_suppliers_updated'));
    notify(`Supplier '${newSupp.name}'${newSupp.supplierCode ? ` (${newSupp.supplierCode})` : ''} registered successfully.`, 'success');
  };

  // Delete a supplier from the database (or just from the local list for offline-only entries)
  // Delete Management: the standard confirmation (a supplier with purchase history is refused
  // there, with the linked documents listed); a supplier only kept in this browser is confirmed
  // locally and dropped.
  const handleDeleteSupplier = async (s) => {
    if (isServerId(String(s.id))) {
      const res = await confirmDelete({ docType: 'purchase.supplier', id: s.id, label: 'Supplier', number: s.name });
      if (!res) return;
    } else if (!(await confirmLocalDelete({ label: 'Supplier', number: s.name }))) {
      return;
    }

    setSuppliers(prev => prev.filter(x => String(x.id) !== String(s.id)));
    try {
      const existingSaved = JSON.parse(localStorage.getItem('optical_suppliers') || '[]');
      const nextSaved = existingSaved.filter(n => n !== s.name);
      localStorage.setItem('optical_suppliers', JSON.stringify(nextSaved));
    } catch (e) { /* ignore */ }
    window.dispatchEvent(new Event('optical_suppliers_updated'));
  };

  // Load SheetJS XLSX Parser Library dynamically
  const loadSheetJS = () => {
    return new Promise((resolve, reject) => {
      if (window.XLSX) {
        resolve(window.XLSX);
        return;
      }
      const script = document.createElement('script');
      script.src = XLSX_SCRIPT_URL;
      script.onload = () => resolve(window.XLSX);
      script.onerror = () => reject(new Error('Failed to load SheetJS XLSX library'));
      document.body.appendChild(script);
    });
  };

  // Excel / CSV File Upload Handler for Batch Suppliers Import
  const handleExcelSupplierUpload = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;

    try {
      const XLSX = await loadSheetJS();
      const arrayBuffer = await file.arrayBuffer();
      const workbook = XLSX.read(arrayBuffer, { type: 'array' });
      const firstSheetName = workbook.SheetNames[0];
      const worksheet = workbook.Sheets[firstSheetName];
      const rawRows = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '' });

      if (!rawRows || rawRows.length === 0) {
        alert("The uploaded Excel sheet is empty.");
        event.target.value = '';
        return;
      }

      // Determine header row and column mapping
      let startIdx = 0;
      let nameIdx = 0, contactIdx = 1, phoneIdx = 2, emailIdx = 3, gstinIdx = 4, cityIdx = 5, termsIdx = 6;

      const firstRowStr = (rawRows[0] || []).join(' ').toLowerCase();
      if (firstRowStr.includes('supplier') || firstRowStr.includes('name') || firstRowStr.includes('company') || firstRowStr.includes('contact') || firstRowStr.includes('gstin')) {
        startIdx = 1;
        const headers = rawRows[0].map(h => String(h || '').trim().toLowerCase());
        headers.forEach((h, idx) => {
          if (h.includes('company') || h.includes('name') || h.includes('supplier')) nameIdx = idx;
          else if (h.includes('contact') || h.includes('person')) contactIdx = idx;
          else if (h.includes('phone') || h.includes('mobile') || h.includes('tel')) phoneIdx = idx;
          else if (h.includes('email') || h.includes('mail')) emailIdx = idx;
          else if (h.includes('gst') || h.includes('tax')) gstinIdx = idx;
          else if (h.includes('city') || h.includes('hub') || h.includes('address') || h.includes('location')) cityIdx = idx;
          else if (h.includes('term') || h.includes('payment')) termsIdx = idx;
        });
      }

      // Skip names already registered (or repeated within the sheet) — the backend rejects
      // duplicate supplier names, so re-uploading a sheet must not create a second copy.
      const normName = (v) => (v || '').toString().trim().replace(/\s+/g, ' ').toLowerCase();
      const seen = new Set(suppliers.map(s => normName(s.name)));
      let created = 0, skipped = 0, failed = 0;
      for (let i = startIdx; i < rawRows.length; i++) {
        const row = rawRows[i];
        if (!row || !Array.isArray(row) || row.every(cell => !String(cell).trim())) continue;

        const name = String(row[nameIdx] || row[0] || '').trim().replace(/\s+/g, ' ');
        if (!name || isCorruptSupplierName(name)) continue;
        if (seen.has(normName(name))) { skipped++; continue; }
        seen.add(normName(name));

        const cell = (idx) => String(row[idx] || '').trim() || null;
        try {
          await axios.post('/api/purchase/suppliers/', {
            name,
            contact_person: cell(contactIdx),
            phone: cell(phoneIdx),
            email: cell(emailIdx),
            gstin: cell(gstinIdx),
            city: cell(cityIdx),
            payment_terms: cell(termsIdx) || 'Net 30'
          });
          created++;
        } catch (err) {
          // 400 on name = someone else registered it meanwhile; anything else is a real failure.
          if (err?.response?.data?.name) skipped++; else failed++;
        }
      }

      if (created + skipped + failed === 0) {
        alert("No valid supplier rows found in the uploaded file.");
        event.target.value = '';
        return;
      }

      // Reload the list from the database (the fetch effect listens for this event).
      window.dispatchEvent(new Event('optical_suppliers_updated'));

      setAddSupplierOpen(false);
      const parts = [`Imported ${created} supplier(s)`];
      if (skipped) parts.push(`${skipped} skipped (already exist)`);
      if (failed) parts.push(`${failed} failed`);
      alert(parts.join(', ') + '.');
    } catch (err) {
      console.error("Excel upload error:", err);
      alert("Error reading Excel spreadsheet (.xlsx / .xls). Please ensure it is a valid Excel or CSV file.");
    }
    event.target.value = '';
  };

  // Sample Excel Supplier CSV Template Generator
  const handleDownloadSupplierTemplate = () => {
    const csvContent = `Supplier Company Name,Contact Person Name,Phone Number,Email Address,${getTaxRegLabel()} Number,City / Hub,Payment Terms\n` +
      "Luxottica Eyewear Ltd,Robert Smith,+91 9876543210,orders@luxottica.com,07AAAAA0000A1Z5,New Delhi,Net 30\n" +
      "Essilor Lenses India,Anil Kumar,+91 9845012345,supply@essilor.in,29BBBBB1111B2Z6,Bengaluru,Net 15\n" +
      "Safilo Optics Pvt Ltd,Priya Sharma,+91 9900112233,contact@safilo.com,27CCCCC2222C3Z7,Mumbai,Net 60";

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = "Optical_Suppliers_Import_Template.csv";
    a.click();
  };

  const addPoProductLine = (product) => {
    if (!product) return;
    if (poItems.some(i => i.productId === product.id)) return;
    setPoItems(prev => [...prev, {
      productId: product.id,
      productName: product.name,
      qty: 1,
      rate: parseFloat(product.costPrice || 0) || 0,
      taxRate: parseFloat(product.taxRate) || 18
    }]);
    setPoProductPick(null);
  };

  const updatePoItem = (idx, field, value) => {
    setPoItems(prev => prev.map((it, i) => i === idx ? { ...it, [field]: value } : it));
  };

  const removePoItem = (idx) => setPoItems(prev => prev.filter((_, i) => i !== idx));

  const handleSavePo = async () => {
    if (!poHeader.supplierId || poItems.length === 0) {
      alert("Please select a Supplier and add at least one product line.");
      return;
    }

    const items = poItems.map(it => {
      const qty = parseInt(it.qty) || 0;
      const rate = parseFloat(it.rate) || 0;
      const taxAmount = +((qty * rate * (parseFloat(it.taxRate) || 0)) / 100).toFixed(2);
      return {
        product: it.productId,
        quantity: qty,
        unit_price: rate,
        tax_rate: it.taxRate,
        tax_amount: taxAmount,
        subtotal: +(qty * rate + taxAmount).toFixed(2)
      };
    });
    const totalAmount = items.reduce((s, it) => s + it.subtotal, 0);
    const taxAmount = items.reduce((s, it) => s + it.tax_amount, 0);

    const payload = {
      order_number: `PO-${Date.now().toString().slice(-8)}`,
      supplier: poHeader.supplierId,
      order_date: new Date().toISOString().split('T')[0],
      status: 'SENT',
      total_amount: totalAmount,
      tax_amount: taxAmount,
      net_amount: totalAmount,
      items
    };

    try {
      await axios.post('/api/purchase/orders/', payload);
      await fetchPurchaseOrders();
      setCreatePoOpen(false);
      setPoHeader({ supplierId: '', expectedDate: '' });
      setPoItems([]);
      alert(`Purchase Order ${payload.order_number} sent to supplier!`);
    } catch (err) {
      alert('Failed to create Purchase Order. Please make sure you are logged in and try again.');
    }
  };


  const debouncedSearchQuery = useDebounce(searchQuery, 150);

  const cleanSuppList = useMemo(() => {
    return suppliers.filter(s => !isSampleOrCorrupt(s));
  }, [suppliers]);

  const filteredSuppliers = useMemo(() => {
    const s = (debouncedSearchQuery || '').toLowerCase().trim();
    if (!s) return cleanSuppList;
    return cleanSuppList.filter(supp => 
      (supp.name && supp.name.toLowerCase().includes(s)) ||
      (supp.contactPerson && supp.contactPerson.toLowerCase().includes(s)) ||
      (supp.phone && supp.phone.toLowerCase().includes(s)) ||
      (supp.gstin && supp.gstin.toLowerCase().includes(s))
    );
  }, [cleanSuppList, debouncedSearchQuery]);

  const totalPayables = useMemo(() => {
    return cleanSuppList.reduce((sum, s) => sum + (parseFloat(s.balance) || 0), 0);
  }, [cleanSuppList]);

  return (
    <Box sx={{ p: 4, pb: 8 }}>
      {/* Top Header */}
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 3, flexWrap: 'wrap', gap: 2 }}>
        <Box>
          <Typography variant="h4" fontWeight={800}>Optical Purchasing & Inventory Replenishment</Typography>
          <Typography variant="body2" color="text.secondary">Single-screen Purchase Entry plus supplier, order history & returns management</Typography>
        </Box>
        <Stack direction="row" spacing={1.5}>
          {activeTab === 'suppliers' && (
            <Button variant="contained" startIcon={<AddIcon />} onClick={openAddSupplier} sx={{ backgroundColor: '#2563EB', fontWeight: 700 }}>
              + Add New Supplier
            </Button>
          )}
          {activeTab === 'orders' && (
            <Stack direction="row" spacing={1.5}>
              <Button variant="outlined" startIcon={<POIcon />} onClick={() => setCreatePoOpen(true)} sx={{ fontWeight: 700 }}>
                Create Purchase Order
              </Button>
              <Button variant="contained" startIcon={<AddIcon />} onClick={() => goToNewPurchaseEntry()} sx={{ backgroundColor: '#2563EB', fontWeight: 700 }}>
                + New Purchase Entry
              </Button>
            </Stack>
          )}
          {activeTab === 'receive' && (
            <Button variant="contained" startIcon={<AddIcon />} onClick={() => goToNewPurchaseEntry()} sx={{ backgroundColor: '#2563EB', fontWeight: 700 }}>
              + New Purchase Entry
            </Button>
          )}
        </Stack>
      </Box>

      {/* Main Navigation Tabs */}
      <Card sx={{ mb: 3, borderRadius: 3 }}>
        <Tabs value={activeTab} onChange={handleTabChange} sx={{ px: 2, borderBottom: 1, borderColor: 'divider' }}>
          <Tab value="entry" label="Purchase Entry" icon={<AddIcon />} iconPosition="start" sx={{ fontWeight: 700 }} />
          <Tab value="suppliers" label="Suppliers Directory" icon={<SupplierIcon />} iconPosition="start" sx={{ fontWeight: 700 }} />
          <Tab value="orders" label="Purchase Order Reports" icon={<POIcon />} iconPosition="start" sx={{ fontWeight: 700 }} />
          <Tab value="receive" label="Stock Receive (GRN)" icon={<ReceiveIcon />} iconPosition="start" sx={{ fontWeight: 700 }} />
          <Tab value="returns" label="Purchase Return" icon={<ReturnIcon />} iconPosition="start" sx={{ fontWeight: 700 }} />
          <Tab value="lens" label="Lens Purchase Order" icon={<LensIcon />} iconPosition="start" sx={{ fontWeight: 700 }} />
          <Tab value="labels" label="Barcode Printing" icon={<BarcodeIcon />} iconPosition="start" sx={{ fontWeight: 700 }} data-testid="purchase-tab-labels" />
        </Tabs>
      </Card>

      {/* 0. PURCHASE ENTRY (single-page POS-style screen) */}
      {activeTab === 'entry' && (
        <PurchaseEntryView
          suppliers={cleanSuppList}
          suppliersLoading={suppliersLoading && cleanSuppList.length === 0}
          products={products}
          initialSupplierId={entryPrefillSupplierId}
          initialPurchaseOrderId={entryPrefillPoId}
          initialLensPoId={entryLensPoId}
          initialLensSalesOrder={entryLensSalesOrder}
          editInvoiceId={entryEditId}
          onRequestAddSupplier={openAddSupplier}
          onSaveComplete={(invoice) => {
            setEntryPrefillSupplierId('');
            setEntryPrefillPoId('');
            setEntryEditId('');
            setEntryLensPoId('');
            setEntryLensSalesOrder(null);
            fetchPurchaseOrders();
            fetchPurchaseEntries();
            // The save moved the supplier's Outstanding on the server: re-read the suppliers
            // (bypassing the master cache) so the Outstanding chip shows the new figure.
            window.dispatchEvent(new Event('optical_suppliers_updated'));
            const supplierName = invoice.supplierName || 'Supplier';
            if (!invoice.wasEdit) setPurchaseOrders(prev => [{
              id: invoice.invoice_number,
              supplier: supplierName,
              item: `${invoice.items?.length || 0} item(s)`,
              category: 'Purchase Entry',
              date: invoice.purchase_date,
              expectedDate: invoice.purchase_date,
              qty: (invoice.items || []).reduce((s, it) => s + (parseFloat(it.quantity) || 0), 0),
              total: parseFloat(invoice.grand_total || 0),
              status: invoice.status === 'DRAFT' ? 'Draft' : 'Completed'
            }, ...prev]);
            if (!invoice.wasEdit) setStockReceives(prev => [{
              id: `GRN-${invoice.invoice_number}`,
              poId: invoice.invoice_number,
              supplier: supplierName,
              item: `${invoice.items?.length || 0} item(s)`,
              barcode: invoice.items?.[0]?.barcode || '',
              qty: (invoice.items || []).reduce((s, it) => s + (parseFloat(it.quantity) || 0), 0),
              date: invoice.purchase_date,
              location: 'Default Warehouse',
              inspector: 'Purchase Entry',
              status: invoice.status === 'DRAFT' ? 'Pending' : 'Verified & Stocked'
            }, ...prev]);
          }}
        />
      )}

      {/* BARCODE PRINTING — queue of saved entries with unprinted labels, resumable */}
      {activeTab === 'labels' && <PurchaseLabelQueueView />}

      {/* LENS PURCHASE ORDERS (lab orders mapped to customer sales orders) */}
      {activeTab === 'lens' && (
        <LensPurchaseOrderView
          suppliers={cleanSuppList}
          onRequestAddSupplier={openAddSupplier}
          onConvertToInvoice={goToConvertLensPO}
          onOpenInvoice={goToEditPurchaseEntry}
          focus={lensDashFocus}
        />
      )}

      {/* 1. SUPPLIERS DIRECTORY */}
      {activeTab === 'suppliers' && (
          <Stack spacing={3}>
            {/* KPI Metrics Banner */}
            <Grid container spacing={2}>
              <Grid item xs={12} sm={6} md={3}>
                <Paper variant="outlined" sx={{ p: 2, borderRadius: 3, borderLeft: '4px solid #2563eb', bgcolor: '#ffffff' }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>REGISTERED SUPPLIERS</Typography>
                  <Typography variant="h4" fontWeight={850} color="primary">{cleanSuppList.length}</Typography>
                  <Typography variant="caption" color="text.secondary">Optical vendors</Typography>
                </Paper>
              </Grid>
              <Grid item xs={12} sm={6} md={3}>
                <Paper variant="outlined" sx={{ p: 2, borderRadius: 3, borderLeft: '4px solid #10b981', bgcolor: '#ffffff' }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>ACTIVE VENDORS</Typography>
                  <Typography variant="h4" fontWeight={850} color="success.main">{cleanSuppList.length}</Typography>
                  <Typography variant="caption" color="text.secondary">Verified trade partners</Typography>
                </Paper>
              </Grid>
              <Grid item xs={12} sm={6} md={3}>
                <Paper variant="outlined" sx={{ p: 2, borderRadius: 3, borderLeft: '4px solid #ef4444', bgcolor: '#ffffff' }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>OUTSTANDING PAYABLES</Typography>
                  <Typography variant="h4" fontWeight={850} color="error.main">{formatCurrency(totalPayables)}</Typography>
                  <Typography variant="caption" color="text.secondary">Due to suppliers</Typography>
                </Paper>
              </Grid>
              <Grid item xs={12} sm={6} md={3}>
                <Paper variant="outlined" sx={{ p: 2, borderRadius: 3, borderLeft: '4px solid #8b5cf6', bgcolor: '#ffffff' }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>AVG LEAD TIME</Typography>
                  <Typography variant="h4" fontWeight={850} sx={{ color: '#7c3aed' }}>3 Days</Typography>
                  <Typography variant="caption" color="text.secondary">Optical delivery turnaround</Typography>
                </Paper>
              </Grid>
            </Grid>

            {/* Toolbar Search & Batch Excel Import */}
            <Card 
              variant="outlined" 
              sx={{ 
                p: 2, 
                px: 3, 
                borderRadius: 4, 
                backgroundColor: '#ffffff',
                borderColor: 'divider',
                boxShadow: '0 1px 3px rgba(0,0,0,0.02)'
              }}
            >
              <Grid container spacing={2} alignItems="center">
                <Grid item xs={12} md={6} lg={7}>
                  <TextField 
                    fullWidth 
                    size="small" 
                    placeholder={`Search Supplier Name, Contact Person, Phone, or ${getTaxRegLabel()}...`}
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    InputProps={{ 
                      startAdornment: <SearchIcon color="action" sx={{ mr: 1, fontSize: 20 }} />,
                      sx: { borderRadius: 3, height: 40, backgroundColor: '#f8fafc' }
                    }}
                  />
                </Grid>
                <Grid item xs={12} md={6} lg={5}>
                  <Stack direction="row" spacing={1.5} justifyContent={{ xs: 'flex-start', md: 'flex-end' }} alignItems="center">
                    <Button
                      variant="outlined"
                      color="error"
                      onClick={async () => {
                        setSuppliers([]);
                        try {
                          localStorage.setItem('optical_suppliers', JSON.stringify([]));
                          localStorage.setItem('optical_suppliers_db', JSON.stringify([]));
                          localStorage.removeItem(SUPPLIER_CACHE_KEY);
                          window.dispatchEvent(new Event('optical_suppliers_updated'));
                        } catch (e) {}
                        alert("Suppliers database cleared! The table is now 100% blank.");
                      }}
                      sx={{ 
                        height: 40, 
                        px: 2, 
                        fontWeight: 700, 
                        borderRadius: 3, 
                        whiteSpace: 'nowrap', 
                        textTransform: 'none',
                        fontSize: '0.825rem'
                      }}
                    >
                      Clear Corrupt / Sample Data
                    </Button>
                    <Button
                      variant="outlined"
                      color="primary"
                      component="label"
                      startIcon={<CloudUploadIcon />}
                      sx={{ 
                        height: 40, 
                        px: 2.5, 
                        fontWeight: 700, 
                        borderRadius: 3, 
                        whiteSpace: 'nowrap', 
                        textTransform: 'none',
                        fontSize: '0.825rem',
                        borderColor: '#2563eb'
                      }}
                    >
                      Upload Excel Sheet
                      <input type="file" hidden accept=".csv, .xlsx, .xls" onChange={handleExcelSupplierUpload} />
                    </Button>
                  </Stack>
                </Grid>
              </Grid>
            </Card>


            {/* Table */}
            <Card sx={{ borderRadius: 4, border: '1px solid', borderColor: 'divider' }}>
              <TableContainer>
                <Table size="small">
                  <TableHead sx={{ backgroundColor: 'action.hover' }}>
                    <TableRow>
                      <TableCell sx={{ fontWeight: 700 }}>Supplier ID</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Company & Contact Person</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Phone & Email</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>{getTaxRegLabel()}</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Payment Terms</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Outstanding Balance</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 700 }}>Quick Actions</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {filteredSuppliers.length === 0 && suppliersLoading ? (
                      <TableRow>
                        <TableCell colSpan={7} align="center" sx={{ py: 8 }}>
                          <CircularProgress size={28} />
                          <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
                            Loading suppliers…
                          </Typography>
                        </TableCell>
                      </TableRow>
                    ) : filteredSuppliers.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={7} align="center" sx={{ py: 8 }}>
                          <Typography variant="body2" color="text.secondary" fontWeight={500}>
                            {searchQuery ? "No matching suppliers found." : "No registered optical suppliers found in the database."}
                          </Typography>
                          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
                            {searchQuery ? "Try refining your search keyword." : "Click '+ Add New Supplier' to register vendors into the database."}
                          </Typography>
                          {!searchQuery && (
                            <Button 
                              size="small" 
                              variant="contained" 
                              startIcon={<AddIcon />} 
                              onClick={openAddSupplier} 
                              sx={{ backgroundColor: '#2563EB', mt: 2 }}
                            >
                              + Add First Supplier
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    ) : (
                      filteredSuppliers.map(s => (
                        <TableRow key={s.id} hover>
                          <TableCell sx={{ fontWeight: 700, color: 'primary.main' }}>{s.supplierCode || s.id}</TableCell>
                          <TableCell sx={{ fontWeight: 600 }}>
                            {s.name}
                            {s.contactPerson && (
                              <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                                Contact: {s.contactPerson}
                              </Typography>
                            )}
                          </TableCell>
                          <TableCell>
                            {s.phone}
                            {s.email && (
                              <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                                {s.email}
                              </Typography>
                            )}
                          </TableCell>
                          <TableCell>{s.gstin || 'N/A'}</TableCell>
                          <TableCell><Chip label={s.paymentTerms || 'Net 30'} size="small" variant="outlined" /></TableCell>
                          <TableCell sx={{ fontWeight: 700, color: s.balance > 0 ? 'error.main' : 'text.primary' }}>
                            {formatCurrency(s.balance || 0)}
                          </TableCell>
                          <TableCell align="right">
                            <Stack direction="row" spacing={1} justifyContent="flex-end">
                              <Button 
                                size="small" 
                                variant="contained" 
                                sx={{ backgroundColor: '#2563EB' }}
                                onClick={() => { setPoHeader({ ...poHeader, supplierId: s.id }); setCreatePoOpen(true); }}
                              >
                                Create PO
                              </Button>
                              <Tooltip title="Opening Balance">
                                <span>
                                  <IconButton size="small" color="primary" aria-label={`Opening balance of ${s.name}`} disabled={!canOpening || !isServerId(s.id)} onClick={() => setOpeningFor(s)}>
                                    <OpeningIcon fontSize="small" />
                                  </IconButton>
                                </span>
                              </Tooltip>
                              <Tooltip title="Edit Supplier">
                                <IconButton
                                  size="small"
                                  color="primary"
                                  onClick={() => openEditSupplier(s)}
                                >
                                  <EditIcon fontSize="small" />
                                </IconButton>
                              </Tooltip>
                              <Tooltip title="Delete Supplier">
                                <IconButton
                                  size="small"
                                  color="error"
                                  onClick={() => handleDeleteSupplier(s)}
                                >
                                  <DeleteIcon fontSize="small" />
                                </IconButton>
                              </Tooltip>
                            </Stack>
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </TableContainer>
            </Card>
          </Stack>
        )}

      {/* 2. PURCHASE ORDER REPORTS — every saved Purchase Entry, with Edit */}
      {activeTab === 'orders' && (() => {
        const statusLabelOf = (s) => (s === 'CONFIRMED' ? 'Confirmed' : s === 'DRAFT' ? 'Draft' : 'Cancelled');
        const searchLower = searchQuery.toLowerCase();
        const filteredEntries = purchaseEntries.filter(p => {
          const matchesSearch = !searchLower ||
            (p.invoiceNumber && p.invoiceNumber.toLowerCase().includes(searchLower)) ||
            (p.supplierInvoiceNumber && p.supplierInvoiceNumber.toLowerCase().includes(searchLower)) ||
            (p.supplier && p.supplier.toLowerCase().includes(searchLower));
          const matchesStatus = statusFilter === 'All' || statusLabelOf(p.status) === statusFilter;
          const inRange = (!entryRange.from || String(p.date || '') >= entryRange.from)
            && (!entryRange.to || String(p.date || '') <= entryRange.to);
          return matchesSearch && matchesStatus && inRange;
        });
        // Totals over what's on screen; a cancelled entry is listed but never totalled.
        const counted = filteredEntries.filter(p => p.status !== 'CANCELLED');
        const sumOf = (key) => counted.reduce((sum, p) => sum + (p[key] || 0), 0);
        const totalValue = sumOf('grandTotal');
        const totalOutstanding = sumOf('balance');
        const confirmedCount = filteredEntries.filter(p => p.status === 'CONFIRMED').length;
        const draftCount = filteredEntries.filter(p => p.status === 'DRAFT').length;

        return (
          <Stack spacing={3}>
            {/* KPI Metrics */}
            <Grid container spacing={2}>
              <Grid item xs={12} sm={6} md={3}>
                <Paper variant="outlined" sx={{ p: 2, borderRadius: 3, borderLeft: '4px solid #2563eb', bgcolor: '#ffffff' }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>PURCHASE ENTRIES</Typography>
                  <Typography variant="h4" fontWeight={850} color="primary">{filteredEntries.length}</Typography>
                  <Typography variant="caption" color="text.secondary">In the selected dates</Typography>
                </Paper>
              </Grid>
              <Grid item xs={12} sm={6} md={3}>
                <Paper variant="outlined" sx={{ p: 2, borderRadius: 3, borderLeft: '4px solid #10b981', bgcolor: '#ffffff' }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>CONFIRMED</Typography>
                  <Typography variant="h4" fontWeight={850} color="success.main">{confirmedCount}</Typography>
                  <Typography variant="caption" color="text.secondary">Posted to stock & books</Typography>
                </Paper>
              </Grid>
              <Grid item xs={12} sm={6} md={3}>
                <Paper variant="outlined" sx={{ p: 2, borderRadius: 3, borderLeft: '4px solid #f59e0b', bgcolor: '#ffffff' }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>DRAFTS</Typography>
                  <Typography variant="h4" fontWeight={850} sx={{ color: '#d97706' }}>{draftCount}</Typography>
                  <Typography variant="caption" color="text.secondary">Not yet confirmed</Typography>
                </Paper>
              </Grid>
              <Grid item xs={12} sm={6} md={3}>
                <Paper variant="outlined" sx={{ p: 2, borderRadius: 3, borderLeft: '4px solid #8b5cf6', bgcolor: '#ffffff' }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>TOTAL PURCHASE VALUE</Typography>
                  <Typography variant="h4" fontWeight={850} sx={{ color: '#7c3aed' }}>{formatCurrency(totalValue)}</Typography>
                  <Typography variant="caption" color="text.secondary">Outstanding {formatCurrency(totalOutstanding)}</Typography>
                </Paper>
              </Grid>
            </Grid>

            {/* Toolbar */}
            <Card variant="outlined" sx={{ p: 2, px: 3, borderRadius: 4, backgroundColor: '#ffffff', borderColor: 'divider' }}>
              <DateRangeBar from={entryRange.from} to={entryRange.to} onChange={setEntryRange} onReload={fetchPurchaseEntries} />
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} alignItems="center">
                <TextField
                  fullWidth
                  size="small"
                  placeholder="Search Invoice No, Supplier Invoice No, or Supplier Name..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  InputProps={{
                    startAdornment: <SearchIcon color="action" sx={{ mr: 1, fontSize: 20 }} />,
                    sx: { borderRadius: 3, height: 40, backgroundColor: '#f8fafc' }
                  }}
                />
                <TextField
                  select
                  size="small"
                  label="Filter Status"
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                  sx={{ minWidth: 180 }}
                  InputProps={{ sx: { borderRadius: 3, height: 40 } }}
                >
                  <MenuItem value="All">All Statuses</MenuItem>
                  <MenuItem value="Confirmed">Confirmed</MenuItem>
                  <MenuItem value="Draft">Draft</MenuItem>
                  <MenuItem value="Cancelled">Cancelled</MenuItem>
                </TextField>
              </Stack>
            </Card>

            {/* Table */}
            <Card sx={{ borderRadius: 4, border: '1px solid', borderColor: 'divider' }}>
              <TableContainer>
                <Table size="small">
                  <TableHead sx={{ backgroundColor: 'action.hover' }}>
                    <TableRow>
                      <TableCell sx={{ fontWeight: 700 }}>Invoice No</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Supplier</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Purchase Date</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Items</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Discount</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Grand Total</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Paid / Balance</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Payment</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Status</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 700 }}>Actions</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {filteredEntries.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={10} align="center" sx={{ py: 8 }}>
                          <Typography variant="body2" color="text.secondary" fontWeight={500}>
                            {searchQuery ? "No matching purchase entries found." : "No purchase entries in the selected dates."}
                          </Typography>
                          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
                            {searchQuery ? "Try refining your search keyword." : "Record a purchase from the Purchase Entry screen and it will appear here."}
                          </Typography>
                          {!searchQuery && (
                            <Button
                              size="small"
                              variant="contained"
                              startIcon={<AddIcon />}
                              onClick={() => goToNewPurchaseEntry()}
                              sx={{ backgroundColor: '#2563EB', mt: 2 }}
                            >
                              + New Purchase Entry
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    ) : (
                      filteredEntries.map(p => (
                        <TableRow key={p.id} hover>
                          <TableCell sx={{ fontWeight: 700, color: 'primary.main' }}>
                            {p.invoiceNumber}
                            {p.supplierInvoiceNumber && (
                              <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                                Supplier Inv: {p.supplierInvoiceNumber}
                              </Typography>
                            )}
                          </TableCell>
                          <TableCell sx={{ fontWeight: 600 }}>{p.supplier}</TableCell>
                          <TableCell>{p.date}</TableCell>
                          <TableCell>
                            <Typography variant="body2" fontWeight={600}>{p.itemCount} item(s)</Typography>
                            <Typography variant="caption" color="text.secondary">Qty: {p.qty}</Typography>
                          </TableCell>
                          <TableCell>{p.discount ? formatCurrency(p.discount) : '—'}</TableCell>
                          <TableCell sx={{ fontWeight: 700 }}>{formatCurrency(p.grandTotal)}</TableCell>
                          <TableCell>
                            <Typography variant="caption" color="success.main" sx={{ display: 'block', fontWeight: 700 }}>
                              Paid {formatCurrency(p.paidAmount)}
                            </Typography>
                            <Typography variant="caption" color={p.balance > 0 ? 'error.main' : 'text.secondary'} sx={{ fontWeight: 700 }}>
                              Bal {formatCurrency(p.balance)}
                            </Typography>
                          </TableCell>
                          <TableCell>
                            {(() => {
                              // Paid / Partially Paid / Unpaid from what's actually been paid
                              // against the bill (Cash marked Unpaid saves paid_amount = 0).
                              const pay = p.balance <= 0.005 ? { label: 'Paid', color: 'success' }
                                : p.paidAmount > 0 ? { label: 'Partially Paid', color: 'warning' }
                                : { label: 'Unpaid', color: 'error' };
                              return (
                                <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap>
                                  <Chip label={p.paymentMethod} size="small" variant="outlined" />
                                  <Chip label={pay.label} color={pay.color} size="small" variant="outlined" sx={{ fontWeight: 700 }} />
                                </Stack>
                              );
                            })()}
                            {p.bankName && (
                              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25 }}>
                                {p.bankName}
                              </Typography>
                            )}
                          </TableCell>
                          <TableCell>
                            <Chip
                              label={statusLabelOf(p.status)}
                              color={p.status === 'CONFIRMED' ? 'success' : p.status === 'DRAFT' ? 'warning' : 'default'}
                              size="small"
                              sx={{ fontWeight: 700 }}
                            />
                          </TableCell>
                          <TableCell align="right">
                            <Stack direction="row" spacing={1} justifyContent="flex-end">
                              <Button
                                size="small"
                                variant="contained"
                                startIcon={<EditIcon />}
                                sx={{ backgroundColor: '#2563EB' }}
                                onClick={() => goToEditPurchaseEntry(p.id, p.invoice_number || p.invoiceNumber || '')}
                              >
                                Edit
                              </Button>
                              <Tooltip title="Print Purchase Entry">
                                <IconButton
                                  size="small"
                                  onClick={() => printPurchaseReceipt({ ...p.raw, supplierName: p.supplier, items: p.raw.items })}
                                >
                                  <PrintIcon fontSize="small" />
                                </IconButton>
                              </Tooltip>
                              <DeleteActionButton
                                docType="purchase.invoice" id={String(p.id)} label="Purchase Entry"
                                number={p.invoiceNumber || ''} party={p.supplier || ''}
                                title={p.status === 'CANCELLED' ? 'Delete (cancelled)' : 'Delete / Void'}
                                onDone={() => { fetchPurchaseEntries(); window.dispatchEvent(new Event('optical_stock_updated')); }}
                              />
                            </Stack>
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                    {counted.length > 0 && (
                      <GrossTotalRow labelSpan={3} label={`Gross Total — ${counted.length} entr${counted.length === 1 ? 'y' : 'ies'}`}
                        cells={[
                          { align: 'left', value: `Qty ${counted.reduce((s, p) => s + (p.qty || 0), 0)}` },
                          { align: 'left', value: formatCurrency(sumOf('discount')) },
                          { align: 'left', value: formatCurrency(totalValue) },
                          { align: 'left', value: <>Paid {formatCurrency(sumOf('paidAmount'))}<br />Bal {formatCurrency(totalOutstanding)}</> },
                          '', '', '',
                        ]} />
                    )}
                  </TableBody>
                </Table>
              </TableContainer>
            </Card>
          </Stack>
        );
      })()}
      {/* Purchase Returns at the bottom of the purchase report; click a return for its reason / refund. */}
      {activeTab === 'orders' && (
        <Suspense fallback={null}>
          <ReturnsReportSection kind="purchase" search={searchQuery.trim()} />
        </Suspense>
      )}

      {/* 3. STOCK RECEIVE (GRN) */}
      {activeTab === 'receive' && (() => {
        const filteredGrn = stockReceives.filter(g => {
          const searchLower = searchQuery.toLowerCase();
          return (g.id && g.id.toLowerCase().includes(searchLower)) ||
                 (g.supplier && g.supplier.toLowerCase().includes(searchLower)) ||
                 (g.item && g.item.toLowerCase().includes(searchLower)) ||
                 (g.barcode && g.barcode.toLowerCase().includes(searchLower));
        });

        return (
          <Stack spacing={3}>
            <Card variant="outlined" sx={{ p: 2, px: 3, borderRadius: 4, backgroundColor: '#ffffff', borderColor: 'divider' }}>
              <TextField 
                fullWidth 
                size="small" 
                placeholder="Search GRN Receipt ID, Supplier, Barcode, or Received Item..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                InputProps={{ 
                  startAdornment: <SearchIcon color="action" sx={{ mr: 1, fontSize: 20 }} />,
                  sx: { borderRadius: 3, height: 40, backgroundColor: '#f8fafc' }
                }}
              />
            </Card>

            <Card sx={{ borderRadius: 4, border: '1px solid', borderColor: 'divider' }}>
              <TableContainer>
                <Table size="small">
                  <TableHead sx={{ backgroundColor: 'action.hover' }}>
                    <TableRow>
                      <TableCell sx={{ fontWeight: 700 }}>GRN Receipt ID</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>PO Ref</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Supplier</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Item & Scanned Barcode</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Qty Received</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Stock Location</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Date Received</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Status</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {filteredGrn.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={8} align="center" sx={{ py: 8 }}>
                          <Typography variant="body2" color="text.secondary" fontWeight={500}>
                            {searchQuery ? "No matching stock receiving logs found." : "No stock receiving (GRN) logs recorded in the database."}
                          </Typography>
                          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
                            {searchQuery ? "Try refining your search keyword." : "Click '+ Record Stock Receive (GRN)' to log incoming inventory shipments."}
                          </Typography>
                          {!searchQuery && (
                            <Button
                              size="small"
                              variant="contained"
                              color="success"
                              startIcon={<ReceiveIcon />}
                              onClick={() => goToNewPurchaseEntry()}
                              sx={{ mt: 2 }}
                            >
                              + New Purchase Entry
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    ) : (
                      filteredGrn.map(g => (
                        <TableRow key={g.id} hover>
                          <TableCell sx={{ fontWeight: 700, color: 'success.main' }}>{g.id}</TableCell>
                          <TableCell>{g.poId}</TableCell>
                          <TableCell sx={{ fontWeight: 600 }}>{g.supplier}</TableCell>
                          <TableCell>
                            <Typography variant="body2" fontWeight={600}>{g.item}</Typography>
                            <Typography variant="caption" color="text.secondary">Barcode: {g.barcode}</Typography>
                          </TableCell>
                          <TableCell sx={{ fontWeight: 700 }}>{g.qty} Units</TableCell>
                          <TableCell>{g.location}</TableCell>
                          <TableCell>{g.date}</TableCell>
                          <TableCell><Chip label={g.status} color="success" size="small" sx={{ fontWeight: 700 }} /></TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </TableContainer>
            </Card>
          </Stack>
        );
      })()}

      {/* 4. PURCHASE RETURNS (RTV) — real returns: stock out, refund / debit note posted (components/returns) */}
      {activeTab === 'returns' && (
        <Suspense fallback={<Box sx={{ py: 6, textAlign: 'center' }}><CircularProgress size={28} /></Box>}>
          <ReturnEntryView kind="purchase" />
        </Suspense>
      )}

      {openingFor && (
        <OpeningBalanceDialog kind="supplier" party={openingFor} canWrite={canOpening} onClose={() => setOpeningFor(null)}
          onSaved={() => window.dispatchEvent(new Event('optical_suppliers_updated'))} />
      )}

      {/* --- DIALOG: ADD NEW SUPPLIER --- */}
      <Dialog open={addSupplierOpen} onClose={closeSupplierDialog} maxWidth="sm" fullWidth
        PaperProps={{
          sx: { borderRadius: 4 },
          'data-testid': 'supplier-master-dialog',
          // Ctrl+Enter saves from any field (Enter alone keeps opening the Payment Terms list).
          onKeyDown: (e) => { if (e.ctrlKey && e.key === 'Enter' && !e.repeat) { e.preventDefault(); handleSaveSupplier(); } },
        }}>
        <DialogTitle sx={{ fontWeight: 800 }}>
          {editSupplierId ? 'Edit Optical Supplier / Vendor' : 'Register New Optical Supplier / Vendor'}
          {supplierQuickAdd && (
            <Typography variant="caption" display="block" color="text.secondary">
              Supplier Master — once saved, the supplier is selected on the screen you came from.
            </Typography>
          )}
        </DialogTitle>
        <DialogContent dividers>
          {supplierFormError && (
            <Alert severity="error" sx={{ mb: 2 }} data-testid="supplier-form-error" onClose={() => setSupplierFormError('')}>{supplierFormError}</Alert>
          )}
          {/* Manual Registration Grid */}
          <Grid container spacing={2}>
            <Grid item xs={8}>
              <TextField
                label="Supplier Company Name"
                fullWidth
                required
                autoFocus
                error={!!supplierFormError && !(supplierInput.name || '').trim()}
                placeholder="e.g. Luxottica Eyewear Ltd"
                value={supplierInput.name}
                onChange={(e) => setSupplierInput({ ...supplierInput, name: e.target.value })}
              />
            </Grid>
            <Grid item xs={4}>
              <TextField
                label="Supplier Code"
                fullWidth
                placeholder="Auto-generated"
                helperText="Leave blank to auto-generate"
                value={supplierInput.supplierCode}
                onChange={(e) => setSupplierInput({ ...supplierInput, supplierCode: e.target.value })}
              />
            </Grid>
            <Grid item xs={6}>
              <TextField
                label="Contact Person Name"
                fullWidth
                placeholder="e.g. Robert Smith"
                value={supplierInput.contactPerson}
                onChange={(e) => setSupplierInput({ ...supplierInput, contactPerson: e.target.value })}
              />
            </Grid>
            <Grid item xs={6}>
              <TextField 
                label="Phone Number" 
                fullWidth 
                placeholder="e.g. +91 9876543210"
                value={supplierInput.phone}
                onChange={(e) => setSupplierInput({ ...supplierInput, phone: e.target.value })}
              />
            </Grid>
            <Grid item xs={6}>
              <TextField 
                label="Email Address" 
                fullWidth 
                placeholder="e.g. orders@supplier.com"
                value={supplierInput.email}
                onChange={(e) => setSupplierInput({ ...supplierInput, email: e.target.value })}
              />
            </Grid>
            <Grid item xs={6}>
              <TextField 
                label={`${getTaxRegLabel()} Number`} 
                fullWidth 
                placeholder="e.g. 07AAAAA0000A1Z5"
                value={supplierInput.gstin}
                onChange={(e) => setSupplierInput({ ...supplierInput, gstin: e.target.value })}
              />
            </Grid>
            <Grid item xs={6}>
              <TextField 
                label="City / Hub" 
                fullWidth 
                placeholder="e.g. New Delhi"
                value={supplierInput.city}
                onChange={(e) => setSupplierInput({ ...supplierInput, city: e.target.value })}
              />
            </Grid>
            <Grid item xs={6}>
              <TextField
                select
                label="Payment Terms"
                fullWidth
                value={supplierInput.paymentTerms}
                onChange={(e) => setSupplierInput({ ...supplierInput, paymentTerms: e.target.value })}
              >
                <MenuItem value="Immediate">Immediate Cash/UPI</MenuItem>
                <MenuItem value="Net 15">Net 15 Days</MenuItem>
                <MenuItem value="Net 30">Net 30 Days</MenuItem>
                <MenuItem value="Net 60">Net 60 Days</MenuItem>
              </TextField>
            </Grid>
            <Grid item xs={12}>
              <TextField
                label="Supplier Bank Account Number"
                fullWidth
                placeholder="e.g. 000123456789"
                value={supplierInput.accountNumber}
                onChange={(e) => setSupplierInput({ ...supplierInput, accountNumber: e.target.value })}
              />
            </Grid>
          </Grid>

          {!editSupplierId && canOpening && (
            <Box sx={{ mt: 2 }}>
              <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 1 }}>Opening Balance (optional)</Typography>
              <OpeningBalanceFields kind="supplier" value={supplierOpening} onChange={setSupplierOpening} disabled={savingSupplier} />
            </Box>
          )}

          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1.5 }}>
            A Chart of Accounts ledger under "Sundry Creditors" is created automatically for this supplier, so their dues track individually in Financial → Chart of Accounts / Ledger.
          </Typography>

          {!editSupplierId && !supplierQuickAdd && (
          <>
          <Divider sx={{ my: 2.5 }}>
            <Chip label="OR BATCH IMPORT SUPPLIERS VIA EXCEL SHEET" size="small" sx={{ fontWeight: 800, fontSize: '0.65rem', color: 'primary.main' }} />
          </Divider>

          {/* --- EXCEL / CSV BATCH UPLOADER SECTION (MOVED TO BOTTOM) --- */}
          <Paper
            variant="outlined" 
            sx={{ 
              p: 2, 
              borderRadius: 3, 
              borderColor: '#3b82f6', 
              bgcolor: '#eff6ff', 
              borderStyle: 'dashed',
              borderWidth: 2
            }}
          >
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} alignItems="center" justifyContent="space-between">
              <Box>
                <Typography variant="subtitle2" fontWeight={850} color="primary.main" sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <CloudUploadIcon /> Batch Import via Excel / CSV Sheet
                </Typography>
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                  Upload Excel (.xlsx / .csv) supplier list to import multiple vendors at once into Database.
                </Typography>
              </Box>

              <Stack direction="row" spacing={1} alignItems="center">
                <Button 
                  variant="contained" 
                  color="primary" 
                  component="label"
                  size="small"
                  startIcon={<CloudUploadIcon />} 
                  sx={{ fontWeight: 800, textTransform: 'none', borderRadius: 2, whiteSpace: 'nowrap' }}
                >
                  Upload Excel Sheet
                  <input 
                    type="file" 
                    hidden 
                    accept=".csv, .xlsx, .xls" 
                    onChange={handleExcelSupplierUpload} 
                  />
                </Button>
                <Button 
                  variant="text" 
                  color="secondary" 
                  size="small" 
                  onClick={handleDownloadSupplierTemplate} 
                  sx={{ fontSize: '0.72rem', textTransform: 'none', textDecoration: 'underline', whiteSpace: 'nowrap' }}
                >
                  Download Template
                </Button>
              </Stack>
            </Stack>
          </Paper>
          </>
          )}
        </DialogContent>

        <DialogActions sx={{ p: 2, justifyContent: 'space-between' }}>
          <Button onClick={closeSupplierDialog} disabled={savingSupplier}>Cancel</Button>
          <Button variant="contained" onClick={handleSaveSupplier} disabled={savingSupplier} data-testid="supplier-save"
            startIcon={savingSupplier ? <CircularProgress size={16} color="inherit" /> : null}
            sx={{ backgroundColor: '#2563EB', fontWeight: 700, px: 3 }}>
            {savingSupplier ? 'Saving…' : editSupplierId ? 'Update Supplier' : 'Save Supplier to Database'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* --- DIALOG: CREATE PURCHASE ORDER (sent to supplier, ahead of goods being received) --- */}
      <Dialog open={createPoOpen} onClose={() => setCreatePoOpen(false)} maxWidth="sm" fullWidth PaperProps={{ sx: { borderRadius: 4 } }}>
        <DialogTitle sx={{ fontWeight: 800 }}>Create Purchase Order (PO)</DialogTitle>
        <DialogContent dividers>
          <Grid container spacing={2}>
            <Grid item xs={12}>
              <Box display="flex" justifyContent="space-between" alignItems="center" mb={0.5}>
                <Typography variant="caption" fontWeight={700} color="text.secondary">Supplier Vendor *</Typography>
                <Button size="small" sx={{ fontSize: '0.75rem', textTransform: 'none', py: 0 }} onClick={openAddSupplier}>
                  + Register New Supplier
                </Button>
              </Box>
              <Autocomplete
                options={cleanSuppList}
                getOptionLabel={(o) => o.name || o.company_name || ''}
                value={cleanSuppList.find(s => String(s.id) === String(poHeader.supplierId)) || null}
                onChange={(e, val) => setPoHeader({ ...poHeader, supplierId: val ? val.id : '' })}
                renderInput={(params) => <TextField {...params} label="Select Supplier" required fullWidth placeholder="Choose the supplier this order is sent to..." />}
              />
            </Grid>
            <Grid item xs={12}>
              <QuickDatePickerField
                label="Expected Delivery Date"
                fullWidth
                value={poHeader.expectedDate}
                onChange={(newDate) => setPoHeader({ ...poHeader, expectedDate: newDate })}
                quickPresets={[
                  { label: 'In 3 Days', type: 'days', amount: 3 },
                  { label: 'In 1 Week', type: 'weeks', amount: 1 },
                  { label: 'In 2 Weeks', type: 'weeks', amount: 2 },
                  { label: 'In 1 Month', type: 'months', amount: 1 }
                ]}
              />
            </Grid>
            <Grid item xs={12}>
              <Autocomplete
                options={products.filter(p => !poItems.some(i => i.productId === p.id))}
                getOptionLabel={(o) => o.name || ''}
                value={poProductPick}
                onChange={(e, val) => addPoProductLine(val)}
                renderInput={(params) => <TextField {...params} label="Add Product to Order" placeholder="Search product to order..." />}
              />
            </Grid>
            <Grid item xs={12}>
              <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2 }}>
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>Product</TableCell>
                      <TableCell align="right">Qty</TableCell>
                      <TableCell align="right">Unit Cost ({getCurrencySymbol()})</TableCell>
                      <TableCell />
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {poItems.length === 0 ? (
                      <TableRow><TableCell colSpan={4} align="center" sx={{ py: 3 }}><Typography variant="caption" color="text.secondary">No products added yet.</Typography></TableCell></TableRow>
                    ) : poItems.map((it, idx) => (
                      <TableRow key={it.productId}>
                        <TableCell>{it.productName}</TableCell>
                        <TableCell align="right">
                          <TextField size="small" type="number" value={it.qty} onChange={(e) => updatePoItem(idx, 'qty', e.target.value)} sx={{ width: 70 }} />
                        </TableCell>
                        <TableCell align="right">
                          <TextField size="small" type="number" value={it.rate} onChange={(e) => updatePoItem(idx, 'rate', e.target.value)} sx={{ width: 90 }} />
                        </TableCell>
                        <TableCell>
                          <IconButton size="small" color="error" onClick={() => removePoItem(idx)}><DeleteIcon fontSize="small" /></IconButton>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            </Grid>
          </Grid>
        </DialogContent>
        <DialogActions sx={{ p: 2, justifyContent: 'space-between' }}>
          <Button onClick={() => setCreatePoOpen(false)}>Cancel</Button>
          <Button variant="contained" onClick={handleSavePo} sx={{ backgroundColor: '#2563EB', fontWeight: 700, px: 3 }}>
            Send Purchase Order to Supplier
          </Button>
        </DialogActions>
      </Dialog>

    </Box>
  );
}
