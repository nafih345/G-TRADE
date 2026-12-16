import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Dialog, DialogActions, DialogContent, DialogTitle, LinearProgress, Typography } from '@mui/material';
import { useAuth } from '../../context/AuthContext';
import { securityApi } from '../../utils/securityApi';
import { SECURITY_POLICY_EVENT, announceSessionEnded } from '../../utils/sessionGuard';
import { DEFAULT_TIMEOUT_MINUTES, SESSION_WARN_SECONDS, formatTimeout, idleDecision } from '../../utils/securityFormat';

const ACTIVITY_KEY = 'last_activity_at';      // shared across tabs
const WARN_SECONDS = SESSION_WARN_SECONDS;
const HEARTBEAT_MS = 2 * 60 * 1000;
const TICK_MS = 5000;
const EVENTS = ['mousedown', 'keydown', 'wheel', 'touchstart', 'pointermove'];

const readShared = () => {
  try { return Number(localStorage.getItem(ACTIVITY_KEY)) || 0; } catch { return 0; }
};

/**
 * Inactivity timeout in the browser. The server enforces the same policy on its own (an idle
 * session's token stops working); this side warns two minutes ahead, signs out on time, and tells
 * the server about real activity on screens that make no API calls (a long form being typed),
 * so the server does not expire a session that is genuinely in use.
 */
export default function SessionActivityMonitor() {
  const { logout } = useAuth();
  const [timeoutMin, setTimeoutMin] = useState(null);
  const [remaining, setRemaining] = useState(null); // seconds, while the warning is shown
  const lastActivity = useRef(Date.now());
  const lastBeat = useRef(Date.now());
  const lastShared = useRef(0);

  const loadPolicy = useCallback(() => {
    // If the policy cannot be read, the product default (5 hours) applies; the server enforces the real one.
    securityApi.policy().then((p) => setTimeoutMin(p.inactivity_timeout_minutes || DEFAULT_TIMEOUT_MINUTES))
      .catch(() => setTimeoutMin((t) => t || DEFAULT_TIMEOUT_MINUTES));
  }, []);
  useEffect(() => {
    loadPolicy();
    window.addEventListener(SECURITY_POLICY_EVENT, loadPolicy);
    return () => window.removeEventListener(SECURITY_POLICY_EVENT, loadPolicy);
  }, [loadPolicy]);

  const markActive = useCallback(() => {
    const now = Date.now();
    lastActivity.current = now;
    if (now - lastShared.current > 5000) {
      lastShared.current = now;
      try { localStorage.setItem(ACTIVITY_KEY, String(now)); } catch { /* ignore */ }
    }
  }, []);

  useEffect(() => {
    markActive();
    EVENTS.forEach((e) => window.addEventListener(e, markActive, { passive: true }));
    return () => EVENTS.forEach((e) => window.removeEventListener(e, markActive));
  }, [markActive]);

  useEffect(() => {
    if (!timeoutMin) return undefined;
    const tick = () => {
      const now = Date.now();
      const shared = readShared();
      // The Windows clock was set back: stamps written before the change lie in the future. Restart
      // the idle count from now and rewrite them, so the timer (and the 5 s write throttle and the
      // heartbeat) run again instead of waiting until the clock catches up with the old stamps.
      if (lastActivity.current > now + 60 * 1000 || shared > now + 60 * 1000) {
        lastActivity.current = Math.min(lastActivity.current, now);
        lastShared.current = now;
        lastBeat.current = Math.min(lastBeat.current, now);
        try { localStorage.setItem(ACTIVITY_KEY, String(now)); } catch { /* ignore */ }
      }
      const d = idleDecision({ now, lastLocal: lastActivity.current, lastShared: shared, timeoutMinutes: timeoutMin });
      if (d.action === 'logout') {
        logout();
        announceSessionEnded(`You were signed out after ${formatTimeout(timeoutMin)} of inactivity. Please sign in again.`);
        return;
      }
      setRemaining(d.action === 'warn' ? d.remaining : null);
      // Activity since the last heartbeat → tell the server (at most every 2 minutes).
      if (d.last > lastBeat.current && now - lastBeat.current >= HEARTBEAT_MS) {
        lastBeat.current = now;
        securityApi.heartbeat().catch(() => {});
      }
    };
    const id = setInterval(tick, TICK_MS);
    // Back from sleep / hibernate, or the window regains focus: decide at once, not up to 5 s later.
    const onWake = () => { if (document.visibilityState !== 'hidden') tick(); };
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
    };
  }, [timeoutMin, logout]);

  const stay = () => {
    markActive();
    setRemaining(null);
    lastBeat.current = Date.now();
    securityApi.heartbeat().catch(() => {});
  };

  return (
    <Dialog open={remaining != null} onClose={stay} maxWidth="xs" fullWidth PaperProps={{ sx: { borderRadius: '20px' } }}>
      <DialogTitle sx={{ fontWeight: 800 }}>Are you still there?</DialogTitle>
      <DialogContent>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          For security you'll be signed out in <b>{remaining}</b> second{remaining === 1 ? '' : 's'} because of inactivity.
        </Typography>
        <LinearProgress variant="determinate" value={((remaining || 0) / WARN_SECONDS) * 100} color="warning"
          sx={{ height: 6, borderRadius: 3 }} />
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2.5 }}>
        <Button onClick={logout}>Sign out now</Button>
        <Button variant="contained" onClick={stay} sx={{ bgcolor: '#08A65A', background: '#08A65A', '&:hover': { bgcolor: '#078f4e', background: '#078f4e' }, fontWeight: 700 }}>
          Stay signed in
        </Button>
      </DialogActions>
    </Dialog>
  );
}
