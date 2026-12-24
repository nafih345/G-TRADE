import React, { useState, useEffect, useMemo, useCallback, useRef, lazy, Suspense } from 'react';
import axios from 'axios';
import { useLocation, useNavigate } from 'react-router-dom';
import { normalizeSalesRow, summarizeLines, rowCustomerName, rowPayment } from '../utils/salesDocStatus';
import { apiErrorMessage } from '../utils/apiError';
import { fetchAllPages } from '../utils/fetchAllPages';
import { notify } from '../utils/notify';
import { readAutoPrintOrder } from '../utils/spectacleOrder';
import { ensureEditAccess } from '../utils/editPermissions';
import { describeApiError } from '../utils/apiWriteGuard';
import PaymentModeDetails from '../components/common/PaymentModeDetails';
import { needsBank } from '../utils/paymentModes';
import { reconcileLocalInventory } from '../utils/inventoryCache';
import { 
  Box, Grid, Card, CardContent, Typography, TextField, 
  Button, MenuItem, Table, TableBody, TableCell, 
  TableContainer, TableHead, TableRow, Paper, IconButton, 
  Stack, Divider, Dialog, DialogTitle, DialogContent, DialogActions,
  Chip, Step, Stepper, StepLabel, Checkbox, FormControlLabel,
  FormGroup, InputAdornment, LinearProgress, Badge, Tabs, Tab
} from '@mui/material';
import {
  Delete as DeleteIcon,
  Add as AddIcon,
  Remove as RemoveIcon,
  Receipt as ReceiptIcon,
  Print as PrintIcon,
  QrCodeScanner as ScannerIcon,
  Search as SearchIcon,
  ShoppingCart as ShoppingCartIcon,
  LocalShipping as DeliveryIcon,
  People as CustomersIcon,
  Settings as SettingsIcon,
  ArrowForward as ArrowForwardIcon,
  CheckCircle as CheckedIcon,
  Warning as WarningIcon,
  BarChart as AnalyticsIcon,
  CardGiftcard as GiftCardIcon,
  Loyalty as LoyaltyIcon,
  Payment as PaymentIcon,
  Undo as ReturnIcon,
  Security as WarrantyIcon,
  Autorenew as ExchangeIcon,
  Assessment as ReportsIcon,
  Visibility as ViewIcon,
  WhatsApp as WhatsAppIcon,
  Email as EmailIcon,
  BookOnline as AppointmentIcon
} from '@mui/icons-material';
import { currencyPrefix, formatCurrency, getCurrencySymbol, getTaxLabel } from '../utils/localeFormat.js';
import { mapServiceRecord } from '../utils/billMath.js';

// Each tab view is a large, self-contained sub-app (NewSaleWizard alone is ~2600 lines) that used
// to be bundled eagerly into this page's chunk regardless of which tab the user actually opened —
// landing on any one route paid the download/parse cost of every tab. Lazy-loading them means
// opening e.g. "New Sale" only fetches NewSaleWizard's own chunk.
const SalesDashboardView = lazy(() => import('../components/sales/SalesDashboardView'));
const NewSaleWizard = lazy(() => import('../components/sales/NewSaleWizard'));
const PosBillingView = lazy(() => import('../components/sales/PosBillingView'));
const OrdersManagerView = lazy(() => import('../components/sales/OrdersManagerView'));
const PrescriptionHistoryPanel = lazy(() => import('../components/sales/PrescriptionHistoryPanel'));
const PaymentsManagerView = lazy(() => import('../components/sales/PaymentsManagerView'));
const PrintInvoiceModal = lazy(() => import('../components/sales/PrintInvoiceModal'));
const ReturnEntryView = lazy(() => import('../components/returns/ReturnEntryView'));
const ReturnsReportSection = lazy(() => import('../components/returns/ReturnsReportSection'));
// Sales → Reports on the real bills (GET /api/sales/invoices/report/): components/reports/SalesSummaryReports.
const salesReport = (name) => lazy(() => import('../components/reports/SalesSummaryReports').then((m) => ({ default: m[name] })));
const DailySalesSummary = salesReport('DailySalesSummary');
const MonthlySalesSummary = salesReport('MonthlySalesSummary');
const CustomerSalesLedger = salesReport('CustomerSalesLedger');
const CategoryRevenueReport = salesReport('CategoryRevenueReport');
const SaleItemsProfit = salesReport('SaleItemsProfit');
const SalesPendingReport = salesReport('SalesPendingReport');
const LIVE_SALES_REPORTS = {
  daily: DailySalesSummary, monthly: MonthlySalesSummary, customer: CustomerSalesLedger,
  product: CategoryRevenueReport, 'items-profit': SaleItemsProfit, pending: SalesPendingReport,
};

const TabViewFallback = () => (
  <Box sx={{ pt: 2 }}><LinearProgress /></Box>
);

// Record Payment dialog. invoiceId / invoiceNumber: the Order / Invoice the money is collected
// against when the dialog was opened from one of its rows.
const EMPTY_PAY_RECORD = { customerId: '', amount: '', method: 'Cash', bankAccount: '', invoiceId: '', invoiceNumber: '' };

// An Orders-list row for a document the database has AND this device keeps a local copy of. The
// database wins for everything it stores (customer, amounts paid, statuses, frame/lens); the local
// copy only fills in what it doesn't keep (Rx, per-line brand/discount for reprints). It used to be
// the other way round, so a stale local copy hid payments collected later and the server's names.
const mergeLocalIntoApiRow = (local, api) => {
  const row = { ...local, ...api };
  // Older bills reached the database without the customer's name — keep the one this device has.
  const name = rowCustomerName(api) || rowCustomerName(local);
  if (name) { row.customer = name; row.customerName = name; }
  // This device's own lines also carry what the database doesn't (per-line discount, Rx power)
  // for reprints; frame / lens names still come from the database row.
  if (Array.isArray(local.items) && local.items.length) row.items = local.items;
  return row;
};

// A product's tax can arrive as a numeric %, a "18%" string, null, or (for the raw
// Product.tax field) a Tax-master UUID. Coerce to a usable GST % and fall back to 18
// when there's no parseable rate — never silently to 0, which the Tax dropdown then
// renders as "0% (Exempt)".
const normalizeTaxPercent = (...candidates) => {
  for (const c of candidates) {
    if (c === null || c === undefined || c === '') continue;
    const n = parseFloat(String(c).replace('%', '').trim());
    if (!isNaN(n)) return n;
  }
  return 18;
};

// A /api/products/products/ row in the shape the New Sale / POS pickers read.
const formatApiProduct = (p) => ({
  id: String(p.id || p.product_id),
  name: p.name || p.product_name,
  brand: p.brand || 'Generic',
  type: p.category_name || p.category || (p.type || 'Frame'),
  category: p.category || p.category_name || (p.type || 'Frame'),
  price: parseFloat(p.price || p.selling_price || p.unit_price || 0),
  costPrice: parseFloat(p.cost_price || 0),
  taxRate: normalizeTaxPercent(p.tax_rate, p.gst),
  stock: parseInt(p.stock, 10) || 0,
  barcode: p.barcode || '',
  extra_barcodes: p.extra_barcodes || [],
  sku: p.sku || p.product_code || '',
  hsn_code: p.hsn_code || '',
  colour: p.colour || p.color || '',
  size: p.size || '',
  frameType: p.frame_type || '',
  rack: p.rack || p.rack_location || '',
  supplier: p.supplier || p.supplier_name || '',
  description: p.description || '',
  extra_data: p.extra_data || {},
  image: (p.category_name || p.category || p.type || '').toLowerCase().includes('lens') ? '🔍' : '👓'
});

// The database is the source of truth for the product list and its stock: once the API has
// answered, the pickers show exactly its rows. The localStorage copy only paints the screen
// first; cached products the server doesn't have are dropped (from the picker and the cache) —
// selling one used to save the bill without moving any stock.
const mergeApiProducts = (_prev, prodList) => {
  const apiFormatted = prodList.map(formatApiProduct);
  reconcileLocalInventory(apiFormatted);
  return apiFormatted;
};

// ---- API rows → the shapes the Sales screens use (one place, shared by every load) ----
// A bill from /api/sales/invoices/ → an Orders / Dashboard row. Every figure is the database's
// own (net_amount, paid_amount) — nothing here is estimated on this device.
const apiInvoiceToRow = (inv) => {
  const net = parseFloat(inv.net_amount ?? inv.total_amount) || 0;
  return normalizeSalesRow({
    // `id` is the real backend UUID (the true identity, needed so status-update PATCHes
    // and dedup-by-id against locally-created orders both work); invoiceNumber is what
    // the Orders table actually displays.
    id: inv.id,
    invoiceNumber: inv.invoice_number || `INV-${inv.id}`,
    documentType: (inv.document_type || 'INVOICE').toUpperCase(),
    date: inv.invoice_date || (inv.created_at ? inv.created_at.split('T')[0] : new Date().toISOString().split('T')[0]),
    customer: inv.customer_name || '',
    customerName: inv.customer_name || '',
    customerId: inv.customer || null,
    customerCode: inv.customer_code || '',
    phone: inv.customer_phone || '',
    // `total` is the NET payable (after discount, incl. tax) everywhere in the Orders
    // list — total_amount is the pre-discount gross, which made a fully paid discounted
    // bill look part-paid.
    total: net,
    netTotal: net,
    grossTotal: parseFloat(inv.total_amount) || 0,
    // Total Paid as recorded — never defaulted to the bill total, which showed unpaid
    // bills as paid.
    paidAmount: parseFloat(inv.paid_amount) || 0,
    status: inv.fulfillment_status || 'Order Received',
    // The document's own status (DRAFT / PAID / … / CANCELLED) — a voided bill keeps its row
    // and number but shows as Cancelled (Delete Management → Void).
    docStatus: String(inv.status || '').toUpperCase(),
    // Order lifecycle (Draft → … → Completed), set only by Confirm / Update Order Status
    // and the automatic moves on the server.
    orderStatus: inv.order_status || '',
    orderStatusLabel: inv.order_status_label || '',
    // Convert Invoice to Order: on the invoice, what it became; on the order, what it came from.
    reversal: inv.reversal || null,
    restoredFrom: inv.restored_from || null,
    sourceOrderNumber: inv.source_order_number || '',
    deliveredAt: inv.delivered_at || null,
    fulfillmentNotes: inv.fulfillment_notes || '',
    paymentMethod: inv.payment_method || 'Cash',
    frame: inv.frame_name || '',
    lens: inv.lens_name || '',
    // The Rx printed in the bill's Prescription box (saved with the bill, else the one
    // the server resolved from the linked / latest eye test) — same on every device.
    testNo: inv.test_no || '',
    prescription: inv.prescription || {},
    // The bill's lines as stored, joined with their products — what the Sales
    // dashboard, Orders list and reprints use when this device has no local copy.
    items: (inv.items || []).map(it => ({
      id: it.id,
      productId: it.product || null,
      item: it.display_name || it.description || it.product_name || '',
      description: it.description || '',
      itemType: it.item_type || 'PRODUCT',
      // PAIR / PIECE on spectacle lens lines — tells a frame from a lens on mixed orders.
      sellingUnit: it.selling_unit || '',
      category: it.category_name || it.item_type || '',
      color: it.color || '',
      brand: it.brand || '',
      qty: parseFloat(it.quantity) || 0,
      price: parseFloat(it.unit_price) || 0,
      taxPercent: parseFloat(it.tax_rate) || 0,
      tax: parseFloat(it.tax_amount) || 0,
      total: parseFloat(it.subtotal) || 0
    })),
    itemsSummary: (inv.items || [])
      .map(it => it.display_name || it.description || it.product_name).filter(Boolean).join(', ')
  });
};

// Every SERVICE line across the bills — feeds the Reports > Services report. Services ride on the
// invoice as InvoiceItem rows with item_type === 'SERVICE'; there's no separate service-jobs table.
const serviceLinesOf = (invList) => {
  const svcLines = [];
  invList.forEach(inv => {
    const invDate = inv.invoice_date || (inv.created_at ? inv.created_at.split('T')[0] : '');
    (inv.items || []).forEach(it => {
      if (String(it.item_type || '').toUpperCase() !== 'SERVICE') return;
      const qty = parseFloat(it.quantity || 0) || 0;
      const unit = parseFloat(it.unit_price || 0) || 0;
      const tax = parseFloat(it.tax_amount || 0) || 0;
      const gross = qty * unit;
      const details = it.service_details || {};
      svcLines.push({
        id: it.id,
        date: invDate,
        invoiceNumber: inv.invoice_number || `INV-${inv.id}`,
        documentType: (inv.document_type || 'INVOICE').toUpperCase(),
        customer: inv.customer_name || 'Walk-in Customer',
        serviceName: it.description || 'Service',
        qty,
        unitPrice: unit,
        tax,
        gross,
        total: parseFloat(it.subtotal || (gross + tax)) || (gross + tax),
        status: details.service_status || details.serviceStatus || '',
        technician: details.technician || '',
        customerItem: details.customer_item || details.customerItem || '',
        problem: details.problem_description || details.problemDescription || '',
      });
    });
  });
  return svcLines;
};

// A patient from /api/sales/customers/ joined with the latest eye exam on file.
const apiCustomerToRow = (c, eyeExams) => {
  const norm = (v) => (v || '').trim().toLowerCase();
  const matchedExam = eyeExams.find(e =>
    (e.customer && c.id && e.customer === c.id) ||
    (e.patient_id && c.patient_code && e.patient_id === c.patient_code) ||
    (e.phone && c.phone && e.phone === c.phone) ||
    (e.patient_name && c.name && norm(e.patient_name) === norm(c.name))
  );
  return {
    id: c.id,
    patient_code: c.patient_code || '',
    name: c.name,
    phone: c.phone || 'N/A',
    email: c.email || '',
    address: c.address || '',
    age: c.age || '',
    gender: c.gender || '',
    notes: c.notes || '',
    // Saved by New Sale's inline customer Save.
    gstin: c.gstin || '',
    diagnosis: c.diagnosis || '',
    icd_code: c.icd_code || '',
    // Lens power typed at Register Customer — an eye exam on file wins over it.
    prescription: c.prescription || {},
    sphRight: matchedExam?.sub_sph_od || c.prescription?.sphRight || c.sphRight || 'Plano',
    cylRight: matchedExam?.sub_cyl_od || c.prescription?.cylRight || c.cylRight || 'Plano',
    axisRight: matchedExam?.sub_axis_od || c.prescription?.axisRight || c.axisRight || '0',
    sphLeft: matchedExam?.sub_sph_os || c.prescription?.sphLeft || c.sphLeft || 'Plano',
    cylLeft: matchedExam?.sub_cyl_os || c.prescription?.cylLeft || c.cylLeft || 'Plano',
    axisLeft: matchedExam?.sub_axis_os || c.prescription?.axisLeft || c.axisLeft || '0',
    distancePD: c.prescription?.distancePD || '',
    doctor: matchedExam?.optometrist || c.doctor || 'Attending Optometrist',
    date: matchedExam?.examination_date ? matchedExam.examination_date.split('T')[0] : c.date || '',
    balance: c.outstanding_balance || c.balance || 0,
    hasSpecBooking: Boolean(matchedExam),
    specDetails: matchedExam ? {
      bookingId: matchedExam.visit_number || `SPEC-${matchedExam.id}`,
      date: matchedExam.examination_date ? matchedExam.examination_date.split('T')[0] : '',
      frameRec: `${matchedExam.rec_frame_brand || ''} ${matchedExam.rec_frame_shape || ''}`.trim() || 'Frame Prescribed from Exam',
      lensRec: `${matchedExam.rec_lens_brand || ''} ${matchedExam.rec_lens_type || ''} (${matchedExam.rec_lens_coating || ''})`.trim() || 'Lens Prescribed from Exam',
      status: 'Booked for Spectacles (Optical Services Connected)'
    } : null
  };
};

// Window focus / visibility reloads of the product list are skipped within this long of the last one.
const FOCUS_REFRESH_MS = 30000;

// --- MASTER DATABASE ARRAYS (Starts blank until entered/fetched from DB) ---
const initialProducts = [];
const initialCustomers = [];
const initialOrders = [];
const initialPayments = [];

export default function SalesInvoice() {
  const location = useLocation();
  const navigate = useNavigate();

  const [printModalOpen, setPrintModalOpen] = useState(false);
  const [printableInvoice, setPrintableInvoice] = useState(null);
  const getTabFromPath = (path = '') => {
    if (path.includes('/sales/returns')) return 'returns';
    if (path.includes('dashboard')) return 'dashboard';
    if (path.includes('new')) return 'new-sale';
    if (path.includes('pos')) return 'pos-billing';
    if (path.includes('orders')) return 'orders';
    if (path.includes('customers')) return 'customers';
    if (path.includes('payments')) return 'payments';
    if (path.includes('reports')) return 'reports';
    return 'dashboard';
  };

  const [activeTab, setActiveTab] = useState(() => getTabFromPath(location.pathname || window.location.hash || ''));
  
  // Tab-state routing logic
  useEffect(() => {
    setActiveTab(getTabFromPath(location.pathname));
  }, [location.pathname]);

  // Master states
  const [products, setProducts] = useState(initialProducts);
  const [services, setServices] = useState([]);
  const [customers, setCustomers] = useState(initialCustomers);
  const [orders, setOrders] = useState(initialOrders);
  const [payments, setPayments] = useState(initialPayments);
  // Flat list of every SERVICE line item across all invoices — feeds the Reports > Services report.
  const [serviceLines, setServiceLines] = useState([]);
  // The database's bills / receipts and patients: `loading` until each has answered, so screens show
  // placeholders rather than ₹0.00 and "nothing entered yet" for data that is simply still on its way.
  const [docsLoad, setDocsLoad] = useState({ loading: true, error: '' });
  const [customersLoading, setCustomersLoading] = useState(true);
  const documentsLoader = useRef(null);
  const documentsStarted = useRef(false);
  const activeTabRef = useRef(activeTab);

  // Fetch optical services, inventory products & sales database from API / localStorage
  useEffect(() => {
    const fetchOpticalDbData = async () => {
      let localInvoices = [];
      let localOrders = [];
      let localQuotes = [];
      let localPayments = [];
      let localProds = [];
      try {
        localInvoices = JSON.parse(localStorage.getItem('optical_sales_invoices') || '[]');
        localOrders = JSON.parse(localStorage.getItem('optical_sales_orders') || '[]');
        localQuotes = JSON.parse(localStorage.getItem('optical_sales_quotations') || '[]');
        localPayments = JSON.parse(localStorage.getItem('optical_payments') || '[]');
        localProds = JSON.parse(localStorage.getItem('optical_inventory_items') || '[]');
      } catch (e) {}

      if (localProds.length > 0) {
        setProducts(localProds.map(p => ({
          id: String(p.id || p.code || p.barcode),
          name: p.name,
          brand: p.brand || 'Generic',
          type: p.category || 'Frame',
          category: p.category || 'Frame',
          price: parseFloat(p.sellingPrice || p.price || 0),
          costPrice: parseFloat(p.costPrice || p.cost_price || 0),
          taxRate: normalizeTaxPercent(p.tax_rate, p.gst, p.taxRate),
          stock: p.stock || 0,
          barcode: p.barcode || '',
          extra_barcodes: p.extra_barcodes || [],
          sku: p.sku || p.product_code || p.code || '',
          hsn_code: p.hsn_code || p.hsn || '',
          colour: p.colour || p.color || p.color_code || '',
          size: p.size || '',
          frameType: p.frame_type || p.frameType || '',
          rack: p.rack || p.rack_location || '',
          supplier: p.supplier || p.supplier_name || p.supplierName || '',
          description: p.description || '',
          extra_data: p.extra_data || {},
          image: (p.category || '').toLowerCase().includes('lens') ? '🔍' : '👓'
        })));
      }

      // No first paint from this device's copies: their amounts can be stale, and showing them only to
      // have the database's figures replace them a moment later is exactly the "wrong total, then the
      // right one" flash. Screens show placeholders (docsLoad.loading) until the database answers.

      // DRF pagination wraps list responses as {count, next, previous, results: [...]} rather
      // than returning a bare array, so unwrapping is required before any .length/.map call.
      const unwrap = (res) => (res && res.data && res.data.results) || (res && res.data) || [];

      const allRows = (url) => fetchAllPages(url).then(rows => ({ data: rows }));
      const errorText = (err) => apiErrorMessage(err) || 'the server could not be reached';

      // Three independent loads, each shown as soon as it lands — the Orders list no longer waits
      // for the patient list (or, before, the whole product catalogue) to finish downloading.
      // Products are loaded only by the billing tabs (refreshProducts), the one place they're used.

      // (1) Bills + receipts → Dashboard, Orders, Payments.
      const loadDocuments = async () => {
        let apiInvoices = [];
        let apiPayments = [];
        let loadError = '';
        try {
          const [invList, payList] = await Promise.all([
            // view=summary: just the fields these screens read (InvoiceSummarySerializer) — the
            // figures are the same stored values; a document opened for edit / print reads it whole.
            allRows('/api/sales/invoices/?view=summary').then(unwrap),
            allRows('/api/sales/payments/').then(unwrap),
          ]);
          apiInvoices = invList.map(apiInvoiceToRow);
          setServiceLines(serviceLinesOf(invList));
          apiPayments = payList.map(p => ({
            id: p.id,
            customer: p.customer_name || 'Walk-in Patient',
            date: p.payment_date || (p.created_at ? p.created_at.split('T')[0] : new Date().toISOString().split('T')[0]),
            amount: parseFloat(p.amount || 0),
            method: p.method || 'Cash',
            status: p.status || 'Success',
            receiptNo: p.receipt_no
          }));
        } catch (err) {
          console.warn('Sales documents fetch error:', err);
          loadError = errorText(err);
        }

        // Combine API & local storage orders/payments into database state. The app fragments
        // local records across three buckets by document type (Order / Quotation / Invoice),
        // all mirrored into `optical_sales_invoices`; list every bucket so a locally-created
        // order or quotation still shows and survives a refetch. For a document the database also
        // has, the database row wins (mergeLocalIntoApiRow); among local-only copies the invoices
        // bucket is last so the most recently patched mirror row wins.
        const apiIds = new Set(apiInvoices.map(o => o.id));
        const merged = new Map(apiInvoices.map(o => [o.id, o]));
        [...localOrders, ...localQuotes, ...localInvoices].forEach((o) => {
          if (!o || o.id == null) return;
          merged.set(o.id, apiIds.has(o.id) ? mergeLocalIntoApiRow(o, merged.get(o.id)) : o);
        });
        // One shape for every row (document type, customer, net total, Total Paid, payment status,
        // frame / lens) whichever screen or device created it.
        setOrders(Array.from(merged.values()).map(normalizeSalesRow));

        const allPayments = [...apiPayments, ...localPayments];
        setPayments(Array.from(new Map(allPayments.map(p => [p.id, p])).values()));
        setDocsLoad({ loading: false, error: loadError });
      };

      // (2) Patients (+ the latest eye exams, for each patient's Rx / spectacle booking).
      const loadCustomers = async () => {
        try {
          const [custList, eyeExams] = await Promise.all([
            allRows('/api/sales/customers/').then(unwrap),
            axios.get('/api/sales/eye-examinations/').then(unwrap).catch(() => []),
          ]);
          if (custList.length > 0) setCustomers(custList.map(c => apiCustomerToRow(c, eyeExams)));
        } catch (err) {
          console.warn('Customers fetch error:', err);
        } finally {
          setCustomersLoading(false);
        }
      };

      // (3) Service master (New Sale's service lines).
      const loadServices = async () => {
        try {
          const svcList = unwrap(await axios.get('/api/sales/services/'));
          // taxRate is the rate actually billed: 0 while the service's Tax Applicable is OFF.
          if (Array.isArray(svcList) && svcList.length > 0) setServices(svcList.map(mapServiceRecord));
        } catch (e) { /* keep what's shown */ }
      };

      // The bill list is the heaviest read on the server; New Sale doesn't use it, so opened
      // straight on New Sale it waits until another Sales tab needs it (the activeTab effect below).
      documentsLoader.current = loadDocuments;
      const withDocs = documentsStarted.current || activeTabRef.current !== 'new-sale';
      if (withDocs) documentsStarted.current = true;
      await Promise.all([withDocs ? loadDocuments() : null, loadCustomers(), loadServices()]);
    };
    fetchOpticalDbData();

    window.addEventListener('optical_stock_updated', fetchOpticalDbData);
    return () => window.removeEventListener('optical_stock_updated', fetchOpticalDbData);
  }, []);

  // First visit to a tab that shows bills (Dashboard, Orders, POS loyalty, Customers, Payments,
  // Reports…) after opening Sales straight on New Sale: load them now.
  useEffect(() => {
    activeTabRef.current = activeTab;
    if (activeTab !== 'new-sale' && !documentsStarted.current && documentsLoader.current) {
      documentsStarted.current = true;
      documentsLoader.current();
    }
  }, [activeTab]);

  // Products-only reload so the stock shown in the New Sale / POS pickers follows the database
  // after every sale, purchase, return or edit — not just the figure from when this page opened.
  // One request at a time: callers arriving while one is in flight share it (entering New Sale,
  // the window regaining focus and becoming visible used to fire up to three full-catalogue
  // downloads at once). Focus / visibility refreshes are skipped within FOCUS_REFRESH_MS of the
  // last load; sales, returns and tab entry always reload (the server re-checks stock on save).
  const productsRequest = useRef(null);
  const productsLoadedAt = useRef(0);
  const productsReloadQueued = useRef(false);
  const refreshProducts = useCallback(({ force = true } = {}) => {
    if (productsRequest.current) {
      // A forced reload (after a sale…) must see stock read after it — not join a request that
      // may have started before the sale; run one more load when the current one finishes.
      if (force) productsReloadQueued.current = true;
      return productsRequest.current;
    }
    if (!force && Date.now() - productsLoadedAt.current < FOCUS_REFRESH_MS) return Promise.resolve();
    productsRequest.current = axios.get('/api/products/products/')
      .then((res) => {
        const prodList = (res && res.data && res.data.results) || (res && res.data) || [];
        if (Array.isArray(prodList)) {
          setProducts(prev => mergeApiProducts(prev, prodList));
          productsLoadedAt.current = Date.now();
        }
      })
      .catch(() => {})
      .finally(() => {
        productsRequest.current = null;
        if (productsReloadQueued.current) {
          productsReloadQueued.current = false;
          refreshProductsRef.current?.();
        }
      });
    return productsRequest.current;
  }, []);
  const refreshProductsRef = useRef(null);
  refreshProductsRef.current = refreshProducts;

  // Pick up stock moved on another screen, tab or device when staff come back to a billing tab.
  useEffect(() => {
    const billing = () => activeTab === 'new-sale' || activeTab === 'pos-billing';
    const onFocus = () => { if (billing()) refreshProducts({ force: false }); };
    const onVisible = () => { if (document.visibilityState === 'visible' && billing()) refreshProducts({ force: false }); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshProducts, activeTab]);

  // Stock moved elsewhere in the app (a sale, purchase, return…): the pickers follow at once.
  useEffect(() => {
    const onStock = () => {
      if (activeTab === 'new-sale' || activeTab === 'pos-billing') refreshProducts();
      else productsLoadedAt.current = 0; // stale — reload on the next billing-tab entry
    };
    window.addEventListener('optical_stock_updated', onStock);
    return () => window.removeEventListener('optical_stock_updated', onStock);
  }, [refreshProducts, activeTab]);

  // Entering a billing tab always starts from the current stock.
  useEffect(() => {
    if (activeTab === 'new-sale' || activeTab === 'pos-billing') refreshProducts();
  }, [activeTab, refreshProducts]);

  // Handle auto-population when returning from Eye Test section
  useEffect(() => {
    if (location.state && location.state.newPatient) {
      const newP = location.state.newPatient;
      setCustomers(prev => {
        const exists = prev.some(c => c.id === newP.id);
        if (exists) return prev;
        return [newP, ...prev];
      });
      handleCustomerSelect(newP.id);
    }
  }, [location.state]);

  // New Sale Wizard States
  const [activeStep, setActiveStep] = useState(0);
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [cart, setCart] = useState([]);
  const [discount, setDiscount] = useState(0);
  const [paymentMethod, setPaymentMethod] = useState('Cash');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [printOpen, setPrintOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);

  // Register Customer dialog state. registerFrom says who opened it: the Customers tab shows
  // the saved customer in its list; New Sale (the + beside Search Customer) loads them into the
  // bill through registeredCustomer.
  const EMPTY_CUSTOMER_FORM = {
    name: '', phone: '', email: '', age: '', gender: 'Male', address: '',
    sphRight: '', cylRight: '', axisRight: '', sphLeft: '', cylLeft: '', axisLeft: '', distancePD: '',
    notes: ''
  };
  const [addPatientDialogOpen, setAddPatientDialogOpen] = useState(false);
  const [registerFrom, setRegisterFrom] = useState('customers');
  const [registeredCustomer, setRegisteredCustomer] = useState(null);
  const [patientInput, setPatientInput] = useState(EMPTY_CUSTOMER_FORM);
  // New Sale's inline Save (or a walk-in registered on Complete) just wrote this Customer: put
  // it in the shared list (replacing a stale copy) so every later search finds it at once.
  const handleCustomerSavedFromSale = (c) => {
    if (!c?.id) return;
    setCustomers(prev => {
      const old = prev.find(x => x.id === c.id) || {};
      const row = {
        ...old,
        ...c,
        phone: c.phone || old.phone || 'N/A',
        prescription: c.prescription || old.prescription || {},
        balance: c.outstanding_balance ?? old.balance ?? 0,
        hasSpecBooking: old.hasSpecBooking || false,
        specDetails: old.specDetails || null,
        date: old.date || new Date().toISOString().split('T')[0],
      };
      return [row, ...prev.filter(x => x.id !== c.id)];
    });
  };
  const openRegisterCustomer = (from = 'customers') => {
    setRegisterFrom(from);
    setAddPatientDialogOpen(true);
  };
  const setField = (key) => (e) => setPatientInput(prev => ({ ...prev, [key]: e.target.value }));

  // Prescription loading states
  const [rxSphOD, setRxSphOD] = useState('');
  const [rxCylOD, setRxCylOD] = useState('');
  const [rxAxisOD, setRxAxisOD] = useState('');
  const [rxSphOS, setRxSphOS] = useState('');
  const [rxCylOS, setRxCylOS] = useState('');
  const [rxAxisOS, setRxAxisOS] = useState('');
  const [presDoctor, setPresDoctor] = useState('');

  // Filter States
  const [frameFilter, setFrameFilter] = useState('All');
  const [orderSearchQuery, setOrderSearchQuery] = useState('');
  const [orderStatusFilter, setOrderStatusFilter] = useState('All');
  const [customerSearchQuery, setCustomerSearchQuery] = useState('');
  const [customerTierFilter, setCustomerTierFilter] = useState('All');
  const [reportCategory, setReportCategory] = useState('daily');

  // Checklist Add-ons
  const [accessories, setAccessories] = useState({
    cloth: false,
    spray: false,
    hardCase: false,
    solution: false
  });

  // Modal Detail States
  const [selectedOrder, setSelectedOrder] = useState(null);
  const [orderDetailTab, setOrderDetailTab] = useState(0);
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  const [customerDetailTab, setCustomerDetailTab] = useState(0);
  const [recordPaymentDialogOpen, setRecordPaymentDialogOpen] = useState(false);
  const [payRecordInput, setPayRecordInput] = useState({ ...EMPTY_PAY_RECORD });

  // Calculation helpers
  const subtotal = cart.reduce((sum, item) => sum + (item.product.price * item.qty), 0);
  const tax = cart.reduce((sum, item) => sum + (item.product.price * item.qty * (item.product.taxRate / 100)), 0);
  const total = subtotal + tax - parseFloat(discount || 0);

  const handleAccessoryChange = (name, price) => {
    setAccessories(prev => ({ ...prev, [name]: !prev[name] }));
    if (!accessories[name]) {
      addToCart({ id: `acc-${name}`, name: `Accessory: ${name.charAt(0).toUpperCase() + name.slice(1)}`, brand: 'Generic', type: 'Accessory', price: price, taxRate: 18 });
    } else {
      removeFromCart(`acc-${name}`);
    }
  };

  const addToCart = (product) => {
    const existing = cart.find(item => item.product.id === product.id);
    if (existing) {
      updateQty(product.id, existing.qty + 1);
    } else {
      setCart([...cart, { product, qty: 1 }]);
    }
  };

  const updateQty = (productId, newQty) => {
    if (newQty <= 0) {
      removeFromCart(productId);
      return;
    }
    setCart(cart.map(item => 
      item.product.id === productId ? { ...item, qty: newQty } : item
    ));
  };

  const removeFromCart = (productId) => {
    setCart(cart.filter(item => item.product.id !== productId));
  };

  const handleCustomerSelect = (customerId) => {
    setSelectedCustomerId(customerId);
    const selected = customers.find(c => c.id === customerId);
    if (selected) {
      setRxSphOD(selected.sphRight || '');
      setRxCylOD(selected.cylRight || '');
      setRxAxisOD(selected.axisRight || '');
      setRxSphOS(selected.sphLeft || '');
      setRxCylOS(selected.cylLeft || '');
      setRxAxisOS(selected.axisLeft || '');
      setPresDoctor(selected.doctor || '');
    }
  };

  // --- Patient CRM / loyalty helpers -------------------------------------------
  // The backend Customer model has no loyalty columns, so a patient's tier and
  // points are derived live from their real posted invoices: 1 point per ₹100 of
  // net spend, tier by lifetime spend.
  const LOYALTY_TIERS = [
    { name: 'Platinum', min: 100000 },
    { name: 'Gold', min: 40000 },
    { name: 'Silver', min: 0 },
  ];

  const getCustomerInvoices = (cust) => {
    if (!cust) return [];
    const custName = (cust.name || '').trim().toLowerCase();
    return orders.filter(o => {
      if ((o.documentType || 'INVOICE') !== 'INVOICE') return false;
      return (
        (o.customerId && cust.id && o.customerId === cust.id) ||
        (o.phone && cust.phone && o.phone === cust.phone) ||
        (custName && (o.customer || '').trim().toLowerCase() === custName)
      );
    });
  };

  const getCustomerLoyalty = (cust) => {
    const invs = getCustomerInvoices(cust);
    const lifetimeSpend = invs.reduce((s, o) => s + (Number(o.netTotal ?? o.total) || 0), 0);
    const points = Math.floor(lifetimeSpend / 100);
    const tier = (LOYALTY_TIERS.find(t => lifetimeSpend >= t.min) || LOYALTY_TIERS[LOYALTY_TIERS.length - 1]).name;
    return { lifetimeSpend, points, tier, orderCount: invs.length };
  };

  // Patients with their derived loyalty tier/points attached — passed to every child
  // view so tier, points and reward redemption stay consistent across the module.
  const customersWithLoyalty = useMemo(
    () => customers.map(c => ({ ...c, ...getCustomerLoyalty(c) })),
    [customers, orders]
  );

  const handleAddPatientSubmit = async () => {
    const form = patientInput;
    if (!form.name.trim() || !form.phone.trim()) {
      alert('Please enter at least the Customer Name and Phone Number.');
      return;
    }
    const RX_KEYS = ['sphRight', 'cylRight', 'axisRight', 'sphLeft', 'cylLeft', 'axisLeft', 'distancePD'];
    // Only the boxes actually filled in — a customer with no power stays blank, never "Plano".
    const prescription = Object.fromEntries(
      RX_KEYS.map(k => [k, String(form[k] || '').trim()]).filter(([, v]) => v)
    );
    // Reuse a real Customer if one already matches this phone; otherwise create one.
    let saved = customers.find(c => c.phone && c.phone === form.phone.trim());
    if (saved) {
      notify(`${saved.name} is already registered with this phone number — showing that customer.`);
    } else {
      try {
        const res = await axios.post('/api/sales/customers/', {
          name: form.name.trim(),
          phone: form.phone.trim(),
          email: form.email.trim() || null,
          age: form.age || '',
          gender: form.gender || 'Male',
          address: form.address.trim(),
          notes: form.notes.trim(),
          prescription
        });
        const c = res.data;
        saved = {
          id: c.id,
          patient_code: c.patient_code || '',
          name: c.name,
          phone: c.phone || '',
          email: c.email || '',
          age: c.age || '',
          gender: c.gender || '',
          address: c.address || '',
          notes: c.notes || '',
          prescription: c.prescription || prescription,
          ...prescription,
          date: new Date().toISOString().split('T')[0],
          balance: 0,
          hasSpecBooking: false,
          specDetails: null
        };
      } catch (e) {
        alert(`Could not save the customer to the database — ${apiErrorMessage(e)}`);
        return;
      }
      setCustomers(prev => [saved, ...prev]);
    }
    setAddPatientDialogOpen(false);
    setPatientInput(EMPTY_CUSTOMER_FORM);
    if (registerFrom === 'new-sale') {
      // The wizard picks this up and loads the customer (and any lens power) into the bill.
      setRegisteredCustomer({ customer: saved, at: Date.now() });
    } else {
      handleCustomerSelect(saved.id);
      // Display the saved customer: filter the directory down to them.
      setCustomerTierFilter('All');
      setCustomerSearchQuery(saved.patient_code || saved.phone || saved.name);
    }
  };

  const getCustomerName = () => {
    return customers.find(c => c.id === selectedCustomerId)?.name || 'Walk-in Patient';
  };

  const handleCheckoutSubmit = () => {
    setPrintOpen(false);
    // Create new order record
    const orderId = `ORD-${Math.floor(1000 + Math.random() * 9000)}`;
    const newOrder = {
      id: orderId,
      customer: getCustomerName(),
      date: new Date().toISOString().split('T')[0],
      total: total,
      payment: total > 0 ? 'Paid' : 'Unpaid',
      status: 'Pending',
      progress: 20,
      frame: cart.find(item => item.product.type === 'Frame')?.product.name || 'Generic Frame',
      lens: cart.find(item => item.product.type === 'Lens')?.product.name || 'Generic Lens',
      // No promised delivery date — the store tells the customer when the order arrives.
      deliveryDate: ''
    };
    setOrders([newOrder, ...orders]);

    // Create payment entry
    const newPayment = {
      id: `PAY-${Math.floor(100 + Math.random() * 900)}`,
      customer: getCustomerName(),
      date: new Date().toISOString().split('T')[0],
      amount: total,
      method: paymentMethod,
      status: 'Success'
    };
    const updatedPayments = [newPayment, ...payments];
    setPayments(updatedPayments);

    // Save to localStorage for Accounts Module auto-recording
    try {
      const existingInvoices = JSON.parse(localStorage.getItem('optical_sales_invoices') || '[]');
      localStorage.setItem('optical_sales_invoices', JSON.stringify([{
        id: orderId,
        invoiceNumber: orderId,
        customerName: getCustomerName(),
        date: new Date().toISOString().split('T')[0],
        total: total,
        paidAmount: total,
        paymentMethod: paymentMethod
      }, ...existingInvoices]));

      const existingPay = JSON.parse(localStorage.getItem('optical_payments') || '[]');
      localStorage.setItem('optical_payments', JSON.stringify([{
        id: newPayment.id,
        customerName: newPayment.customer,
        date: newPayment.date,
        amount: total,
        method: paymentMethod
      }, ...existingPay]));
    } catch (e) {}

    setCart([]);
    setDiscount(0);
    setAccessories({ cloth: false, spray: false, hardCase: false, solution: false });
    setActiveStep(0);
    alert('Invoice Receipt printed & Order registered successfully!');
  };

  // Closing the dialog drops the link to the bill it was opened for, so a receipt taken later
  // from elsewhere isn't recorded against that bill.
  const closeRecordPayment = () => {
    setRecordPaymentDialogOpen(false);
    setPayRecordInput(p => ({ ...p, invoiceId: '', invoiceNumber: '' }));
  };

  const handleRecordPaymentSubmit = async () => {
    if (!payRecordInput.amount || parseFloat(payRecordInput.amount) <= 0) {
      alert("Please enter a valid payment amount.");
      return;
    }
    const cust = customers.find(c => c.id === payRecordInput.customerId);
    // The Order / Invoice this money is collected against (when opened from one of its rows).
    const billRow = payRecordInput.invoiceId ? orders.find(o => o.id === payRecordInput.invoiceId) : null;
    const custName = cust ? cust.name : (billRow && rowCustomerName(billRow)) || 'Walk-in Patient';
    const payAmt = Math.round(parseFloat(payRecordInput.amount) * 100) / 100;
    const today = new Date().toISOString().split('T')[0];

    const newPay = {
      id: `PAY-${Math.floor(1000 + Math.random() * 9000)}`,
      customer: custName,
      date: today,
      amount: payAmt,
      method: payRecordInput.method || 'Cash',
      status: 'Success'
    };
    setPayments([newPay, ...payments]);

    if (cust) {
      setCustomers(customers.map(c => c.id === cust.id ? { ...c, balance: Math.max(0, (c.balance || 0) - payAmt) } : c));
    }

    // Raise the bill's Total Paid (and its badge) on screen right away — the backend does the same
    // when the receipt below lands, since it's linked to the bill.
    if (billRow) {
      const patch = { paidAmount: rowPayment(billRow).paid + payAmt };
      setOrders(prev => prev.map(o => (rowMatches(o, billRow) ? normalizeSalesRow(mergePatchOntoRow(o, patch)) : o)));
      patchLocalStorageRow(billRow, patch);
    }

    setRecordPaymentDialogOpen(false);
    setPayRecordInput({ ...EMPTY_PAY_RECORD });
    alert(`Payment of ${currencyPrefix()}${payAmt} recorded successfully for ${custName}!`);

    try {
      const res = await axios.post('/api/sales/payments/', {
        invoice: billRow && isBackendUuid(billRow.id) ? billRow.id : null,
        customer: cust && isBackendUuid(cust.id) ? cust.id : null,
        customer_name: custName,
        amount: payAmt,
        method: payRecordInput.method || 'Cash',
        bank_account: needsBank(payRecordInput.method) ? (payRecordInput.bankAccount || null) : null,
        payment_date: today,
        status: 'Completed'
      });
      // Swap the optimistic local-id row for the real backend one so it keys correctly on
      // the next fetchOpticalDbData dedup pass.
      setPayments(prev => prev.map(p => p.id === newPay.id ? { ...p, id: res.data.id, receiptNo: res.data.receipt_no } : p));
    } catch (err) {
      console.warn('Failed to save payment to backend:', err);
      notify(`The payment was NOT saved to the database — ${apiErrorMessage(err)}`);
    }
  };

  // ---- Sales > Orders: full "Update" of an Order / Invoice / Quotation ------------------
  const isBackendUuid = (id) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id || ''));

  // Fetch the full backend invoice so the Update dialog can prefill; falls back to the local
  // row for records that never reached the database.
  const fetchDocumentDetail = async (id) => {
    if (isBackendUuid(id)) {
      try {
        const res = await axios.get(`/api/sales/invoices/${id}/`);
        return res.data;
      } catch (err) {
        console.warn('Failed to load invoice detail:', err);
      }
    }
    return orders.find(o => o.id === id) || null;
  };

  // Fields the Orders table + dialog read, applied onto a row so the change is visible
  // regardless of which shape the row started in (backend map, wizard `completedOrder`, …).
  const mergePatchOntoRow = (row, patch) => {
    const next = { ...row };
    if (patch.paymentStatus) {
      next.payment = patch.paymentStatus;
      next.paymentStatusLabel = patch.paymentStatus.toUpperCase();
    }
    if (patch.paidAmount !== undefined) {
      next.paidAmount = parseFloat(patch.paidAmount) || 0;
      next.totalPaidAmount = next.paidAmount;
    }
    if (patch.paymentMethod) { next.paymentMethod = patch.paymentMethod; next.paymentMode = patch.paymentMethod; }
    if (patch.status) { next.status = patch.status; next.fulfillmentStatus = patch.status; }
    if (patch.deliveredAt !== undefined) next.deliveredAt = patch.deliveredAt;
    if (patch.fulfillmentNotes !== undefined) next.fulfillmentNotes = patch.fulfillmentNotes;
    return next;
  };

  const rowMatches = (o, ref) =>
    (o.id != null && o.id === ref.id) ||
    (!!ref.invoiceNumber && (o.invoiceNumber === ref.invoiceNumber || o.id === ref.invoiceNumber));

  // Surgically update a row inside each of the sales localStorage buckets (the app fragments
  // local records across three keys by document type, plus a master mirror).
  const patchLocalStorageRow = (ref, patch) => {
    ['optical_sales_invoices', 'optical_sales_orders', 'optical_sales_quotations'].forEach((key) => {
      try {
        const list = JSON.parse(localStorage.getItem(key) || '[]');
        if (!Array.isArray(list) || !list.some(r => rowMatches(r, ref))) return;
        localStorage.setItem(key, JSON.stringify(list.map(r => (rowMatches(r, ref) ? mergePatchOntoRow(r, patch) : r))));
      } catch (e) { /* ignore malformed bucket */ }
    });
  };

  // Apply a patch from UpdateDocumentDialog (or a bulk / Mark-Delivered action) to one row:
  // optimistic state + localStorage, then PATCH the backend invoice for real records.
  // Orders ✏️ Edit / "Bill this order": open the saved document in New Sale. With Direct Edit
  // 'sales' OFF it opens only after an admin approved an edit request for it (otherwise the
  // "Edit Permission Required" dialog asks for one and the document stays as it is).
  const openSavedDocForEdit = async (doc, convertTo = null) => {
    if (!doc?.id) return;
    const ok = await ensureEditAccess({
      module: 'sales', recordId: String(doc.id),
      recordRef: doc.invoiceNumber || doc.invoice_number || doc.orderNumber || '',
    });
    if (!ok) return;
    navigate('/sales/new', { state: convertTo ? { editDocumentId: doc.id, convertTo } : { editDocumentId: doc.id } });
  };

  const applyDocumentUpdate = async (order, patch) => {
    setOrders(prev => prev.map(o => (rowMatches(o, order) ? normalizeSalesRow(mergePatchOntoRow(o, patch)) : o)));
    patchLocalStorageRow(order, patch);

    if (!isBackendUuid(order.id)) return;

    // No `status`: the backend derives PAID / PARTIAL / UNPAID from paid_amount vs the net
    // payable, so the badge can't contradict the amounts (and a quotation keeps its DRAFT).
    const body = {};
    if (patch.status !== undefined) body.fulfillment_status = patch.status;
    if (patch.deliveredAt !== undefined) body.delivered_at = patch.deliveredAt || null;
    if (patch.fulfillmentNotes !== undefined) body.fulfillment_notes = patch.fulfillmentNotes;
    // More money collected (Update dialog): record it as a receipt — the Payments API raises the
    // bill's Total Paid itself and books it to the chosen Cash / Bank / UPI account. A lowered
    // figure (a correction) still just overwrites paid_amount.
    const receiptAmount = patch.paidDelta > 0.009 ? patch.paidDelta : 0;
    if (patch.paidAmount !== undefined && !receiptAmount) body.paid_amount = parseFloat(patch.paidAmount) || 0;
    if (patch.paymentMethod) body.payment_method = patch.paymentMethod;

    try {
      if (receiptAmount) {
        await axios.post('/api/sales/payments/', {
          invoice: order.id,
          customer: isBackendUuid(order.customerId) ? order.customerId : null,
          customer_name: order.customer || order.customerName || '',
          amount: receiptAmount,
          method: patch.paymentMethod || 'Cash',
          bank_account: patch.bankAccount || null,
          payment_date: new Date().toISOString().split('T')[0],
          status: 'Completed',
        });
      }
      await axios.patch(`/api/sales/invoices/${order.id}/`, body);
    } catch (err) {
      console.warn('Failed to save document update to backend:', err);
      notify(`The update to ${order.invoiceNumber || 'this document'} was NOT saved — ${apiErrorMessage(err)}`);
    }
  };

  // An invoice became an order again: keep the invoice row (now locked) and add the order, then
  // refetch — stock, receipts and accounts changed on the server.
  const handleConvertedToOrder = (invoice, { order, reversal }) => {
    const restored = apiInvoiceToRow(order);
    const patch = { docStatus: 'CANCELLED', paidAmount: 0, reversal };
    setOrders(prev => [restored, ...prev.filter(o => o.id !== restored.id)
      .map(o => (o.id === invoice.id ? normalizeSalesRow({ ...o, ...patch }) : o))]);
    patchLocalStorageRow(invoice, patch);
  };

  // Delete Management results for Orders / Invoices / Quotations rows: removed rows leave the
  // list AND every local cache bucket (or the next refetch would merge the offline copy back in);
  // voided rows stay, marked Cancelled. Stock / receipts changed on the server, so refetch.
  const handleDocumentsDeleted = (changes) => {
    const removed = new Set(changes.filter(c => c.removed).map(c => c.id));
    const voided = new Set(changes.filter(c => !c.removed).map(c => c.id));
    const strip = (list) => list.filter(o => !removed.has(o.id))
      .map(o => (voided.has(o.id) ? { ...o, docStatus: 'CANCELLED' } : o));
    setOrders(prev => strip(prev));
    ['optical_sales_invoices', 'optical_sales_orders', 'optical_sales_quotations'].forEach((key) => {
      try {
        const list = JSON.parse(localStorage.getItem(key) || '[]');
        if (Array.isArray(list)) localStorage.setItem(key, JSON.stringify(strip(list)));
      } catch (e) { /* ignore malformed bucket */ }
    });
    if (changes.some(c => c.serverChanged !== false)) window.dispatchEvent(new Event('optical_stock_updated'));
  };

  // Update dialog → Payment History corrected or added receipts (already saved on the server):
  // show the bill's new Total Paid / pay modes and the receipts' new methods without a reload.
  const applyPaymentHistory = (order, history) => {
    if (!order || !history?.summary) return;
    const live = (history.payments || []).filter(p => p.is_live);
    const label = [...new Set(live.map(p => p.method))].join(' + ');
    const patch = { paidAmount: parseFloat(history.summary.total_paid) || 0, ...(label ? { paymentMethod: label } : {}) };
    setOrders(prev => prev.map(o => (rowMatches(o, order) ? normalizeSalesRow(mergePatchOntoRow(o, patch)) : o)));
    patchLocalStorageRow(order, patch);
    const byId = new Map(live.map(p => [p.id, p]));
    setPayments(prev => {
      const known = new Set(prev.map(p => p.id));
      const updated = prev.map(p => (byId.has(p.id)
        ? { ...p, method: byId.get(p.id).method, amount: parseFloat(byId.get(p.id).amount) || 0, date: byId.get(p.id).payment_date }
        : p));
      const added = live.filter(p => !known.has(p.id)).map(p => ({
        id: p.id, customer: history.invoice?.customer_name || 'Walk-in Patient', date: p.payment_date,
        amount: parseFloat(p.amount) || 0, method: p.method, status: p.status, receiptNo: p.receipt_no,
      }));
      return [...added, ...updated];
    });
  };

  const bulkUpdateDocuments = async (ids, patch) => {
    const rows = orders.filter(o => ids.includes(o.id));
    await Promise.allSettled(rows.map(row => applyDocumentUpdate(row, patch)));
  };

  return (
    <Box sx={{ p: 4, pb: 8 }}>
      {/* 1. SALES DASHBOARD */}
      {activeTab === 'dashboard' && (
        <Suspense fallback={<TabViewFallback />}>
          <SalesDashboardView
            orders={orders}
            loading={docsLoad.loading}
            loadError={docsLoad.error}
            payments={payments}
            customers={customersWithLoyalty}
            onNavigateToNewSale={() => { setActiveTab('new-sale'); navigate('/sales/new'); }}
            onNavigateToPos={() => { setActiveTab('pos-billing'); navigate('/sales/pos'); }}
            onOpenRecordPayment={() => setRecordPaymentDialogOpen(true)}
            onViewOrderDetails={(ord) => { setSelectedOrder(ord); setOrderDetailTab(0); }}
            onPrintInvoice={(inv) => { setPrintableInvoice(inv); setPrintModalOpen(true); }}
          />
        </Suspense>
      )}

      {/* 2. NEW SALE WIZARD */}
      {activeTab === 'new-sale' && (
        <Suspense fallback={<TabViewFallback />}>
        <NewSaleWizard
          customers={customersWithLoyalty}
          customersLoading={customersLoading}
          products={products}
          services={services}
          // Set by the ✏️ Edit action in Sales > Orders: the wizard loads that document and
          // saves back onto it instead of creating a new bill.
          editDocumentId={location.state?.editDocumentId || null}
          editConvertTo={location.state?.convertTo || null}
          // A lens order whose lenses are in stock: open it as the tax invoice it becomes.
          onBillLensOrder={(id) => openSavedDocForEdit({ id }, 'Invoice')}
          // Eye Test "Pay After Sale" → Go to Sales: load that visit's patient + Rx by Test No
          // (its pending eye test fee then joins the bill).
          prefillTestNo={location.state?.eyeTestNo || null}
          onExitEdit={() => navigate('/sales/new', { replace: true })}
          onCancelEdit={() => navigate('/sales/orders')}
          onNavigateToEyeTest={() => navigate('/optical/eyetest')}
          // + beside Search Customer: open Register Customer; the saved customer comes back
          // through registeredCustomer and is loaded into the bill.
          onRegisterCustomer={() => openRegisterCustomer('new-sale')}
          registeredCustomer={registeredCustomer}
          onCustomerSaved={handleCustomerSavedFromSale}
          onCheckoutComplete={(completedOrder) => {
            // The sale just moved stock on the server — reload so the next search shows it.
            refreshProducts();
            const lines = summarizeLines(completedOrder.items);
            const newOrd = normalizeSalesRow({
              id: completedOrder.id || `INV-${Math.floor(1000 + Math.random() * 9000)}`,
              invoiceNumber: completedOrder.invoiceNumber || completedOrder.id,
              documentType: (completedOrder.docType || 'INVOICE').toUpperCase(),
              customerId: completedOrder.customerId || null,
              customer: completedOrder.customerName || completedOrder.customer || '',
              phone: completedOrder.customerPhone || '',
              date: completedOrder.date || new Date().toISOString().split('T')[0],
              total: parseFloat(completedOrder.netTotal || completedOrder.total || 0),
              // What was recorded against the bill (the pay-mode split, less any change returned).
              paidAmount: parseFloat(completedOrder.paidAmount) || 0,
              status: completedOrder.docType === 'Order'
                ? (completedOrder.fulfillmentStatus || 'Order Received')
                : completedOrder.docType === 'Quotation'
                  ? 'Draft'
                  : 'Ready for Collection',
              frame: lines.frame,
              lens: lines.lens,
              itemsSummary: lines.summary,
              paymentMethod: completedOrder.paymentMode || 'Cash'
            });
            if (completedOrder.isEdit) {
              // Edited from Orders — replace that row in place (matched on the id / number it had
              // before the edit) rather than listing the bill twice. The lab-pipeline stage isn't
              // part of the New Sale form, so keep it unless the document type was changed.
              const ref = { id: completedOrder.id, invoiceNumber: completedOrder.previousInvoiceNumber };
              setOrders(prev => prev.map(o => {
                if (!rowMatches(o, ref)) return o;
                const sameType = (o.documentType || 'INVOICE') === newOrd.documentType;
                return { ...o, ...newOrd, status: sameType && o.status ? o.status : newOrd.status };
              }));
            } else {
              setOrders(prev => [newOrd, ...prev]);
            }
            // The print modal needs the FULL order (real per-item brand/tax/disc, diagnosis,
            // patient age/gender/address, payment method breakdown, ...) — newOrd above is only
            // the trimmed summary the Orders table displays, so merge rather than replace.
            setPrintableInvoice({ ...completedOrder, ...newOrd });
            setPrintModalOpen(true);
            // New Sale → "Auto-print Order / Rx after saving" (this device): print the order bill
            // at once, through a hidden frame — no pop-up to block after the save's await.
            if (completedOrder.docType === 'Order' && readAutoPrintOrder()) {
              import('../utils/printOrderRx')
                .then(({ printDocumentInFrame }) => printDocumentInFrame({ ...completedOrder, ...newOrd, documentType: 'ORDER' }, 'ORDER_BILL'))
                .then((ok) => { if (!ok) notify('Auto-print could not start — use Print in the receipt window.', 'warning'); })
                .catch(() => notify('Auto-print could not start — use Print in the receipt window.', 'warning'));
            }
          }}
        />
        </Suspense>
      )}


      {/* 3. POS BILLING */}
      {activeTab === 'pos-billing' && (
        <Suspense fallback={<TabViewFallback />}>
        <PosBillingView
          products={products}
          customers={customersWithLoyalty}
          onOpenRecordPayment={() => setRecordPaymentDialogOpen(true)}
          onCheckoutComplete={(completedOrder) => {
            // The sale just moved stock on the server — reload so the next search shows it.
            refreshProducts();
            const newOrd = normalizeSalesRow({
              id: completedOrder.id || `INV-${Math.floor(1000 + Math.random() * 9000)}`,
              invoiceNumber: completedOrder.invoiceNumber || completedOrder.id,
              documentType: 'INVOICE',
              customer: completedOrder.customer,
              phone: completedOrder.phone || '',
              date: completedOrder.date || new Date().toISOString().split('T')[0],
              total: completedOrder.total,
              paidAmount: completedOrder.paidAmount ?? completedOrder.total,
              status: 'Ready for Collection',
              frame: completedOrder.frame,
              lens: completedOrder.lens,
              paymentMethod: completedOrder.paymentMode || 'Cash'
            });
            setOrders(prev => [newOrd, ...prev]);
            try {
              const existing = JSON.parse(localStorage.getItem('optical_sales_invoices') || '[]');
              localStorage.setItem('optical_sales_invoices', JSON.stringify([newOrd, ...existing]));
            } catch(e) {}
            // Previously just navigated away with no print step at all — "Quick Pay & Print
            // Receipt" didn't actually print anything. Now opens the same print modal (with its
            // A4/A5/Thermal choice) the New Sale wizard uses, with the full item/tax/payment
            // breakdown PosBillingView now sends through.
            setPrintableInvoice({ ...completedOrder, ...newOrd });
            setPrintModalOpen(true);
          }}
        />
        </Suspense>
      )}

      {/* 4. ORDERS */}
      {activeTab === 'orders' && (
        <Suspense fallback={<TabViewFallback />}>
        <OrdersManagerView
          orders={orders}
          loading={docsLoad.loading}
          loadError={docsLoad.error}
          onNavigateToNewSale={() => { setActiveTab('new-sale'); navigate('/sales/new'); }}
          onEditInNewSale={(ord) => openSavedDocForEdit(ord)}
          onSettleOrder={(ord) => openSavedDocForEdit(ord, 'Invoice')}
          // Orders > Lenses: the supplier purchase / receiving / stock entry happen in Purchase,
          // billing back in New Sale (the Order opens as its tax invoice).
          onCreateLensPurchase={(row) => navigate('/purchase/lens-orders', { state: { lensForSalesOrder: row.id } })}
          onReceiveLensPO={(po) => navigate('/purchase/lens-orders', { state: { receiveLensPo: po.id, search: po.po_number } })}
          onStockLensPO={(po) => navigate('/purchase/entry', { state: { convertLensPo: po.id } })}
          onBillLensOrder={(row) => openSavedDocForEdit(row, 'Invoice')}
          onNavigateToEyeTest={() => navigate('/optical/eyetest')}
          // + beside Search Customer: open Register Customer; the saved customer comes back
          // through registeredCustomer and is loaded into the bill.
          onRegisterCustomer={() => openRegisterCustomer('new-sale')}
          registeredCustomer={registeredCustomer}
          onOpenRecordPayment={(ord) => {
            // Opened from a row: the receipt is recorded against that bill (raising its Total
            // Paid), pre-filled with what's still due.
            if (ord) {
              const { balance } = rowPayment(ord);
              setPayRecordInput(p => ({
                ...p,
                customerId: ord.customerId || p.customerId,
                invoiceId: ord.id,
                invoiceNumber: ord.invoiceNumber || '',
                amount: balance > 0 ? String(balance) : p.amount
              }));
            }
            setRecordPaymentDialogOpen(true);
          }}
          onPrintInvoice={(inv) => { setPrintableInvoice(inv); setPrintModalOpen(true); }}
          onFetchDocument={fetchDocumentDetail}
          onOrderStatusChanged={(inv) => {
            if (!inv?.id) return;
            setOrders(prev => prev.map(o => (o.id === inv.id
              ? { ...o, orderStatus: inv.order_status || '', orderStatusLabel: inv.order_status_label || '' } : o)));
          }}
          onUpdateDocument={applyDocumentUpdate}
          onPaymentsChanged={applyPaymentHistory}
          onBulkUpdate={bulkUpdateDocuments}
          onDocumentsDeleted={handleDocumentsDeleted}
          onConvertedToOrder={handleConvertedToOrder}
          onConvertDocument={async (order, targetType) => {
            const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(order.id);
            const nextStatus = targetType === 'ORDER'
              ? (order.status === 'Draft' || !order.status ? 'Order Received' : order.status)
              : order.status;
            const updated = orders.map(o => o.id === order.id
              ? { ...o, documentType: targetType, status: nextStatus }
              : o);
            setOrders(updated);
            try {
              localStorage.setItem('optical_sales_invoices', JSON.stringify(updated));
            } catch (e) {}
            // Resolves to the converted row's changes (false when the server refused) so the Orders
            // screen can offer "Send Invoice to WhatsApp" with the right document.
            if (isUuid) {
              try {
                const { data } = await axios.post(`/api/sales/invoices/${order.id}/convert/`, { document_type: targetType },
                  { __silentError: true });
                if (data?.id) {
                  // Converting moves the order's lifecycle too (Order Confirmed / Completed).
                  setOrders(prev => prev.map(o => (o.id === data.id
                    ? { ...o, orderStatus: data.order_status || '', orderStatusLabel: data.order_status_label || '' } : o)));
                }
                return { documentType: targetType, status: nextStatus, ...(data?.invoice_number ? { invoiceNumber: data.invoice_number } : {}) };
              } catch (err) {
                // The server kept the old type: put the list back the way it really is.
                setOrders(orders);
                try { localStorage.setItem('optical_sales_invoices', JSON.stringify(orders)); } catch (e) {}
                notify(`Could not convert ${order.invoiceNumber || order.invoice_number || 'the document'}: ${describeApiError(err)}`, 'error');
                return false;
              }
            }
            return { documentType: targetType, status: nextStatus };
          }}
          onUpdateOrderStatus={async (orderId, newStatus) => {
            const updated = orders.map(o => o.id === orderId ? { ...o, status: newStatus } : o);
            setOrders(updated);
            try {
              localStorage.setItem('optical_sales_invoices', JSON.stringify(updated));
            } catch(e) {}
            // fulfillment_status (not `status`, which is choice-restricted to payment states on
            // the backend) tracks this lab-workflow stage; only real backend Invoices can be
            // PATCHed — orders still on a locally-generated id (e.g. backend write failed at
            // checkout) just keep the local-only update above.
            if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)) {
              try {
                await axios.patch(`/api/sales/invoices/${orderId}/`, { fulfillment_status: newStatus },
                  { __silentError: true });
              } catch (err) {
                setOrders(orders);
                try { localStorage.setItem('optical_sales_invoices', JSON.stringify(orders)); } catch (e) {}
                notify(`Order status was not changed: ${describeApiError(err)}`, 'error');
              }
            }
          }}
        />
        </Suspense>
      )}

      {/* 5. CUSTOMERS */}
      {activeTab === 'customers' && (() => {
        // customersWithLoyalty already carries live tier/points derived from real invoices.
        const enrichedCustomers = customersWithLoyalty;

        const filteredCustomers = enrichedCustomers.filter(cust => {
          const searchLower = customerSearchQuery.toLowerCase();
          const matchesSearch = (cust.name && cust.name.toLowerCase().includes(searchLower)) ||
                                (cust.phone && cust.phone.toLowerCase().includes(searchLower)) ||
                                (cust.email && cust.email.toLowerCase().includes(searchLower)) ||
                                (cust.patient_code && cust.patient_code.toLowerCase().includes(searchLower)) ||
                                (cust.id && String(cust.id).toLowerCase().includes(searchLower));
          const matchesTier = customerTierFilter === 'All' || cust.tier === customerTierFilter;
          return matchesSearch && matchesTier;
        });

        const totalVipCount = enrichedCustomers.filter(c => c.tier === 'Gold' || c.tier === 'Platinum').length;
        const totalSpecBookedCount = enrichedCustomers.filter(c => c.hasSpecBooking).length;
        const totalRewardPoints = enrichedCustomers.reduce((sum, c) => sum + (c.points || 0), 0);

        return (
          <Stack spacing={3}>
            {/* Customers Header & Action Bar */}
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 2 }}>
              <Box>
                <Typography variant="h5" fontWeight={800}>Patient Directory & Customer CRM</Typography>
                <Typography variant="body2" color="text.secondary">Manage registered patient profiles, visual acuity histories, and loyalty rewards</Typography>
              </Box>
              <Stack direction="row" spacing={1.5}>
                <Button 
                  variant="contained" 
                  startIcon={<AddIcon />} 
                  onClick={() => openRegisterCustomer('customers')}
                  sx={{ backgroundColor: '#2563EB' }}
                >
                  + Register Customer
                </Button>
                <Button 
                  variant="outlined" 
                  startIcon={<AddIcon />} 
                  onClick={() => navigate('/optical/eyetest', { state: { newTest: true, fromSales: true } })}
                >
                  Book / Enter Eye Test
                </Button>
              </Stack>
            </Box>

            {/* KPI Summary Cards */}
            <Grid container spacing={2}>
              <Grid item xs={12} sm={6} md={3}>
                <Paper variant="outlined" sx={{ p: 2, borderRadius: 3, borderLeft: '4px solid #2563eb', bgcolor: '#ffffff' }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>REGISTERED PATIENTS</Typography>
                  <Typography variant="h4" fontWeight={850} color="primary">{customersLoading ? '…' : customers.length}</Typography>
                  <Typography variant="caption" color="text.secondary">Database profiles</Typography>
                </Paper>
              </Grid>
              <Grid item xs={12} sm={6} md={3}>
                <Paper variant="outlined" sx={{ p: 2, borderRadius: 3, borderLeft: '4px solid #8b5cf6', bgcolor: '#ffffff' }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>VIP & GOLD MEMBERS</Typography>
                  <Typography variant="h4" fontWeight={850} sx={{ color: '#7c3aed' }}>{totalVipCount}</Typography>
                  <Typography variant="caption" color="text.secondary">Gold & Platinum tier</Typography>
                </Paper>
              </Grid>
              <Grid item xs={12} sm={6} md={3}>
                <Paper variant="outlined" sx={{ p: 2, borderRadius: 3, borderLeft: '4px solid #10b981', bgcolor: '#ffffff' }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>SPEC BOOKINGS</Typography>
                  <Typography variant="h4" fontWeight={850} color="success.main">{totalSpecBookedCount}</Typography>
                  <Typography variant="caption" color="text.secondary">Optical exams linked</Typography>
                </Paper>
              </Grid>
              <Grid item xs={12} sm={6} md={3}>
                <Paper variant="outlined" sx={{ p: 2, borderRadius: 3, borderLeft: '4px solid #f59e0b', bgcolor: '#ffffff' }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>REWARD POINTS ISSUED</Typography>
                  <Typography variant="h4" fontWeight={850} sx={{ color: '#d97706' }}>{totalRewardPoints} Pts</Typography>
                  <Typography variant="caption" color="text.secondary">Accumulated loyalty points</Typography>
                </Paper>
              </Grid>
            </Grid>

            {/* Filter & Search Toolbar */}
            <Card variant="outlined" sx={{ p: 2, borderRadius: 3 }}>
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} alignItems="center">
                <TextField 
                  fullWidth 
                  size="small" 
                  placeholder="Search Patient Name, Phone Number, Email, or Patient ID..."
                  value={customerSearchQuery}
                  onChange={(e) => setCustomerSearchQuery(e.target.value)}
                  InputProps={{
                    startAdornment: <ScannerIcon color="action" sx={{ mr: 1, fontSize: 20 }} />
                  }}
                />
                <TextField 
                  select 
                  size="small" 
                  label="Filter Tier" 
                  value={customerTierFilter} 
                  onChange={(e) => setCustomerTierFilter(e.target.value)}
                  sx={{ minWidth: 160 }}
                >
                  <MenuItem value="All">All Tiers</MenuItem>
                  <MenuItem value="Silver">Silver Tier</MenuItem>
                  <MenuItem value="Gold">Gold Tier</MenuItem>
                  <MenuItem value="Platinum">Platinum Tier</MenuItem>
                </TextField>
                {(customerSearchQuery || customerTierFilter !== 'All') && (
                  <Button variant="text" size="small" onClick={() => { setCustomerSearchQuery(''); setCustomerTierFilter('All'); }}>
                    Reset
                  </Button>
                )}
              </Stack>
            </Card>

            {/* Main Patients Table */}
            <Card sx={{ borderRadius: 4, border: '1px solid', borderColor: 'divider' }}>
              <TableContainer>
                <Table>
                  <TableHead sx={{ backgroundColor: 'action.hover' }}>
                    <TableRow>
                      <TableCell sx={{ fontWeight: 700 }}>Patient ID</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Patient Name</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Contact Phone</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Tier Status</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Rewards Balance</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Optical Spec Booking</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 700 }}>Quick Actions</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {filteredCustomers.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={7} align="center" sx={{ py: 6 }}>
                          <Typography variant="body2" color="text.secondary" fontWeight={500}>
                            {customersLoading ? 'Loading patients from the database…'
                              : customerSearchQuery ? "No matching registered patients found." : "No registered customer profiles found in the database."}
                          </Typography>
                          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
                            {customerSearchQuery ? "Try refining your search keyword or clearing filters." : "Click '+ Register Customer', or 'Book / Enter Eye Test' if the customer needs an eye examination."}
                          </Typography>
                          {!customerSearchQuery && (
                            <Stack direction="row" spacing={2} justifyContent="center" sx={{ mt: 2 }}>
                              <Button 
                                size="small" 
                                variant="contained" 
                                startIcon={<AddIcon />} 
                                onClick={() => openRegisterCustomer('customers')} 
                                sx={{ backgroundColor: '#2563EB' }}
                              >
                                + Register Customer
                              </Button>
                              <Button 
                                size="small" 
                                variant="outlined" 
                                onClick={() => navigate('/optical/eyetest', { state: { newTest: true, fromSales: true } })}
                              >
                                Book / Enter Eye Test
                              </Button>
                            </Stack>
                          )}
                        </TableCell>
                      </TableRow>
                    ) : (
                      filteredCustomers.map((cust) => (
                        <TableRow key={cust.id} hover>
                          <TableCell sx={{ fontWeight: 700, color: 'primary.main' }}>
                            {cust.patient_code || `#${String(cust.id).slice(0, 8)}`}
                          </TableCell>
                          <TableCell sx={{ fontWeight: 600 }}>
                            {cust.name}
                            {cust.email && (
                              <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                                {cust.email}
                              </Typography>
                            )}
                          </TableCell>
                          <TableCell>{cust.phone}</TableCell>
                          <TableCell>
                            <Chip 
                              label={cust.tier || 'Silver'} 
                              color={cust.tier === 'Platinum' ? 'secondary' : cust.tier === 'Gold' ? 'primary' : 'default'} 
                              size="small" 
                              sx={{ fontWeight: 700 }}
                            />
                          </TableCell>
                          <TableCell sx={{ fontWeight: 700 }}>
                            {cust.points} Pts
                            <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                              {cust.orderCount} invoice{cust.orderCount === 1 ? '' : 's'}
                            </Typography>
                          </TableCell>
                          <TableCell>
                            {cust.hasSpecBooking ? (
                              <Chip label="Booked for Specs" color="success" variant="outlined" size="small" sx={{ fontWeight: 700 }} />
                            ) : (
                              <Typography variant="caption" color="text.secondary">No spec booking</Typography>
                            )}
                          </TableCell>
                          <TableCell align="right">
                            <Stack direction="row" spacing={1} justifyContent="flex-end">
                              <Button 
                                size="small" 
                                variant="outlined" 
                                onClick={() => { setSelectedCustomer(cust); setCustomerDetailTab(0); }}
                              >
                                View Profile / Rx
                              </Button>
                              <Button 
                                size="small" 
                                variant="contained" 
                                sx={{ backgroundColor: '#2563EB' }} 
                                onClick={() => { handleCustomerSelect(cust.id); navigate('/sales/new'); }}
                              >
                                New Sale
                              </Button>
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
        );
      })()}

      {/* 6. PAYMENTS */}
      {activeTab === 'payments' && (
        <Suspense fallback={<TabViewFallback />}>
        <PaymentsManagerView
          payments={payments}
          loading={docsLoad.loading || customersLoading}
          customers={customersWithLoyalty}
          orders={orders}
          onRecordPaymentSubmit={async (newPayment, custId, payAmt) => {
            setPayments(prev => [newPayment, ...prev]);
            if (custId) {
              setCustomers(customers.map(c => c.id === custId ? { ...c, balance: Math.max(0, (c.balance || 0) - payAmt) } : c));
            }
            const isBackendId = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
            try {
              const res = await axios.post('/api/sales/payments/', {
                customer: isBackendId(custId) ? custId : null,
                customer_name: newPayment.customerName,
                amount: payAmt,
                method: newPayment.method,
                payment_date: newPayment.date || new Date().toISOString().split('T')[0],
                status: 'Completed',
                notes: newPayment.notes
              }, { __silentError: true });
              // Swap the optimistic local-id row for the real backend one so it keys correctly
              // on the next fetchOpticalDbData dedup pass.
              setPayments(prev => prev.map(p => p.id === newPayment.id ? { ...p, id: res.data.id, receiptNo: res.data.receipt_no } : p));
            } catch (err) {
              // Not recorded: take the optimistic receipt and balance change back off the screen.
              setPayments(prev => prev.filter(p => p.id !== newPayment.id));
              if (custId) {
                setCustomers(customers);  // the list as it was before the optimistic change
              }
              notify(`Payment of ${payAmt} was NOT recorded: ${describeApiError(err)}`, 'error');
            }
          }}
        />
        </Suspense>
      )}

      {/* SALES RETURN — customer returns: stock back in, refund / credit note posted (components/returns) */}
      {activeTab === 'returns' && (
        <Suspense fallback={<TabViewFallback />}>
          <ReturnEntryView kind="sales" />
        </Suspense>
      )}

      {/* 7. REPORTS */}
      {activeTab === 'reports' && (() => {
        // Live figures for the remaining in-page reports (workflow, services, payments, optometrist).
        const getWorkflowReportData = () => {
          if (orders.length === 0) return [];
          const stages = ['Pending Lab', 'In Fitting', 'Ready', 'Delivered'];
          const totalCount = orders.length || 1;
          return stages.map(stage => {
            const matchOrders = orders.filter(o => o.status === stage || (stage === 'Ready' && o.status === 'Ready for Delivery'));
            const val = matchOrders.reduce((sum, o) => sum + (parseFloat(o.total) || 0), 0);
            return {
              stage: stage === 'Ready' ? 'Ready for Delivery' : stage,
              count: matchOrders.length,
              share: Math.round((matchOrders.length / totalCount) * 100),
              value: val
            };
          });
        };

        const getPaymentMethodReportData = () => {
          if (payments.length === 0) return [];
          const methods = ['Cash', 'Card', 'UPI'];
          const totalAmt = payments.reduce((sum, p) => sum + (parseFloat(p.amount) || 0), 0) || 1;
          return methods.map(method => {
            const matchPays = payments.filter(p => (p.method || '').toLowerCase().includes(method.toLowerCase()));
            const amt = matchPays.reduce((sum, p) => sum + (parseFloat(p.amount) || 0), 0);
            return {
              method: method === 'UPI' ? 'UPI (GPay / PhonePe / Paytm)' : method === 'Card' ? 'Card / POS Terminal' : 'Cash Collection',
              count: matchPays.length,
              amount: amt,
              share: Math.round((amt / totalAmt) * 100)
            };
          });
        };

        const getOptometristReportData = () => {
          if (customers.length === 0) return [];
          const doctorMap = {};
          customers.forEach(c => {
            const doc = c.doctor || 'Attending Optometrist';
            if (!doctorMap[doc]) {
              doctorMap[doc] = { doc: doc, exams: 0, specBookings: 0 };
            }
            doctorMap[doc].exams += 1;
            if (c.hasSpecBooking) doctorMap[doc].specBookings += 1;
          });
          return Object.values(doctorMap).map(item => ({
            ...item,
            rate: item.exams > 0 ? ((item.specBookings / item.exams) * 100).toFixed(1) : 0
          }));
        };

        // Services report — group the flat SERVICE line items by service name so the report
        // shows each service type once with its volume, revenue and tax totals.
        const getServiceReportData = () => {
          const map = {};
          serviceLines.forEach(l => {
            const key = l.serviceName || 'Service';
            if (!map[key]) {
              map[key] = { name: key, jobs: 0, qty: 0, revenue: 0, tax: 0, pending: 0 };
            }
            map[key].jobs += 1;
            map[key].qty += l.qty;
            map[key].revenue += l.gross;
            map[key].tax += l.tax;
            const st = String(l.status || '').toLowerCase();
            if (st && !['completed', 'delivered', 'done', 'ready'].includes(st)) {
              map[key].pending += 1;
            }
          });
          return Object.values(map).sort((a, b) => b.revenue - a.revenue);
        };

        const workflowData = getWorkflowReportData();
        const paymentMethodData = getPaymentMethodReportData();
        const optometristData = getOptometristReportData();
        const serviceData = getServiceReportData();
        const serviceTotals = serviceData.reduce((t, r) => ({
          jobs: t.jobs + r.jobs,
          qty: t.qty + r.qty,
          revenue: t.revenue + r.revenue,
          tax: t.tax + r.tax,
        }), { jobs: 0, qty: 0, revenue: 0, tax: 0 });

        // Turn a header row + array of arrays into a downloaded .csv file.
        const downloadCsv = (filename, headers, rows) => {
          const esc = (v) => {
            const s = String(v ?? '');
            return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
          };
          const csv = [headers, ...rows].map(r => r.map(esc).join(',')).join('\n');
          const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
          const a = document.createElement('a');
          a.href = url;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
        };

        const exportReportCsv = () => {
          if (reportCategory === 'services') {
            if (serviceLines.length === 0) { alert('No services billed yet to export.'); return; }
            downloadCsv(
              `services-report-${new Date().toISOString().split('T')[0]}.csv`,
              ['Date', 'Invoice', 'Doc Type', 'Customer', 'Service', 'Qty', 'Unit Price', 'Gross', 'Tax', 'Total', 'Status', 'Technician', 'Customer Item', 'Problem'],
              serviceLines.map(l => [
                l.date, l.invoiceNumber, l.documentType, l.customer, l.serviceName, l.qty,
                l.unitPrice.toFixed(2), l.gross.toFixed(2), l.tax.toFixed(2), l.total.toFixed(2),
                l.status, l.technician, l.customerItem, l.problem,
              ]),
            );
            return;
          }
          alert(`[${reportCategory.toUpperCase()}] Sales Report exported successfully as CSV!`);
        };

        const LiveReport = LIVE_SALES_REPORTS[reportCategory];
        return (
          <Card sx={{ borderRadius: 4, border: '1px solid', borderColor: 'divider', p: 3 }}>
            <Box sx={{ mb: 3 }}>
              <Typography variant="h5" fontWeight={800} sx={{ mb: 0.5 }}>Generate Enterprise Sales & Optical Reports</Typography>
              <Typography variant="body2" color="text.secondary">Live analytics connected directly to your sales, order, payment, and patient database</Typography>
            </Box>

            <Grid container spacing={2} alignItems="center" sx={{ mb: 3 }}>
              <Grid item xs={12} md={5}>
                <TextField 
                  select 
                  label="Report Category" 
                  fullWidth 
                  size="small" 
                  value={reportCategory}
                  onChange={(e) => setReportCategory(e.target.value)}
                >
                  <MenuItem value="daily">Daily Sales Summary</MenuItem>
                  <MenuItem value="monthly">Monthly Sales Summary</MenuItem>
                  <MenuItem value="customer">Customer Sales Ledger & Balances</MenuItem>
                  <MenuItem value="pending">Sales Pending (Balance to Collect)</MenuItem>
                  <MenuItem value="items-profit">Sale Items Profit</MenuItem>
                  <MenuItem value="product">Product Category Revenue (Frames / Lenses / Eye Tests)</MenuItem>
                  <MenuItem value="workflow">Spectacle Orders Workflow Status</MenuItem>
                  <MenuItem value="services">Services Rendered (Repair / Fitting / Cleaning)</MenuItem>
                  <MenuItem value="payments">Payment Collections Ledger (Cash/UPI/Card)</MenuItem>
                  <MenuItem value="optometrist">Optometrist & Clinical Performance</MenuItem>
                </TextField>
              </Grid>

              {!LiveReport && (
              <Grid item xs={12} md={7}>
                <Stack direction="row" spacing={1.5} justifyContent={{ xs: 'flex-start', md: 'flex-end' }}>
                  <Button 
                    variant="contained" 
                    startIcon={<PrintIcon />} 
                    onClick={() => alert(`[${reportCategory.toUpperCase()}] Sales Report exported successfully as PDF!`)}
                    sx={{ backgroundColor: '#2563EB', fontWeight: 700 }}
                  >
                    Export PDF
                  </Button>
                  <Button 
                    variant="outlined" 
                    onClick={() => alert(`[${reportCategory.toUpperCase()}] Sales Report exported successfully as Excel (.xlsx)!`)}
                    sx={{ fontWeight: 700 }}
                  >
                    Export Excel
                  </Button>
                  <Button 
                    variant="outlined" 
                    onClick={exportReportCsv}
                    sx={{ fontWeight: 700 }}
                  >
                    Export CSV
                  </Button>
                </Stack>
              </Grid>
              )}
            </Grid>

            {LiveReport && (
              <Suspense fallback={<TabViewFallback />}>
                <LiveReport title="" />
              </Suspense>
            )}
            {!LiveReport && (
            <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 3 }}>
              {reportCategory === 'workflow' && (
                <Table size="small">
                  <TableHead sx={{ bgcolor: 'action.hover' }}>
                    <TableRow>
                      <TableCell sx={{ fontWeight: 700 }}>Workflow Stage</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Total Orders</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Percentage Share (%)</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Total Order Value</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {orders.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={4} align="center" sx={{ py: 6 }}>
                          <Typography variant="body2" color="text.secondary" fontWeight={500}>
                            No spectacle sales orders in database to display workflow report.
                          </Typography>
                        </TableCell>
                      </TableRow>
                    ) : (
                      workflowData.map(row => (
                        <TableRow key={row.stage}>
                          <TableCell sx={{ fontWeight: 700 }}>{row.stage}</TableCell>
                          <TableCell>{row.count} Orders</TableCell>
                          <TableCell sx={{ fontWeight: 700 }}>{row.share}%</TableCell>
                          <TableCell sx={{ fontWeight: 700 }}>{formatCurrency(row.value)}</TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              )}

              {reportCategory === 'services' && (
                <Table size="small">
                  <TableHead sx={{ bgcolor: 'action.hover' }}>
                    <TableRow>
                      <TableCell sx={{ fontWeight: 700 }}>Service</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Jobs Done</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Total Qty</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Open / Pending</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Service Revenue</TableCell>
                      {serviceTotals.tax > 0 && <TableCell sx={{ fontWeight: 700 }}>Collected Tax ({getTaxLabel()})</TableCell>}
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {serviceData.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={serviceTotals.tax > 0 ? 6 : 5} align="center" sx={{ py: 6 }}>
                          <Typography variant="body2" color="text.secondary" fontWeight={500}>
                            No services billed yet in database.
                          </Typography>
                          <Typography variant="caption" color="text.secondary">
                            Add a Repair / Fitting / Cleaning line via New Sale → Services to populate this report.
                          </Typography>
                        </TableCell>
                      </TableRow>
                    ) : (
                      <>
                        {serviceData.map(row => (
                          <TableRow key={row.name}>
                            <TableCell sx={{ fontWeight: 700 }}>{row.name}</TableCell>
                            <TableCell>{row.jobs} Job(s)</TableCell>
                            <TableCell>{row.qty}</TableCell>
                            <TableCell sx={{ color: row.pending > 0 ? 'warning.main' : 'text.secondary', fontWeight: 700 }}>
                              {row.pending}
                            </TableCell>
                            <TableCell sx={{ fontWeight: 700, color: 'primary.main' }}>{formatCurrency(row.revenue)}</TableCell>
                            {serviceTotals.tax > 0 && <TableCell>{formatCurrency(row.tax)}</TableCell>}
                          </TableRow>
                        ))}
                        <TableRow sx={{ bgcolor: 'action.hover' }}>
                          <TableCell sx={{ fontWeight: 800 }}>Total</TableCell>
                          <TableCell sx={{ fontWeight: 800 }}>{serviceTotals.jobs} Job(s)</TableCell>
                          <TableCell sx={{ fontWeight: 800 }}>{serviceTotals.qty}</TableCell>
                          <TableCell />
                          <TableCell sx={{ fontWeight: 800, color: 'primary.main' }}>{formatCurrency(serviceTotals.revenue)}</TableCell>
                          {serviceTotals.tax > 0 && <TableCell sx={{ fontWeight: 800 }}>{formatCurrency(serviceTotals.tax)}</TableCell>}
                        </TableRow>
                      </>
                    )}
                  </TableBody>
                </Table>
              )}

              {reportCategory === 'payments' && (
                <Table size="small">
                  <TableHead sx={{ bgcolor: 'action.hover' }}>
                    <TableRow>
                      <TableCell sx={{ fontWeight: 700 }}>Payment Method</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Receipt Transactions</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Amount Collected</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Collection Share (%)</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {payments.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={4} align="center" sx={{ py: 6 }}>
                          <Typography variant="body2" color="text.secondary" fontWeight={500}>
                            No payment receipts recorded in database to display payment ledger.
                          </Typography>
                        </TableCell>
                      </TableRow>
                    ) : (
                      paymentMethodData.map(row => (
                        <TableRow key={row.method}>
                          <TableCell sx={{ fontWeight: 700 }}>{row.method}</TableCell>
                          <TableCell>{row.count} Receipts</TableCell>
                          <TableCell sx={{ fontWeight: 700, color: 'success.main' }}>{formatCurrency(row.amount)}</TableCell>
                          <TableCell sx={{ fontWeight: 700 }}>{row.share}%</TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              )}

              {reportCategory === 'optometrist' && (
                <Table size="small">
                  <TableHead sx={{ bgcolor: 'action.hover' }}>
                    <TableRow>
                      <TableCell sx={{ fontWeight: 700 }}>Optometrist / Doctor</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Eye Exams Conducted</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Spec Bookings Converted</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Conversion Rate (%)</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {optometristData.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={4} align="center" sx={{ py: 6 }}>
                          <Typography variant="body2" color="text.secondary" fontWeight={500}>
                            No optometrist examination records found in database.
                          </Typography>
                        </TableCell>
                      </TableRow>
                    ) : (
                      optometristData.map(row => (
                        <TableRow key={row.doc}>
                          <TableCell sx={{ fontWeight: 700 }}>{row.doc}</TableCell>
                          <TableCell>{row.exams} Exams</TableCell>
                          <TableCell>{row.specBookings} Bookings</TableCell>
                          <TableCell sx={{ fontWeight: 700, color: 'success.main' }}>{row.rate}%</TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              )}
            </TableContainer>
            )}
          </Card>
        );
      })()}
      {/* Sales Returns (all dates) at the bottom of Sales → Reports; Reports → Sales Report has the dated view. */}
      {activeTab === 'reports' && (
        <Suspense fallback={<TabViewFallback />}>
          <ReturnsReportSection kind="sales" />
        </Suspense>
      )}

      {/* --- ORDER DETAILS DIALOG MODAL (WITH TABS FOR EXTENSIONS) --- */}
      <Dialog open={Boolean(selectedOrder)} onClose={() => setSelectedOrder(null)} maxWidth="sm" fullWidth>
        <DialogTitle sx={{ fontWeight: 700 }}>Order Details: {selectedOrder?.id}</DialogTitle>
        <DialogContent dividers sx={{ p: 0 }}>
          <Tabs value={orderDetailTab} onChange={(e, val) => setOrderDetailTab(val)} variant="scrollable" scrollButtons="auto">
            <Tab label="Details" />
            <Tab label="Prescription" />
            <Tab label="Products" />
            <Tab label="Payments" />
            <Tab label="Delivery" />
            <Tab label="Returns" />
            <Tab label="Warranty" />
          </Tabs>

          <Box sx={{ p: 3 }}>
            {orderDetailTab === 0 && (
              <Stack spacing={2}>
                <Typography variant="body2"><strong>Customer Name:</strong> {selectedOrder?.customer}</Typography>
                <Typography variant="body2"><strong>Order Date:</strong> {selectedOrder?.date}</Typography>
                <Typography variant="body2"><strong>Workflow Status:</strong> <Chip label={selectedOrder?.status} size="small" color="primary" /></Typography>
                <Typography variant="body2"><strong>Total Amount:</strong> {currencyPrefix()}{selectedOrder?.total}</Typography>
              </Stack>
            )}
            {orderDetailTab === 1 && (
              <Stack spacing={1}>
                <Typography variant="subtitle2" fontWeight={700}>Prescription (Rx) Details</Typography>
                <Typography variant="body2">Right Eye (OD): SPH -1.25 | CYL -0.50 | AXIS 90</Typography>
                <Typography variant="body2">Left Eye (OS): SPH -1.00 | CYL -0.75 | AXIS 180</Typography>
              </Stack>
            )}
            {orderDetailTab === 2 && (
              <Stack spacing={1}>
                <Typography variant="body2"><strong>Frame Selected:</strong> {selectedOrder?.frame}</Typography>
                <Typography variant="body2"><strong>Lens Selected:</strong> {selectedOrder?.lens}</Typography>
              </Stack>
            )}
            {orderDetailTab === 3 && (
              <Stack spacing={1}>
                <Typography variant="body2"><strong>Payment Status:</strong> {selectedOrder?.payment}</Typography>
                <Typography variant="body2"><strong>Amount Paid:</strong> {currencyPrefix()}{selectedOrder?.total}</Typography>
              </Stack>
            )}
            {orderDetailTab === 4 && (
              <Stack spacing={1}>
                <Typography variant="body2"><strong>Delivery:</strong> {selectedOrder?.deliveredAt ? `Delivered on ${selectedOrder.deliveredAt}` : 'We will notify the customer when the order arrives'}</Typography>
                <Typography variant="body2"><strong>Courier Partner:</strong> Delhivery Express</Typography>
                <Typography variant="body2"><strong>Tracking Code:</strong> EXP-9922883</Typography>
              </Stack>
            )}
            {orderDetailTab === 5 && (
              <Stack spacing={2}>
                <Typography variant="body2" color="text.secondary">No returns initiated for this order.</Typography>
                <Button variant="outlined" color="error" size="small" onClick={() => alert('Return process initiated!')}>Initiate Exchange/Return</Button>
              </Stack>
            )}
            {orderDetailTab === 6 && (
              <Stack spacing={1}>
                <Typography variant="body2"><strong>Warranty Status:</strong> 1 Year Manufacturer Warranty Active</Typography>
                <Typography variant="body2"><strong>Expires:</strong> 2027-07-20</Typography>
              </Stack>
            )}
          </Box>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setSelectedOrder(null)}>Close</Button>
        </DialogActions>
      </Dialog>

      {/* --- CUSTOMER PROFILE DIALOG MODAL (WITH NESTED HISTORY TABS) --- */}
      <Dialog open={Boolean(selectedCustomer)} onClose={() => setSelectedCustomer(null)} maxWidth={customerDetailTab === 1 ? 'lg' : 'sm'} fullWidth>
        <DialogTitle sx={{ fontWeight: 700 }}>Patient Profile: {selectedCustomer?.name}</DialogTitle>
        <DialogContent dividers sx={{ p: 0 }}>
          <Tabs value={customerDetailTab} onChange={(e, val) => setCustomerDetailTab(val)} variant="scrollable">
            <Tab label="Profile" />
            <Tab label="Prescription History" />
            <Tab label="Purchase History" />
          </Tabs>

          <Box sx={{ p: 3 }}>
            {customerDetailTab === 0 && (
              <Stack spacing={2}>
                <Typography variant="body2"><strong>Patient ID:</strong> {selectedCustomer?.patient_code || `#${String(selectedCustomer?.id || '').slice(0, 8)}`}</Typography>
                <Typography variant="body2"><strong>Contact Phone:</strong> {selectedCustomer?.phone}</Typography>
                <Typography variant="body2"><strong>Loyalty Membership Tier:</strong> {selectedCustomer?.tier} <Typography component="span" variant="caption" color="text.secondary">(from {formatCurrency(Number(selectedCustomer?.lifetimeSpend || 0))} lifetime spend)</Typography></Typography>
                <Typography variant="body2"><strong>Outstanding Due Balance:</strong> {currencyPrefix()}{selectedCustomer?.balance}</Typography>
                <Typography variant="body2"><strong>Loyalty Points Balance:</strong> {selectedCustomer?.points || 0} Pts</Typography>
              </Stack>
            )}
            {customerDetailTab === 1 && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(selectedCustomer?.id || '')) && (
              // Every prescription on record (orders / bills, manual, eye tests), latest flagged;
              // view, print again, or add a new one.
              <Suspense fallback={<Typography variant="body2">Loading…</Typography>}>
                <PrescriptionHistoryPanel customerId={selectedCustomer.id} mode="profile" />
              </Suspense>
            )}
            {customerDetailTab === 1 && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(selectedCustomer?.id || '')) && (
              <Stack spacing={1}>
                <Typography variant="subtitle2" fontWeight={700}>Visual Testing Logs</Typography>
                <Typography variant="body2">Test Date: {selectedCustomer?.date}</Typography>
                <Typography variant="body2">Doctor: {selectedCustomer?.doctor}</Typography>
                <Typography variant="body2">Right (OD): SPH {selectedCustomer?.sphRight} | CYL {selectedCustomer?.cylRight} | AXIS {selectedCustomer?.axisRight}</Typography>
                <Typography variant="body2">Left (OS): SPH {selectedCustomer?.sphLeft} | CYL {selectedCustomer?.cylLeft} | AXIS {selectedCustomer?.axisLeft}</Typography>
              </Stack>
            )}
            {customerDetailTab === 2 && (() => {
              const custInvoices = getCustomerInvoices(selectedCustomer)
                .slice()
                .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
              if (custInvoices.length === 0) {
                return (
                  <Typography variant="body2" color="text.secondary">
                    No invoices recorded for this patient yet.
                  </Typography>
                );
              }
              return (
                <Stack spacing={1}>
                  {custInvoices.map(inv => (
                    <Box key={inv.id} sx={{ display: 'flex', justifyContent: 'space-between', gap: 2 }}>
                      <Typography variant="body2">
                        {inv.invoiceNumber || inv.id}
                        <Typography component="span" variant="caption" color="text.secondary" sx={{ ml: 1 }}>
                          {inv.date} · {inv.payment || ''}
                        </Typography>
                      </Typography>
                      <Typography variant="body2" fontWeight={700}>
                        {formatCurrency(Number(inv.netTotal ?? inv.total ?? 0))}
                      </Typography>
                    </Box>
                  ))}
                  <Box sx={{ display: 'flex', justifyContent: 'space-between', pt: 1, borderTop: '1px solid', borderColor: 'divider' }}>
                    <Typography variant="body2" fontWeight={700}>Lifetime Spend</Typography>
                    <Typography variant="body2" fontWeight={700}>
                      {formatCurrency(custInvoices.reduce((s, o) => s + (Number(o.netTotal ?? o.total) || 0), 0))}
                    </Typography>
                  </Box>
                </Stack>
              );
            })()}
          </Box>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setSelectedCustomer(null)}>Close</Button>
        </DialogActions>
      </Dialog>

      {/* --- QR MOCK DIALOG --- */}
      <Dialog open={qrOpen} onClose={() => setQrOpen(false)} maxWidth="xs">
        <DialogTitle sx={{ fontWeight: 700 }}>Simulate POS QR Scanner</DialogTitle>
        <DialogContent dividers sx={{ textAlign: 'center' }}>
          <Typography variant="h2" sx={{ my: 4 }}>📱</Typography>
          <Typography variant="body2" color="text.secondary">Use smartphone camera to scan customer prescription barcode</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setQrOpen(false)}>Cancel Scan</Button>
          <Button variant="contained" onClick={() => { setQrOpen(false); handleCustomerSelect('c2'); alert('Customer Prescription loaded via QR code!'); }} sx={{ backgroundColor: '#2563EB' }}>Simulate Success Scan</Button>
        </DialogActions>
      </Dialog>

      {/* --- INVOICE PRINT DIALOG MODAL --- */}
      <Dialog open={printOpen} onClose={() => setPrintOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ fontWeight: 700, display: 'flex', gap: 1, alignItems: 'center' }}>
          <PrintIcon /> Print Optical Invoice Receipt
        </DialogTitle>
        <DialogContent dividers>
          <Box sx={{ p: 2, color: 'black', backgroundColor: 'white', borderRadius: 2, fontFamily: 'monospace' }}>
            <Box sx={{ textAlign: 'center', mb: 2 }}>
              <Typography variant="h6" sx={{ fontWeight: 900, color: 'black' }}>G OPTICALS LTD</Typography>
              <Typography variant="caption" sx={{ color: 'gray' }}>Corporate Optical Suite, New Delhi, IN</Typography>
            </Box>
            <Divider sx={{ borderColor: 'black', my: 1 }} />
            <Box sx={{ display: 'flex', justifyContent: 'space-between', mb: 1, fontSize: '0.8rem' }}>
              <span>Invoice: {invoiceNumber}</span>
              <span>Date: {new Date().toLocaleDateString()}</span>
            </Box>
            <Box sx={{ fontSize: '0.8rem', mb: 1 }}>
              <span>Patient: {getCustomerName()}</span>
            </Box>
            
            <Divider sx={{ borderColor: 'black', my: 1 }} />
            <Box sx={{ fontSize: '0.75rem', mb: 1 }}>
              <strong>Rx Details:</strong><br />
              OD: SPH {rxSphOD || '0.00'} | CYL {rxCylOD || '0.00'} | AXIS {rxAxisOD || '0'}<br />
              OS: SPH {rxSphOS || '0.00'} | CYL {rxCylOS || '0.00'} | AXIS {rxAxisOS || '0'}
            </Box>
            
            <Divider sx={{ borderColor: 'black', my: 1 }} />
            <table style={{ width: '100%', fontSize: '0.8rem', textAlign: 'left', borderCollapse: 'collapse' }}>
              <thead>
                <tr>
                  <th>Item</th>
                  <th style={{ textAlign: 'right' }}>Qty</th>
                  <th style={{ textAlign: 'right' }}>Price</th>
                </tr>
              </thead>
              <tbody>
                {cart.map((item) => (
                  <tr key={item.product.id}>
                    <td>{item.product.name}</td>
                    <td style={{ textAlign: 'right' }}>{item.qty}</td>
                    <td style={{ textAlign: 'right' }}>{formatCurrency(item.product.price * item.qty)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Divider sx={{ borderColor: 'black', my: 1 }} />
            <Box sx={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem' }}>
              <span>Subtotal:</span>
              <span>{formatCurrency(subtotal)}</span>
            </Box>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem' }}>
              <span>Taxes:</span>
              <span>{formatCurrency(tax)}</span>
            </Box>
            {discount > 0 && (
              <Box sx={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem' }}>
                <span>Discount:</span>
                <span>-{currencyPrefix()}{discount}</span>
              </Box>
            )}
            <Box sx={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', fontWeight: 'bold', mt: 1 }}>
              <span>Grand Total:</span>
              <span>{formatCurrency(total)}</span>
            </Box>
            <Box sx={{ mt: 3, textAlign: 'center', fontSize: '0.75rem' }}>
              <span>Thank you for choosing G OPTICALS for your vision needs!</span>
            </Box>
          </Box>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setPrintOpen(false)}>Cancel</Button>
          <Button variant="contained" onClick={handleCheckoutSubmit} sx={{ backgroundColor: '#2563EB' }}>Print Receipt</Button>
        </DialogActions>
      </Dialog>

      {/* REGISTER CUSTOMER DIALOG */}
      <Dialog
        open={addPatientDialogOpen}
        onClose={() => setAddPatientDialogOpen(false)}
        maxWidth="md"
        fullWidth
        PaperProps={{ sx: { borderRadius: 4, overflow: 'hidden' } }}
      >
        <DialogTitle sx={{ bgcolor: '#1e293b', color: '#ffffff', py: 2.5, px: 3 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
            <Typography variant="h5">👤</Typography>
            <Box>
              <Typography variant="h6" fontWeight={800} sx={{ color: '#ffffff', lineHeight: 1.2 }}>
                Register Customer
              </Typography>
              <Typography variant="caption" sx={{ color: '#94a3b8' }}>
                Customer details, with an optional lens power for powered-lens buyers who skip the eye test
              </Typography>
            </Box>
          </Box>
        </DialogTitle>

        <DialogContent dividers sx={{ p: 3.5, bgcolor: '#f8fafc' }}>
          <Stack spacing={3}>

            {/* 1. Customer Details */}
            <Card variant="outlined" sx={{ p: 2.5, borderRadius: 3, bgcolor: '#ffffff' }}>
              <Typography variant="subtitle2" fontWeight={800} color="primary.main" sx={{ mb: 2, display: 'flex', alignItems: 'center', gap: 1 }}>
                👤 CUSTOMER DETAILS
              </Typography>
              <Grid container spacing={2}>
                <Grid item xs={12} sm={6}>
                  <TextField
                    label="Customer Name"
                    fullWidth
                    required
                    autoFocus
                    size="small"
                    value={patientInput.name}
                    onChange={setField('name')}
                  />
                </Grid>
                <Grid item xs={12} sm={6}>
                  <TextField
                    label="Phone Number"
                    fullWidth
                    required
                    size="small"
                    value={patientInput.phone}
                    onChange={setField('phone')}
                  />
                </Grid>
                <Grid item xs={12} sm={6}>
                  <TextField
                    label="Email Address"
                    type="email"
                    fullWidth
                    size="small"
                    value={patientInput.email}
                    onChange={setField('email')}
                  />
                </Grid>
                <Grid item xs={6} sm={3}>
                  <TextField
                    label="Age"
                    fullWidth
                    size="small"
                    value={patientInput.age}
                    onChange={setField('age')}
                  />
                </Grid>
                <Grid item xs={6} sm={3}>
                  <TextField
                    select
                    label="Gender"
                    fullWidth
                    size="small"
                    value={patientInput.gender}
                    onChange={setField('gender')}
                  >
                    <MenuItem value="Male">Male</MenuItem>
                    <MenuItem value="Female">Female</MenuItem>
                    <MenuItem value="Other">Other</MenuItem>
                  </TextField>
                </Grid>
                <Grid item xs={12}>
                  <TextField
                    label="Address"
                    fullWidth
                    multiline
                    minRows={2}
                    size="small"
                    value={patientInput.address}
                    onChange={setField('address')}
                  />
                </Grid>
              </Grid>
            </Card>

            {/* 2. Optional lens power — for powered-lens buyers without a full eye test */}
            <Card variant="outlined" sx={{ p: 2.5, borderRadius: 3, bgcolor: '#ffffff' }}>
              <Typography variant="subtitle2" fontWeight={800} color="primary.main" sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                👁️ LENS POWER / PRESCRIPTION (OPTIONAL)
              </Typography>
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 2 }}>
                Fill in only if the customer needs powered lenses. For a full examination use Book / Enter Eye Test instead.
              </Typography>
              <Grid container spacing={2}>
                <Grid item xs={12} md={6}>
                  <Paper variant="outlined" sx={{ p: 2, borderRadius: 2.5, borderLeft: '4px solid #10b981', bgcolor: '#f0fdf4' }}>
                    <Typography variant="subtitle2" fontWeight={800} color="success.dark" sx={{ mb: 1.5 }}>
                      Right Eye (OD)
                    </Typography>
                    <Grid container spacing={1.5}>
                      <Grid item xs={4}>
                        <TextField
                          size="small"
                          label="OD SPH"
                          fullWidth
                          value={patientInput.sphRight}
                          onChange={setField('sphRight')}
                        />
                      </Grid>
                      <Grid item xs={4}>
                        <TextField
                          size="small"
                          label="OD CYL"
                          fullWidth
                          value={patientInput.cylRight}
                          onChange={setField('cylRight')}
                        />
                      </Grid>
                      <Grid item xs={4}>
                        <TextField
                          size="small"
                          label="OD AXIS"
                          fullWidth
                          value={patientInput.axisRight}
                          onChange={setField('axisRight')}
                        />
                      </Grid>
                    </Grid>
                  </Paper>
                </Grid>
                <Grid item xs={12} md={6}>
                  <Paper variant="outlined" sx={{ p: 2, borderRadius: 2.5, borderLeft: '4px solid #2563eb', bgcolor: '#eff6ff' }}>
                    <Typography variant="subtitle2" fontWeight={800} color="primary.dark" sx={{ mb: 1.5 }}>
                      Left Eye (OS)
                    </Typography>
                    <Grid container spacing={1.5}>
                      <Grid item xs={4}>
                        <TextField
                          size="small"
                          label="OS SPH"
                          fullWidth
                          value={patientInput.sphLeft}
                          onChange={setField('sphLeft')}
                        />
                      </Grid>
                      <Grid item xs={4}>
                        <TextField
                          size="small"
                          label="OS CYL"
                          fullWidth
                          value={patientInput.cylLeft}
                          onChange={setField('cylLeft')}
                        />
                      </Grid>
                      <Grid item xs={4}>
                        <TextField
                          size="small"
                          label="OS AXIS"
                          fullWidth
                          value={patientInput.axisLeft}
                          onChange={setField('axisLeft')}
                        />
                      </Grid>
                    </Grid>
                  </Paper>
                </Grid>

                <Grid item xs={12}>
                  <TextField
                    size="small"
                    label="Distance PD (Pupillary Distance in mm)"
                    fullWidth
                    value={patientInput.distancePD}
                    onChange={setField('distancePD')}
                  />
                </Grid>
              </Grid>
            </Card>

            {/* 3. Notes */}
            <Card variant="outlined" sx={{ p: 2.5, borderRadius: 3, bgcolor: '#ffffff' }}>
              <Typography variant="subtitle2" fontWeight={800} color="primary.main" sx={{ mb: 1.5 }}>
                📝 NOTES (OPTIONAL)
              </Typography>
              <TextField
                multiline
                rows={2}
                fullWidth
                placeholder="Any extra remarks about this customer..."
                value={patientInput.notes}
                onChange={setField('notes')}
              />
            </Card>

          </Stack>
        </DialogContent>

        <DialogActions sx={{ p: 2.5, bgcolor: '#ffffff', justifyContent: 'space-between' }}>
          <Stack direction="row" spacing={1}>
            <Button
              variant="outlined"
              onClick={() => setAddPatientDialogOpen(false)}
              sx={{ borderRadius: 2.5, px: 3 }}
            >
              Cancel
            </Button>
            <Button
              variant="text"
              onClick={() => {
                setAddPatientDialogOpen(false);
                navigate('/optical/eyetest', { state: { newTest: true, fromSales: true } });
              }}
            >
              Needs an eye exam? Book / Enter Eye Test
            </Button>
          </Stack>
          <Button
            variant="contained"
            onClick={handleAddPatientSubmit}
            sx={{
              backgroundColor: '#2563EB',
              borderRadius: 2.5,
              px: 4,
              py: 1,
              fontWeight: 700,
              boxShadow: '0 4px 12px rgba(37, 99, 235, 0.3)'
            }}
          >
            Save and Display Customer
          </Button>
        </DialogActions>
      </Dialog>

      {/* DIALOG FOR RECORD PAYMENT COLLECTION */}
      <Dialog 
        open={recordPaymentDialogOpen} 
        onClose={closeRecordPayment} 
        maxWidth="xs" 
        fullWidth
        PaperProps={{ sx: { borderRadius: 4 } }}
      >
        <DialogTitle sx={{ fontWeight: 800 }}>Record Payment Collection</DialogTitle>
        <DialogContent dividers>
          <Stack spacing={2.5}>
            {payRecordInput.invoiceNumber && (
              <Chip
                label={`Against ${payRecordInput.invoiceNumber}`}
                color="primary" variant="outlined"
                onDelete={() => setPayRecordInput(p => ({ ...p, invoiceId: '', invoiceNumber: '' }))}
                sx={{ alignSelf: 'flex-start', fontWeight: 700 }}
              />
            )}
            <TextField 
              select 
              label="Select Patient Account" 
              fullWidth 
              size="small"
              value={payRecordInput.customerId} 
              onChange={(e) => {
                const selectedCust = customers.find(c => c.id === e.target.value);
                setPayRecordInput({
                  ...payRecordInput,
                  customerId: e.target.value,
                  amount: selectedCust && selectedCust.balance ? String(selectedCust.balance) : payRecordInput.amount
                });
              }}
            >
              <MenuItem value="">-- Select Patient / Walk-in Customer --</MenuItem>
              {customers.map(c => (
                <MenuItem key={c.id} value={c.id}>
                  {c.name} ({c.phone}) {c.balance > 0 ? `• Due: ${currencyPrefix()}${c.balance}` : ''}
                </MenuItem>
              ))}
            </TextField>

            <TextField 
              label={`Amount Collected (${getCurrencySymbol()})`} 
              type="number" 
              fullWidth 
              required
              size="small"
              value={payRecordInput.amount} 
              onChange={(e) => setPayRecordInput({ ...payRecordInput, amount: e.target.value })} 
            />

            <TextField 
              select 
              label="Payment Method" 
              fullWidth 
              size="small"
              value={payRecordInput.method} 
              onChange={(e) => setPayRecordInput({ ...payRecordInput, method: e.target.value })} 
            >
              <MenuItem value="Cash">Cash</MenuItem>
              <MenuItem value="Card">Card / POS Terminal</MenuItem>
              <MenuItem value="UPI (GPay/PhonePe)">UPI (GPay / PhonePe / Paytm)</MenuItem>
              <MenuItem value="Bank Transfer">Bank Transfer (NEFT/IMPS)</MenuItem>
            </TextField>
            <PaymentModeDetails
              method={payRecordInput.method}
              bankAccount={payRecordInput.bankAccount}
              onBankAccountChange={(id) => setPayRecordInput(prev => ({ ...prev, bankAccount: id || '' }))}
            />
          </Stack>
        </DialogContent>
        <DialogActions sx={{ p: 2, justifyContent: 'space-between' }}>
          <Button onClick={closeRecordPayment}>Cancel</Button>
          <Button 
            variant="contained" 
            onClick={handleRecordPaymentSubmit} 
            sx={{ backgroundColor: '#2563EB', borderRadius: 2, fontWeight: 700 }}
          >
            Confirm & Save Payment
          </Button>
        </DialogActions>
      </Dialog>

      {/* 🖨️ PRINT INVOICE MODAL */}
      <Suspense fallback={null}>
        <PrintInvoiceModal
          open={printModalOpen}
          onClose={() => setPrintModalOpen(false)}
          invoice={printableInvoice}
          showWhatsappPreview
        />
      </Suspense>
    </Box>
  );
}
