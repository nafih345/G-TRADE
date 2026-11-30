// Client Management → Manage → Subscription & Plans, for a client WITHOUT a signed subscription:
// its plan / start / expiry live on the workspace itself (Tenant fields, enforced by the middleware
// and login). Renew (one more term of the current plan), extend the expiry to a chosen date, or
// upgrade / downgrade the plan. Every action is a PATCH of /api/superadmin/tenants/<id>/ (audited as
// "Subscription changed" in History); the server validates the dates again.
import React, { useMemo, useState } from 'react';
import {
  Alert, Box, Button, Card, CardContent, Chip, CircularProgress, Grid, MenuItem, Stack, TextField, Typography,
} from '@mui/material';
import { Autorenew as RenewIcon, EventRepeat as ExtendIcon, SwapVert as PlanIcon } from '@mui/icons-material';
import { SUBSCRIPTION_STATUS } from './licensing/HostedSubscriptionFields';
import { fmtDate, planLabel, todayIso } from './clientApi';
import { PLAN_MONTHS, addMonths, renewedExpiry } from '../../utils/subscriptionTerms';

function Field({ label, children }) {
  return (
    <>
      <dt style={{ color: '#666' }}>{label}</dt>
      <dd style={{ margin: 0 }}>{children}</dd>
    </>
  );
}

export default function ManualSubscriptionPanel({ catalog, tenant, onSave, saving }) {
  const [action, setAction] = useState(null); // 'renew' | 'extend' | 'plan'
  const [form, setForm] = useState({});
  const [errors, setErrors] = useState({});
  const today = todayIso();
  const plan = tenant.subscription_plan || 'PERPETUAL';
  const st = SUBSCRIPTION_STATUS[tenant.subscription_status] || SUBSCRIPTION_STATUS.ACTIVE;
  const days = tenant.days_to_expiry;

  const open = (next) => {
    setErrors({});
    setAction(next);
    if (next === 'renew') setForm({ periods: 1 });
    if (next === 'extend') setForm({ expires_on: tenant.subscription_expires_on || '' });
    if (next === 'plan') {
      const nextPlan = plan === 'PERPETUAL' ? 'ANNUAL' : plan;
      setForm({ plan: nextPlan, starts_on: today, expires_on: PLAN_MONTHS[nextPlan] ? addMonths(today, PLAN_MONTHS[nextPlan]) : '' });
    }
  };
  const set = (patch) => { setForm((f) => ({ ...f, ...patch })); setErrors({}); };

  const renewTo = useMemo(() => (action === 'renew' ? renewedExpiry(plan, tenant.subscription_expires_on, form.periods, today) : null),
    [action, plan, tenant.subscription_expires_on, form.periods, today]);

  const submit = async () => {
    let body;
    if (action === 'renew') {
      body = { subscription_expires_on: renewTo };
      // An ended subscription restarts today; a running one keeps its start date.
      if (!tenant.subscription_expires_on || tenant.subscription_expires_on < today) body.subscription_starts_on = today;
    } else if (action === 'extend') {
      if (!form.expires_on) { setErrors({ subscription_expires_on: 'Choose the new expiry date.' }); return; }
      if (tenant.subscription_expires_on && form.expires_on <= tenant.subscription_expires_on) {
        setErrors({ subscription_expires_on: `Pick a date after the current expiry (${fmtDate(tenant.subscription_expires_on)}).` });
        return;
      }
      body = { subscription_expires_on: form.expires_on };
    } else {
      body = { subscription_plan: form.plan, subscription_starts_on: form.starts_on || null };
      if (form.plan !== 'PERPETUAL') body.subscription_expires_on = form.expires_on || null;
    }
    const fieldErrors = await onSave(body, ['subscription_plan', 'subscription_starts_on', 'subscription_expires_on']);
    if (fieldErrors) setErrors(fieldErrors);
    else setAction(null);
  };

  const err = (k) => errors[k] && (Array.isArray(errors[k]) ? errors[k].join(' ') : errors[k]);

  return (
    <Card variant="outlined" sx={{ mb: 2 }}>
      <CardContent>
        <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 1 }}>
          <Typography variant="subtitle1" fontWeight={700}>Manual subscription</Typography>
          <Chip label={st.label} color={st.color} />
        </Stack>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
          No signed licence: the plan and dates below are kept on the workspace and enforced at sign-in (the expiry day is still usable).
        </Typography>
        <Box component="dl" sx={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: 2, rowGap: 0.6, m: 0, fontSize: 14 }}>
          <Field label="Subscription ID"><Typography variant="body2" color="text.secondary" component="span">— (issued with a signed subscription)</Typography></Field>
          <Field label="Plan">{planLabel(catalog, plan)}</Field>
          <Field label="Start date">{fmtDate(tenant.subscription_starts_on) || '—'}</Field>
          <Field label="Expiry date">
            {plan === 'PERPETUAL' || !tenant.subscription_expires_on ? 'Never'
              : `${fmtDate(tenant.subscription_expires_on)} · ${days >= 0 ? `${days} day${days === 1 ? '' : 's'} left` : `ended ${-days} day${days === -1 ? '' : 's'} ago`}`}
          </Field>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ mt: 2 }}>
          {PLAN_MONTHS[plan] && (
            <Button size="small" variant="contained" startIcon={<RenewIcon />} disabled={saving} onClick={() => open('renew')}>Renew</Button>
          )}
          {plan !== 'PERPETUAL' && (
            <Button size="small" variant="outlined" startIcon={<ExtendIcon />} disabled={saving} onClick={() => open('extend')}>Extend expiry</Button>
          )}
          <Button size="small" variant="outlined" startIcon={<PlanIcon />} disabled={saving} onClick={() => open('plan')}>Upgrade / downgrade plan</Button>
        </Stack>

        {action && (
          <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 2, mt: 2 }}>
            {action === 'renew' && (
              <>
                <Typography variant="subtitle2" fontWeight={700} gutterBottom>Renew subscription</Typography>
                <Grid container columnSpacing={2}>
                  <Grid item xs={12} sm={4}>
                    <TextField select fullWidth size="small" label={`Renew for (${planLabel(catalog, plan)} terms)`} value={form.periods}
                      onChange={(e) => set({ periods: Number(e.target.value) })} helperText=" ">
                      {[1, 2, 3, 4, 6, 12].map((n) => <MenuItem key={n} value={n}>{n} × {PLAN_MONTHS[plan]} month{PLAN_MONTHS[plan] * n === 1 ? '' : 's'}</MenuItem>)}
                    </TextField>
                  </Grid>
                  <Grid item xs={12} sm={8}>
                    <Typography variant="body2" sx={{ pt: 1 }}>
                      New expiry <b>{fmtDate(renewTo)}</b>
                      {tenant.subscription_expires_on && tenant.subscription_expires_on >= today
                        ? ` (continues from ${fmtDate(tenant.subscription_expires_on)})`
                        : ' (the subscription had ended: the new term starts today)'}
                    </Typography>
                  </Grid>
                </Grid>
              </>
            )}
            {action === 'extend' && (
              <>
                <Typography variant="subtitle2" fontWeight={700} gutterBottom>Extend expiry date</Typography>
                <TextField size="small" type="date" label="New expiry date" InputLabelProps={{ shrink: true }}
                  value={form.expires_on || ''} inputProps={{ min: tenant.subscription_expires_on || today }}
                  onChange={(e) => set({ expires_on: e.target.value })}
                  error={Boolean(err('subscription_expires_on'))} helperText={err('subscription_expires_on') || 'Last day the client can work'} />
              </>
            )}
            {action === 'plan' && (
              <>
                <Typography variant="subtitle2" fontWeight={700} gutterBottom>Upgrade / downgrade plan</Typography>
                <Grid container columnSpacing={2}>
                  <Grid item xs={12} sm={4}>
                    <TextField select fullWidth size="small" label="New plan" value={form.plan}
                      onChange={(e) => {
                        const p = e.target.value;
                        set({ plan: p, expires_on: PLAN_MONTHS[p] && form.starts_on ? addMonths(form.starts_on, PLAN_MONTHS[p]) : (p === 'PERPETUAL' ? '' : form.expires_on) });
                      }}
                      error={Boolean(err('subscription_plan'))} helperText={err('subscription_plan') || `Now: ${planLabel(catalog, plan)}`}>
                      {(catalog.subscription_plans || []).map((p) => <MenuItem key={p.key} value={p.key}>{p.label}</MenuItem>)}
                    </TextField>
                  </Grid>
                  <Grid item xs={6} sm={4}>
                    <TextField fullWidth size="small" type="date" label="Start date" InputLabelProps={{ shrink: true }} value={form.starts_on || ''}
                      onChange={(e) => set({ starts_on: e.target.value, ...(PLAN_MONTHS[form.plan] && e.target.value ? { expires_on: addMonths(e.target.value, PLAN_MONTHS[form.plan]) } : {}) })}
                      error={Boolean(err('subscription_starts_on'))} helperText={err('subscription_starts_on') || ' '} />
                  </Grid>
                  <Grid item xs={6} sm={4}>
                    <TextField fullWidth size="small" type="date" label={form.plan === 'TRIAL' ? 'Trial ends' : 'Expiry date'} InputLabelProps={{ shrink: true }}
                      value={form.plan === 'PERPETUAL' ? '' : (form.expires_on || '')} disabled={form.plan === 'PERPETUAL'}
                      onChange={(e) => set({ expires_on: e.target.value })}
                      error={Boolean(err('subscription_expires_on'))}
                      helperText={err('subscription_expires_on') || (form.plan === 'PERPETUAL' ? 'No expiry' : 'Set from the plan; can be changed')} />
                  </Grid>
                </Grid>
              </>
            )}
            {errors.general && <Alert severity="error" sx={{ mt: 1 }}>{errors.general}</Alert>}
            <Stack direction="row" justifyContent="flex-end" spacing={1} sx={{ mt: 1 }}>
              <Button onClick={() => setAction(null)} disabled={saving}>Cancel</Button>
              <Button variant="contained" onClick={submit} disabled={saving || (action === 'renew' && !renewTo)}
                startIcon={saving ? <CircularProgress size={16} color="inherit" /> : null}>
                {action === 'renew' ? 'Renew' : action === 'extend' ? 'Extend' : 'Change plan'}
              </Button>
            </Stack>
          </Box>
        )}
      </CardContent>
    </Card>
  );
}
