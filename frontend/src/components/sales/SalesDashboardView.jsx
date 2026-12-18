import React, { useEffect, useState } from 'react';
import { 
  Box, Grid, Card, CardContent, Typography, Button, 
  Table, TableBody, TableCell, TableContainer, TableHead, 
  TableRow, Paper, Chip, TextField, MenuItem, Stack, 
  InputAdornment, LinearProgress, Divider, Avatar, Tooltip,
  IconButton, Skeleton, TablePagination, Alert
} from '@mui/material';
import { 
  ShoppingCart as SalesIcon,
  TrendingUp as TrendingUpIcon,
  Receipt as InvoiceIcon,
  AccountBalanceWallet as WalletIcon,
  Search as SearchIcon,
  Add as AddIcon,
  PointOfSale as POSIcon,
  Print as PrintIcon,
  Visibility as ViewIcon,
  WhatsApp as WhatsAppIcon,
  LocalShipping as DeliveryIcon,
  CheckCircle as SuccessIcon,
  PendingActions as PendingIcon,
  FilterList as FilterIcon,
  Download as ExportIcon,
  Inbox as EmptyIcon,
  PictureAsPdf as PdfIcon
} from '@mui/icons-material';
import { printSalesInvoiceReceipt, downloadPdfInvoice } from '../../utils/printInvoice';
import { sendInvoiceWhatsApp } from '../../utils/whatsappInvoice';
import {
  rowPayment, rowCustomerName, rowFrameLens, deliveryStatusOf, PAYMENT_STATUSES
} from '../../utils/salesDocStatus';
import { formatCurrency, currencyPrefix } from '../../utils/localeFormat.js';

const inr = (n) => (Number(n) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });

export default function SalesDashboardView({
  orders = [],
  payments = [],
  customers = [],
  onNavigateToNewSale,
  onNavigateToPos,
  onOpenRecordPayment,
  onViewOrderDetails,
  onPrintInvoice,
  // True until the database's invoices have arrived — figures show placeholders, not ₹0.00.
  loading = false,
  loadError = ''
}) {
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('All');
  const [page, setPage] = useState(0);
  const [rowsPerPage, setRowsPerPage] = useState(50);
  useEffect(() => { setPage(0); }, [searchQuery, statusFilter]);
  // A figure, or a placeholder while the invoices are still loading.
  const pageOf = (count) => Math.min(page, Math.max(0, Math.ceil(count / rowsPerPage) - 1));
  const figure = (value) => (loading ? <Skeleton variant="text" width="70%" data-testid="kpi-loading" /> : value);

  // The Sales > Orders section now splits Orders / Invoices / Quotations onto one Invoice
  // table (document_type). The dashboard's revenue/collection figures should only count real
  // tax invoices — not open quotations or unbilled lab orders.
  const invoiceRows = orders.filter(o => ((o.documentType || o.docType || 'INVOICE').toUpperCase()) === 'INVOICE');

  // Real Database calculations (strictly from passed orders array) — net payable and Total Paid
  // per bill, the same figures and Paid / Partially Paid / Unpaid rule as Sales > Orders.
  const invoicePayments = invoiceRows.map(rowPayment);
  const totalRevenue = invoicePayments.reduce((sum, p) => sum + p.net, 0);
  const totalInvoices = invoiceRows.length;
  const avgOrderValue = totalInvoices > 0 ? Math.round(totalRevenue / totalInvoices) : 0;
  const pendingCollections = invoicePayments.filter(p => p.key !== 'PAID').length;

  // Filtered orders list from database
  const filteredOrders = invoiceRows.filter(o => {
    const q = searchQuery.trim().toLowerCase();
    const { frame, lens, summary } = rowFrameLens(o);
    const matchesSearch = !q || [rowCustomerName(o), o.invoiceNumber, o.id, frame, lens, summary]
      .some(v => v && String(v).toLowerCase().includes(q));
    const matchesStatus = statusFilter === 'All' || rowPayment(o).key === statusFilter;
    return matchesSearch && matchesStatus;
  });

  return (
    <Box>
      {/* Sales Dashboard Title & Quick Action Bar */}
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 3.5, flexWrap: 'wrap', gap: 2 }}>
        <Box>
          <Typography variant="h4" sx={{ fontWeight: 800, color: 'primary.main', display: 'flex', alignItems: 'center', gap: 1.5 }}>
            <SalesIcon sx={{ fontSize: 36 }} /> Optical Sales Dashboard
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Connected to Database • Real-time invoice records, sales analytics, and revenue monitoring.
          </Typography>
        </Box>

        <Stack direction="row" spacing={1.5} flexWrap="wrap">
          <Button
            variant="outlined"
            color="primary"
            startIcon={<WalletIcon />}
            onClick={onOpenRecordPayment}
            sx={{ borderRadius: 2.5, textTransform: 'none', fontWeight: 600 }}
          >
            Record Customer Due
          </Button>

          <Button
            variant="contained"
            color="secondary"
            startIcon={<POSIcon />}
            onClick={onNavigateToPos}
            sx={{ borderRadius: 2.5, textTransform: 'none', fontWeight: 700 }}
          >
            POS Express Billing
          </Button>

          <Button
            variant="contained"
            color="primary"
            startIcon={<AddIcon />}
            onClick={onNavigateToNewSale}
            sx={{ borderRadius: 2.5, textTransform: 'none', fontWeight: 700, px: 3 }}
          >
            + Create New Order
          </Button>
        </Stack>
      </Box>

      {/* KPI Cards Row */}
      <Grid container spacing={2.5} sx={{ mb: 4 }}>
        {/* Total Revenue */}
        <Grid item xs={12} sm={6} md={3}>
          <Card elevation={0} sx={{ p: 2.5, border: '1px solid', borderColor: 'divider', borderRadius: 3, bgcolor: 'background.paper' }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', mb: 1 }}>
              <Typography variant="caption" fontWeight={700} color="text.secondary" sx={{ textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Total Revenue
              </Typography>
              <Avatar sx={{ bgcolor: 'rgba(37, 99, 235, 0.1)', color: 'primary.main', width: 38, height: 38 }}>
                <TrendingUpIcon fontSize="small" />
              </Avatar>
            </Box>
            <Typography variant="h4" fontWeight={900} sx={{ letterSpacing: '-0.02em' }}>
              {figure(formatCurrency(totalRevenue))}
            </Typography>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 1 }}>
              <Chip 
                label={loading ? 'Loading…' : totalInvoices > 0 ? `${totalInvoices} Orders in DB` : 'Database Empty'} 
                size="small" 
                color={totalInvoices > 0 ? 'success' : 'default'} 
                sx={{ height: 20, fontSize: '0.65rem', fontWeight: 700 }} 
              />
              <Typography variant="caption" color="text.secondary">Gross Sales</Typography>
            </Box>
          </Card>
        </Grid>

        {/* Total Invoices */}
        <Grid item xs={12} sm={6} md={3}>
          <Card elevation={0} sx={{ p: 2.5, border: '1px solid', borderColor: 'divider', borderRadius: 3, bgcolor: 'background.paper' }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', mb: 1 }}>
              <Typography variant="caption" fontWeight={700} color="text.secondary" sx={{ textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Invoices / Orders
              </Typography>
              <Avatar sx={{ bgcolor: 'rgba(16, 185, 129, 0.1)', color: '#059669', width: 38, height: 38 }}>
                <InvoiceIcon fontSize="small" />
              </Avatar>
            </Box>
            <Typography variant="h4" fontWeight={900} sx={{ letterSpacing: '-0.02em' }}>
              {figure(totalInvoices)}
            </Typography>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 1 }}>
              <Chip label={totalInvoices > 0 ? "Live Database" : "0 Records"} size="small" color="info" sx={{ height: 20, fontSize: '0.65rem', fontWeight: 700 }} />
              <Typography variant="caption" color="text.secondary">Sales Count</Typography>
            </Box>
          </Card>
        </Grid>

        {/* Average Order Value */}
        <Grid item xs={12} sm={6} md={3}>
          <Card elevation={0} sx={{ p: 2.5, border: '1px solid', borderColor: 'divider', borderRadius: 3, bgcolor: 'background.paper' }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', mb: 1 }}>
              <Typography variant="caption" fontWeight={700} color="text.secondary" sx={{ textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Avg Order Value (AOV)
              </Typography>
              <Avatar sx={{ bgcolor: 'rgba(168, 85, 247, 0.1)', color: 'secondary.main', width: 38, height: 38 }}>
                <POSIcon fontSize="small" />
              </Avatar>
            </Box>
            <Typography variant="h4" fontWeight={900} sx={{ letterSpacing: '-0.02em' }}>
              {figure(formatCurrency(avgOrderValue))}
            </Typography>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 1 }}>
              <Typography variant="caption" color="text.secondary">Per Customer Invoice</Typography>
            </Box>
          </Card>
        </Grid>

        {/* Collections / Dues */}
        <Grid item xs={12} sm={6} md={3}>
          <Card elevation={0} sx={{ p: 2.5, border: '1px solid', borderColor: 'divider', borderRadius: 3, bgcolor: 'background.paper' }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', mb: 1 }}>
              <Typography variant="caption" fontWeight={700} color="text.secondary" sx={{ textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Pending Collections
              </Typography>
              <Avatar sx={{ bgcolor: 'rgba(245, 158, 11, 0.1)', color: 'warning.main', width: 38, height: 38 }}>
                <PendingIcon fontSize="small" />
              </Avatar>
            </Box>
            <Typography variant="h4" fontWeight={900} sx={{ letterSpacing: '-0.02em', color: pendingCollections > 0 ? 'warning.main' : 'text.primary' }}>
              {figure(`${pendingCollections} ${pendingCollections === 1 ? 'Order' : 'Orders'}`)}
            </Typography>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 1 }}>
              <Typography variant="caption" color="text.secondary">Unpaid / Partial due invoices</Typography>
            </Box>
          </Card>
        </Grid>
      </Grid>

      {/* Database Sales List Table / Empty State */}
      <Card elevation={0} sx={{ p: 3, border: '1px solid', borderColor: 'divider', borderRadius: 3 }}>
        <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 3, flexWrap: 'wrap', gap: 2 }}>
          <Box>
            <Typography variant="h6" fontWeight={800}>
              Sales Database Records ({filteredOrders.length})
            </Typography>
            <Typography variant="body2" color="text.secondary">
              Review saved invoices, customer details, optical frame & lens specs, and payment status.
            </Typography>
          </Box>

          <Stack direction="row" spacing={1.5} flexWrap="wrap">
            <TextField
              size="small"
              placeholder="Search by Invoice, Customer, Frame..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              InputProps={{
                startAdornment: <InputAdornment position="start"><SearchIcon color="action" fontSize="small" /></InputAdornment>,
                sx: { borderRadius: 2, width: 260 }
              }}
            />

            <TextField
              select
              size="small"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              sx={{ minWidth: 160, '& .MuiSelect-select': { borderRadius: 2 } }}
            >
              <MenuItem value="All">All Payment Statuses</MenuItem>
              {Object.values(PAYMENT_STATUSES).map(s => (
                <MenuItem key={s.key} value={s.key}>{s.label}</MenuItem>
              ))}
            </TextField>
          </Stack>
        </Box>

        {loadError && !loading && (
          <Alert severity="error" sx={{ mb: 2 }}>
            Could not load the saved invoices from the database — {loadError}. Only this device's copies are shown.
          </Alert>
        )}
        {loading ? (
          <Box data-testid="dashboard-loading">
            {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} variant="rounded" height={44} sx={{ mb: 1 }} />)}
          </Box>
        ) : filteredOrders.length === 0 ? (
          /* Empty Database State */
          <Box sx={{ p: 6, textAlign: 'center', bgcolor: 'action.hover', border: '2px dashed', borderColor: 'divider', borderRadius: 3 }}>
            <Avatar sx={{ mx: 'auto', bgcolor: 'primary.main', width: 56, height: 56, mb: 2 }}>
              <EmptyIcon sx={{ fontSize: 32 }} />
            </Avatar>
            <Typography variant="h6" fontWeight={800} gutterBottom>
              Sales Database is Currently Empty
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ maxWidth: 480, mx: 'auto', mb: 3 }}>
              No sales invoices or optical orders have been entered in the database yet. Click below to enter values via <strong>POS Express Billing</strong> or <strong>+ Create New Order</strong>.
            </Typography>
            <Stack direction="row" spacing={2} justifyContent="center" flexWrap="wrap">
              <Button
                variant="contained"
                color="primary"
                startIcon={<AddIcon />}
                onClick={onNavigateToNewSale}
                sx={{ borderRadius: 2.5, textTransform: 'none', fontWeight: 700, px: 3 }}
              >
                + Create First Sale
              </Button>
              <Button
                variant="contained"
                color="secondary"
                startIcon={<POSIcon />}
                onClick={onNavigateToPos}
                sx={{ borderRadius: 2.5, textTransform: 'none', fontWeight: 700 }}
              >
                POS Express Billing
              </Button>
            </Stack>
          </Box>
        ) : (
          /* Real Database Orders Table */
          <TableContainer component={Paper} elevation={0} sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 2.5 }}>
            <Table>
              <TableHead sx={{ bgcolor: 'action.hover' }}>
                <TableRow>
                  <TableCell sx={{ fontWeight: 800 }}>Invoice #</TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Date</TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Customer Name</TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Frame & Lens Details</TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Total Amount</TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Payment Status</TableCell>
                  <TableCell sx={{ fontWeight: 800 }}>Order Status</TableCell>
                  <TableCell sx={{ fontWeight: 800, textAlign: 'right' }}>Actions</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {filteredOrders.slice(pageOf(filteredOrders.length) * rowsPerPage, (pageOf(filteredOrders.length) + 1) * rowsPerPage).map((ord) => {
                  const custName = rowCustomerName(ord);
                  const matchedCust = customers.find(c => (c.id && c.id === ord.customerId) || (custName && c.name && c.name.toLowerCase() === custName.toLowerCase()));
                  const rawPhone = ord.phone || ord.customer_phone || matchedCust?.phone || '';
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
                    <TableRow key={ord.id} hover>
                      <TableCell sx={{ fontWeight: 800, color: 'primary.main' }}>
                        {ord.invoiceNumber || ord.id}
                      </TableCell>
                      <TableCell sx={{ fontSize: '0.85rem' }}>{ord.date}</TableCell>
                      <TableCell>
                        {custName ? (
                          <Typography variant="subtitle2" fontWeight={800}>{custName}</Typography>
                        ) : (
                          <Typography variant="subtitle2" fontWeight={700} color="text.secondary" sx={{ fontStyle: 'italic' }}>
                            Walk-in (no name)
                          </Typography>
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
                                {summary || 'No items'}
                              </Typography>
                            )}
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
                        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.3, whiteSpace: 'nowrap' }}>
                          Paid {currencyPrefix()}{inr(pay.paid)}{pay.balance > 0 ? ` · Due ${currencyPrefix()}${inr(pay.balance)}` : ''}
                          {ord.paymentMethod ? ` · ${ord.paymentMethod}` : ''}
                        </Typography>
                      </TableCell>
                      <TableCell>
                        <Chip
                          label={delivery.label}
                          size="small"
                          color={delivery.color}
                          variant={isDelivered ? 'filled' : 'outlined'}
                          icon={isDelivered ? <SuccessIcon fontSize="small" /> : <DeliveryIcon fontSize="small" />}
                          sx={{ fontWeight: 700, fontSize: '0.72rem' }}
                        />
                      </TableCell>
                      <TableCell align="right">
                        <Stack direction="row" spacing={1} justifyContent="flex-end">
                          <Tooltip title="View Detailed Invoice">
                            <IconButton size="small" color="primary" onClick={() => onViewOrderDetails?.(ord)}>
                              <ViewIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                          <Tooltip title="Print Invoice Receipt">
                            <IconButton size="small" color="inherit" onClick={() => {
                              if (onPrintInvoice) onPrintInvoice(ord);
                              printSalesInvoiceReceipt(ord);
                            }}>
                              <PrintIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                          <Tooltip title="Download PDF Invoice Receipt">
                            <IconButton size="small" color="error" onClick={() => downloadPdfInvoice(ord)}>
                              <PdfIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                          <Tooltip title="Send WhatsApp Invoice Receipt">
                            <IconButton size="small" color="success" onClick={() => sendInvoiceWhatsApp(ord)}>
                              <WhatsAppIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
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
            page={pageOf(filteredOrders.length)}
            onPageChange={(_, p) => setPage(p)}
            rowsPerPage={rowsPerPage}
            rowsPerPageOptions={[25, 50, 100]}
            onRowsPerPageChange={(e) => { setRowsPerPage(parseInt(e.target.value, 10)); setPage(0); }}
          />
        )}
      </Card>
    </Box>
  );
}
