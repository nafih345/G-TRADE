import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { 
  AppBar, Toolbar, IconButton, InputBase, Box, 
  Avatar, Menu, MenuItem, Typography, Badge, Select,
  Popover, List, ListItem, ListItemText, ListItemIcon, 
  Divider, Button, Chip, Stack, Tooltip
} from '@mui/material';
import {
  Search as SearchIcon,
  Menu as MenuIcon,
  NotificationsNone as NotificationsIcon,
  DarkMode as DarkModeIcon,
  LightMode as LightModeIcon,
  Logout as LogoutIcon,
  Store as BranchIcon,
  Warning as WarningIcon,
  Error as ErrorIcon,
  Info as InfoIcon,
  CheckCircle as SuccessIcon,
  ExpandMore as ExpandMoreIcon,
  DoneAll as MarkReadIcon,
  DeleteSweep as ClearIcon,
  ChevronRight as ChevronRightIcon,
  FormatSize as InterfaceSizeIcon,
  Check as CheckIcon,
  RestartAlt as ResetIcon
} from '@mui/icons-material';
import axios from 'axios';
import { useAuth } from '../context/AuthContext';
import { useBranch } from '../context/BranchContext';
import CompanySwitcher from './CompanySwitcher';
import useUiScale from '../hooks/useUiScale';
import { formatScale, scaleMenuItems } from '../utils/uiScale';
import { readCachedProfile } from '../utils/storeProfile';

export default function Header({ toggleTheme, mode, onMenuClick }) {
  const { user, logout } = useAuth();
  const { multiBranchEnabled, branches, activeBranch, setActiveBranch, noBranchAccess } = useBranch();
  const navigate = useNavigate();

  // User Profile Menu Anchor
  const [profileAnchorEl, setProfileAnchorEl] = useState(null);

  // Interface size (desktop app only): 75 / 80 / 90 / 100 %, applied and remembered by the shell
  const uiScale = useUiScale();
  const [scaleAnchorEl, setScaleAnchorEl] = useState(null);
  const chooseScale = (scale) => { setScaleAnchorEl(null); uiScale.setScale(scale); };

  // Phones (xs): the company / branch label that replaces the search box, with its branch menu.
  const [mobileBranchAnchorEl, setMobileBranchAnchorEl] = useState(null);
  const canSwitchBranch = multiBranchEnabled && branches.length > 1;
  const companyLabel = user?.active_company?.name || readCachedProfile().name || '';
  const branchLabel = multiBranchEnabled && noBranchAccess ? 'No branch assigned' : (activeBranch?.name || '');
  const switchBranch = (id) => {
    setMobileBranchAnchorEl(null);
    if (id === activeBranch?.id) return;
    setActiveBranch(id);
    // Same as the desktop branch Select: reload so every page re-fetches for the new branch.
    window.location.reload();
  };

  // Notifications Menu Popover Anchor
  const [notifAnchorEl, setNotifAnchorEl] = useState(null);
  const [notifications, setNotifications] = useState([]);

  // Branch switcher is driven by BranchContext (see useBranch above). Only the notification
  // feed is fetched here now.
  useEffect(() => {
    const fetchNotifications = async () => {
      try {
        const notifRes = await axios.get('/api/company/notifications/');
        if (notifRes.data && Array.isArray(notifRes.data) && notifRes.data.length > 0) {
          setNotifications(notifRes.data);
        }
      } catch (e) {
        // No notifications available — leave the list empty.
      }
    };
    fetchNotifications();
  }, []);


  // Calculate Unread Badge Count
  const unreadCount = notifications.filter(n => !n.is_read).length;

  // Handlers
  const handleProfileOpen = (event) => setProfileAnchorEl(event.currentTarget);
  const handleProfileClose = () => setProfileAnchorEl(null);

  const handleNotifOpen = (event) => setNotifAnchorEl(event.currentTarget);
  const handleNotifClose = () => setNotifAnchorEl(null);

  const handleLogout = () => {
    handleProfileClose();
    logout();
  };

  // Mark All Notifications as Read in Database & State
  const handleMarkAllRead = async () => {
    setNotifications(prev => prev.map(n => ({ ...n, is_read: true })));
    try {
      await axios.post('/api/company/notifications/mark-all-read/');
    } catch (e) {}
  };

  // Clear All Notifications
  const handleClearNotifications = () => {
    setNotifications([]);
  };

  // Click Individual Notification
  const handleNotificationClick = (notif) => {
    // Mark clicked as read
    setNotifications(prev => prev.map(n => n.id === notif.id ? { ...n, is_read: true } : n));
    handleNotifClose();
    if (notif.target_link) {
      navigate(notif.target_link);
    }
  };

  // Helper for notification type icon & color
  const getNotifIcon = (type) => {
    switch (type) {
      case 'ERROR':
        return <ErrorIcon color="error" fontSize="small" />;
      case 'WARNING':
        return <WarningIcon sx={{ color: '#f59e0b' }} fontSize="small" />;
      case 'SUCCESS':
        return <SuccessIcon color="success" fontSize="small" />;
      default:
        return <InfoIcon color="primary" fontSize="small" />;
    }
  };

  return (
    <AppBar 
      position="sticky" 
      elevation={0}
      sx={{ 
        backgroundColor: mode === 'dark' ? 'rgba(17, 24, 39, 0.85)' : 'rgba(255, 255, 255, 0.9)',
        backdropFilter: 'blur(12px)',
        borderBottom: mode === 'dark' ? '1px solid rgba(255, 255, 255, 0.08)' : '1px solid rgba(0, 0, 0, 0.06)',
        color: 'inherit',
        zIndex: (theme) => theme.zIndex.drawer + 1
      }}
    >
      <Toolbar sx={{ justifyContent: 'space-between', px: { xs: 1.5, sm: 3 }, gap: 1 }}>
        {/* Hamburger Menu — only rendered below `md`, where the Sidebar is an overlay closed
            by default rather than a permanent space-reserving drawer */}
        <IconButton
          onClick={onMenuClick}
          sx={{ display: { xs: 'inline-flex', md: 'none' }, color: 'text.primary' }}
        >
          <MenuIcon />
        </IconButton>

        {/* Phones only: company + branch of this session (the search box below is hidden at xs).
            Tapping it switches branch when Multi-Branch Mode offers more than one. */}
        {(companyLabel || branchLabel) && (
          <Box
            data-testid="header-mobile-context"
            onClick={canSwitchBranch ? (e) => setMobileBranchAnchorEl(e.currentTarget) : undefined}
            sx={{ display: { xs: 'flex', sm: 'none' }, flexDirection: 'column', justifyContent: 'center', minWidth: 0, flexGrow: 1, cursor: canSwitchBranch ? 'pointer' : 'default' }}
          >
            {companyLabel && (
              <Typography noWrap sx={{ fontSize: '0.85rem', fontWeight: 800, lineHeight: 1.25, color: 'text.primary' }}>
                {companyLabel}
              </Typography>
            )}
            {branchLabel && (
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
                <BranchIcon sx={{ fontSize: 14, color: noBranchAccess && multiBranchEnabled ? 'error.main' : 'primary.main', flexShrink: 0 }} />
                <Typography noWrap sx={{ fontSize: '0.75rem', fontWeight: 700, lineHeight: 1.25, color: noBranchAccess && multiBranchEnabled ? 'error.main' : 'text.secondary' }}>
                  {branchLabel}
                </Typography>
                {canSwitchBranch && <ExpandMoreIcon sx={{ fontSize: 16, color: 'text.secondary', flexShrink: 0 }} />}
              </Box>
            )}
          </Box>
        )}
        {canSwitchBranch && (
          <Menu anchorEl={mobileBranchAnchorEl} open={Boolean(mobileBranchAnchorEl)} onClose={() => setMobileBranchAnchorEl(null)}>
            {branches.map((b) => (
              <MenuItem key={b.id} selected={b.id === activeBranch?.id} onClick={() => switchBranch(b.id)} sx={{ fontWeight: 700, fontSize: '0.875rem' }}>
                {b.name}{b.is_default ? ' (Main)' : ''}
              </MenuItem>
            ))}
          </Menu>
        )}

        {/* Global Search Bar */}
        <Box sx={{
          display: { xs: 'none', sm: 'flex' },
          alignItems: 'center',
          backgroundColor: mode === 'dark' ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.03)',
          px: 2,
          py: 0.5,
          borderRadius: 3,
          flexGrow: { xs: 1, sm: 0 },
          minWidth: 0,
          width: { xs: 'auto', sm: 350 }
        }}>
          <SearchIcon sx={{ color: 'text.secondary', mr: 1, fontSize: 20 }} />
          <InputBase 
            placeholder="Search Patients, Products, Prescriptions, Invoices..." 
            sx={{ fontSize: '0.875rem', width: '100%' }}
          />
        </Box>

        {/* Right side controls */}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: { xs: 0.5, sm: 1.5 }, flexShrink: { xs: 0, sm: 1 } }}>

          {/* 🏢 COMPANY (Phase 2) — the company this session acts in; a switcher when the user
              works in several companies. Branches below belong to this company. */}
          <CompanySwitcher mode={mode} />

          {/* 📌 BRANCH — the branch this session is bound to. A switcher only when Multi-Branch
              Mode is ON and the user has more than one branch (spec section 4); otherwise a
              fixed label, so staff see their assigned branch without selecting it. */}
          {multiBranchEnabled && noBranchAccess && (
            <Tooltip title="Multi-Branch Mode is on and no branch is assigned to your account. Ask an administrator to assign one.">
              <Box data-testid="header-no-branch" sx={{ display: 'flex', alignItems: 'center', gap: 1, bgcolor: mode === 'dark' ? 'rgba(239,68,68,0.15)' : '#fee2e2', px: 1.5, py: 0.75, borderRadius: 2.5 }}>
                <BranchIcon sx={{ color: 'error.main', fontSize: 18 }} />
                <Typography sx={{ fontSize: '0.875rem', fontWeight: 800, color: 'error.main' }} noWrap>
                  No branch assigned
                </Typography>
              </Box>
            </Tooltip>
          )}
          {!(multiBranchEnabled && branches.length > 1) && activeBranch && (
            <Tooltip title="Your branch for this session">
              <Box data-testid="header-branch" sx={{ display: { xs: 'none', md: 'flex' }, alignItems: 'center', gap: 1, bgcolor: mode === 'dark' ? 'rgba(255,255,255,0.04)' : '#f1f5f9', px: 1.5, py: 0.75, borderRadius: 2.5 }}>
                <BranchIcon sx={{ color: 'primary.main', fontSize: 18 }} />
                <Typography sx={{ fontSize: '0.875rem', fontWeight: 800, color: 'text.primary' }} noWrap>
                  {activeBranch.name}
                </Typography>
              </Box>
            </Tooltip>
          )}
          {multiBranchEnabled && branches.length > 1 && (
            <Box sx={{ display: { xs: 'none', md: 'flex' }, alignItems: 'center', gap: 1, bgcolor: mode === 'dark' ? 'rgba(255,255,255,0.04)' : '#f1f5f9', px: 1.5, py: 0.5, borderRadius: 2.5 }}>
              <BranchIcon sx={{ color: 'primary.main', fontSize: 18 }} />
              <Select
                value={activeBranch?.id || ''}
                onChange={(e) => {
                  setActiveBranch(e.target.value);
                  // Full reload so every open page re-fetches its data scoped to the new
                  // branch (the X-Branch-Id header is already updated by setActiveBranch).
                  window.location.reload();
                }}
                size="small"
                variant="standard"
                disableUnderline
                sx={{
                  fontSize: '0.875rem',
                  fontWeight: 800,
                  color: 'text.primary',
                  '& .MuiSelect-select': { py: 0.2 }
                }}
              >
                {branches.map((b) => (
                  <MenuItem key={b.id} value={b.id} sx={{ fontWeight: 700, fontSize: '0.875rem' }}>
                    {b.name}{b.is_default ? ' (Main)' : ''}
                  </MenuItem>
                ))}
              </Select>
            </Box>
          )}

          {/* Interface size: desktop app only (the shell zooms the whole window; prints unaffected) */}
          {uiScale.supported && (
            <>
              <Tooltip title={`Interface size: ${formatScale(uiScale.scale)}`}>
                <IconButton onClick={(e) => setScaleAnchorEl(e.currentTarget)} color="inherit"
                  aria-label="Interface size" aria-haspopup="menu" data-testid="header-ui-scale">
                  <InterfaceSizeIcon fontSize="small" />
                </IconButton>
              </Tooltip>
              <Menu anchorEl={scaleAnchorEl} open={Boolean(scaleAnchorEl)} onClose={() => setScaleAnchorEl(null)}
                anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }} transformOrigin={{ vertical: 'top', horizontal: 'right' }}>
                <Typography variant="caption" sx={{ px: 2, py: 0.5, display: 'block', color: 'text.secondary', fontWeight: 700 }}>
                  Interface size
                </Typography>
                {scaleMenuItems(uiScale.scale, uiScale.options, uiScale.defaultScale).map((row) => (
                  <MenuItem key={row.scale} selected={row.selected} onClick={() => chooseScale(row.scale)}
                    data-testid={`ui-scale-${Math.round(row.scale * 100)}`}>
                    <ListItemIcon>{row.selected ? <CheckIcon fontSize="small" /> : null}</ListItemIcon>
                    <ListItemText>{row.label}</ListItemText>
                  </MenuItem>
                ))}
                <Divider />
                <MenuItem onClick={() => chooseScale(uiScale.defaultScale)} data-testid="ui-scale-reset">
                  <ListItemIcon><ResetIcon fontSize="small" /></ListItemIcon>
                  <ListItemText>Reset to default ({formatScale(uiScale.defaultScale)})</ListItemText>
                </MenuItem>
              </Menu>
            </>
          )}

          {/* Theme Toggle Button */}
          <Tooltip title={mode === 'dark' ? "Switch to Light Mode" : "Switch to Dark Mode"}>
            <IconButton onClick={toggleTheme} color="inherit" aria-label={mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              sx={{ display: { xs: 'none', sm: 'inline-flex' } }}>
              {mode === 'dark' ? <LightModeIcon sx={{ fontSize: 22 }} /> : <DarkModeIcon sx={{ fontSize: 22 }} />}
            </IconButton>
          </Tooltip>

          {/* 🔔 NOTIFICATION BELL BUTTON WITH DYNAMIC UNREAD BADGE */}
          <Tooltip title="System Alerts & Issue Notifications">
            <IconButton color="inherit" onClick={handleNotifOpen}>
              <Badge badgeContent={unreadCount} color="primary">
                <NotificationsIcon sx={{ fontSize: 22 }} />
              </Badge>
            </IconButton>
          </Tooltip>

          {/* 🔔 NOTIFICATION SYSTEM POPOVER DRAWER */}
          <Popover
            open={Boolean(notifAnchorEl)}
            anchorEl={notifAnchorEl}
            onClose={handleNotifClose}
            anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
            transformOrigin={{ vertical: 'top', horizontal: 'right' }}
            PaperProps={{
              sx: {
                mt: 1.5,
                width: { xs: 320, sm: 380 },
                borderRadius: 3.5,
                boxShadow: '0 12px 40px rgba(0,0,0,0.18)',
                overflow: 'hidden'
              }
            }}
          >
            {/* Notification Drawer Header */}
            <Box sx={{ p: 2, bgcolor: '#0f172a', color: '#ffffff', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <Typography variant="subtitle1" fontWeight={850}>System Issues & Alerts</Typography>
                {unreadCount > 0 && (
                  <Chip label={`${unreadCount} New`} size="small" color="primary" sx={{ height: 20, fontSize: '0.7rem', fontWeight: 800 }} />
                )}
              </Box>

              <Stack direction="row" spacing={0.5}>
                {unreadCount > 0 && (
                  <Tooltip title="Mark All as Read">
                    <IconButton size="small" onClick={handleMarkAllRead} sx={{ color: '#94a3b8', '&:hover': { color: '#fff' } }}>
                      <MarkReadIcon fontSize="small" />
                    </IconButton>
                  </Tooltip>
                )}
                {notifications.length > 0 && (
                  <Tooltip title="Clear All Notifications">
                    <IconButton size="small" onClick={handleClearNotifications} sx={{ color: '#94a3b8', '&:hover': { color: '#ef4444' } }}>
                      <ClearIcon fontSize="small" />
                    </IconButton>
                  </Tooltip>
                )}
              </Stack>
            </Box>

            {/* Notification List */}
            <List sx={{ p: 0, maxHeight: 360, overflowY: 'auto' }}>
              {notifications.length === 0 ? (
                <Box sx={{ p: 4, textAlign: 'center' }}>
                  <SuccessIcon sx={{ fontSize: 44, color: 'success.main', mb: 1 }} />
                  <Typography variant="subtitle2" fontWeight={800}>All Systems Operational</Typography>
                  <Typography variant="caption" color="text.secondary">No active issues or unread alerts recorded.</Typography>
                </Box>
              ) : (
                notifications.map((notif) => (
                  <React.Fragment key={notif.id}>
                    <ListItem 
                      button 
                      onClick={() => handleNotificationClick(notif)}
                      sx={{ 
                        px: 2, py: 1.5,
                        bgcolor: notif.is_read ? 'transparent' : 'action.hover',
                        transition: 'background-color 0.2s',
                        alignItems: 'flex-start'
                      }}
                    >
                      <ListItemIcon sx={{ minWidth: 32, mt: 0.5 }}>
                        {getNotifIcon(notif.notification_type)}
                      </ListItemIcon>

                      <ListItemText
                        primary={
                          <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <Typography 
                              variant="subtitle2" 
                              fontWeight={notif.is_read ? 700 : 850} 
                              color={notif.is_read ? 'text.primary' : 'primary.main'}
                              sx={{ fontSize: '0.85rem' }}
                            >
                              {notif.title}
                            </Typography>
                            <Typography variant="caption" color="text.secondary" sx={{ fontSize: '0.7rem' }}>
                              {notif.time_ago || 'Recent'}
                            </Typography>
                          </Box>
                        }
                        secondary={
                          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5, lineHeight: 1.3 }}>
                            {notif.message}
                          </Typography>
                        }
                      />
                      <ChevronRightIcon fontSize="small" sx={{ color: 'text.disabled', ml: 0.5, mt: 1 }} />
                    </ListItem>
                    <Divider component="li" />
                  </React.Fragment>
                ))
              )}
            </List>
          </Popover>

          {/* User Profile Avatar Button */}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, ml: { xs: 0.5, sm: 1 }, cursor: 'pointer' }} onClick={handleProfileOpen}>
            <Avatar 
              sx={{ 
                width: 36, 
                height: 36, 
                background: 'linear-gradient(135deg, #6366f1 0%, #a855f7 100%)',
                fontSize: '0.9rem',
                fontWeight: 700
              }}
            >
              {user?.username?.substring(0, 2).toUpperCase()}
            </Avatar>
            <Box sx={{ display: { xs: 'none', sm: 'block' }, textAlign: 'left' }}>
              <Typography variant="subtitle2" sx={{ fontWeight: 600, lineHeight: 1 }}>
                {[user?.first_name, user?.last_name].filter(Boolean).join(' ') || user?.username}
              </Typography>
              <Typography variant="caption" color="text.secondary" data-testid="header-role">
                {user?.role_display || user?.role}
              </Typography>
            </Box>
          </Box>

          {/* User Profile Menu */}
          <Menu
            anchorEl={profileAnchorEl}
            open={Boolean(profileAnchorEl)}
            onClose={handleProfileClose}
            transformOrigin={{ horizontal: 'right', vertical: 'top' }}
            anchorOrigin={{ horizontal: 'right', vertical: 'bottom' }}
            PaperProps={{
              sx: {
                mt: 1.5,
                width: 200,
                borderRadius: 3,
                boxShadow: '0 8px 30px rgba(0,0,0,0.15)'
              }
            }}
          >
            <Box sx={{ px: 2, py: 1.5 }}>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>{user?.username}</Typography>
              <Typography variant="caption" color="text.secondary">{user?.email}</Typography>
            </Box>
            <Divider />
            <MenuItem onClick={handleProfileClose}>My Profile</MenuItem>
            <MenuItem onClick={handleProfileClose}>Security Log</MenuItem>
            {/* Phones: the theme toggle lives here (the header icon is hidden at xs). */}
            <MenuItem onClick={() => { handleProfileClose(); toggleTheme(); }} sx={{ display: { xs: 'flex', sm: 'none' }, gap: 1 }}>
              {mode === 'dark' ? <LightModeIcon sx={{ fontSize: 18 }} /> : <DarkModeIcon sx={{ fontSize: 18 }} />}
              {mode === 'dark' ? 'Light mode' : 'Dark mode'}
            </MenuItem>
            <MenuItem onClick={handleLogout} sx={{ color: 'error.main', gap: 1 }}>
              <LogoutIcon sx={{ fontSize: 18 }} /> Logout
            </MenuItem>
          </Menu>
        </Box>
      </Toolbar>
    </AppBar>
  );
}
