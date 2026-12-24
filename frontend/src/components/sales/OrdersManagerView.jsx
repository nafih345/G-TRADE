import React, { useEffect, useState } from 'react';
import {
  Box, Grid, Card, CardContent, Typography, Button,
  Table, TableBody, TableCell, TableContainer, TableHead,
  TableRow, Paper, Chip, TextField, MenuItem, Stack,
  InputAdornment, LinearProgress, Divider, Avatar, Tooltip,
  IconButton, Dialog, DialogTitle, DialogContent, DialogActions,
  Stepper, Step, StepLabel, Tab, Tabs, Checkbox, Alert, Skeleton, TablePagination
} from '@mui/material';
import {
  LocalShipping as DeliveryIcon,
  Search as SearchIcon,
  Add as AddIcon,
  Print as PrintIcon,
  Visibility as ViewIcon,
  WhatsApp as WhatsAppIcon,
  Email as EmailIcon,
  CheckCircle as SuccessIcon,
  PendingActions as PendingIcon,
  FilterList as FilterIcon,
  Download as ExportIcon,
  MedicalServices as DoctorIcon,
  Build as LabIcon,
  AssignmentReturn as ReturnIcon,
  QrCode2 as QrCodeIcon,
  Phone as PhoneIcon,
  Schedule as ClockIcon,
  Inbox as EmptyIcon,
  PictureAsPdf as PdfIcon,
  ReceiptLong as InvoiceIcon,
  RequestQuote as QuotationIcon,
  ArrowForward as ConvertIcon,
  Edit as EditIcon,
  EditNote as UpdateStatusIcon,
  DoneAll as MarkDeliveredIcon
} from '@mui/icons-material';
import { printSalesInvoiceReceipt, downloadPdfInvoice } from '../../utils/printInvoice';
import SalesWhatsAppDialog from './SalesWhatsAppDialog';
import UpdateDocumentDialog from './UpdateDocumentDialog';
import axios from 'axios';
import LensOrdersQueue from './LensOrdersQueue';
import { LENS_QUEUE_API } from '../../utils/lensOrderQueue';
import { customerOrderStage, isReversedInvoice } from '../../utils/customerOrderStage';
import ConvertInvoiceToOrder from './ConvertInvoiceToOrder';
import { savedOrderIndicator } from '../../utils/spectacleOrder';
import { printSavedOrder } from '../../utils/printOrderRx';
import OrderPrintActions from './OrderPrintActions';
import { notify } from '../../utils/notify';
import DeleteActionButton from '../common/DeleteActionButton';
import { confirmBulkDelete, confirmLocalDelete, isServerId } from '../../utils/deleteManager';
import {
  rowPayment, rowCustomerName, rowFrameLens, deliveryStatusOf, PAYMENT_STATUSES
} from '../../utils/salesDocStatus';
import { formatCurrency, currencyPrefix, getTaxLabel, isTaxEnabled } from '../../utils/localeFormat.js';

const todayStr = () => new Date().toISOString().split('T')[0];
const inr = (n) => (Number(n) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });

// Lab Workflow Pipeline Stages
const labStages = [
  'Order Received',
  'Lens Cutting & Surfacing',
  'Frame Mounting & Fitting',
  'Quality Inspection (QC)',
  'Ready for Collection',
  'Delivered'
];

// The three retail documents this section is split into. One backend table (sales.Invoice,
// distinguished by document_type) backs all of them, so a Quotation can be converted to an
// Order and then to an Invoice in place.
const DOC_VIEWS = {
  ORDER: {
    label: 'Orders',
    icon: <DeliveryIcon />,
    title: 'Optical Spectacle & Lab Orders',
    subtitle: 'Confirmed spectacle jobs — laboratory pipeline, quality control & customer delivery tracking.',
    createLabel: '+ Create New Order'
  },
  INVOICE: {
    label: 'Invoices',
    icon: <InvoiceIcon />,
    title: 'Tax Invoices',
    get subtitle() { return `Billed sales — payment status, receipts and ${isTaxEnabled() ? `${getTaxLabel()} ` : ''}invoice reprints.`; },
    createLabel: '+ New Invoice'
  },
  QUOTATION: {
    label: 'Quotations',
    icon: <QuotationIcon />,
    title: 'Price Quotations & Estimates',
    subtitle: 'Estimates shared with customers. Convert an accepted quote into an Order or a tax Invoice.',
    createLabel: '+ New Quotation'
  }
};

const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));
const docTypeOf = (o) =>(o.documentType || o.docType || 'INVOICE').toUpperCase();

// Rows drawn per table page. Every document stays loaded (search, filters and the KPI figures work
// across all of them); only the visible slice is rendered, so thousands of bills don't freeze the tab.
const ROWS_PER_PAGE_OPTIONS = [25, 50, 100];

export default function OrdersManagerView({
  orders = [],
  // True until the database's documents have arrived: KPI figures and the table show placeholders
  // rather than ₹0.00 / "none found" for a list that simply hasn't loaded yet.
  loading = false,
  // Set when the database list could not be loaded (the table then shows this device's copies only).
  loadError = '',
  onNavigateToNewSale,
  onNavigateToEyeTest,
  onUpdateOrderStatus,
  onOpenRecordPayment,
  onPrintInvoice,
  onConvertDocument,
  onUpdateDocument,
  // Payment History (Update dialog) corrected / added a payment: (row, history) => void.
  onPaymentsChanged,
  onBulkUpdate,
  onFetchDocument,
  // Opens the document in Sales > New Sale with every field (customer, items, payment) editable.
  onEditInNewSale,
  // Order → Invoice: opens the order read-only in New Sale with the payment / delivery pop-up.
  onSettleOrder,
  // Orders > Lenses actions (see LensOrdersQueue).
  onCreateLensPurchase,
  onReceiveLensPO,
  onStockLensPO,
  onBillLensOrder,
  // Confirm / Update Order Status from a row's Order / Rx menu: (updatedApiInvoice) => void.
  onOrderStatusChanged,
  // Delete Management: [{ id, removed, new_status, serverChanged }] after a delete / void.
  onDocumentsDeleted,
  // Convert Invoice to Order (Update dialog) done: (invoiceRow, { order, reversal }) => void.
  onConvertedToOrder
}) {
  const [docView, setDocView] = useState('ORDER'); // 'ORDER' | 'INVOICE' | 'QUOTATION'
  // Inside Orders: 'FRAME' = the spectacle / lab job list, 'LENS' = the lens special-order queue.
  const [orderCategory, setOrderCategory] = useState('FRAME');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('All'); // lab pipeline stage (Orders)
  const [paymentFilter, setPaymentFilter] = useState('All'); // PAID | PARTIAL | UNPAID
  const [activeTab, setActiveTab] = useState('all'); // 'all', 'lab', 'ready', 'delivered'
  const [page, setPage] = useState(0);
  const [rowsPerPage, setRowsPerPage] = useState(50);

  // Selected Order Detail Modal State
  const [selectedOrder, setSelectedOrder] = useState(null);
  const [detailModalOpen, setDetailModalOpen] = useState(false);
  const [courierTracking, setCourierTracking] = useState('');

  // Update (full-edit) dialog state
  const [editTarget, setEditTarget] = useState(null);
  const [editFullDoc, setEditFullDoc] = useState(null);
  const [editOpen, setEditOpen] = useState(false);

  // Bulk selection
  const [selectedIds, setSelectedIds] = useState(() => new Set());

  // WhatsApp receipt dialog: { doc, event: 'saved' | 'converted' | 'delivered', autoSend }.
  const [waDialog, setWaDialog] = useState(null);
  // Mark Delivered with a balance due: Record Payment opens first; the delivery message follows
  // once the row shows it settled (so the message and the PDF carry the final payment).
  const [pendingDeliveredId, setPendingDeliveredId] = useState(null);
  const openWhatsApp = (doc, event) => setWaDialog({
    doc, event: event || (deliveryStatusOf(doc.status).key === 'DELIVERED' ? 'delivered' : 'saved'), autoSend: false,
  });

  const openEditDialog = async (ord) => {
    setEditTarget(ord);
    setEditFullDoc(null);
    setEditOpen(true);
    if (onFetchDocument) {
      try {
        const full = await onFetchDocument(ord.id);
        setEditFullDoc(full || null);
      } catch (e) { /* fall back to row data */ }
    }
  };

  const markDelivered = (ord) => {
    const patch = { status: 'Delivered', deliveredAt: ord.deliveredAt || todayStr() };
    onUpdateDocument?.(ord, patch);
    if (selectedOrder && selectedOrder.id === ord.id) {
      setSelectedOrder({ ...selectedOrder, status: 'Delivered' });
    }
    if (rowPayment(ord).balance > 0 && onOpenRecordPayment) {
      setPendingDeliveredId(ord.id);
      onOpenRecordPayment(ord);
      return;
    }
    // "Send Delivery & Invoice to WhatsApp" — sent automatically when the shop's WhatsApp
    // Integration is on, otherwise one click in the dialog.
    setDetailModalOpen(false);
    setWaDialog({ doc: { ...ord, ...patch }, event: 'delivered', autoSend: true });
  };

  // The delivered order's balance was collected: now send the delivery message.
  useEffect(() => {
    if (!pendingDeliveredId) return;
    const row = orders.find(o => o.id === pendingDeliveredId);
    if (!row) { setPendingDeliveredId(null); return; }
    if (rowPayment(row).balance <= 0) {
      setPendingDeliveredId(null);
      setDetailModalOpen(false);
      setWaDialog({ doc: row, event: 'delivered', autoSend: true });
    }
  }, [orders, pendingDeliveredId]);

  const toggleSelect = (id) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  };

  const cfg = DOC_VIEWS[docView];
  // Map the active document view to a Bill Designer document type so each prints with
  // its own assigned template.
  const billDocType = { ORDER: 'ORDER_BILL', QUOTATION: 'QUOTATION', INVOICE: 'SALES_INVOICE' }[docView] || 'SALES_INVOICE';
  // "Print Order / Rx": straight to the print window (no preview step) with the server's copy of
  // the order — every line, the Prescription box and the payment summary, same on any device.
  // Local-only rows print what is on screen.
  const printOrderRx = (ord) => {
    if (!isUuid(ord?.id)) { printSalesInvoiceReceipt(ord, undefined, billDocType); return; }
    printSavedOrder(ord.id, {
      documentType: billDocType, fallbackDoc: ord,
      onError: () => notify('Could not load the saved order from the server — printing the copy on screen.', 'warning'),
    });
  };

  // Counts across ALL rows, for the top document-type switcher badges
  const totalByType = {
    ORDER: orders.filter(o => docTypeOf(o) === 'ORDER').length,
    INVOICE: orders.filter(o => docTypeOf(o) === 'INVOICE').length,
    QUOTATION: orders.filter(o => docTypeOf(o) === 'QUOTATION').length
  };

  // Rows for the currently selected document type. Orders > Frames leaves out lens-only orders
  // (those are followed in Orders > Lenses).
  const isLensOnlyOrder = (o) => { const { frame, lens } = rowFrameLens(o); return Boolean(lens) && !frame; };
  const scopedList = orders.filter(o => docTypeOf(o) === docView && !(docView === 'ORDER' && isLensOnlyOrder(o)));
  const showLensQueue = docView === 'ORDER' && orderCategory === 'LENS';

  // The Lenses queue rows (server) carry each order's frame status after the shelf is shared
  // first-come between open orders, so the Frames list never calls a frame "ready" that another,
  // older order already holds. Keyed by order id; refreshed when the list changes.
  const [queueById, setQueueById] = useState({});
  const orderIdsKey = docView === 'ORDER' ? orders.filter(o => docTypeOf(o) === 'ORDER').map(o => o.id).join(',') : '';
  useEffect(() => {
    if (!orderIdsKey) return undefined;
    let alive = true;
    axios.get(LENS_QUEUE_API)
      .then((res) => { if (alive && Array.isArray(res.data)) setQueueById(Object.fromEntries(res.data.map(r => [String(r.id), r]))); })
      .catch(() => { /* offline: the chip falls back to the order's own lines */ });
    return () => { alive = false; };
  }, [orderIdsKey]);
  const mixFor = (ord) => savedOrderIndicator(ord, queueById[String(ord?.id)] || null);

  const switchDocView = (next) => {
    setDocView(next);
    setActiveTab('all');
    setStatusFilter('All');
    setPaymentFilter('All');
    setSelectedIds(new Set());
  };

  // Multi-select Delete: server rows go through the bulk confirmation (drafts / unposted only —
  // the dialog lists what is blocked and why); rows that only exist in this browser are
  // confirmed separately and simply dropped from the local copy.
  const runBulkDelete = async () => {
    const rows = scopedList.filter(o => selectedIds.has(o.id));
    const server = rows.filter(o => isServerId(String(o.id)));
    const local = rows.filter(o => !isServerId(String(o.id)));
    const changes = [];
    if (server.length) {
      const res = await confirmBulkDelete(server.map(o => ({ docType: 'sales.document', id: o.id })));
      (res?.results || []).filter(r => r.ok).forEach(r => changes.push({ id: r.record_id, removed: true }));
    }
    if (local.length && await confirmLocalDelete({ label: `${local.length} offline record(s)`,
      number: local.map(o => o.invoiceNumber || o.id).join(', ') })) {
      local.forEach(o => changes.push({ id: o.id, removed: true, serverChanged: false }));
    }
    if (changes.length) {
      onDocumentsDeleted?.(changes);
      setSelectedIds(new Set());
    }
  };

  const runBulk = (patch) => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    onBulkUpdate?.(ids, patch);
    setSelectedIds(new Set());
  };

  // Filter rows (search + sub-tab + pipeline stage + payment status). Payment and delivery status
  // are computed from each row's figures / stage, never read from a stored label.
  const filteredOrders = scopedList.filter(o => {
    const q = searchQuery.trim().toLowerCase();
    const { frame, lens, summary } = rowFrameLens(o);
    const matchesSearch = !q || [rowCustomerName(o), o.phone, o.id, o.invoiceNumber, frame, lens, summary]
      .some(v => v && String(v).toLowerCase().includes(q));

    const payKey = rowPayment(o).key;
    const deliveryKey = deliveryStatusOf(o.status).key;
    let matchesTab = true;
    if (docView === 'ORDER') {
      if (activeTab === 'lab') matchesTab = deliveryKey === 'PENDING' || deliveryKey === 'PROCESSING';
      if (activeTab === 'ready') matchesTab = deliveryKey === 'READY';
      if (activeTab === 'delivered') matchesTab = deliveryKey === 'DELIVERED';
    } else if (docView === 'INVOICE') {
      if (activeTab === 'paid') matchesTab = payKey === 'PAID';
      if (activeTab === 'outstanding') matchesTab = payKey !== 'PAID';
    }

    const matchesStatus = statusFilter === 'All' || o.status === statusFilter;
    const matchesPayment = paymentFilter === 'All' || payKey === paymentFilter;
    return matchesSearch && matchesTab && matchesStatus && matchesPayment;
  });

  // Back to the first page whenever the filtered set changes shape.
  useEffect(() => { setPage(0); }, [docView, orderCategory, searchQuery, statusFilter, paymentFilter, activeTab]);
  const pageCount = Math.max(1, Math.ceil(filteredOrders.length / rowsPerPage));
  const safePage = Math.min(page, pageCount - 1);
  const pageRows = filteredOrders.slice(safePage * rowsPerPage, (safePage + 1) * rowsPerPage);

  // Metrics for the currently selected document type
  const scopedCount = scopedList.length;
  const deliveryKeys = scopedList.map(o => deliveryStatusOf(o.status).key);
  const inLabCount = deliveryKeys.filter(k => k === 'PENDING' || k === 'PROCESSING').length;
  const readyCount = deliveryKeys.filter(k => k === 'READY').length;
  const deliveredCount = deliveryKeys.filter(k => k === 'DELIVERED').length;
  const scopedPayments = scopedList.map(rowPayment);
  const paidCount = scopedPayments.filter(p => p.key === 'PAID').length;
  const outstandingCount = scopedCount - paidCount;
  const scopedValue = scopedPayments.reduce((sum, p) => sum + p.net, 0);
  const collectedValue = scopedPayments.reduce((sum, p) => sum + p.paid, 0);

  // The row open in the detail modal
  const selPay = selectedOrder ? rowPayment(selectedOrder) : null;
  const selDelivery = selectedOrder ? deliveryStatusOf(selectedOrder.status) : null;
  const selLines = selectedOrder ? rowFrameLens(selectedOrder) : null;

  const kpiCards = {
    ORDER: [
      { label: 'TOTAL ORDERS', value: scopedCount, color: '#2563eb', hint: 'Confirmed spectacle jobs' },
      { label: 'IN LAB PROCESSING', value: inLabCount, color: '#d97706', hint: 'Lens cutting & fitting in progress' },
      { label: 'READY FOR PICKUP', value: readyCount, color: '#10b981', hint: 'QC passed & ready for delivery' },
      { label: 'ORDER VALUE', value: `${formatCurrency(scopedValue)}`, color: '#7c3aed', hint: 'Gross value of open orders' }
    ],
    INVOICE: [
      { label: 'TOTAL INVOICES', value: scopedCount, color: '#2563eb', hint: 'Billed sales recorded' },
      { label: 'PAID IN FULL', value: paidCount, color: '#10b981', hint: 'Settled invoices' },
      { label: 'OUTSTANDING', value: outstandingCount, color: '#d97706', hint: 'Partly paid or unpaid' },
      { label: 'REVENUE COLLECTED', value: `${formatCurrency(collectedValue)}`, color: '#7c3aed', hint: 'Payments received against invoices' }
    ],
    QUOTATION: [
      { label: 'TOTAL QUOTATIONS', value: scopedCount, color: '#2563eb', hint: 'Estimates issued to customers' },
      { label: 'OPEN QUOTES', value: scopedCount, color: '#d97706', hint: 'Awaiting customer decision' },
      { label: 'QUOTED VALUE', value: `${formatCurrency(scopedValue)}`, color: '#7c3aed', hint: 'Total value of open estimates' }
    ]
  }[docView];

  const countLabel = (n) => (loading ? '…' : n);
  const subTabs = {
    ORDER: [
      { label: `All Orders (${countLabel(scopedCount)})`, value: 'all' },
      { label: `Lab Queue (${countLabel(inLabCount)})`, value: 'lab' },
      { label: `Ready for Pickup (${countLabel(readyCount)})`, value: 'ready' },
      { label: `Delivered (${countLabel(deliveredCount)})`, value: 'delivered' }
    ],
    INVOICE: [
      { label: `All Invoices (${countLabel(scopedCount)})`, value: 'all' },
      { label: `Paid (${countLabel(paidCount)})`, value: 'paid' },
      { label: `Outstanding (${countLabel(outstandingCount)})`, value: 'outstanding' }
    ],
    QUOTATION: [
      { label: `All Quotations (${countLabel(scopedCount)})`, value: 'all' }
    ]
  }[docView];

  const getStageIndex = (status) => {
    switch (status) {
      case 'Order Received': return 0;
      case 'Pending Supplier Purchase': return 0;
      case 'In Lab Processing': return 1;
      case 'Awaiting Remaining Lens': return 1;
      case 'Lens Arrived': return 2; // set by Lens PO receiving: lenses in, ready for fitting
      case 'Ready for Delivery': return 2; // lens in stock for this order (its Purchase Entry is saved)
      case 'Frame Mounting': return 2;
      case 'Quality Control': return 3;
      case 'Ready for Collection': return 4;
      case 'Delivered': return 5;
      default: return 1;
    }
  };

  const handleAdvanceStatus = (orderId, currentStatus) => {
    const nextStatuses = ['Order Received', 'In Lab Processing', 'Frame Mounting', 'Quality Control', 'Ready for Collection', 'Delivered'];
    // Stages a Lens Purchase Order sets while the order's lenses arrive from the lab.
    const lensNext = {
      'Pending Supplier Purchase': 'In Lab Processing', 'Awaiting Remaining Lens': 'Lens Arrived',
      'Lens Arrived': 'Frame Mounting', 'Ready for Delivery': 'Frame Mounting',
    };
    const idx = nextStatuses.indexOf(currentStatus);
    const nextStatus = lensNext[currentStatus] || (idx < nextStatuses.length - 1 ? nextStatuses[idx + 1] : 'Delivered');
    if (selectedOrder && selectedOrder.id === orderId) {
      setSelectedOrder({ ...selectedOrder, status: nextStatus });
    }
    onUpdateOrderStatus?.(orderId, nextStatus);
  };

  const handleConvert = (ord, targetType) => {
    // Order → Invoice on a saved order: opens it read-only in New Sale with the Payment & Delivery
    // pop-up (collect the balance, bill it, mark it delivered) instead of converting blind.
    if (targetType === 'INVOICE' && docTypeOf(ord) === 'ORDER' && onSettleOrder && isUuid(ord.id)) {
      onSettleOrder(ord);
      return;
    }
    const targetLabel = DOC_VIEWS[targetType].label.replace(/s$/, '');
    if (!window.confirm(`Convert ${ord.invoiceNumber || ord.id} into a ${targetLabel}?`)) return;
    Promise.resolve(onConvertDocument?.(ord, targetType)).then((res) => {
      // Converted to an invoice: offer the Invoice Receipt on WhatsApp straight away.
      if (targetType === 'INVOICE' && res !== false) {
        const converted = { ...ord, documentType: 'INVOICE', ...(res && typeof res === 'object' ? res : {}) };
        setWaDialog({ doc: converted, event: 'converted', autoSend: false });
      }
    });
  };

  return (
    <Box>
      {/* Title & Quick Navigation Action Bar */}
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 3, flexWrap: 'wrap', gap: 2 }}>
        <Box>
          <Typography variant="h4" sx={{ fontWeight: 800, color: 'primary.main', display: 'flex', alignItems: 'center', gap: 1.5 }}>
            {React.cloneElement(cfg.icon, { sx: { fontSize: 36 } })} {cfg.title}
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {cfg.subtitle}
          </Typography>
        </Box>

        <Stack direction="row" spacing={1.5} flexWrap="wrap">
          <Button
            variant="outlined"
            color="success"
            startIcon={<DoctorIcon />}
            onClick={onNavigateToEyeTest}
            sx={{ borderRadius: 2.5, textTransform: 'none', fontWeight: 600 }}
          >
            Eye Exam Booking
          </Button>

          <Button
            variant="contained"
            color="primary"
            startIcon={<AddIcon />}
            onClick={onNavigateToNewSale}
            sx={{ borderRadius: 2.5, textTransform: 'none', fontWeight: 700, px: 3 }}
          >
            {cfg.createLabel}
          </Button>
        </Stack>
      </Box>

      {/* KPI Summary Cards */}
      <Grid container spacing={2.5} sx={{ mb: 3 }}>
        {kpiCards.map((k) => (
          <Grid item xs={12} sm={6} md={kpiCards.length === 3 ? 4 : 3} key={k.label}>
            <Card elevation={0} sx={{ p: 2.5, border: '1px solid', borderColor: 'divider', borderRadius: 3, borderLeft: `4px solid ${k.color}`, bgcolor: 'background.paper' }}>
              <Typography variant="caption" fontWeight={700} color="text.secondary" display="block">{k.label}</Typography>
              <Typography variant="h4" fontWeight={900} sx={{ my: 0.5, color: k.color }}>
                {loading ? <Skeleton variant="text" width="60%" data-testid="kpi-loading" /> : k.value}
              </Typography>
              <Typography variant="caption" color="text.secondary">{k.hint}</Typography>
            </Card>
          </Grid>
        ))}
      </Grid>

      {/* Document Type Switcher — Orders / Invoices / Quotations */}
      <Card elevation={0} sx={{ p: 1, border: '1px solid', borderColor: 'divider', borderRadius: 3, mb: 3, display: 'flex', gap: 1, flexWrap: 'wrap' }}>
        {Object.entries(DOC_VIEWS).map(([key, v]) => {
          const active = docView === key;
          return (
            <Button
              key={key}
              onClick={() => switchDocView(key)}
              startIcon={v.icon}
              variant={active ? 'contained' : 'text'}
              sx={{
                flex: '1 1 180px',
                py: 1.2,
                borderRadius: 2.5,
                textTransform: 'none',
                fontWeight: 800,
                fontSize: '0.95rem',
                bgcolor: active ? '#0f172a' : 'transparent',
                color: active ? '#facc15' : 'text.primary',
                '&:hover': { bgcolor: active ? '#0f172a' : 'action.hover' }
              }}
            >
              {v.label}
              <Chip
                label={totalByType[key]}
                size="small"
                sx={{
                  ml: 1, height: 20, fontWeight: 800,
                  bgcolor: active ? '#facc15' : 'action.selected',
                  color: active ? '#0f172a' : 'text.primary'
                }}
              />
            </Button>
          );
        })}
      </Card>

      {/* Orders → Frames | Lenses */}
      {docView === 'ORDER' && (
        <Box sx={{ display: 'flex', gap: 1, mb: 2 }}>
          {[['FRAME', '👓 Frames'], ['LENS', '🔬 Lenses']].map(([key, label]) => (
            <Button
              key={key}
              onClick={() => { setOrderCategory(key); setSelectedIds(new Set()); }}
              variant={orderCategory === key ? 'contained' : 'outlined'}
              sx={{ textTransform: 'none', fontWeight: 800, borderRadius: 2.5, px: 3 }}
            >
              {label}
            </Button>
          ))}
        </Box>
      )}

      {showLensQueue ? (
        <LensOrdersQueue
          onCreateLensPurchase={onCreateLensPurchase}
          onReceiveLensPO={onReceiveLensPO}
          onStockLensPO={onStockLensPO}
          onBillLensOrder={onBillLensOrder}
          onEditInNewSale={(row) => onEditInNewSale?.({ id: row.id })}
        />
      ) : (<>
      {/* Filter Tabs & Search Controls */}
      <Card elevation={0} sx={{ p: 2.5, border: '1px solid', borderColor: 'divider', borderRadius: 3, mb: 3 }}>
        <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 2 }}>
          <Tabs
            value={activeTab}
            onChange={(e, val) => setActiveTab(val)}
            indicatorColor="primary"
            textColor="primary"
            sx={{ minHeight: 40, '& .MuiTab-root': { textTransform: 'none', fontWeight: 700, fontSize: '0.9rem' } }}
          >
            {subTabs.map((t) => (
              <Tab key={t.value} label={t.label} value={t.value} />
            ))}
          </Tabs>

          <Stack direction="row" spacing={1.5} flexWrap="wrap">
            <TextField
              size="small"
              placeholder={`Search ${cfg.label.replace(/s$/, '')} No, Customer, Frame...`}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              InputProps={{
                startAdornment: <InputAdornment position="start"><SearchIcon color="action" fontSize="small" /></InputAdornment>,
                sx: { borderRadius: 2, width: 260 }
              }}
            />

            {docView === 'ORDER' && (
              <TextField
                select
                size="small"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                sx={{ minWidth: 160, '& .MuiSelect-select': { borderRadius: 2 } }}
              >
                <MenuItem value="All">All Pipeline Statuses</MenuItem>
                <MenuItem value="Order Received">Order Received</MenuItem>
                <MenuItem value="Pending Supplier Purchase">Pending Supplier Purchase</MenuItem>
                <MenuItem value="In Lab Processing">In Lab Processing</MenuItem>
                <MenuItem value="Awaiting Remaining Lens">Awaiting Remaining Lens</MenuItem>
                <MenuItem value="Lens Arrived">Lens Arrived (Ready for Fitting)</MenuItem>
                <MenuItem value="Ready for Delivery">Ready for Delivery (Lens in Stock)</MenuItem>
                <MenuItem value="Frame Mounting">Frame Mounting</MenuItem>
                <MenuItem value="Quality Control">Quality Control (QC)</MenuItem>
                <MenuItem value="Ready for Collection">Ready for Collection</MenuItem>
                <MenuItem value="Delivered">Delivered</MenuItem>
              </TextField>
            )}

            <TextField
              select
              size="small"
              value={paymentFilter}
              onChange={(e) => setPaymentFilter(e.target.value)}
              sx={{ minWidth: 170, '& .MuiSelect-select': { borderRadius: 2 } }}
            >
              <MenuItem value="All">All Payment Statuses</MenuItem>
              {Object.values(PAYMENT_STATUSES).map(s => (
                <MenuItem key={s.key} value={s.key}>{s.label}</MenuItem>
              ))}
            </TextField>
          </Stack>
        </Box>
      </Card>

      {/* Bulk action bar — shown when one or more rows are ticked */}
      {selectedIds.size > 0 && (
        <Card elevation={0} sx={{ p: 1.5, mb: 2, border: '1px solid', borderColor: 'primary.main', borderRadius: 3, display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap', bgcolor: 'action.hover' }}>
          <Typography variant="subtitle2" fontWeight={800} sx={{ px: 1 }}>
            {selectedIds.size} selected
          </Typography>
          {docView !== 'QUOTATION' && (
            <TextField
              select size="small" value=""
              onChange={(e) => e.target.value && runBulk({ status: e.target.value })}
              SelectProps={{ displayEmpty: true }}
              sx={{ minWidth: 210 }}
            >
              <MenuItem value="" disabled>Set pipeline status…</MenuItem>
              {['Order Received', 'Pending Supplier Purchase', 'In Lab Processing', 'Awaiting Remaining Lens', 'Lens Arrived', 'Ready for Delivery', 'Frame Mounting', 'Quality Control', 'Ready for Collection', 'Delivered'].map(s => (
                <MenuItem key={s} value={s}>{s}</MenuItem>
              ))}
            </TextField>
          )}
          {docView === 'ORDER' && (
            <Button
              size="small" variant="contained" color="success" startIcon={<MarkDeliveredIcon />}
              onClick={() => runBulk({ status: 'Delivered', deliveredAt: todayStr() })}
              sx={{ textTransform: 'none', fontWeight: 700 }}
            >
              Mark Delivered
            </Button>
          )}
          <Button size="small" variant="outlined" color="error" onClick={runBulkDelete} data-bulk-delete
            sx={{ textTransform: 'none', fontWeight: 700 }}>
            Delete Selected
          </Button>
          <Button size="small" onClick={() => setSelectedIds(new Set())} sx={{ textTransform: 'none', fontWeight: 700 }}>
            Clear
          </Button>
        </Card>
      )}

      {/* Main Data Table / Empty State */}
      <Card elevation={0} sx={{ p: 3, border: '1px solid', borderColor: 'divider', borderRadius: 3 }}>
        {loadError && !loading && (
          <Alert severity="error" sx={{ mb: 2 }}>
            Could not load the saved documents from the database — {loadError}. Only this device's copies are shown.
          </Alert>
        )}
        {loading ? (
          /* The database list is on its way — placeholders, never an empty list or zero totals. */
          <Box data-testid="orders-loading">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} variant="rounded" height={44} sx={{ mb: 1 }} />
            ))}
          </Box>
        ) : filteredOrders.length === 0 ? (
          /* Empty State */
          <Box sx={{ p: 6, textAlign: 'center', bgcolor: 'action.hover', border: '2px dashed', borderColor: 'divider', borderRadius: 3 }}>
            <Avatar sx={{ mx: 'auto', bgcolor: 'primary.main', width: 56, height: 56, mb: 2 }}>
              <EmptyIcon sx={{ fontSize: 32 }} />
            </Avatar>
            <Typography variant="h6" fontWeight={800} gutterBottom>
              No {cfg.label} Found
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ maxWidth: 480, mx: 'auto', mb: 3 }}>
              No {cfg.label.toLowerCase()} match your search or exist yet. Use New Sale to create one — pick the
              <strong> {DOC_VIEWS[docView].label.replace(/s$/, '')}</strong> document type on the billing screen.
            </Typography>
            <Button
              variant="contained"
              color="primary"
              startIcon={<AddIcon />}
              onClick={onNavigateToNewSale}
              sx={{ borderRadius: 2.5, textTransform: 'none', fontWeight: 700, px: 3 }}
            >
              {cfg.createLabel}
            </Button>
          </Box>
        ) : (
          /* Data Table */
          <TableContainer component={Paper} elevation={0} sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 2.5 }}>
            <Table>
              <TableHead sx={{ bgcolor: 'action.hover' }}>
                <TableRow>
                  <TableCell padding="checkbox">
                    <Checkbox
                      size="small"
                      checked={filteredOrders.length > 0 && filteredOrders.every(o => selectedIds.has(o.id))}
                      indeterminate={filteredOrders.some(o => selectedIds.has(o.id)) && !filteredOrders.every(o => selectedIds.has(o.id))}
                      onChange={(e) => {
                        setSelectedIds(prev => {
                          const next = new Set(prev);
                          filteredOrders.forEach(o => e.target.checked ? next.add(o.id) : next.delete(o.id));
                          return next;
                        });
                      }}
                    />
                  </TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>
                    {docView === 'ORDER' ? 'Order ID' : docView === 'QUOTATION' ? 'Quotation No' : 'Invoice No'}
                  </TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Date</TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Customer Name</TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Prescribed Frame &amp; Lens</TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Total {docView === 'QUOTATION' ? 'Quoted' : 'Payable'}</TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Payment Status</TableCell>
                  {docView === 'ORDER' && <TableCell sx={{ fontWeight: 800 }}>Delivery Status</TableCell>}
                  <TableCell sx={{ fontWeight: 800, textAlign: 'right' }}>Actions</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {pageRows.map((ord) => {
                  const custName = rowCustomerName(ord);
                  const rawPhone = ord.phone || ord.customer_phone || '';
                  const displayPhone = (rawPhone && !rawPhone.includes('9847012345') && !rawPhone.includes('98470 12345')) ? rawPhone : '';
                  const pay = rowPayment(ord);
                  const delivery = deliveryStatusOf(ord.status);
                  const { frame, lens, summary } = rowFrameLens(ord);
                  const isDelivered = delivery.key === 'DELIVERED';

                  const handleUpdatePhone = () => {
                    const newPhone = prompt(`Enter Registered Phone Number for ${custName || 'this customer'}:`, displayPhone);
                    if (newPhone !== null && newPhone.trim() !== '') {
                      try {
                        ord.phone = newPhone.trim();
                        const invs = JSON.parse(localStorage.getItem('optical_sales_invoices') || '[]');
                        const updatedInvs = invs.map(i => i.id === ord.id ? { ...i, phone: newPhone.trim() } : i);
                        localStorage.setItem('optical_sales_invoices', JSON.stringify(updatedInvs));

                        const custs = JSON.parse(localStorage.getItem('optical_sales_customers') || '[]');
                        const updatedCusts = custs.map(c => (custName && c.name && c.name.toLowerCase() === custName.toLowerCase()) ? { ...c, phone: newPhone.trim() } : c);
                        localStorage.setItem('optical_sales_customers', JSON.stringify(updatedCusts));

                        window.dispatchEvent(new Event('optical_stock_updated'));
                      } catch(e) {}
                    }
                  };

                  return (
                    <TableRow key={ord.id} hover selected={selectedIds.has(ord.id)}>
                      <TableCell padding="checkbox">
                        <Checkbox size="small" checked={selectedIds.has(ord.id)} onChange={() => toggleSelect(ord.id)} />
                      </TableCell>
                      <TableCell sx={{ fontWeight: 800, color: 'primary.main' }}>
                        {ord.invoiceNumber || ord.id}
                        {(() => {
                          const stage = customerOrderStage(ord, queueById[String(ord.id)]);
                          return stage && (
                            <Chip size="small" color={stage.color} variant="outlined" label={stage.label} data-order-stage={stage.code}
                              title={ord.reversal?.reason || ''} sx={{ ml: 1, fontWeight: 700 }} />
                          );
                        })()}
                        {ord.reversal && (
                          <Typography variant="caption" color="text.secondary" display="block">
                            Invoice Reversed → order {ord.reversal.restored_order_number}
                          </Typography>
                        )}
                        {ord.restoredFrom && (
                          <Typography variant="caption" color="text.secondary" display="block">
                            Restored from invoice {ord.restoredFrom.invoice_number}
                          </Typography>
                        )}
                      </TableCell>
                      <TableCell sx={{ fontSize: '0.85rem' }}>{ord.date}</TableCell>
                      <TableCell>
                        {custName ? (
                          <Typography variant="subtitle2" fontWeight={800}>{custName}</Typography>
                        ) : (
                          <Tooltip title="This older record was saved without a customer name — edit it to add one.">
                            <Typography variant="subtitle2" fontWeight={700} color="text.secondary" sx={{ fontStyle: 'italic' }}>
                              Walk-in (no name)
                            </Typography>
                          </Tooltip>
                        )}
                        {displayPhone ? (
                          <Typography
                            variant="caption"
                            color="primary.main"
                            fontWeight={700}
                            onClick={handleUpdatePhone}
                            sx={{ cursor: 'pointer', '&:hover': { textDecoration: 'underline' } }}
                            title="Click to edit patient registered phone number"
                          >
                            📞 {displayPhone}
                          </Typography>
                        ) : (
                          <Button
                            size="small"
                            variant="text"
                            color="secondary"
                            onClick={handleUpdatePhone}
                            sx={{ fontSize: '0.72rem', p: 0, minWidth: 'auto', textTransform: 'none', fontWeight: 700 }}
                          >
                            + Add Registered Phone
                          </Button>
                        )}
                      </TableCell>
                      <TableCell>
                        <Tooltip title={[frame && `Frame: ${frame}`, lens && `Lens: ${lens}`].filter(Boolean).join(' · ') || summary || ''}>
                          <Box>
                            {frame || lens ? (
                              <>
                                <Typography variant="body2" fontWeight={700} noWrap sx={{ maxWidth: 220 }}>
                                  👓 {frame || '—'}
                                </Typography>
                                <Typography variant="caption" color="text.secondary" display="block" noWrap sx={{ maxWidth: 220 }}>
                                  🔍 {lens || '—'}
                                </Typography>
                              </>
                            ) : (
                              <Typography variant="body2" color="text.secondary" noWrap sx={{ maxWidth: 220 }}>
                                {summary || 'No frame / lens'}
                              </Typography>
                            )}
                            {docView === 'ORDER' && !isDelivered && (() => {
                              const mix = mixFor(ord);
                              return mix && (
                                <Chip size="small" color={mix.tone} variant="outlined" data-mixed-order={ord.id}
                                  label={mix.tone === 'success' ? 'Frame + Lens ready' : mix.tone === 'warning' ? 'Frame out of stock · Lens on order' : 'Frame ready · Lens on order'}
                                  title={mix.message} sx={{ mt: 0.4, height: 18, fontSize: '0.62rem', fontWeight: 800 }} />
                              );
                            })()}
                          </Box>
                        </Tooltip>
                      </TableCell>
                      <TableCell sx={{ fontWeight: 900, fontSize: '1rem' }}>
                        {currencyPrefix()}{inr(pay.net)}
                      </TableCell>
                      <TableCell>
                        <Chip
                          label={pay.label}
                          size="small"
                          color={pay.color}
                          variant={pay.key === 'PAID' ? 'filled' : 'outlined'}
                          sx={{ fontWeight: 700, fontSize: '0.72rem' }}
                        />
                        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5, whiteSpace: 'nowrap' }}>
                          Paid {currencyPrefix()}{inr(pay.paid)}{pay.balance > 0 ? ` · Due ${currencyPrefix()}${inr(pay.balance)}` : ''}
                        </Typography>
                      </TableCell>
                      {docView === 'ORDER' && (
                        <TableCell>
                          <Chip
                            label={delivery.label}
                            size="small"
                            color={delivery.color}
                            variant={isDelivered ? 'filled' : 'outlined'}
                            icon={isDelivered ? <SuccessIcon fontSize="small" /> : delivery.key === 'PENDING' ? <PendingIcon fontSize="small" /> : <LabIcon fontSize="small" />}
                            sx={{ fontWeight: 700, fontSize: '0.72rem' }}
                          />
                          {(isDelivered ? ord.deliveredAt : ord.status && ord.status.toLowerCase() !== delivery.label.toLowerCase()) && (
                            <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5, whiteSpace: 'nowrap' }}>
                              {isDelivered ? `on ${ord.deliveredAt}` : ord.status}
                            </Typography>
                          )}
                        </TableCell>
                      )}
                      <TableCell align="right">
                        <Stack direction="row" spacing={0.5} justifyContent="flex-end" alignItems="center" flexWrap="wrap">
                          {docView === 'QUOTATION' && (
                            <>
                              <Tooltip title="Convert to Order">
                                <Button
                                  size="small" variant="outlined" color="primary"
                                  onClick={() => handleConvert(ord, 'ORDER')}
                                  sx={{ minWidth: 'auto', px: 1, fontWeight: 700, textTransform: 'none', fontSize: '0.72rem' }}
                                >
                                  → Order
                                </Button>
                              </Tooltip>
                              <Tooltip title="Convert to Tax Invoice">
                                <Button
                                  size="small" variant="outlined" color="success"
                                  onClick={() => handleConvert(ord, 'INVOICE')}
                                  sx={{ minWidth: 'auto', px: 1, fontWeight: 700, textTransform: 'none', fontSize: '0.72rem' }}
                                >
                                  → Invoice
                                </Button>
                              </Tooltip>
                            </>
                          )}
                          {docView === 'ORDER' && (
                            <Tooltip title="Convert to Tax Invoice">
                              <Button
                                size="small" variant="outlined" color="success"
                                onClick={() => handleConvert(ord, 'INVOICE')}
                                sx={{ minWidth: 'auto', px: 1, fontWeight: 700, textTransform: 'none', fontSize: '0.72rem' }}
                              >
                                → Invoice
                              </Button>
                            </Tooltip>
                          )}

                          {onEditInNewSale && !isReversedInvoice(ord) && (
                            <Tooltip title={`Edit this ${cfg.label.replace(/s$/, '')} in New Sale`}>
                              <IconButton size="small" color="secondary" onClick={() => onEditInNewSale(ord)}>
                                <EditIcon fontSize="small" />
                              </IconButton>
                            </Tooltip>
                          )}

                          <Tooltip title="Update payment / delivery status">
                            <IconButton size="small" color="info" onClick={() => openEditDialog(ord)}>
                              <UpdateStatusIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>

                          {docView === 'ORDER' && !isDelivered && (
                            <Tooltip title="Mark as Delivered">
                              <IconButton size="small" color="success" onClick={() => markDelivered(ord)}>
                                <MarkDeliveredIcon fontSize="small" />
                              </IconButton>
                            </Tooltip>
                          )}

                          <Tooltip title={docView === 'ORDER' ? 'View Order Pipeline Details' : 'View Details'}>
                            <IconButton
                              size="small"
                              color="primary"
                              onClick={() => { setSelectedOrder(ord); setDetailModalOpen(true); }}
                            >
                              <ViewIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>

                          {docView === 'ORDER' ? (
                            <Tooltip title="Print Order / Rx — order bill with frame + lens, prescription and payment summary">
                              <IconButton size="small" color="primary" data-print-order-rx={ord.id} aria-label="Print Order / Rx" onClick={() => printOrderRx(ord)}>
                                <PrintIcon fontSize="small" />
                              </IconButton>
                            </Tooltip>
                          ) : (
                            <Tooltip title={docView === 'QUOTATION' ? 'Print Quotation' : 'Print Invoice'}>
                              <IconButton size="small" color="inherit" data-print-invoice={ord.id} aria-label={docView === 'QUOTATION' ? 'Print Quotation' : 'Print Invoice'} onClick={() => {
                                // The print dialog (preview, Show Prescription ON/OFF on a Tax
                                // Invoice, Print / Save PDF) — the print starts from there, so a
                                // choice made in it applies. Without a dialog, print straight away.
                                if (onPrintInvoice) onPrintInvoice(ord);
                                else printSalesInvoiceReceipt(ord, undefined, billDocType);
                              }}>
                                <PrintIcon fontSize="small" />
                              </IconButton>
                            </Tooltip>
                          )}

                          {docView !== 'QUOTATION' && (
                            <OrderPrintActions order={ord} onChanged={onOrderStatusChanged} showChip={docView === 'ORDER'} />
                          )}

                          <Tooltip title="Download PDF">
                            <IconButton size="small" color="error" onClick={() => downloadPdfInvoice(ord, billDocType)}>
                              <PdfIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>

                          <Tooltip title={isDelivered ? 'Send Delivered WhatsApp (receipt PDF + delivery message)' : `Send ${cfg.label.replace(/s$/, '')} Receipt to WhatsApp`}>
                            <IconButton size="small" color="success" onClick={() => openWhatsApp(ord, isDelivered ? 'delivered' : 'saved')}>
                              <WhatsAppIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>

                          <DeleteActionButton
                            docType="sales.document" id={String(ord.id)} number={ord.invoiceNumber || ''}
                            party={custName || ''} label={cfg.label.replace(/s$/, '')}
                            title={ord.docStatus === 'CANCELLED' ? 'Delete (cancelled)' : 'Delete / Void'}
                            onDone={(res) => onDocumentsDeleted?.([{ id: ord.id, removed: res.removed, new_status: res.new_status }])}
                            onLocalDelete={() => onDocumentsDeleted?.([{ id: ord.id, removed: true, serverChanged: false }])}
                          />
                        </Stack>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </TableContainer>
        )}
        {!loading && filteredOrders.length > rowsPerPage && (
          <TablePagination
            component="div"
            count={filteredOrders.length}
            page={safePage}
            onPageChange={(_, p) => setPage(p)}
            rowsPerPage={rowsPerPage}
            rowsPerPageOptions={ROWS_PER_PAGE_OPTIONS}
            onRowsPerPageChange={(e) => { setRowsPerPage(parseInt(e.target.value, 10)); setPage(0); }}
          />
        )}
      </Card>
      </>)}

      {/* Order Pipeline & Job Slip Modal */}
      {selectedOrder && (
        <Dialog open={detailModalOpen} onClose={() => setDetailModalOpen(false)} maxWidth="md" fullWidth PaperProps={{ sx: { borderRadius: 3 } }}>
          <DialogTitle sx={{ fontWeight: 800, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <LabIcon color="primary" /> {docView === 'ORDER' ? 'Optical Order Job Slip & Tracking' : `${cfg.label.replace(/s$/, '')} Details`} — {selectedOrder.invoiceNumber || selectedOrder.id}
            </Box>
            <Chip
              label={docView === 'ORDER' ? selDelivery.label : selPay.label}
              color={docView === 'ORDER' ? selDelivery.color : selPay.color}
              sx={{ fontWeight: 700 }}
            />
          </DialogTitle>

          <Divider />

          <DialogContent sx={{ py: 3 }}>
            {docView === 'ORDER' && (
              <>
                <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 2 }}>
                  Optical Laboratory Workflow Stepper
                </Typography>
                <Stepper activeStep={getStageIndex(selectedOrder.status)} alternativeLabel sx={{ mb: 4 }}>
                  {labStages.map((stage) => (
                    <Step key={stage}>
                      <StepLabel>
                        <Typography variant="caption" fontWeight={700}>{stage}</Typography>
                      </StepLabel>
                    </Step>
                  ))}
                </Stepper>
              </>
            )}

            {/* Customer & Prescription Details */}
            <Grid container spacing={2.5} sx={{ mb: 3 }}>
              <Grid item xs={12} sm={6}>
                <Card variant="outlined" sx={{ p: 2, borderRadius: 2 }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>CUSTOMER DETAILS</Typography>
                  <Typography variant="subtitle1" fontWeight={800}>{rowCustomerName(selectedOrder) || 'Walk-in (no name)'}</Typography>
                  <Typography variant="body2" color="text.secondary">Phone: {selectedOrder.phone || '—'}</Typography>
                  <Typography variant="body2" color="text.secondary">Date: {selectedOrder.date}</Typography>
                </Card>
              </Grid>

              <Grid item xs={12} sm={6}>
                <Card variant="outlined" sx={{ p: 2, borderRadius: 2 }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>PRESCRIBED SPECTACLE ITEMS</Typography>
                  <Typography variant="body2" fontWeight={800} color="primary.main">👓 {selLines.frame || '—'}</Typography>
                  <Typography variant="body2" fontWeight={800} color="success.main">🔍 {selLines.lens || '—'}</Typography>
                  {!selLines.frame && !selLines.lens && selLines.summary && (
                    <Typography variant="caption" color="text.secondary" display="block">{selLines.summary}</Typography>
                  )}
                  <Typography variant="subtitle1" fontWeight={900} sx={{ mt: 0.5 }}>
                    Total: {currencyPrefix()}{inr(selPay.net)}
                  </Typography>
                  <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 0.5 }}>
                    <Chip label={selPay.label} size="small" color={selPay.color} sx={{ fontWeight: 700 }} />
                    <Typography variant="caption" color="text.secondary">
                      Paid {currencyPrefix()}{inr(selPay.paid)} · Balance {currencyPrefix()}{inr(selPay.balance)}
                    </Typography>
                  </Stack>
                </Card>
              </Grid>
            </Grid>

            {/* Frame from stock + lens on order: one order now, one invoice when the lens is in. */}
            {docView === 'ORDER' && (() => {
              const mix = mixFor(selectedOrder);
              return mix && (
                <Alert severity={mix.tone} sx={{ mb: 2.5, borderRadius: 2 }} data-mixed-order-indicator>
                  <Typography variant="body2" fontWeight={800}>{mix.message}</Typography>
                  <Typography variant="caption" color="text.secondary">
                    The frame is held from stock (not deducted yet); only the lens is ordered from the supplier.
                    Convert to Invoice bills both on one invoice, deducts the stock and carries the advance forward.
                  </Typography>
                </Alert>
              );
            })()}

            {/* Convert / Advance Controls */}
            {docView === 'ORDER' && (
              <Box sx={{ p: 2.5, bgcolor: '#f8fafc', borderRadius: 2.5, border: '1px solid', borderColor: 'divider', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
                <Box>
                  <Typography variant="subtitle2" fontWeight={800}>Optical Lab Status Control</Typography>
                  <Typography variant="caption" color="text.secondary">Advance this order to the next stage, or bill it as a tax invoice.</Typography>
                </Box>
                <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                  <Button
                    variant="outlined"
                    color="secondary"
                    startIcon={<UpdateStatusIcon />}
                    onClick={() => { setDetailModalOpen(false); openEditDialog(selectedOrder); }}
                    sx={{ borderRadius: 2, textTransform: 'none', fontWeight: 700 }}
                  >
                    Update Details
                  </Button>
                  <Button
                    variant="outlined"
                    color="success"
                    startIcon={<ConvertIcon />}
                    onClick={() => { setDetailModalOpen(false); handleConvert(selectedOrder, 'INVOICE'); }}
                    sx={{ borderRadius: 2, textTransform: 'none', fontWeight: 700 }}
                  >
                    Convert to Invoice
                  </Button>
                  {selectedOrder.status !== 'Delivered' ? (
                    <Button
                      variant="contained"
                      color="success"
                      startIcon={<MarkDeliveredIcon />}
                      onClick={() => markDelivered(selectedOrder)}
                      sx={{ borderRadius: 2, textTransform: 'none', fontWeight: 700 }}
                    >
                      Mark Delivered
                    </Button>
                  ) : (
                    <Button
                      variant="contained"
                      color="success"
                      startIcon={<WhatsAppIcon />}
                      onClick={() => { setDetailModalOpen(false); openWhatsApp(selectedOrder, 'delivered'); }}
                      sx={{ borderRadius: 2, textTransform: 'none', fontWeight: 700 }}
                    >
                      Send Delivered WhatsApp
                    </Button>
                  )}
                  <Button
                    variant="contained"
                    color="secondary"
                    startIcon={<LabIcon />}
                    onClick={() => handleAdvanceStatus(selectedOrder.id, selectedOrder.status)}
                    sx={{ borderRadius: 2, textTransform: 'none', fontWeight: 700 }}
                  >
                    Advance Lab Stage
                  </Button>
                </Stack>
              </Box>
            )}

            {docView === 'QUOTATION' && (
              <Box sx={{ p: 2.5, bgcolor: '#f8fafc', borderRadius: 2.5, border: '1px solid', borderColor: 'divider', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
                <Box>
                  <Typography variant="subtitle2" fontWeight={800}>Quotation Conversion</Typography>
                  <Typography variant="caption" color="text.secondary">Turn this accepted estimate into a lab order or a tax invoice.</Typography>
                </Box>
                <Stack direction="row" spacing={1}>
                  <Button variant="outlined" color="primary" startIcon={<ConvertIcon />}
                    onClick={() => { setDetailModalOpen(false); handleConvert(selectedOrder, 'ORDER'); }}
                    sx={{ borderRadius: 2, textTransform: 'none', fontWeight: 700 }}>
                    Convert to Order
                  </Button>
                  <Button variant="contained" color="success" startIcon={<ConvertIcon />}
                    onClick={() => { setDetailModalOpen(false); handleConvert(selectedOrder, 'INVOICE'); }}
                    sx={{ borderRadius: 2, textTransform: 'none', fontWeight: 700 }}>
                    Convert to Invoice
                  </Button>
                </Stack>
              </Box>
            )}

            {isReversedInvoice(selectedOrder) && <ConvertInvoiceToOrder invoiceId={selectedOrder.id} />}
            {docView !== 'QUOTATION' && !isReversedInvoice(selectedOrder) && renderPaymentBlock(selectedOrder, onOpenRecordPayment)}
          </DialogContent>

          <DialogActions sx={{ p: 2.5 }}>
            {onEditInNewSale && !isReversedInvoice(selectedOrder) && (
              <Button
                variant="outlined" color="secondary" startIcon={<EditIcon />}
                onClick={() => { setDetailModalOpen(false); onEditInNewSale(selectedOrder); }}
              >
                Edit in New Sale
              </Button>
            )}
            <Button variant="outlined" startIcon={<PrintIcon />}
              onClick={() => (docView === 'ORDER' ? printOrderRx(selectedOrder) : printSalesInvoiceReceipt(selectedOrder, undefined, billDocType))}>
              Print {docView === 'QUOTATION' ? 'Quotation' : docView === 'ORDER' ? 'Order / Rx' : 'Invoice'}
            </Button>
            <Button variant="contained" onClick={() => setDetailModalOpen(false)}>
              Close
            </Button>
          </DialogActions>
        </Dialog>
      )}

      {/* Receipt PDF + message on WhatsApp (row button, Convert to Invoice, Mark Delivered) */}
      <SalesWhatsAppDialog
        open={Boolean(waDialog)}
        doc={waDialog?.doc || null}
        event={waDialog?.event}
        autoSend={Boolean(waDialog?.autoSend)}
        onPrint={(doc) => printSalesInvoiceReceipt(doc, undefined, 'SALES_INVOICE')}
        onClose={() => setWaDialog(null)}
      />

      {/* Full-edit Update dialog */}
      {editTarget && (
        <UpdateDocumentDialog
          open={editOpen}
          docView={docTypeOf(editTarget)}
          doc={editTarget}
          fullDoc={editFullDoc}
          onPaymentsChanged={(history) => onPaymentsChanged?.(editTarget, history)}
          onConvertedToOrder={(result) => {
            onConvertedToOrder?.(editTarget, result);
            setEditOpen(false); setEditTarget(null); setEditFullDoc(null);
          }}
          onClose={() => { setEditOpen(false); setEditTarget(null); setEditFullDoc(null); }}
          onSave={(patch) => {
            onUpdateDocument?.(editTarget, patch);
            setEditOpen(false); setEditTarget(null); setEditFullDoc(null);
          }}
        />
      )}
    </Box>
  );
}

// Small "record payment" prompt shown inside the Order / Invoice detail modal. The receipt is
// recorded against this bill, so its Total Paid and badge move with it.
function renderPaymentBlock(order, onOpenRecordPayment) {
  const pay = rowPayment(order);
  if (pay.key === 'PAID') {
    return (
      <Box sx={{ mt: 2, p: 2.5, bgcolor: '#f0fdf4', borderRadius: 2.5, border: '1px solid', borderColor: 'success.light' }}>
        <Typography variant="subtitle2" fontWeight={800} color="success.main">
          Settled in full — {currencyPrefix()}{inr(pay.paid)} paid
        </Typography>
      </Box>
    );
  }
  return (
    <Box sx={{ mt: 2, p: 2.5, bgcolor: '#fffbeb', borderRadius: 2.5, border: '1px solid', borderColor: 'warning.light', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
      <Box>
        <Typography variant="subtitle2" fontWeight={800}>{pay.label} — {currencyPrefix()}{inr(pay.balance)} outstanding</Typography>
        <Typography variant="caption" color="text.secondary">
          Paid {currencyPrefix()}{inr(pay.paid)} of {currencyPrefix()}{inr(pay.net)}.
        </Typography>
      </Box>
      <Button variant="contained" color="warning" onClick={() => onOpenRecordPayment?.(order)} sx={{ borderRadius: 2, textTransform: 'none', fontWeight: 700 }}>
        Record Payment
      </Button>
    </Box>
  );
}
