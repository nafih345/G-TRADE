// Reports hub: four category hubs, each a list of reports on real records (no browser-cached
// copies, no estimated figures). Plain reports leave tax out; the tax figures live in the
// dedicated tax report. Finance reports follow the client's books tier (Accounts or Financial).
import React, { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Alert, Avatar, Box, Card, Chip, CircularProgress, Grid, Paper, Stack, Typography } from '@mui/material';
import {
  BarChart as SalesReportIcon, ShoppingCart as PurchaseReportIcon, Inventory2 as StockReportIcon, People as CustomerReportIcon,
  Visibility as EyeTestReportIcon, ReceiptLong as BillIcon, AccountBalanceWallet as LedgerIcon, MoneyOff as ExpenseIcon,
  Payment as PaymentIcon, Assessment as StatementIcon, RequestQuote as GstIcon, AttachMoney as ProfitIcon,
  ContentPaste as DayBookIcon, ReportProblem as DamagedIcon, PendingActions as PendingIcon, Analytics as AnalyticsIcon,
  Category as CategoryIcon, Today as DailyIcon, CalendarMonth as MonthIcon, LocalHospital as ClinicIcon, Timeline as UsageIcon,
} from '@mui/icons-material';
import { useAuth } from '../context/AuthContext';
import { canOpenModule } from '../utils/moduleAccess';
import { getTaxLabel } from '../utils/localeFormat.js';
import ReturnsReportSection from '../components/returns/ReturnsReportSection';

const SalesComprehensiveReport = lazy(() => import('../components/reports/SalesComprehensiveReport'));
const EyeTestClinicalReport = lazy(() => import('../components/reports/EyeTestClinicalReport'));
const fromModule = (loader, name) => lazy(() => loader().then((m) => ({ default: m[name] })));
const sales = () => import('../components/reports/SalesSummaryReports');
const ops = () => import('../components/reports/OperationsReports');
const DailySalesSummary = fromModule(sales, 'DailySalesSummary');
const MonthlySalesSummary = fromModule(sales, 'MonthlySalesSummary');
const TaxSalesReport = fromModule(sales, 'TaxSalesReport');
const SaleItemsProfit = fromModule(sales, 'SaleItemsProfit');
const BillWiseProfit = fromModule(sales, 'BillWiseProfit');
const CustomerSalesLedger = fromModule(sales, 'CustomerSalesLedger');
const SalesPendingReport = fromModule(sales, 'SalesPendingReport');
const CategoryRevenueReport = fromModule(sales, 'CategoryRevenueReport');
const PurchaseRegisterReport = fromModule(ops, 'PurchaseRegisterReport');
const StockMovementReport = fromModule(ops, 'StockMovementReport');
const StockStatementReport = fromModule(ops, 'StockStatementReport');
const ClinicalBillingReport = fromModule(ops, 'ClinicalBillingReport');
// Books — Accounts tier
const ExpenseReport = lazy(() => import('../components/accounts/ExpenseReport'));
const VoucherReport = lazy(() => import('../components/accounts/VoucherReport'));
const OutstandingReport = lazy(() => import('../components/accounts/OutstandingReport'));
const TransactionReport = lazy(() => import('../components/accounts/TransactionReport'));
const ProfitLossStatement = lazy(() => import('../components/accounts/ProfitLossStatement'));
// Books — Financial tier
const DayBookPanel = lazy(() => import('../components/financial/DayBook'));
const CashbookPanel = lazy(() => import('../components/financial/Cashbook'));
const BankBookPanel = lazy(() => import('../components/financial/BankBook'));
const FinancialStatements = lazy(() => import('../components/financial/FinancialStatements'));

// One report failing to render must not blank the whole hub (and the other reports with it).
class ReportBoundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error) { console.error('Report failed to render:', error); }
  render() {
    if (this.state.error) {
      return <Alert severity="error">This report could not be shown. Reload the page and try again; if it keeps happening, tell your administrator.</Alert>;
    }
    return this.props.children;
  }
}

const BooksMissing = () => (
  <Alert severity="info">Finance reports come from the books. Your plan doesn't include Accounts or Financial Management, so there is nothing to show here.</Alert>
);

function financeReports(user) {
  if (canOpenModule(user, 'accounts')) {
    return [
      { id: 'day-book', name: 'Cash & Bank Transactions', icon: <DayBookIcon />, render: () => <TransactionReport /> },
      { id: 'receipt', name: 'Receipts (Money In)', icon: <PaymentIcon />, render: () => <VoucherReport key="RV" voucher="RV" /> },
      { id: 'payment', name: 'Payments (Money Out)', icon: <PaymentIcon />, render: () => <VoucherReport key="PV" voucher="PV" /> },
      { id: 'expense', name: 'Expense Report', icon: <ExpenseIcon />, render: () => <ExpenseReport /> },
      { id: 'receivables', name: 'Receivables (Customers)', icon: <StatementIcon />, render: () => <OutstandingReport key="receivable" side="receivable" /> },
      { id: 'payables', name: 'Payables (Suppliers)', icon: <StatementIcon />, render: () => <OutstandingReport key="payable" side="payable" /> },
      { id: 'profit', name: 'Profit & Loss', icon: <ProfitIcon />, render: () => <ProfitLossStatement /> },
    ];
  }
  if (canOpenModule(user, 'financial')) {
    return [
      { id: 'day-book', name: 'Day Book', icon: <DayBookIcon />, render: () => <DayBookPanel /> },
      { id: 'cash-book', name: 'Cash Book', icon: <LedgerIcon />, render: () => <CashbookPanel /> },
      { id: 'bank-book', name: 'Bank Book', icon: <LedgerIcon />, render: () => <BankBookPanel /> },
      { id: 'profit', name: 'Profit & Loss', icon: <ProfitIcon />, render: () => <FinancialStatements key="pl" defaultType="profit_loss" /> },
    ];
  }
  return [{ id: 'day-book', name: 'Finance', icon: <LedgerIcon />, render: () => <BooksMissing /> }];
}

function buildCategories(user) {
  const supplierStatement = canOpenModule(user, 'accounts')
    ? () => <OutstandingReport key="payable" side="payable" />
    : canOpenModule(user, 'financial') ? () => <FinancialStatements key="sub" defaultType="sub_ledgers" /> : () => <BooksMissing />;
  return [
    {
      id: 'sales', title: 'Sales & Revenue Hub', subtitle: 'Daily and monthly sales, payments, discounts, profit and pending balances',
      icon: <SalesReportIcon />, color: '#2563eb', bgColor: '#dbeafe',
      reports: [
        { id: 'sales-overview', name: 'Sales Ledger', icon: <SalesReportIcon />, render: () => <SalesComprehensiveReport /> },
        { id: 'daily-sales', name: 'Daily Sales Summary', icon: <DailyIcon />, render: () => <DailySalesSummary /> },
        { id: 'monthly-sales', name: 'Monthly Sales Summary', icon: <MonthIcon />, render: () => <MonthlySalesSummary /> },
        { id: 'sale-items-profit', name: 'Sale Items Profit', icon: <ProfitIcon />, render: () => <SaleItemsProfit /> },
        { id: 'bill-wise-profit', name: 'Bill wise Sales Profit', icon: <ProfitIcon />, render: () => <BillWiseProfit /> },
        { id: 'customers-sales', name: 'Customer Sales Ledger & Balances', icon: <CustomerReportIcon />, render: () => <CustomerSalesLedger /> },
        { id: 'sales-pending', name: 'Sales Pending Report', icon: <PendingIcon />, render: () => <SalesPendingReport /> },
        { id: 'category-sales', name: 'Category Revenue', icon: <CategoryIcon />, render: () => <CategoryRevenueReport /> },
        { id: 'gst-sales', get name() { return `${getTaxLabel()} - Sales Report`; }, icon: <GstIcon />, render: () => <TaxSalesReport /> },
      ],
    },
    {
      id: 'purchases', title: 'Purchases & Inventory Hub', subtitle: 'Purchase bills, items bought, stock statement with opening stock, movement, daily usage and damaged stock',
      icon: <PurchaseReportIcon />, color: '#10b981', bgColor: '#d1fae5',
      reports: [
        { id: 'purchase-bills', name: 'Purchase Register', icon: <BillIcon />, render: () => <><PurchaseRegisterReport mode="bills" /><Box sx={{ mt: 3 }}><ReturnsReportSection kind="purchase" /></Box></> },
        { id: 'purchase', name: 'Purchased Items', icon: <PurchaseReportIcon />, render: () => <PurchaseRegisterReport mode="items" /> },
        { id: 'stock-statement', name: 'Stock Statement (Opening · Purchases · Sales · Valuation)', icon: <StockReportIcon />, render: () => <StockStatementReport /> },
        { id: 'stock', name: 'Item Stock Movement', icon: <StockReportIcon />, render: () => <StockMovementReport key="items" view="items" /> },
        { id: 'daily-usage', name: 'Daily Stock Usage', icon: <UsageIcon />, render: () => <StockMovementReport key="days" view="days" /> },
        { id: 'damaged-items', name: 'Damaged Items Report', icon: <DamagedIcon />, render: () => <StockMovementReport key="damaged" view="damaged" /> },
      ],
    },
    {
      id: 'finance', title: 'Finance & Expenses Hub', subtitle: 'Money in and out by cash and bank, expenses, receivables and payables',
      icon: <LedgerIcon />, color: '#7c3aed', bgColor: '#ede9fe', reports: financeReports(user),
    },
    {
      id: 'clinical', title: 'Clinical & Operations Hub', subtitle: 'Patient visits and eye tests, clinical billing, customers and suppliers',
      icon: <EyeTestReportIcon />, color: '#06b6d4', bgColor: '#cff4fc',
      reports: [
        { id: 'eyetest', name: 'Patient Visits & Eye Tests', icon: <EyeTestReportIcon />, render: () => <EyeTestClinicalReport /> },
        { id: 'clinical-billing', name: 'Clinical Billing', icon: <ClinicIcon />, render: () => <ClinicalBillingReport /> },
        { id: 'customer', name: 'Customer Report', icon: <CustomerReportIcon />, render: () => <CustomerSalesLedger title="Customer Report" /> },
        { id: 'daily-transaction', name: 'Daily Transaction Report', icon: <LedgerIcon />, render: () => <DailySalesSummary title="Daily Transaction Report" /> },
        { id: 'supplier-statement', name: 'Supplier Statement', icon: <StatementIcon />, render: supplierStatement },
      ],
    },
  ];
}

// URL → [category, report]. Old links (Sidebar, bookmarks) keep working.
const ROUTES = [
  ['/reports/eyetest', 'clinical', 'eyetest'],
  ['/reports/customers-sales', 'sales', 'customers-sales'],
  ['/reports/customer', 'clinical', 'customer'],
  ['/reports/supplier-statement', 'clinical', 'supplier-statement'],
  ['/reports/daily-transaction', 'clinical', 'daily-transaction'],
  ['/reports/purchase-bills', 'purchases', 'purchase-bills'],
  ['/reports/purchase', 'purchases', 'purchase'],
  ['/reports/stock-statement', 'purchases', 'stock-statement'],
  ['/reports/stock', 'purchases', 'stock'],
  ['/reports/damaged', 'purchases', 'damaged-items'],
  ['/reports/daily-expense', 'finance', 'expense'],
  ['/reports/expense', 'finance', 'expense'],
  ['/reports/receipt', 'finance', 'receipt'],
  ['/reports/payment', 'finance', 'payment'],
  ['/reports/payables', 'finance', 'payables'],
  ['/reports/receivables', 'finance', 'receivables'],
  ['/reports/profit', 'finance', 'profit'],
  ['/reports/day-book', 'finance', 'day-book'],
  ['/reports/gst-sales', 'sales', 'gst-sales'],
  ['/reports/sale-items-profit', 'sales', 'sale-items-profit'],
  ['/reports/bill-wise-profit', 'sales', 'bill-wise-profit'],
  ['/reports/sales-pending', 'sales', 'sales-pending'],
];

export default function Reports() {
  const location = useLocation();
  const { user } = useAuth();
  const categories = useMemo(() => buildCategories(user), [user]);
  const [activeCategory, setActiveCategory] = useState('sales');
  const [activeSubReport, setActiveSubReport] = useState('sales-overview');

  useEffect(() => {
    const hit = ROUTES.find(([prefix]) => location.pathname.startsWith(prefix));
    setActiveCategory(hit ? hit[1] : 'sales');
    setActiveSubReport(hit ? hit[2] : 'sales-overview');
  }, [location.pathname]);

  const currentCategory = categories.find((c) => c.id === activeCategory) || categories[0];
  const activeReport = currentCategory.reports.find((r) => r.id === activeSubReport) || currentCategory.reports[0];

  const handleCategoryChange = (catId) => {
    setActiveCategory(catId);
    const cat = categories.find((c) => c.id === catId);
    if (cat?.reports.length) setActiveSubReport(cat.reports[0].id);
  };

  return (
    <Box sx={{ p: { xs: 2, sm: 3, md: 4 }, pb: 8, bgcolor: 'background.default', minHeight: '100vh' }}>
      <Box sx={{ mb: 3 }}>
        <Typography variant="h4" fontWeight={850} color="text.primary" sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <AnalyticsIcon sx={{ color: 'primary.main', fontSize: 36 }} /> Reports
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5, maxWidth: 850 }}>
          Sales, purchases, stock, finance and clinic reports from your saved records. Pick a date or a range in each report; every table ends with a Gross Total.
        </Typography>
      </Box>

      <Grid container spacing={2} sx={{ mb: 3 }}>
        {categories.map((cat) => {
          const isSelected = activeCategory === cat.id;
          return (
            <Grid item xs={12} sm={6} md={3} key={cat.id}>
              <Paper variant="outlined" onClick={() => handleCategoryChange(cat.id)}
                sx={{
                  p: 2, borderRadius: 3.5, cursor: 'pointer', bgcolor: isSelected ? cat.bgColor : '#ffffff',
                  borderColor: isSelected ? cat.color : '#cbd5e1', borderWidth: isSelected ? 2 : 1, transition: 'all 0.2s ease-in-out',
                  boxShadow: isSelected ? `0 4px 14px ${cat.color}25` : 'none', '&:hover': { borderColor: cat.color, transform: 'translateY(-2px)' },
                }}>
                <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
                  <Avatar sx={{ bgcolor: isSelected ? cat.color : '#f1f5f9', color: isSelected ? '#fff' : cat.color, width: 36, height: 36 }}>{cat.icon}</Avatar>
                  <Chip label={`${cat.reports.length} Reports`} size="small" sx={{ fontWeight: 800, fontSize: '0.68rem', bgcolor: isSelected ? '#ffffff' : '#f1f5f9' }} />
                </Box>
                <Typography variant="subtitle1" fontWeight={850} sx={{ color: isSelected ? cat.color : 'text.primary' }}>{cat.title}</Typography>
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5, lineHeight: 1.3 }}>{cat.subtitle}</Typography>
              </Paper>
            </Grid>
          );
        })}
      </Grid>

      <Card variant="outlined" sx={{ p: 2, mb: 3, borderRadius: 3, bgcolor: '#ffffff', borderColor: '#cbd5e1' }}>
        <Typography variant="caption" fontWeight={800} color="text.secondary" sx={{ display: 'block', mb: 1.5, textTransform: 'uppercase' }}>
          Reports in {currentCategory.title}:
        </Typography>
        <Stack direction="row" spacing={1} sx={{ flexWrap: 'wrap', gap: 1 }}>
          {currentCategory.reports.map((rep) => {
            const isSubActive = activeReport.id === rep.id;
            return (
              <Chip key={rep.id} icon={rep.icon} label={rep.name} onClick={() => setActiveSubReport(rep.id)}
                color={isSubActive ? 'primary' : 'default'} variant={isSubActive ? 'filled' : 'outlined'}
                sx={{ fontWeight: 800, fontSize: '0.82rem', py: 2, px: 1, borderRadius: 2.5, cursor: 'pointer', borderColor: isSubActive ? 'primary.main' : '#cbd5e1' }} />
            );
          })}
        </Stack>
      </Card>

      <Card variant="outlined" sx={{ p: { xs: 1.5, md: 2.5 }, borderRadius: 3.5, borderColor: '#cbd5e1', bgcolor: '#ffffff' }}>
        <Suspense fallback={<Box sx={{ py: 6, textAlign: 'center' }}><CircularProgress size={28} /></Box>}>
          <ReportBoundary key={`${currentCategory.id}:${activeReport.id}`}>{activeReport.render()}</ReportBoundary>
        </Suspense>
      </Card>
    </Box>
  );
}
