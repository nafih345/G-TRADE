// Create Windows Local Subscription: a 7-step wizard on the cloud vendor console.
//   1 Client        existing client from Client Management (Windows Local client or Cloud workspace),
//                   details filled in from the record; never a second record for the same business
//   2 Subscription  plan, start date, expiry (computed by the server; override needs a reason), trial
//   3 Limits        customer edition, users / companies / branches / installations (plan defaults)
//   4 Modules       ERP modules, Settings sections and features
//   5 Installation  register the PC now (request code / Installation ID) or later (customer request)
//   6 Payment       price, discount, tax, status; pending money needs an approved trial / exception
//   7 Review        the server's final terms, expiry and amounts → Generate License / Save Draft
// The server recomputes and validates everything (vendor_licensing/subscriptions.py); the private
// signing key never leaves the server.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import {
  Alert, Autocomplete, Box, Button, Checkbox, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
  FormControlLabel, Grid, MenuItem, Radio, RadioGroup, Step, StepButton, Stepper, Table, TableBody, TableCell, TableHead,
  TableRow, TextField, Typography,
} from '@mui/material';
import { apiErrorMessage } from '../../../utils/apiError';
import { notify } from '../../../utils/notify';
import { fmtDate, isReauth, todayIso } from '../clientApi';
import {
  CYCLE_LABEL, LIC_API, changeTone, changeValue, durationText, emptyPayment, limitText, needsException, paymentBody,
  paymentErrors, priceText,
} from './licenceApi';
import CustomerTermsFields, { TERM_LIMITS, termsBody, termsErrors, termsFromSource } from './CustomerTermsFields';
import { PaymentFields, money } from './SubscriptionParts';
import KeyReveal from './KeyReveal';

const STEPS = ['Client', 'Subscription', 'Limits', 'Modules', 'Installation', 'Payment', 'Review'];

const initialState = () => ({
  client: null, plan_id: '', starts_on: todayIso(), expires_on: '', override_reason: '',
  trial: { enabled: false, days: '', reason: '' },
  terms: null, terms_plan: '',
  install_mode: 'later', installation: { code: '', name: '', device_name: '', installed_on: '' },
  payment: null, payment_plan: '', exception: null,
});

const clientLine = (c) => [c.client_code, c.email, c.phone].filter(Boolean).join(' · ');

function ClientCard({ client }) {
  if (!client) return null;
  const rows = [
    ['Client ID', client.client_code], ['Business name', client.name], ['Owner', client.owner_name],
    ['Contact person', client.contact_person], ['Email', client.email], ['Mobile', client.phone],
    ['Address', client.address], ['GST / Tax no.', client.gstin], ['Country', client.country],
    ['Registered', fmtDate(client.registered_on)], ['Record', client.source],
    ['Subscription status', client.subscription_status],
  ];
  return (
    <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 1.5, mt: 2 }} data-testid="client-card">
      <Box component="dl" sx={{ display: 'grid', gridTemplateColumns: { xs: 'max-content 1fr', md: 'max-content 1fr max-content 1fr' }, columnGap: 2, rowGap: 0.5, m: 0, fontSize: 14 }}>
        {rows.map(([k, v]) => (
          <React.Fragment key={k}><dt style={{ color: '#666' }}>{k}</dt><dd style={{ margin: 0 }}>{v || '—'}</dd></React.Fragment>
        ))}
      </Box>
      {client.current_subscription && (
        <Alert severity="info" sx={{ mt: 1.5 }}>
          Current subscription {client.current_subscription.lic_id} ({client.current_subscription.plan})
          {client.current_subscription.lifetime ? ' — lifetime' : ` until ${fmtDate(client.current_subscription.expires_on)}`}.
          A new subscription is a separate licence; to extend this one use Renew on the subscription instead.
        </Alert>
      )}
      {client.kind === 'tenant' && (
        <Alert severity="info" sx={{ mt: 1.5 }}>
          This Cloud Client Management workspace gets its Windows Local client record when the licence is generated
          (once; later subscriptions reuse it).
        </Alert>
      )}
    </Box>
  );
}

function ClientStep({ value, onChange, error }) {
  const [input, setInput] = useState('');
  const [options, setOptions] = useState([]);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let alive = true;
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        const { data } = await axios.get(`${LIC_API}clients/picker/`, { params: { search: input.trim() || undefined } });
        if (alive) setOptions(data);
      } catch {
        if (alive) setOptions([]);
      } finally {
        if (alive) setLoading(false);
      }
    }, 250);
    return () => { alive = false; clearTimeout(t); };
  }, [input]);
  return (
    <Box>
      <Autocomplete
        options={options} value={value} loading={loading} filterOptions={(x) => x}
        isOptionEqualToValue={(a, b) => a.id === b.id} getOptionLabel={(o) => o?.name || ''}
        groupBy={(o) => o.source} onChange={(_, v) => onChange(v)} onInputChange={(_, v) => setInput(v)}
        renderOption={(props, o) => (
          <li {...props} key={o.id}>
            <Box>
              <Typography variant="body2" fontWeight={600}>{o.name}</Typography>
              <Typography variant="caption" color="text.secondary">{clientLine(o)}{o.subscription_status ? ` · ${o.subscription_status}` : ''}</Typography>
            </Box>
          </li>
        )}
        renderInput={(params) => (
          <TextField {...params} autoFocus size="small" label="Select existing client" error={Boolean(error)}
            helperText={error || 'Search by business name, client ID, owner, e-mail, mobile or GST number'}
            InputProps={{ ...params.InputProps, endAdornment: <>{loading && <CircularProgress size={16} />}{params.InputProps.endAdornment}</> }} />
        )}
      />
      <Typography variant="caption" color="text.secondary">
        New businesses are added in Client Management first, so each customer has exactly one record.
      </Typography>
      <ClientCard client={value} />
    </Box>
  );
}

// Only the terms that differ from the plan are sent as this client's overrides.
export const overridesOf = (terms, base) => {
  if (!terms || !base) return {};
  const a = termsBody(terms) || {};
  const b = termsBody(termsFromSource(base)) || {};
  const out = {};
  Object.keys(a).forEach((k) => { if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out[k] = a[k]; });
  return out;
};

export const wizardBody = (s, base) => {
  const terms = overridesOf(s.terms, base);
  if (s.expires_on && !s.trial.enabled) terms.expires_on = s.expires_on;
  return {
    plan_id: s.plan_id, starts_on: s.starts_on || undefined, terms: Object.keys(terms).length ? terms : undefined,
    trial: s.trial.enabled ? { enabled: true, days: Number(s.trial.days) || 0, reason: s.trial.reason } : undefined,
    payment: s.payment ? paymentBody(s.payment) : undefined,
    payment_exception: s.exception || undefined,
    override_reason: s.override_reason || undefined,
    installation: s.install_mode === 'now' ? { ...s.installation } : undefined,
    client_id: s.client?.kind === 'client' ? s.client.client_id : undefined,
    cloud_tenant_id: s.client?.kind === 'tenant' ? s.client.tenant_id : undefined,
  };
};

export default function SubscriptionWizard({ catalog, plans, draft, initialClient, onClose, onCreated }) {
  const [s, setS] = useState(() => ({ ...initialState(), ...(draft?.data?.state || {}), ...(initialClient ? { client: initialClient } : {}) }));
  const [step, setStep] = useState(draft?.data?.step || 0);
  const [draftId, setDraftId] = useState(draft?.id || null);
  const [base, setBase] = useState(null); // the plan's own terms (no overrides) from the server
  const [review, setReview] = useState(null);
  const [errors, setErrors] = useState({});
  const [general, setGeneral] = useState('');
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(null);

  const windowsPlans = useMemo(() => (plans || []).filter((p) => p.edition === 'WINDOWS_LOCAL' && p.is_active), [plans]);
  const plan = windowsPlans.find((p) => p.id === s.plan_id) || null;
  const set = (patch) => { setS((x) => ({ ...x, ...patch })); setReview(null); setGeneral(''); };
  const setErr = (e) => setErrors(e);

  // The plan's defaults (server-computed) whenever the plan or start date changes.
  const loadBase = useCallback(async (planId, startsOn) => {
    if (!planId) { setBase(null); return null; }
    try {
      const { data } = await axios.post(`${LIC_API}subscriptions/preview/`, { plan_id: planId, starts_on: startsOn || undefined });
      setBase(data);
      return data;
    } catch (err) {
      if (!isReauth(err)) setGeneral(apiErrorMessage(err, 'Could not read the plan.'));
      return null;
    }
  }, []);
  useEffect(() => { loadBase(s.plan_id, s.starts_on); }, [s.plan_id, s.starts_on, loadBase]);
  // New plan = its terms and price (a restored draft keeps its own).
  useEffect(() => {
    if (!base || !plan) return;
    setS((x) => {
      const patch = {};
      if (x.terms_plan !== plan.id || !x.terms) { patch.terms = termsFromSource(base); patch.terms_plan = plan.id; }
      if (x.payment_plan !== plan.id || !x.payment) {
        patch.payment = emptyPayment({ price: plan.price, currency: plan.currency, tax_percent: plan.tax_percent,
          tax_inclusive: plan.tax_inclusive, tax_label: plan.tax_label });
        patch.payment_plan = plan.id;
        patch.exception = null;
      }
      if (x.terms_plan !== plan.id && plan.trial_days && !x.trial.days) patch.trial = { ...x.trial, days: String(plan.trial_days) };
      return Object.keys(patch).length ? { ...x, ...patch } : x;
    });
  }, [base, plan]);

  const changedFromPlan = useMemo(() => Object.keys(overridesOf(s.terms, base)).length > 0, [s.terms, base]);

  const validate = (i) => {
    const e = {};
    if (i === 0 && !s.client) e.client = 'Select the client.';
    if (i === 1) {
      if (!s.plan_id) e.plan_id = 'Choose a Windows Local plan.';
      if (!s.starts_on) e.starts_on = 'Choose the start date.';
      if (s.trial.enabled) {
        const d = Number(s.trial.days);
        if (!Number.isInteger(d) || d < 1 || d > 365) e.trial = 'A trial lasts 1 to 365 days.';
      }
      if (s.expires_on && !s.trial.enabled) {
        if (s.starts_on && s.expires_on < s.starts_on) e.expires_on = 'The expiry is before the start date.';
        if ((s.override_reason || '').trim().length < 3) e.override_reason = 'Give the reason for overriding the expiry date.';
      }
    }
    if ((i === 2 || i === 3) && s.terms) {
      const te = termsErrors(s.terms);
      if (i === 2) Object.keys(te).filter((k) => k.startsWith('limits.')).forEach((k) => { e[k] = te[k]; });
      if (i === 3 && te.modules) e.modules = te.modules;
    }
    if (i === 4 && s.install_mode === 'now' && !s.installation.code.trim()) e.installation = 'Paste the customer\'s installation request code or Installation ID.';
    if (i === 4 && s.installation.installed_on && s.installation.installed_on > todayIso()) e.installed_on = 'The installation date is in the future.';
    if (i === 5 && s.payment) {
      Object.assign(e, paymentErrors(s.payment));
      if (needsException(s.payment) && !s.trial.enabled) {
        if (!s.exception) e.payment_exception = 'Record the payment, or approve activation before payment with a reason.';
        else if ((s.exception.reason || '').trim().length < 3) e.payment_exception = 'Give the reason (kept in the audit history).';
      }
    }
    if (i === 6 && changedFromPlan && (s.override_reason || '').trim().length < 3) {
      e.override_reason = 'Give the reason for changing this client\'s terms from the plan.';
    }
    return e;
  };

  const runReview = async () => {
    setBusy(true); setGeneral('');
    try {
      const { data } = await axios.post(`${LIC_API}subscriptions/preview/`, wizardBody(s, base));
      setReview(data);
      return true;
    } catch (err) {
      if (!isReauth(err)) {
        const field = err?.response?.data?.field;
        setGeneral(apiErrorMessage(err, 'The subscription could not be checked.'));
        if (field) setErrors({ [field]: err.response.data.detail });
      }
      return false;
    } finally {
      setBusy(false);
    }
  };

  const go = async (to) => {
    if (to > step) {
      for (let i = step; i < to; i += 1) {
        const e = validate(i);
        if (Object.keys(e).length) { setErr(e); setStep(i); return; }
      }
    }
    setErr({});
    setStep(to);
    if (to === 6) await runReview();
  };

  const saveDraft = async () => {
    setBusy(true);
    try {
      const data = {
        title: s.client ? `${s.client.name}${plan ? ` — ${plan.name}` : ''}` : 'Untitled subscription',
        client_id: s.client?.kind === 'client' ? s.client.client_id : undefined, client_snapshot: s.client,
        step, state: s,
      };
      const res = draftId ? await axios.patch(`${LIC_API}drafts/${draftId}/`, { data }) : await axios.post(`${LIC_API}drafts/`, { data });
      setDraftId(res.data.id);
      notify('Draft saved. Open it later from Drafts.', 'success');
    } catch (err) {
      if (!isReauth(err)) notify(apiErrorMessage(err, 'The draft could not be saved.'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const generate = async () => {
    const e = validate(6);
    if (Object.keys(e).length) { setErr(e); return; }
    setBusy(true); setGeneral('');
    try {
      const { data } = await axios.post(`${LIC_API}subscriptions/`, { ...wizardBody(s, base), draft_id: draftId || undefined });
      setCreated(data);
      onCreated?.(data);
    } catch (err) {
      if (!isReauth(err)) {
        const field = err?.response?.data?.field;
        setGeneral(apiErrorMessage(err, 'The licence could not be generated.'));
        if (field) setErrors({ [field]: err.response.data.detail });
      }
    } finally {
      setBusy(false);
    }
  };

  if (created) {
    return (
      <Dialog open onClose={onClose} maxWidth="md" fullWidth aria-labelledby="wizard-done-title">
        <DialogTitle id="wizard-done-title">Subscription {created.lic_id} created</DialogTitle>
        <DialogContent dividers>
          <Typography variant="body2" sx={{ mb: 2 }}>
            {created.client?.name} · {created.subscription || created.plan?.name} · {created.lifetime ? 'no expiry' : `until ${fmtDate(created.expires_on)}`}
            {created.payment ? ` · payment ${created.payment.status.toLowerCase()} (${money(created.payment.total, created.payment.currency)})` : ''}
          </Typography>
          {created.key ? (
            <KeyReveal licence={created} note="Signed licence key for the registered installation. Send it to the customer: they paste it in G OPTICALS → Licence Details → Activate (works offline)." />
          ) : (
            <Alert severity="info">
              No installation is registered yet, so there is no key to send. When the customer sends their installation request
              (or you add it under the subscription&apos;s Installations), the key is signed for that PC.
            </Alert>
          )}
        </DialogContent>
        <DialogActions><Button variant="contained" onClick={onClose}>Done</Button></DialogActions>
      </Dialog>
    );
  }

  const stepBody = () => {
    switch (step) {
      case 0: return <ClientStep value={s.client} onChange={(c) => set({ client: c })} error={errors.client} />;
      case 1: return (
        <Grid container columnSpacing={2}>
          <Grid item xs={12} sm={6}>
            <TextField select fullWidth size="small" label="License plan" value={s.plan_id} onChange={(e) => set({ plan_id: e.target.value })}
              error={Boolean(errors.plan_id)} helperText={errors.plan_id || (windowsPlans.length ? ' ' : 'Create a Windows Local plan first (License Plans).')}>
              {windowsPlans.map((p) => (
                <MenuItem key={p.id} value={p.id}>
                  {p.name} · {CYCLE_LABEL[p.billing_cycle]} {durationText(p.billing_cycle, p.duration, p.duration_days)} · {priceText(p.price, p.currency)}
                </MenuItem>
              ))}
            </TextField>
          </Grid>
          <Grid item xs={6} sm={3}>
            <TextField fullWidth size="small" type="date" label="Start date" InputLabelProps={{ shrink: true }} value={s.starts_on}
              onChange={(e) => set({ starts_on: e.target.value })} error={Boolean(errors.starts_on)} helperText={errors.starts_on || ' '} />
          </Grid>
          <Grid item xs={6} sm={3}>
            <TextField fullWidth size="small" label="Expiry (calculated)" InputProps={{ readOnly: true }}
              value={base ? (base.lifetime ? 'No expiry' : fmtDate(base.expires_on)) : ''} helperText={base?.period || ' '} />
          </Grid>
          {plan && (
            <Grid item xs={12}>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
                {plan.tier && `Edition ${plan.tier} · `}{CYCLE_LABEL[plan.billing_cycle]} · grace {plan.grace_days} days
                {plan.description ? ` · ${plan.description}` : ''}
              </Typography>
            </Grid>
          )}
          <Grid item xs={12} sm={4}>
            <FormControlLabel control={<Checkbox checked={s.trial.enabled} onChange={(e) => set({ trial: { ...s.trial, enabled: e.target.checked } })} />}
              label="Trial subscription" />
          </Grid>
          {s.trial.enabled ? (
            <>
              <Grid item xs={6} sm={3}>
                <TextField fullWidth size="small" type="number" label="Trial days" value={s.trial.days} inputProps={{ min: 1, max: 365 }}
                  onChange={(e) => set({ trial: { ...s.trial, days: e.target.value } })} error={Boolean(errors.trial)} helperText={errors.trial || 'Expiry = start + trial days'} />
              </Grid>
              <Grid item xs={12} sm={5}>
                <TextField fullWidth size="small" label="Trial note (optional)" value={s.trial.reason}
                  onChange={(e) => set({ trial: { ...s.trial, reason: e.target.value } })} helperText=" " />
              </Grid>
            </>
          ) : (
            <>
              <Grid item xs={6} sm={3}>
                <TextField fullWidth size="small" type="date" label="Override expiry (optional)" InputLabelProps={{ shrink: true }}
                  value={s.expires_on} onChange={(e) => set({ expires_on: e.target.value })} disabled={Boolean(base?.lifetime)}
                  error={Boolean(errors.expires_on)} helperText={errors.expires_on || 'Blank = calculated'} />
              </Grid>
              {s.expires_on && (
                <Grid item xs={12} sm={5}>
                  <TextField fullWidth size="small" label="Reason for the override (audited)" value={s.override_reason}
                    onChange={(e) => set({ override_reason: e.target.value })} error={Boolean(errors.override_reason)} helperText={errors.override_reason || ' '} />
                </Grid>
              )}
            </>
          )}
        </Grid>
      );
      case 2: return (
        <>
          <Typography variant="body2" color="text.secondary">Plan defaults are filled in. Changes for this client are shown on Review and need a reason.</Typography>
          <CustomerTermsFields catalog={catalog} value={s.terms} onChange={(t) => set({ terms: t })} errors={errors}
            showExpiry={false} sections={['limits']} title="Edition and limits" />
        </>
      );
      case 3: return (
        <CustomerTermsFields catalog={catalog} value={s.terms} onChange={(t) => set({ terms: t })} errors={errors}
          showExpiry={false} sections={['modules']} title="Modules, Settings sections and features" />
      );
      case 4: return (
        <Box>
          <RadioGroup value={s.install_mode} onChange={(e) => set({ install_mode: e.target.value })}>
            <FormControlLabel value="now" control={<Radio size="small" />} label="Register the installation now (pre-registration)" />
            <FormControlLabel value="later" control={<Radio size="small" />}
              label="Later — the customer sends an installation request, approved under Installation Requests" />
          </RadioGroup>
          {s.install_mode === 'now' && (
            <Grid container columnSpacing={2} sx={{ mt: 1 }}>
              <Grid item xs={12}>
                <TextField fullWidth size="small" multiline maxRows={4} label="Installation request code (GTR1…) or Installation ID"
                  value={s.installation.code} onChange={(e) => set({ installation: { ...s.installation, code: e.target.value } })}
                  error={Boolean(errors.installation)} helperText={errors.installation || 'From G OPTICALS → Licence Details on the customer\'s PC. The key is signed for that PC only.'} />
              </Grid>
              <Grid item xs={12} sm={4}>
                <TextField fullWidth size="small" label="Installation name" value={s.installation.name} placeholder="Main counter"
                  onChange={(e) => set({ installation: { ...s.installation, name: e.target.value } })} helperText=" " />
              </Grid>
              <Grid item xs={12} sm={4}>
                <TextField fullWidth size="small" label="Device / PC name" value={s.installation.device_name}
                  onChange={(e) => set({ installation: { ...s.installation, device_name: e.target.value } })} helperText=" " />
              </Grid>
              <Grid item xs={12} sm={4}>
                <TextField fullWidth size="small" type="date" label="Installation date" InputLabelProps={{ shrink: true }}
                  value={s.installation.installed_on} onChange={(e) => set({ installation: { ...s.installation, installed_on: e.target.value } })}
                  error={Boolean(errors.installed_on)} helperText={errors.installed_on || 'When the software was installed (not the subscription start)'} />
              </Grid>
            </Grid>
          )}
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>
            Installations allowed: {limitText(s.terms?.limits?.installations)}. More PCs are added later under the subscription.
          </Typography>
        </Box>
      );
      case 5: return s.payment ? (
        <PaymentFields catalog={catalog} value={s.payment} onChange={(p) => set({ payment: p })} errors={errors}
          exception={s.exception} onExceptionChange={(x) => set({ exception: x })} exceptionKinds={['EXCEPTION']}
          trialActive={s.trial.enabled} />
      ) : <CircularProgress size={20} />;
      case 6: return <Review s={s} review={review} errors={errors} changed={changedFromPlan} busy={busy}
        onReason={(v) => setS((x) => ({ ...x, override_reason: v }))} catalog={catalog} />;
      default: return null;
    }
  };

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="lg" fullWidth aria-labelledby="wizard-title">
      <DialogTitle id="wizard-title">
        Create Windows Local subscription{s.client ? ` — ${s.client.name}` : ''}{draftId && <Chip size="small" label="Draft" sx={{ ml: 1 }} />}
      </DialogTitle>
      <DialogContent dividers sx={{ minHeight: 420 }}>
        <Stepper nonLinear activeStep={step} alternativeLabel sx={{ mb: 3 }}>
          {STEPS.map((label, i) => (
            <Step key={label} completed={i < step}><StepButton onClick={() => go(i)} disabled={busy}>{label}</StepButton></Step>
          ))}
        </Stepper>
        {general && <Alert severity="error" sx={{ mb: 2 }}>{general}</Alert>}
        {stepBody()}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Box sx={{ flex: 1 }} />
        <Button onClick={saveDraft} disabled={busy}>Save draft</Button>
        <Button onClick={() => go(step - 1)} disabled={busy || step === 0}>Back</Button>
        {step < 6 ? (
          <Button variant="contained" onClick={() => go(step + 1)} disabled={busy}>Next</Button>
        ) : (
          <Button variant="contained" color="success" onClick={generate} disabled={busy || !review}
            startIcon={busy ? <CircularProgress size={16} color="inherit" /> : null}>
            Generate license
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}

function Review({ s, review, errors, changed, busy, onReason, catalog }) {
  if (!review) return busy ? <CircularProgress size={24} /> : <Alert severity="warning">Fix the steps above, then open Review again.</Alert>;
  const p = review.payment;
  const moduleLabel = (k) => catalog?.modules?.find((m) => m.key === k)?.label || k;
  const featureRows = (catalog?.features || []).map((f) => `${f.label}: ${(f.kind === 'limit' ? review.features?.[f.key] !== false : Boolean(review.features?.[f.key])) ? 'on' : 'off'}`);
  const dl = (rows) => (
    <Box component="dl" sx={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: 2, rowGap: 0.5, m: 0, fontSize: 14 }}>
      {rows.filter(Boolean).map(([k, v]) => <React.Fragment key={k}><dt style={{ color: '#666' }}>{k}</dt><dd style={{ margin: 0 }}>{v}</dd></React.Fragment>)}
    </Box>
  );
  const needReason = changed || (review.expiry_overridden && !review.trial);
  return (
    <Grid container spacing={3} data-testid="wizard-review">
      <Grid item xs={12} md={6}>
        <Typography variant="subtitle2" fontWeight={700} gutterBottom>Subscription</Typography>
        {dl([
          ['Client', `${s.client?.name} (${s.client?.client_code || 'new from workspace'})`],
          ['Plan', `${review.plan.name} · ${review.period}`],
          review.tier && ['Edition', review.tier],
          ['Start', fmtDate(review.starts_on)],
          ['Expiry', review.lifetime ? 'No expiry' : `${fmtDate(review.expires_on)}${review.expiry_overridden ? ` (calculated ${fmtDate(review.computed_expires_on)})` : ''}`],
          review.trial && ['Trial', 'Yes'],
          ['Grace', `${review.grace_days} days`],
          ...TERM_LIMITS.map(([k, label]) => [label, limitText(review.limits?.[k])]),
          ['Modules', (review.modules || []).map(moduleLabel).join(', ')],
          featureRows.length && ['Features', featureRows.join(' · ')],
          ['Installation', s.install_mode === 'now' ? `Register now${s.installation.name ? ` — ${s.installation.name}` : ''}` : 'Later (customer request)'],
        ])}
      </Grid>
      <Grid item xs={12} md={6}>
        <Typography variant="subtitle2" fontWeight={700} gutterBottom>Payment</Typography>
        {dl([
          ['Plan price', money(p.plan_price, p.currency)], ['Discount', money(p.discount, p.currency)],
          [`${p.tax_label || 'Tax'} ${p.tax_percent}%${p.tax_inclusive ? ' (included)' : ''}`, money(p.tax_amount, p.currency)],
          ['Final amount', <b key="t">{money(p.total, p.currency)}</b>],
          ['Status', p.status], p.method && ['Method', p.method], p.reference && ['Reference', p.reference],
          Number(p.amount_paid) > 0 && ['Received', money(p.amount_paid, p.currency)],
          s.exception && ['Approved before payment', `${s.exception.kind}: ${s.exception.reason}`],
        ])}
        {review.requires_payment_exception && !s.exception && (
          <Alert severity="warning" sx={{ mt: 1 }}>Payment is pending. Go back to Payment to record it or approve activation before payment.</Alert>
        )}
      </Grid>
      {review.changes?.length > 0 && (
        <Grid item xs={12}>
          <Typography variant="subtitle2" fontWeight={700}>Changes from the plan for this client</Typography>
          <Table size="small" aria-label="Changes from plan">
            <TableHead><TableRow><TableCell>Term</TableCell><TableCell>Plan</TableCell><TableCell>This client</TableCell></TableRow></TableHead>
            <TableBody>
              {review.changes.map((c) => (
                <TableRow key={`${c.field}-${c.label}`}>
                  <TableCell>{c.label}</TableCell><TableCell>{changeValue(c.from)}</TableCell>
                  <TableCell sx={{ color: changeTone(c.direction), fontWeight: 600 }}>{changeValue(c.to)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Grid>
      )}
      {needReason && (
        <Grid item xs={12}>
          <TextField fullWidth size="small" label="Reason for the changes from the plan (kept in the audit history)"
            value={s.override_reason} onChange={(e) => onReason(e.target.value)} error={Boolean(errors.override_reason)}
            helperText={errors.override_reason || ' '} />
        </Grid>
      )}
    </Grid>
  );
}
