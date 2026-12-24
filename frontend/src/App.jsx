import React, { useState, useEffect, useMemo, lazy, Suspense } from 'react';
import { HashRouter as Router, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { ThemeProvider, CssBaseline, Box, Typography, LinearProgress, useMediaQuery } from '@mui/material';
import { getTheme } from './theme/theme';
import { AuthProvider, useAuth } from './context/AuthContext';
import { BranchProvider } from './context/BranchContext';
import { SettingsProvider } from './context/SettingsContext';
import Sidebar from './components/Sidebar';
import Header from './components/Header';
import NotificationHost from './components/NotificationHost';
import DesktopStatus from './components/DesktopStatus';
import LicenseBanner from './components/LicenseBanner';
import { IS_LOCAL_EDITION } from './utils/edition';
import { canOpenClientManagement } from './utils/clientAccess';
import EditPermissionHost from './components/EditPermissionHost';
import DeleteManagerHost from './components/DeleteManagerHost';
import ReauthDialogHost from './components/security/ReauthDialogHost';
import SessionActivityMonitor from './components/security/SessionActivityMonitor';
import { loadBusinessPrefs } from './utils/businessPrefs';
import { BUSINESS_PREFS_EVENT, getBusinessPrefs, getCurrencySymbol } from './utils/localeFormat.js';

const moneyFormatKey = () => {
  const p = getBusinessPrefs();
  return [getCurrencySymbol(), p.currency_decimals, p.number_format, p.show_currency_symbol, p.country, p.tax_enabled].join('|');
};
import BackendStatusBanner from './components/BackendStatusBanner';
import WorkspaceBanner from './components/WorkspaceBanner';
import Login from './pages/Login';
import { moduleForPath, canOpenModule, featureForPath, canUseFeature } from './utils/moduleAccess';

// Lazy loaded page components for maximum performance & fast route loading. Dashboard is lazy
// too: it is the only startup screen using recharts, and eager import made the sign-in page
// download the ~420 KB charts bundle before showing anything.
const Dashboard = lazy(() => import('./pages/Dashboard'));
const LicensePage = lazy(() => import('./pages/LicensePage'));
const ServerBackupsPage = lazy(() => import('./pages/ServerBackupsPage'));
const Products = lazy(() => import('./pages/Products'));
const SalesInvoice = lazy(() => import('./pages/SalesInvoice'));
const WholesaleSales = lazy(() => import('./pages/WholesaleSales'));
const WholesaleReports = lazy(() => import('./pages/WholesaleReports'));
const WholesaleDealers = lazy(() => import('./pages/WholesaleDealers'));
const WholesaleOrders = lazy(() => import('./pages/WholesaleOrders'));
const WholesaleOrderStatus = lazy(() => import('./pages/WholesaleOrderStatus'));
const AccountsCOA = lazy(() => import('./pages/AccountsCOA'));
const AccountsVouchers = lazy(() => import('./pages/AccountsVouchers'));
const AccountsProfitLoss = lazy(() => import('./pages/AccountsProfitLoss'));
const AccountsOpeningEntries = lazy(() => import('./pages/AccountsOpeningEntries'));
const AccountsMiniChart = lazy(() => import('./pages/AccountsMiniChart'));
const FinancialManagement = lazy(() => import('./pages/FinancialManagement'));
const OpticalServices = lazy(() => import('./pages/OpticalServices'));
const Appointments = lazy(() => import('./pages/Appointments'));
const PatientHistory = lazy(() => import('./pages/PatientHistory'));
const Purchases = lazy(() => import('./pages/Purchases'));
const StockOverview = lazy(() => import('./pages/StockOverview'));
const BranchTransfers = lazy(() => import('./pages/BranchTransfers'));
const OpeningStock = lazy(() => import('./pages/OpeningStock'));
const Administration = lazy(() => import('./pages/Administration'));
const Reports = lazy(() => import('./pages/Reports'));
const Settings = lazy(() => import('./pages/Settings'));
const TenantManagement = lazy(() => import('./pages/TenantManagement'));
// Vendor licence console (cloud). The Windows edition's Local Super Admin manages customer
// subscriptions and keys inside Client Management; its old /superadmin/licences link redirects there.
const LicenceManagement = lazy(() => import('./pages/LicenceManagement'));
const SoftwareUpdates = lazy(() => import('./pages/SoftwareUpdates'));
const AcceptInvite = lazy(() => import('./pages/AcceptInvite'));
const InstallationRequest = lazy(() => import('./pages/InstallationRequest'));
// Phase 2 — multi-company
const CompanySelect = lazy(() => import('./pages/CompanySelect'));
const OrganizationCompanies = lazy(() => import('./pages/OrganizationCompanies'));
const ConsolidatedSummary = lazy(() => import('./pages/ConsolidatedSummary'));

// Windows edition: the former Customer Licences page now lives in Client Management.
function LocalLicencesRedirect() {
  const { search } = useLocation();
  const tab = new URLSearchParams(search).get('tab');
  const view = { plans: 'plans', audit: 'audit' }[tab];
  return <Navigate to={view ? `/superadmin/tenants?view=${view}` : '/superadmin/tenants'} replace />;
}

// A module the client isn't subscribed to, or this role has no access to (user.module_access),
// can't be opened by typing its URL either. The server enforces writes on its own.
function ModuleGate({ user, children }) {
  const { pathname } = useLocation();
  const module = moduleForPath(pathname);
  const feature = featureForPath(pathname);
  if ((module && !canOpenModule(user, module)) || (feature && !canUseFeature(user, feature))) {
    return (
      <Box sx={{ p: 6, textAlign: 'center' }}>
        <Typography variant="h6" fontWeight={700} gutterBottom>This module isn’t available</Typography>
        <Typography variant="body2" color="text.secondary">
          It is not part of your business’s plan, or your role has no access to it. Contact your administrator.
        </Typography>
      </Box>
    );
  }
  return children;
}

function MainLayout() {
  const { user, loading, pickCompany } = useAuth();
  const [themeMode, setThemeMode] = useState('light');

  const theme = useMemo(() => getTheme(themeMode), [themeMode]);
  const loginTheme = useMemo(() => getTheme('light'), []);
  const toggleTheme = () => setThemeMode(prev => prev === 'dark' ? 'light' : 'dark');

  // The sidebar was a fixed-width permanent Drawer regardless of screen size, so on phones it
  // ate most of the ~390px viewport, leaving barely any room for content (cramped/truncated KPI
  // cards). Below `md`, it now behaves as an overlay that's closed by default and opened via the
  // Header's hamburger button, matching the standard responsive-drawer pattern.
  const isMobile = useMediaQuery(theme.breakpoints.down('md'));
  const [sidebarOpen, setSidebarOpen] = useState(true);
  useEffect(() => {
    setSidebarOpen(!isMobile);
  }, [isMobile]);

  // Business & Localization preferences: formatting, posting confirmation and number previews
  // read the cached copy synchronously, so refresh it once per signed-in user. (It used to run once
  // per app start — on a fresh browser that was the login page, where it got 403 and was never
  // retried after signing in.)
  const prefsUserKey = user ? `${user.id || user.username}:${user.tenant_id ?? ''}` : null;
  useEffect(() => { if (prefsUserKey) loadBusinessPrefs(); }, [prefsUserKey]);

  // Currency / number format / tax name + tax switch saved in Settings apply everywhere at once: re-render the open
  // screen (amounts are formatted from the global copy at render time). Keyed on the
  // display-relevant fields so unrelated preference saves don't re-render the app.
  // (billing/billingContext.js drops its own cached store profile on the same event.)
  const [, setMoneyKey] = useState(moneyFormatKey);
  useEffect(() => {
    const onPrefs = () => setMoneyKey(moneyFormatKey());
    window.addEventListener(BUSINESS_PREFS_EVENT, onPrefs);
    return () => window.removeEventListener(BUSINESS_PREFS_EVENT, onPrefs);
  }, []);

  // 🚀 GLOBAL ENTER KEY SMART HANDLER (Form navigation, modal submission & search execution)
  useEffect(() => {
    const handleGlobalKeyDown = (e) => {
      if (e.key !== 'Enter') return;

      const target = e.target;
      // Exclude textareas so multiline clinical notes can use Enter for line breaks
      if (!target || target.tagName === 'TEXTAREA' || target.isContentEditable) return;

      // MUI Autocomplete owns Enter itself (selecting the highlighted option, or committing
      // freeSolo text). Letting this generic "click the nearest primary-looking button"
      // fallback also run on top of it was firing both: e.g. in Purchase Entry, the product
      // search Paper has only one input plus a `variant="contained"` "Add New Product" button,
      // which this handler misidentified as the search's submit action and clicked — opening
      // that dialog *in addition to* the Autocomplete correctly adding the selected product.
      if (target.closest('.MuiAutocomplete-root')) return;

      // The Optical Eye Test screen (single-screen + wizard layouts) has its own dedicated,
      // field-order-aware Enter-key handler. Layering this generic handler on top of it caused
      // a real bug: on the last input of a card, this handler's "find a contained/submit-looking
      // button" fallback would grab whichever contained button appeared first in that card (e.g.
      // the "Search Registered Patients" icon button) instead of the intended Save action.
      if (target.closest('#optical-single-form-container') || target.closest('#optical-step-container')) return;

      // Screens using pages/wholesale/keyboardNav.js (Wholesale Distribution + its dialogs) run their
      // own Enter / arrow chain, which also covers selects, textareas and opt-in buttons/checkboxes.
      // This handler would pre-empt it (it runs first, in capture) and click a dialog's Save early.
      if (target.closest('[data-nav-scope]')) return;

      // A field that is currently handling Enter itself (e.g. New Sale's Optical DB selector while
      // a search-match row is highlighted — Enter adds that row instead of moving to the next field).
      if (target.closest('[data-own-enter="true"]')) return;

      // 1. Inside a Modal Dialog
      const activeDialog = target.closest('.MuiDialog-root') || document.querySelector('.MuiDialog-root');
      if (activeDialog) {
        if (target.tagName === 'INPUT') {
          const dialogInputs = Array.from(activeDialog.querySelectorAll('input:not([type="hidden"]):not([disabled])'));
          const currIdx = dialogInputs.indexOf(target);
          if (currIdx !== -1 && currIdx < dialogInputs.length - 1) {
            e.preventDefault();
            const nextInp = dialogInputs[currIdx + 1];
            nextInp.focus();
            if (typeof nextInp.select === 'function') nextInp.select();
            return;
          }
        }

        const primaryBtn = activeDialog.querySelector('button[type="submit"]') ||
                           Array.from(activeDialog.querySelectorAll('button')).find(b => {
                             const txt = b.textContent.toLowerCase();
                             return b.classList.contains('MuiButton-contained') || 
                                    txt.includes('save') || txt.includes('submit') || 
                                    txt.includes('search') || txt.includes('add') || 
                                    txt.includes('create') || txt.includes('register');
                           });

        if (primaryBtn) {
          e.preventDefault();
          primaryBtn.click();
          return;
        }
      }

      // 2. Standard Input Fields across Forms, Grids & Search Bars
      if (target.tagName === 'INPUT') {
        const parentContainer = target.closest('form') || target.closest('.MuiCard-root') || target.closest('.MuiPaper-root') || document.body;
        const allInputs = Array.from(parentContainer.querySelectorAll('input:not([type="hidden"]):not([disabled])'));
        const index = allInputs.indexOf(target);

        // Advance to next field on Enter if not the last input
        if (index !== -1 && index < allInputs.length - 1) {
          e.preventDefault();
          const nextInput = allInputs[index + 1];
          nextInput.focus();
          if (typeof nextInput.select === 'function') nextInput.select();
          return;
        }

        // Trigger primary action/submit button on last field or standalone search input
        const submitBtn = parentContainer.querySelector('button[type="submit"]') || 
                          Array.from(parentContainer.querySelectorAll('button')).find(b => {
                            const txt = b.textContent.toLowerCase();
                            return b.classList.contains('MuiButton-contained') || 
                                   txt.includes('save') || txt.includes('search') || 
                                   txt.includes('submit') || txt.includes('pay') || txt.includes('next');
                          });
        if (submitBtn) {
          e.preventDefault();
          submitBtn.click();
        }
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown, true);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown, true);
  }, []);


  if (loading) {
    return (
      <Box sx={{ display: 'flex', minHeight: '100vh', alignItems: 'center', justifyContent: 'center', backgroundColor: '#f8fafc' }}>
        <span style={{ fontSize: '2rem', color: '#6366f1', animation: 'spin 1s linear infinite' }}>⏳</span>
      </Box>
    );
  }

  if (!user) {
    return (
      <ThemeProvider theme={loginTheme}>
        <CssBaseline />
        <Suspense fallback={<LinearProgress color="primary" sx={{ height: 3 }} />}>
          <Routes>
            {/* Platform owner sign-in: the cloud Super Admin, or on the Windows edition the Local
                Super Admin (authenticated against the installation's own database). */}
            <Route path="/super-admin/login" element={<Login key="super-admin" variant="superAdmin" />} />
            <Route path="/accept-invite" element={<AcceptInvite />} />
            {/* Cloud only: a Windows Local customer asks the vendor to register their installation. */}
            {!IS_LOCAL_EDITION && <Route path="/installation-request" element={<InstallationRequest />} />}
            <Route path="*" element={<Login key="staff" />} />
          </Routes>
        </Suspense>
        <NotificationHost />
        <DesktopStatus />
      </ThemeProvider>
    );
  }

  // Phase 2: a user with several companies picks one right after signing in.
  if (pickCompany && !user.workspace) {
    return (
      <ThemeProvider theme={theme}>
        <CssBaseline />
        <Suspense fallback={<LinearProgress color="primary" sx={{ height: 3 }} />}>
          <CompanySelect />
        </Suspense>
        <NotificationHost />
        <DesktopStatus />
      </ThemeProvider>
    );
  }

  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />
      <Box sx={{ display: 'flex', minHeight: '100vh', backgroundColor: 'background.default' }}>
        {/* Collapsible Sidebar */}
        <Sidebar open={sidebarOpen} toggleSidebar={() => setSidebarOpen(!sidebarOpen)} isMobile={isMobile} />

        {/* Main Work Area */}
        <Box sx={{ flexGrow: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
          <BackendStatusBanner />
          <WorkspaceBanner />
          <LicenseBanner />
          <Header toggleTheme={toggleTheme} mode={themeMode} onMenuClick={() => setSidebarOpen(true)} />
          
          <Box component="main" sx={{ flexGrow: 1, overflowY: 'auto' }}>
            <Suspense fallback={<LinearProgress color="primary" sx={{ height: 3 }} />}>
              <ModuleGate user={user}>
              <Routes>
                <Route path="/" element={<Dashboard />} />
                <Route path="/super-admin/login" element={<Navigate to="/" replace />} />
                
                {/* Optical Services Sub-Routes */}
                <Route path="/optical/eyetest" element={<OpticalServices />} />
                <Route path="/optical/prescription" element={<OpticalServices />} />
                <Route path="/optical/pd" element={<OpticalServices />} />
                <Route path="/optical/vision" element={<OpticalServices />} />
                <Route path="/optical/contactlens" element={<OpticalServices />} />
                <Route path="/optical/eyetest-report" element={<Reports />} />
                <Route path="/optical/appointment" element={<Appointments />} />
                <Route path="/optical/patient-history" element={<PatientHistory />} />

                {/* Sales Sub-Routes */}
                <Route path="/sales" element={<SalesInvoice />} />
                <Route path="/sales/dashboard" element={<SalesInvoice />} />
                <Route path="/sales/new" element={<SalesInvoice />} />
                <Route path="/sales/pos" element={<SalesInvoice />} />
                <Route path="/sales/orders" element={<SalesInvoice />} />
                <Route path="/sales/customers" element={<SalesInvoice />} />
                <Route path="/sales/payments" element={<SalesInvoice />} />
                <Route path="/sales/returns" element={<SalesInvoice />} />
                <Route path="/sales/reports" element={<SalesInvoice />} />

                {/* Wholesale Sub-Routes */}
                <Route path="/wholesale" element={<WholesaleSales />} />
                <Route path="/wholesale/dashboard" element={<WholesaleSales />} />
                <Route path="/wholesale/new" element={<WholesaleSales />} />
                <Route path="/wholesale/pos" element={<WholesaleSales />} />
                <Route path="/wholesale/dealers" element={<WholesaleDealers />} />
                <Route path="/wholesale/customers" element={<WholesaleDealers />} />
                <Route path="/wholesale/price-lists" element={<WholesaleSales />} />
                <Route path="/wholesale/quotations" element={<WholesaleOrders key="quotation" kind="quotation" />} />
                <Route path="/wholesale/orders" element={<WholesaleOrders key="order" kind="order" />} />
                <Route path="/wholesale/order-status" element={<WholesaleOrderStatus />} />
                <Route path="/wholesale/challans" element={<WholesaleSales />} />
                <Route path="/wholesale/dispatch" element={<WholesaleSales />} />
                <Route path="/wholesale/invoices" element={<WholesaleSales />} />
                <Route path="/wholesale/credit-sales" element={<WholesaleSales />} />
                <Route path="/wholesale/collections" element={<WholesaleSales />} />
                <Route path="/wholesale/returns" element={<WholesaleSales />} />
                <Route path="/wholesale/outstanding" element={<WholesaleSales />} />
                <Route path="/wholesale/reports" element={<WholesaleReports />} />
                <Route path="/wholesale/settings" element={<WholesaleSales />} />

                {/* Inventory Sub-Routes */}
                <Route path="/inventory" element={<Products />} />
                <Route path="/inventory/products" element={<Products />} />
                <Route path="/inventory/categories" element={<Products />} />
                <Route path="/inventory/brands" element={<Products />} />
                <Route path="/inventory/lenses" element={<Products />} />
                <Route path="/inventory/lens" element={<Products />} />
                <Route path="/inventory/hsn" element={<Products />} />
                <Route path="/inventory/stock-overview" element={<StockOverview />} />
                <Route path="/inventory/opening-stock" element={<OpeningStock />} />
                <Route path="/inventory/stock-transfer" element={<BranchTransfers />} />

                {/* Purchase Sub-Routes */}
                <Route path="/purchase" element={<Purchases />} />
                <Route path="/purchase/entry" element={<Purchases />} />
                <Route path="/purchase/suppliers" element={<Purchases />} />
                <Route path="/purchase/orders" element={<Purchases />} />
                <Route path="/purchase/receive" element={<Purchases />} />
                <Route path="/purchase/stock-receive" element={<Purchases />} />
                <Route path="/purchase/returns" element={<Purchases />} />
                <Route path="/purchase/lens-orders" element={<Purchases />} />
                <Route path="/purchase/barcode-printing" element={<Purchases />} />
                <Route path="/purchase/stock-overview" element={<Navigate to="/inventory/stock-overview" replace />} />

                {/* Accounts Sub-Routes */}
                <Route path="/accounts/vouchers" element={<Navigate to="/accounts/vouchers/payment" replace />} />
                <Route path="/accounts/vouchers/payment" element={<AccountsVouchers />} />
                <Route path="/accounts/vouchers/receipt" element={<AccountsVouchers />} />
                <Route path="/accounts/vouchers/contra" element={<AccountsVouchers />} />
                <Route path="/accounts/vouchers/journal" element={<AccountsVouchers />} />
                <Route path="/accounts/reports" element={<Navigate to="/accounts/reports/payment-vouchers" replace />} />
                <Route path="/accounts/reports/payment-vouchers" element={<AccountsVouchers />} />
                <Route path="/accounts/reports/receipt-vouchers" element={<AccountsVouchers />} />
                <Route path="/accounts/reports/contra-entries" element={<AccountsVouchers />} />
                <Route path="/accounts/reports/journal-vouchers" element={<AccountsVouchers />} />
                <Route path="/accounts/reports/expenses" element={<AccountsVouchers />} />
                <Route path="/accounts/reports/customer-outstanding" element={<AccountsVouchers />} />
                <Route path="/accounts/reports/supplier-outstanding" element={<AccountsVouchers />} />
                <Route path="/accounts/reports/activity" element={<AccountsVouchers />} />
                <Route path="/accounts/reports/settlement-statement" element={<AccountsVouchers />} />
                <Route path="/accounts/transactions" element={<AccountsVouchers />} />
                <Route path="/accounts/statements" element={<AccountsVouchers />} />
                <Route path="/accounts/profit-loss" element={<AccountsProfitLoss />} />
                <Route path="/accounts/opening-entries" element={<AccountsOpeningEntries />} />
                <Route path="/financial/opening-entries" element={<AccountsOpeningEntries />} />
                <Route path="/accounts/mini-chart-of-accounts" element={<AccountsMiniChart />} />
                <Route path="/financial/mini-chart-of-accounts" element={<AccountsMiniChart />} />
                <Route path="/accounts/receipts" element={<AccountsCOA />} />
                <Route path="/accounts/payments" element={<AccountsCOA />} />
                <Route path="/accounts/expenses" element={<AccountsCOA />} />
                <Route path="/accounts/customer-due" element={<AccountsCOA />} />
                <Route path="/accounts/supplier-due" element={<AccountsCOA />} />

                {/* Financial Sub-Routes */}
                <Route path="/financial" element={<FinancialManagement />} />
                <Route path="/financial/dashboard" element={<FinancialManagement />} />
                <Route path="/financial/chart-of-accounts" element={<FinancialManagement />} />
                <Route path="/financial/vouchers" element={<FinancialManagement />} />
                <Route path="/financial/vouchers/receipt" element={<FinancialManagement />} />
                <Route path="/financial/vouchers/payment" element={<FinancialManagement />} />
                <Route path="/financial/vouchers/contra" element={<FinancialManagement />} />
                <Route path="/financial/vouchers/journal" element={<FinancialManagement />} />
                <Route path="/financial/vouchers/all" element={<FinancialManagement />} />
                <Route path="/financial/journal-entries" element={<FinancialManagement />} />
                <Route path="/financial/ledger" element={<FinancialManagement />} />
                <Route path="/financial/daybook" element={<FinancialManagement />} />
                <Route path="/financial/cashbook" element={<FinancialManagement />} />
                <Route path="/financial/bankbook" element={<FinancialManagement />} />
                <Route path="/financial/cheques" element={<FinancialManagement />} />
                <Route path="/financial/statements" element={<FinancialManagement />} />
                <Route path="/financial/settlements" element={<FinancialManagement />} />
                <Route path="/financial/trial-balance" element={<FinancialManagement />} />
                <Route path="/financial/profit-loss" element={<FinancialManagement />} />
                <Route path="/financial/balance-sheet" element={<FinancialManagement />} />
                <Route path="/financial/reports" element={<FinancialManagement />} />
                <Route path="/financial/integration" element={<FinancialManagement />} />



                {/* Administration Sub-Routes */}
                <Route path="/admin" element={<Administration />} />
                <Route path="/admin/users" element={<Administration />} />
                <Route path="/admin/doctors" element={<Administration />} />
                <Route path="/admin/service-master" element={<Administration />} />
                <Route path="/admin/eye-test-master" element={<Administration />} />
                <Route path="/admin/branches" element={<Administration />} />
                <Route path="/admin/excel-import" element={<Administration />} />
                <Route path="/admin/barcode-settings" element={<Administration />} />
                <Route path="/admin/barcode-printing" element={<Navigate to="/admin/barcode-settings" replace />} />
                <Route path="/admin/roles" element={<Administration />} />
                <Route path="/admin/edit-requests" element={<Administration />} />
                <Route path="/admin/permissions" element={<Administration />} />
                <Route path="/admin/audit" element={<Administration />} />
                <Route path="/admin/delete-management" element={<Administration />} />
                <Route
                  path="/superadmin/tenants"
                  element={canOpenClientManagement(user) ? <TenantManagement /> : <Navigate to="/" replace />}
                />
                <Route
                  path="/software-updates"
                  element={(IS_LOCAL_EDITION ? (user.is_platform_admin || ['SUPER_ADMIN', 'ADMINISTRATOR'].includes(String(user.role || '').toUpperCase()))
                    : user.is_platform_admin) ? <SoftwareUpdates /> : <Navigate to="/" replace />}
                />
                <Route
                  path="/superadmin/licences"
                  element={!user.is_platform_admin ? <Navigate to="/" replace />
                    : (IS_LOCAL_EDITION ? <LocalLicencesRedirect /> : <LicenceManagement />)}
                />
                {/* A setup link opened in a browser that is already signed in (another account) */}
                <Route path="/accept-invite" element={<AcceptInvite />} />
                {/* Phase 2 — organization administrators (enforced again by the API) */}
                <Route path="/organization/companies"
                       element={user.is_org_admin ? <OrganizationCompanies /> : <Navigate to="/" replace />} />
                <Route path="/organization/summary"
                       element={user.is_org_admin ? <ConsolidatedSummary /> : <Navigate to="/" replace />} />

                {/* Reports Sub-Routes (All 22 Enterprise Reports) */}
                <Route path="/reports" element={<Reports />} />
                <Route path="/reports/sales" element={<Reports />} />
                <Route path="/reports/purchase-bills" element={<Reports />} />
                <Route path="/reports/purchase" element={<Reports />} />
                <Route path="/reports/customer" element={<Reports />} />
                <Route path="/reports/stock" element={<Reports />} />
                <Route path="/reports/daily-transaction" element={<Reports />} />
                <Route path="/reports/expense" element={<Reports />} />
                <Route path="/reports/receipt" element={<Reports />} />
                <Route path="/reports/payment" element={<Reports />} />
                <Route path="/reports/payables" element={<Reports />} />
                <Route path="/reports/receivables" element={<Reports />} />
                <Route path="/reports/gst-sales" element={<Reports />} />
                <Route path="/reports/supplier-statement" element={<Reports />} />
                <Route path="/reports/daily-expense" element={<Reports />} />
                <Route path="/reports/bill-wise-profit" element={<Reports />} />
                <Route path="/reports/sale-items-profit" element={<Reports />} />
                <Route path="/reports/eyetest" element={<Reports />} />
                <Route path="/reports/customers-sales" element={<Reports />} />
                <Route path="/reports/day-book" element={<Reports />} />
                <Route path="/reports/damaged-items" element={<Reports />} />
                <Route path="/reports/profit" element={<Reports />} />
                <Route path="/reports/sales-pending" element={<Reports />} />


                <Route path="/settings" element={<Settings />} />
                {IS_LOCAL_EDITION && <Route path="/license" element={<LicensePage />} />}
                {IS_LOCAL_EDITION && <Route path="/server-backups" element={<ServerBackupsPage />} />}
                <Route path="*" element={<Navigate to="/" />} />
              </Routes>
              </ModuleGate>
            </Suspense>
          </Box>
        </Box>
      </Box>
      <NotificationHost />
      <DesktopStatus />
      <EditPermissionHost />
      <DeleteManagerHost />
      <ReauthDialogHost />
      <SessionActivityMonitor />
    </ThemeProvider>
  );
}

function PlaceholderPage({ title }) {
  return (
    <Box sx={{ p: 4, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', minHeight: '70vh', textAlign: 'center' }}>
      <Typography variant="h4" sx={{ fontWeight: 800, mb: 1 }}>{title}</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ maxWidth: 450 }}>
        This page represents the functional framework for the modular ERP system. Ready for database migrations and API integrations.
      </Typography>
    </Box>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <BranchProvider>
        <SettingsProvider>
          <Router>
            <MainLayout />
          </Router>
        </SettingsProvider>
      </BranchProvider>
    </AuthProvider>
  );
}
