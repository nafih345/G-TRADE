import React, { useState, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { 
  Box, Drawer, List, ListItem, ListItemButton, 
  ListItemIcon, ListItemText, Typography, Divider, 
  IconButton, Collapse 
} from '@mui/material';
import {
  Dashboard as DashboardIcon,
  Inventory2Outlined as InventoryIcon,
  LocalShippingOutlined as PurchaseIcon,
  ShoppingCartOutlined as SalesIcon,
  StorefrontOutlined as WholesaleIcon,
  AccountBalanceWalletOutlined as AccountsIcon,
  AccountBalanceOutlined as FinancialIcon,
  AssessmentOutlined as ReportsIcon,
  AdminPanelSettingsOutlined as AdminIcon,
  BusinessOutlined as ClientsIcon,
  VpnKeyOutlined as LicenceIcon,
  SystemUpdateAlt as UpdatesIcon,
  SettingsOutlined as SettingsIcon,
  ChevronLeft as ChevronLeftIcon,
  Menu as MenuIcon,
  VisibilityOutlined as VisibilityIcon,
  CalendarMonthOutlined as AppointmentsIcon,
  ExpandLess,
  ExpandMore
} from '@mui/icons-material';
import { useAuth } from '../context/AuthContext';
import { useBranch } from '../context/BranchContext';
import GreensolLogo from './GreensolLogo';
import { confirmLeave } from '../utils/navigationGuard';
import { canOpenModule, canUseFeature } from '../utils/moduleAccess';
import { fetchPendingEditCount } from '../utils/editPermissions';
import { deleteApi } from '../utils/deleteManager';
import { IS_LOCAL_EDITION } from '../utils/edition';
import { canOpenClientManagement } from '../utils/clientAccess';

const DRAWER_WIDTH = 280;

// Sidebar visual hierarchy (typography only). Items opt in with `emphasis` in menuItems below;
// everything else keeps the default weights (500, or 600/700 while active) and the muted
// text.secondary colour. Emphasised items use the full-contrast text.primary colour (dark in light
// mode, bright in dark mode) when idle; active/hover still switch to primary.main. 800 is the
// heaviest weight the loaded fonts ship, so Optical Services also gets a slightly larger size.
const NAV_EMPHASIS = {
  primaryEmphasis: { className: 'nav-primary-emphasis', fontWeight: 800, fontSize: '0.92rem' }, // Optical Services
  primaryBold: { className: 'nav-primary-bold', fontWeight: 800 },         // Sales, Purchase
  submenuBold: { className: 'nav-submenu-bold', fontWeight: 700 },         // key submenu items
};
const navColor = (emphasis, active) => (active ? 'primary.main' : (emphasis ? 'text.primary' : 'text.secondary'));
const navWeight = (emphasis, activeWeight, baseWeight) =>
  Math.max(NAV_EMPHASIS[emphasis]?.fontWeight || baseWeight, activeWeight || baseWeight);

const menuItems = [
  { text: 'Dashboard', icon: <DashboardIcon />, path: '/', roles: ['*'] },
  {
    text: 'Optical Services',
    emphasis: 'primaryEmphasis',
    module: 'optical',
    icon: <VisibilityIcon />,
    roles: ['*'],
    subItems: [
      { text: 'Eye Test', path: '/optical/eyetest', emphasis: 'submenuBold' },
      { text: 'Appointment', path: '/optical/appointment' },
      { text: 'Patient History', path: '/optical/patient-history' }
    ]
  },

  {
    text: 'Sales',
    emphasis: 'primaryBold',
    module: 'sales',
    icon: <SalesIcon />,
    roles: ['*'],
    subItems: [
      { text: 'Dashboard', path: '/sales/dashboard' },
      { text: 'New Sale', path: '/sales/new', emphasis: 'submenuBold' },
      { text: 'POS Billing', path: '/sales/pos' },
      { text: 'Orders', path: '/sales/orders', emphasis: 'submenuBold' },
      { text: 'Customers', path: '/sales/customers' },
      { text: 'Payments', path: '/sales/payments' },
      { text: 'Sales Return', path: '/sales/returns' },
      { text: 'Reports', path: '/sales/reports', emphasis: 'submenuBold' }
    ]
  },
  {
    text: 'Wholesale Distribution',
    module: 'wholesale',
    icon: <WholesaleIcon />,
    roles: ['*'],
    subItems: [
      { text: 'Wholesale POS', path: '/wholesale/pos' },
      { text: 'Wholesale Orders', path: '/wholesale/orders' },
      // Module feature (Client Management → Wholesale Distribution); hidden while it is off.
      { text: 'Wholesale Order Status', path: '/wholesale/order-status', feature: 'wholesale_order_status' },
      { text: 'Quotations', path: '/wholesale/quotations' },
      { text: 'Wholesale Dealers / Customers', path: '/wholesale/dealers' },
      { text: 'Wholesale Reports', path: '/wholesale/reports' }
    ]
  },
  {
    text: 'Inventory',
    module: 'inventory',
    icon: <InventoryIcon />,
    roles: ['*'],
    subItems: [
      { text: 'Products', path: '/inventory/products' },
      { text: 'Categories', path: '/inventory/categories' },
      { text: 'Brands', path: '/inventory/brands' },
      { text: 'Lens Catalog Matrix', path: '/inventory/lenses' },
      { text: 'Stock Overview', path: '/inventory/stock-overview' },
      { text: 'Opening Stock', path: '/inventory/opening-stock' },
      { text: 'Branch Transfers', path: '/inventory/stock-transfer', multiBranchOnly: true }
    ]
  },
  {
    text: 'Purchase',
    emphasis: 'primaryBold',
    module: 'purchase',
    icon: <PurchaseIcon />,
    roles: ['*'],
    subItems: [
      { text: 'Purchase Entry', path: '/purchase/entry', emphasis: 'submenuBold' },
      { text: 'Suppliers', path: '/purchase/suppliers' },
      { text: 'Purchase Orders', path: '/purchase/orders', emphasis: 'submenuBold' },
      { text: 'Lens Purchase Order', path: '/purchase/lens-orders' },
      { text: 'Barcode Printing', path: '/purchase/barcode-printing' },
      { text: 'Stock Receive', path: '/purchase/receive' },
      { text: 'Purchase Return', path: '/purchase/returns' }
    ]
  },
  {
    text: 'Financial',
    module: 'financial',
    icon: <FinancialIcon />,
    roles: ['*'],
    subItems: [
      { text: 'Dashboard', path: '/financial/dashboard' },
      { text: 'Chart of Accounts', path: '/financial/chart-of-accounts' },
      { text: 'Mini Chart of Accounts', path: '/financial/mini-chart-of-accounts' },
      { 
        text: 'Vouchers', 
        path: '/financial/vouchers/receipt',
        children: [
          { text: 'Receipt Voucher', path: '/financial/vouchers/receipt' },
          { text: 'Payment Voucher', path: '/financial/vouchers/payment' },
          { text: 'Contra Entry', path: '/financial/vouchers/contra' },
          { text: 'Journal Voucher', path: '/financial/vouchers/journal' },
          { text: 'View All Vouchers', path: '/financial/vouchers/all' }
        ]
      },
      { text: 'Ledger', path: '/financial/ledger' },
      { text: 'Day Book', path: '/financial/daybook' },
      { text: 'Cashbook', path: '/financial/cashbook' },
      { text: 'Bank Book', path: '/financial/bankbook' },
      { text: 'Cheque Register', path: '/financial/cheques' },
      { text: 'Settlement Statement', path: '/financial/settlements', feature: 'bill_settlement' },
      { text: 'Opening Entries', path: '/financial/opening-entries' },
      { text: 'Trial Balance', path: '/financial/trial-balance' },
      { text: 'Profit & Loss', path: '/financial/profit-loss' },
      { text: 'Balance Sheet', path: '/financial/balance-sheet' },
      { text: 'Statements', path: '/financial/statements' },
      { text: 'Financial Reports', path: '/financial/reports' },
      { text: 'Accounting Integration', path: '/financial/integration' }
    ]
  },
  {
    text: 'Accounts',
    module: 'accounts',
    icon: <AccountsIcon />,
    roles: ['*'],
    subItems: [
      { text: 'Mini Chart of Accounts', path: '/accounts/mini-chart-of-accounts' },
      { text: 'Opening Entries', path: '/accounts/opening-entries' },
      { text: 'Payment Voucher', path: '/accounts/vouchers/payment' },
      { text: 'Receipt Voucher', path: '/accounts/vouchers/receipt' },
      { text: 'Contra Entry', path: '/accounts/vouchers/contra' },
      { text: 'Journal Voucher', path: '/accounts/vouchers/journal' },
      { text: 'Receipts', path: '/accounts/receipts' },
      { text: 'Payments', path: '/accounts/payments' },
      { text: 'Expenses', path: '/accounts/expenses' },
      { text: 'Customer Due', path: '/accounts/customer-due' },
      { text: 'Supplier Due', path: '/accounts/supplier-due' },
      { text: 'Profit & Loss', path: '/accounts/profit-loss' },
      { text: 'Transaction Report', path: '/accounts/transactions' },
      { text: 'Statements', path: '/accounts/statements' },
      {
        text: 'Reports',
        path: '/accounts/reports/payment-vouchers',
        children: [
          { text: 'Payment Voucher Report', path: '/accounts/reports/payment-vouchers' },
          { text: 'Receipt Voucher Report', path: '/accounts/reports/receipt-vouchers' },
          { text: 'Contra Entry Report', path: '/accounts/reports/contra-entries' },
          { text: 'Journal Voucher Report', path: '/accounts/reports/journal-vouchers' },
          { text: 'Expense Report', path: '/accounts/reports/expenses' },
          { text: 'Customer Outstanding', path: '/accounts/reports/customer-outstanding' },
          { text: 'Supplier Outstanding', path: '/accounts/reports/supplier-outstanding' },
          { text: 'Accounts Activity', path: '/accounts/reports/activity' },
          { text: 'Settlement Statement', path: '/accounts/reports/settlement-statement', feature: 'bill_settlement' }
        ]
      }
    ]
  },
  {
    text: 'Administration',
    module: 'admin',
    icon: <AdminIcon />,
    roles: ['*'],
    subItems: [
      { text: 'Users', path: '/admin/users' },
      { text: 'Doctors Master', path: '/admin/doctors' },
      { text: 'Service Master', path: '/admin/service-master' },
      { text: 'Eye Test Master', path: '/admin/eye-test-master' },
      { text: 'Branch Management', path: '/admin/branches', multiBranchOnly: true },
      { text: 'Excel Import Management', path: '/admin/excel-import' },
      { text: 'Barcode Settings', path: '/admin/barcode-settings' },
      { text: 'Roles', path: '/admin/roles' },
      { text: 'Permissions', path: '/admin/permissions' },
      { text: 'Edit Requests', path: '/admin/edit-requests', badgeKey: 'editRequests' },
      { text: 'Delete Management', path: '/admin/delete-management', badgeKey: 'deleteRequests' },
      { text: 'Audit Logs', path: '/admin/audit' }
    ]
  },

  {
    text: 'Reports',
    module: 'reports',
    icon: <ReportsIcon />,
    roles: ['*'],
    subItems: [
      { text: 'Enterprise Reports Hub', path: '/reports' },
      { text: 'Sales & Revenue Hub', path: '/reports/sales' },
      { text: 'Purchases & Inventory Hub', path: '/reports/purchase' },
      { text: 'Finance & Expenses Hub', path: '/reports/expense' },
      { text: 'Clinical & Operations Hub', path: '/reports/eyetest' }
    ]
  },

  { text: 'Settings', icon: <SettingsIcon />, path: '/settings', roles: ['*'], module: 'settings' },

  // Phase 2 — organization administrators (user.is_org_admin): companies and the group summary.
  {
    text: 'Organization',
    icon: <ClientsIcon />,
    roles: ['*'],
    orgAdminOnly: true,
    subItems: [
      { text: 'Companies', path: '/organization/companies' },
      { text: 'Group Summary', path: '/organization/summary' }
    ]
  },

  // The platform owner; on the Windows edition also the installation owner and users who were given
  // Client Management operations (user.client_management, decided by the server).
  { text: 'Client Management', icon: <ClientsIcon />, path: '/superadmin/tenants', roles: ['*'], clientAccess: true },
  // Vendor licence console (customers' subscriptions, plans, signed keys): cloud console only. On
  // the Windows edition customer subscriptions live inside Client Management.
  ...(IS_LOCAL_EDITION ? [] : [{ text: 'Windows Local Subscriptions', icon: <LicenceIcon />, path: '/superadmin/licences',
    roles: ['*'], platformOnly: true }]),
  // Software Updates: the release console on the cloud (platform owner); this installation's signed
  // updates on the Windows edition (administrators, installed from the desktop app).
  IS_LOCAL_EDITION
    ? { text: 'Software Updates', icon: <UpdatesIcon />, path: '/software-updates', roles: ['SUPER_ADMIN', 'ADMINISTRATOR'] }
    : { text: 'Software Updates', icon: <UpdatesIcon />, path: '/software-updates', roles: ['*'], platformOnly: true },
];


export default function Sidebar({ open, toggleSidebar, isMobile = false }) {
  const { user } = useAuth();
  const { multiBranchEnabled } = useBranch();
  const navigate = useNavigate();
  const location = useLocation();
  const [expanded, setExpanded] = useState({});
  const [nestedExpanded, setNestedExpanded] = useState({ Vouchers: true });

  // Pending edit requests for admin staff (Administration → Edit Requests badge).
  const [badges, setBadges] = useState({});
  const isAdminStaff = ['SUPER_ADMIN', 'ADMINISTRATOR', 'BRANCH_ADMIN'].includes((user?.role || '').toUpperCase())
    || Boolean(user?.is_platform_admin);
  useEffect(() => {
    if (!isAdminStaff) return undefined;
    let alive = true;
    const load = () => {
      fetchPendingEditCount().then((n) => { if (alive) setBadges(b => ({ ...b, editRequests: n })); });
      deleteApi.pendingCount().then((n) => { if (alive) setBadges(b => ({ ...b, deleteRequests: n })); });
    };
    load();
    const timer = setInterval(load, 60000);
    return () => { alive = false; clearInterval(timer); };
  }, [isAdminStaff, location.pathname]);

  // On mobile the drawer is a full-screen overlay, so a nav click should dismiss it as well as
  // navigate — otherwise the menu would still be covering the page after selecting a route.
  const goTo = (path) => {
    if (!confirmLeave()) return; // a screen with unsaved edits asked to confirm first
    navigate(path);
    if (isMobile) toggleSidebar();
  };

  useEffect(() => {
    menuItems.forEach(item => {
      if (item.subItems && item.subItems.some(sub => {
        if (sub.children) {
          return sub.children.some(child => location.pathname.startsWith(child.path));
        }
        return location.pathname.startsWith(sub.path);
      })) {
        setExpanded(prev => ({ ...prev, [item.text]: true }));
      }
    });

    if (location.pathname.includes('/financial/vouchers')) {
      setNestedExpanded(prev => ({ ...prev, Vouchers: true }));
    }
    if (location.pathname.startsWith('/accounts/reports')) {
      setNestedExpanded(prev => ({ ...prev, Reports: true }));
    }
  }, [location.pathname]);

  const handleToggleNestedExpand = (text) => {
    setNestedExpanded(prev => ({ ...prev, [text]: !prev[text] }));
  };

  const userRole = user?.role || 'SALES_EXECUTIVE';

  const filteredMenu = menuItems
    .map(item => {
      if (!item.subItems) return item;
      // Drop sub-items flagged multiBranchOnly when Multi-Branch Mode is OFF (spec section 1), and
      // sub-items of a module feature the client / role doesn't have (user.module_features).
      return {
        ...item,
        subItems: item.subItems.filter(s => (multiBranchEnabled || !s.multiBranchOnly)
          && (!s.feature || canUseFeature(user, s.feature)))
          .map(s => (s.children ? { ...s, children: s.children.filter(c => !c.feature || canUseFeature(user, c.feature)) } : s)),
      };
    })
    .filter(item => {
    if (item.platformOnly && !user?.is_platform_admin) return false;
    if (item.clientAccess && !canOpenClientManagement(user)) return false;
    if (item.orgAdminOnly && (!user?.is_org_admin || user?.workspace)) return false;
    // The client's subscribed modules and this role's level (user.module_access, server-side).
    if (item.module && !canOpenModule(user, item.module)) return false;
    return item.roles.includes('*') || item.roles.includes(userRole);
  });

  const handleToggleExpand = (text) => {
    setExpanded(prev => ({ ...prev, [text]: !prev[text] }));
  };

  return (
    <Drawer
      variant={isMobile ? 'temporary' : 'permanent'}
      open={isMobile ? open : true}
      onClose={toggleSidebar}
      ModalProps={isMobile ? { keepMounted: true } : undefined}
      sx={{
        width: isMobile ? 0 : (open ? DRAWER_WIDTH : 70),
        flexShrink: 0,
        [`& .MuiDrawer-paper`]: {
          width: isMobile ? DRAWER_WIDTH : (open ? DRAWER_WIDTH : 70),
          boxSizing: 'border-box',
          borderRight: '1px solid',
          borderColor: 'divider',
          backgroundColor: 'background.sidebar',
          color: 'text.primary',
          transition: 'width 0.2s cubic-bezier(0.4, 0, 0.2, 1)',
          overflowX: 'hidden'
        },
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: open ? 'space-between' : 'center', px: 2, py: 1.5, minHeight: 64 }}>
        {open ? (
          <GreensolLogo iconOnly={false} />
        ) : (
          <GreensolLogo iconOnly={true} size="small" />
        )}
        <IconButton onClick={toggleSidebar} sx={{ color: 'text.secondary', ml: open ? 1 : 0 }}>
          {open ? <ChevronLeftIcon /> : <MenuIcon />}
        </IconButton>
      </Box>
      
      <Divider sx={{ borderColor: 'divider' }} />

      <List sx={{ px: 1.5, py: 2, overflowY: 'auto', '&::-webkit-scrollbar': { width: '4px' } }}>
        {filteredMenu.map((item) => {
          const hasSubItems = Boolean(item.subItems);
          const isExpanded = Boolean(expanded[item.text]);
          const isActive = location.pathname === item.path || (hasSubItems && item.subItems.some(sub => location.pathname === sub.path));

          return (
            <React.Fragment key={item.text}>
              <ListItem disablePadding sx={{ display: 'block', mb: 0.5 }}>
                <ListItemButton
                  onClick={() => {
                    if (hasSubItems) {
                      handleToggleExpand(item.text);
                    } else {
                      goTo(item.path);
                    }
                  }}
                  sx={{
                    minHeight: 44,
                    justifyContent: open ? 'initial' : 'center',
                    px: 2,
                    borderRadius: 2,
                    backgroundColor: isActive ? 'action.selected' : 'transparent',
                    color: navColor(item.emphasis, isActive),
                    '&:hover': {
                      backgroundColor: 'action.hover',
                      color: 'primary.main',
                      '& .MuiListItemIcon-root': { color: 'primary.main' }
                    },
                  }}
                >
                  <ListItemIcon
                    sx={{
                      minWidth: 0,
                      mr: open ? 2 : 'auto',
                      justifyContent: 'center',
                      color: navColor(item.emphasis, isActive),
                    }}
                  >
                    {item.icon}
                  </ListItemIcon>
                  {open && <ListItemText primary={item.text} className={NAV_EMPHASIS[item.emphasis]?.className}
                    primaryTypographyProps={{ fontSize: NAV_EMPHASIS[item.emphasis]?.fontSize || '0.875rem', fontWeight: navWeight(item.emphasis, isActive ? 600 : 500, 500) }} />}
                  {open && hasSubItems && (isExpanded ? <ExpandLess sx={{ fontSize: 18 }} /> : <ExpandMore sx={{ fontSize: 18 }} />)}
                </ListItemButton>
              </ListItem>

              {hasSubItems && open && (
                <Collapse in={isExpanded} timeout="auto" unmountOnExit>
                  <List component="div" disablePadding sx={{ pl: 2.5 }}>
                    {item.subItems.map((sub) => {
                      const hasChildren = Boolean(sub.children);
                      const isNestedExpanded = Boolean(nestedExpanded[sub.text]);
                      const isSubActive = location.pathname === sub.path || (hasChildren && sub.children.some(c => location.pathname === c.path));

                      return (
                        <React.Fragment key={sub.text}>
                          <ListItemButton
                            onClick={() => {
                              if (hasChildren) {
                                handleToggleNestedExpand(sub.text);
                              } else {
                                goTo(sub.path);
                              }
                            }}
                            sx={{
                              minHeight: 36,
                              borderRadius: 1.5,
                              mb: 0.5,
                              backgroundColor: isSubActive && !hasChildren ? 'action.selected' : 'transparent',
                              color: navColor(sub.emphasis, isSubActive),
                              '&:hover': {
                                backgroundColor: 'action.hover',
                                color: 'primary.main',
                              },
                            }}
                          >
                            <ListItemText primary={sub.text} className={NAV_EMPHASIS[sub.emphasis]?.className}
                              primaryTypographyProps={{ fontSize: '0.82rem', fontWeight: navWeight(sub.emphasis, isSubActive ? 700 : 500, 500) }} />
                            {sub.badgeKey && badges[sub.badgeKey] > 0 && (
                              <Box component="span" sx={{ ml: 1, px: 0.9, minWidth: 20, height: 20, borderRadius: 10, bgcolor: 'error.main',
                                color: '#fff', fontSize: 11, fontWeight: 800, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
                                {badges[sub.badgeKey] > 99 ? '99+' : badges[sub.badgeKey]}
                              </Box>
                            )}
                            {hasChildren && (isNestedExpanded ? <ExpandLess sx={{ fontSize: 16 }} /> : <ExpandMore sx={{ fontSize: 16 }} />)}
                          </ListItemButton>

                          {hasChildren && (
                            <Collapse in={isNestedExpanded} timeout="auto" unmountOnExit>
                              <List component="div" disablePadding sx={{ pl: 2 }}>
                                {sub.children.map((child) => {
                                  const isChildActive = location.pathname === child.path;
                                  return (
                                    <ListItemButton
                                      key={child.text}
                                      onClick={() => goTo(child.path)}
                                      sx={{
                                        minHeight: 34,
                                        borderRadius: 1.5,
                                        mb: 0.5,
                                        backgroundColor: isChildActive ? 'action.selected' : 'transparent',
                                        color: isChildActive ? 'primary.main' : 'text.secondary',
                                        '&:hover': {
                                          backgroundColor: 'action.hover',
                                          color: 'primary.main',
                                        },
                                      }}
                                    >
                                      <ListItemText primary={child.text} primaryTypographyProps={{ fontSize: '0.78rem', fontWeight: isChildActive ? 700 : 500 }} />
                                    </ListItemButton>
                                  );
                                })}
                              </List>
                            </Collapse>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </List>
                </Collapse>
              )}
            </React.Fragment>
          );
        })}
      </List>
    </Drawer>
  );
}
