// Vendor licence console helpers (cloud build only). The server signs, computes expiry dates and
// decides every rule; these helpers only label and format what it returns. Pure functions are
// covered by src/utils/__tests__/vendorLicensing.test.js.

export const LIC_API = '/api/superadmin/licensing/';

export const EDITION_LABEL = { WINDOWS_LOCAL: 'Windows Local', CLOUD: 'Cloud' };
export const CYCLE_LABEL = { MONTHLY: 'Monthly', YEARLY: 'Yearly', LIFETIME: 'Lifetime', FREE: 'Free', CUSTOM: 'Custom duration' };
// Free / Custom plans: a period of months + days (Free with neither never expires).
export const PERIOD_CYCLES = ['FREE', 'CUSTOM'];

export const PAYMENT_STATUS = {
  PENDING: { label: 'Pending', color: 'warning' },
  PAID: { label: 'Paid', color: 'success' },
  PARTIAL: { label: 'Partially paid', color: 'info' },
  COMPLIMENTARY: { label: 'Complimentary', color: 'default' },
  REFUNDED: { label: 'Refunded', color: 'error' },
};

export const INSTALLATION_STATUS = {
  PENDING: { label: 'Pending approval', color: 'warning' },
  APPROVED: { label: 'Active', color: 'success' },
  REJECTED: { label: 'Rejected', color: 'default' },
  RELEASED: { label: 'Released', color: 'default' },
};

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

// Display mirror of the server's payment maths (vendor_licensing/subscriptions.payment_amounts):
// price - discount = taxable; tax on top (exclusive) or inside it (inclusive). The server
// recomputes and is the only source of the stored amounts.
export const paymentAmounts = (price, discount = 0, taxPercent = 0, inclusive = false) => {
  const p = Number(price) || 0;
  const d = Number(discount) || 0;
  const r = Number(taxPercent) || 0;
  const taxable = round2(p - d);
  const tax = inclusive ? (r ? round2((taxable * r) / (100 + r)) : 0) : round2((taxable * r) / 100);
  const total = inclusive ? taxable : round2(taxable + tax);
  const errors = {};
  if (p < 0) errors.plan_price = 'The price cannot be negative.';
  if (d < 0 || d > p) errors.discount = 'Between 0 and the plan price.';
  if (r < 0 || r > 100) errors.tax_percent = 'Between 0 and 100 %.';
  return { plan_price: round2(p), discount: round2(d), taxable, tax_amount: tax, total, errors };
};

export const LICENCE_STATUS = {
  ACTIVE: { label: 'Active', color: 'success' },
  PENDING: { label: 'Upcoming (not started)', color: 'info' },
  EXPIRED: { label: 'Expired', color: 'error' },
  SUSPENDED: { label: 'Suspended', color: 'warning' },
  REVOKED: { label: 'Revoked', color: 'default' },
};

export const ACTIVATION_STATUS = {
  ACTIVATED: { label: 'Activated', color: 'success', hint: 'Confirmed online by the installation' },
  BOUND: { label: 'Bound (offline)', color: 'info', hint: 'Key bound to an installation; activation is offline' },
  NOT_ACTIVATED: { label: 'Awaiting activation', color: 'default', hint: 'Bound by the first online activation' },
  CLOUD: { label: 'Cloud workspace', color: 'info', hint: 'Enforced by the cloud backend' },
};

// Windows Local Super Admin: the customer activates offline, so "activation" is what the vendor
// knows: no Installation ID yet → key issued for an installation → activation confirmed.
export const LOCAL_ACTIVATION_STATUS = {
  ACTIVATED: { label: 'Activated', color: 'success', hint: 'Activation confirmed by the customer' },
  BOUND: { label: 'Key issued', color: 'info', hint: 'Key generated for the customer\'s installation; waiting for their activation confirmation' },
  NOT_ACTIVATED: { label: 'Awaiting Installation ID', color: 'warning', hint: 'Bind the customer\'s Installation ID to generate the key' },
  CLOUD: ACTIVATION_STATUS.CLOUD,
};

export const activationMeta = (lic, local) => (local && lic?.edition === 'WINDOWS_LOCAL'
  ? LOCAL_ACTIVATION_STATUS : ACTIVATION_STATUS)[lic?.activation_status] || {};

export const RENEWAL_STATUS = {
  OK: { label: 'Current', color: 'success' },
  DUE: { label: 'Renewal due', color: 'warning' },
  OVERDUE: { label: 'Renewal overdue', color: 'error' },
  RENEWED: { label: 'Renewed (next licence issued)', color: 'success' },
  UPCOMING: { label: 'Starts later', color: 'info' },
  NOT_REQUIRED: { label: 'Not required (lifetime)', color: 'default' },
  SUSPENDED: { label: 'Suspended', color: 'warning' },
  CLOSED: { label: 'Closed (revoked)', color: 'default' },
  NONE: { label: 'No subscription', color: 'default' },
};

// The five subscriptions the Local Super Admin sells (service.LOCAL_PLAN_PRESETS on the server).
export const LOCAL_SUBSCRIPTIONS = [
  ['local-monthly', 'Monthly'], ['local-quarterly', 'Quarterly'], ['local-half-yearly', 'Half-Yearly'],
  ['local-yearly', 'Yearly'], ['local-lifetime', 'Lifetime'],
];

export const LIMITS = [
  ['clients', 'Clients', 'max_clients'],
  ['companies', 'Companies', 'max_companies'],
  ['branches', 'Branches', 'max_branches'],
  ['branches_per_company', 'Branches per company', 'max_branches_per_company'],
  ['users', 'Named users', 'max_users'],
  ['installations', 'Installations', 'max_installations'],
];

// null / undefined = explicitly unlimited (the server never stores a blank as unlimited).
export const limitText = (value) => (value === null || value === undefined ? 'Unlimited' : String(value));

export const durationText = (cycle, duration, days = 0) => {
  if (cycle === 'LIFETIME') return 'Lifetime (no expiry)';
  if (PERIOD_CYCLES.includes(cycle)) {
    const m = Number(duration) || 0;
    const d = Number(days) || 0;
    if (!m && !d) return cycle === 'FREE' ? 'No expiry' : '—';
    return [m ? `${m} month${m === 1 ? '' : 's'}` : '', d ? `${d} day${d === 1 ? '' : 's'}` : ''].filter(Boolean).join(' + ');
  }
  const n = Number(duration) || 1;
  const unit = cycle === 'MONTHLY' ? 'month' : 'year';
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
};

export const priceText = (price, currency) => {
  const n = Number(price);
  if (!Number.isFinite(n)) return '—';
  return `${currency || ''} ${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`.trim();
};

// Short form of an installation id for tables; the full id is in the tooltip / detail.
export const shortInstall = (id) => (id ? `${String(id).slice(0, 8)}…` : '');

export const bindingText = (lic) => {
  if (!lic) return '—';
  if (lic.edition === 'CLOUD') return lic.client?.tenant_id ? `Workspace #${lic.client.tenant_id}` : 'Cloud';
  if (!lic.install_id) return 'First activation';
  return `${shortInstall(lic.install_id)}${lic.hardware_bound ? ' + machine' : ''}`;
};

export const daysLeftText = (lic) => {
  if (!lic || lic.lifetime) return 'Never expires';
  if (lic.days_left === null || lic.days_left === undefined) return '';
  if (lic.days_left < 0) return `Ended ${-lic.days_left} day${lic.days_left === -1 ? '' : 's'} ago`;
  return `${lic.days_left} day${lic.days_left === 1 ? '' : 's'} left`;
};

// A plan body for POST/PATCH from the form: every limit is sent, null only when "Unlimited" is ticked.
export const planBody = (form) => {
  const period = PERIOD_CYCLES.includes(form.billing_cycle);
  const body = {
    name: (form.name || '').trim(), code: (form.code || '').trim(), description: form.description || '',
    edition: form.edition, billing_cycle: form.billing_cycle,
    duration: form.billing_cycle === 'LIFETIME' ? 1 : (period ? Number(form.duration) || 0 : Number(form.duration) || 1),
    duration_days: period ? Number(form.duration_days) || 0 : 0,
    price: form.billing_cycle === 'FREE' ? '0' : String(form.price === '' || form.price === undefined ? '0' : form.price),
    currency: (form.currency || '').toUpperCase(),
    tier: form.tier || '', tax_label: (form.tax_label || '').trim(), tax_percent: String(Number(form.tax_percent) || 0),
    tax_inclusive: Boolean(form.tax_inclusive), trial_days: Number(form.trial_days) || 0,
    storage_gb: form.unlimited?.storage_gb || form.storage_gb === '' || form.storage_gb === undefined ? null : Number(form.storage_gb),
    host_requirements: form.host_requirements || '',
    features: { ...(form.features || {}) },
    modules: [...(form.modules || [])], grace_days: Number(form.grace_days ?? 7),
    settings_features: form.all_features ? null : [...(form.settings_features || [])],
  };
  LIMITS.forEach(([key, , field]) => {
    if (form.edition === 'CLOUD' && key === 'clients') { body[field] = null; return; }
    body[field] = form.unlimited?.[key] ? null : (form[field] === '' || form[field] === undefined ? undefined : Number(form[field]));
  });
  return body;
};

// Client-side checks before sending (the server re-checks everything).
export const planErrors = (form) => {
  const out = {};
  if (!(form.name || '').trim()) out.name = 'Give the plan a name.';
  if (!/^[A-Za-z]{3}$/.test(form.currency || '')) out.currency = 'Use a 3-letter code such as INR.';
  if (form.price !== '' && (Number.isNaN(Number(form.price)) || Number(form.price) < 0)) out.price = 'Enter a price of 0 or more.';
  if (form.billing_cycle === 'MONTHLY' || form.billing_cycle === 'YEARLY') {
    const d = Number(form.duration);
    if (!Number.isInteger(d) || d < 1 || d > 60) out.duration = 'Between 1 and 60.';
  } else if (PERIOD_CYCLES.includes(form.billing_cycle)) {
    const m = Number(form.duration || 0);
    const d = Number(form.duration_days || 0);
    if (!Number.isInteger(m) || m < 0 || m > 60) out.duration = 'Months: 0 to 60.';
    if (!Number.isInteger(d) || d < 0 || d > 365) out.duration_days = 'Days: 0 to 365.';
    if (form.billing_cycle === 'CUSTOM' && !out.duration && !out.duration_days && m + d < 1) {
      out.duration = 'Give the custom duration in months and / or days.';
    }
  }
  if (form.billing_cycle === 'FREE' && Number(form.price || 0) !== 0) out.price = 'A Free plan costs 0.';
  const tax = Number(form.tax_percent || 0);
  if (Number.isNaN(tax) || tax < 0 || tax > 100) out.tax_percent = 'Between 0 and 100.';
  if (!form.unlimited?.storage_gb && form.storage_gb !== '' && form.storage_gb !== undefined
    && (!Number.isInteger(Number(form.storage_gb)) || Number(form.storage_gb) < 1)) {
    out.storage_gb = 'Whole GB (1 or more), or tick Not limited.';
  }
  LIMITS.forEach(([key, , field]) => {
    if (form.edition === 'CLOUD' && key === 'clients') return;
    if (form.unlimited?.[key]) return;
    const v = form[field];
    const min = key === 'clients' ? 0 : 1;
    if (v === '' || v === undefined || v === null || !Number.isInteger(Number(v)) || Number(v) < min) {
      out[field] = `Enter a number (${min} or more) or tick Unlimited.`;
    }
  });
  if (!(form.modules || []).length) out.modules = 'Switch on at least one module.';
  if ((form.modules || []).includes('accounts') && (form.modules || []).includes('financial')) {
    out.modules = 'A client gets Accounts (basic) or Financial (enterprise), not both.';
  }
  return out;
};

export const emptyPlanForm = (edition = 'WINDOWS_LOCAL', modules = []) => ({
  name: '', code: '', description: '', edition, billing_cycle: 'YEARLY', duration: 1, duration_days: 0, price: '',
  currency: 'INR', tier: 'STANDARD', tax_label: '', tax_percent: '0', tax_inclusive: false, trial_days: 0,
  max_clients: '0', max_companies: '1', max_branches: '1', max_branches_per_company: '1', max_users: '5',
  max_installations: '1', storage_gb: '', host_requirements: '', features: {},
  unlimited: { storage_gb: true },
  modules, all_features: true, settings_features: [], grace_days: 7,
});

export const planToForm = (plan) => ({
  ...emptyPlanForm(plan.edition, plan.modules),
  ...plan,
  price: plan.price ?? '',
  tax_percent: plan.tax_percent ?? '0',
  max_clients: plan.max_clients ?? '', max_companies: plan.max_companies ?? '',
  max_branches: plan.max_branches ?? '', max_users: plan.max_users ?? '',
  max_branches_per_company: plan.max_branches_per_company ?? '', max_installations: plan.max_installations ?? '',
  storage_gb: plan.storage_gb ?? '',
  features: { ...(plan.features || {}) },
  unlimited: {
    ...Object.fromEntries(LIMITS.map(([key, , field]) => [key, plan[field] === null])),
    storage_gb: plan.storage_gb === null || plan.storage_gb === undefined,
  },
  all_features: plan.settings_features === null || plan.settings_features === undefined,
  settings_features: plan.settings_features || [],
});

// Diff rows from a renew / change-plan preview, with the colour the console shows.
// A module feature is OFF unless ticked; Multi-Company / Multi-Branch (kind 'limit') are ON unless
// switched off (OFF caps the matching limits at 1 on the server).
export const featureOn = (feature, features) => (feature.kind === 'limit'
  ? (features || {})[feature.key] !== false : Boolean((features || {})[feature.key]));

export const tierOptions = (catalog) => catalog?.tier_options?.length
  ? catalog.tier_options
  : (catalog?.tiers || ['STANDARD', 'PROFESSIONAL', 'ENTERPRISE']).map((k) => ({ key: k, label: k.charAt(0) + k.slice(1).toLowerCase() }));

export const changeTone = (direction) => ({ increase: 'success.main', decrease: 'error.main' }[direction] || 'text.primary');

export const changeValue = (value) => {
  if (value === null || value === undefined) return '—';
  if (Array.isArray(value)) return value.join(', ');
  return String(value);
};

// ---- payment form (wizard, renew / upgrade, record payment) -------------------------------------
export const PAID_STATUSES = ['PAID', 'PARTIAL', 'REFUNDED'];

export const emptyPayment = (defaults = {}) => ({
  plan_price: defaults.price ?? '0', discount: '0', tax_percent: defaults.tax_percent ?? '0',
  tax_inclusive: Boolean(defaults.tax_inclusive), tax_label: defaults.tax_label || '', currency: defaults.currency || 'INR',
  status: 'PENDING', amount_paid: '', method: '', reference: '', paid_on: '', notes: '',
});

// Request body: the server recomputes every amount; a Paid payment is always the full total.
export const paymentBody = (p) => {
  const body = {
    plan_price: String(p.plan_price === '' ? 0 : p.plan_price), discount: String(p.discount === '' ? 0 : p.discount),
    tax_percent: String(p.tax_percent === '' ? 0 : p.tax_percent), tax_inclusive: Boolean(p.tax_inclusive),
    tax_label: p.tax_label || '', currency: (p.currency || '').toUpperCase(), status: p.status,
    method: PAID_STATUSES.includes(p.status) ? p.method : '', reference: p.reference || '', notes: p.notes || '',
  };
  if (p.status === 'PARTIAL' || p.status === 'REFUNDED') body.amount_paid = String(p.amount_paid === '' ? 0 : p.amount_paid);
  if (PAID_STATUSES.includes(p.status) && p.paid_on) body.paid_on = p.paid_on;
  return body;
};

export const paymentErrors = (p) => {
  const { total, errors } = paymentAmounts(p.plan_price, p.discount, p.tax_percent, p.tax_inclusive);
  const out = { ...errors };
  if (PAID_STATUSES.includes(p.status) && !p.method) out.method = 'Choose the payment method.';
  if (p.status === 'PARTIAL') {
    const a = Number(p.amount_paid);
    if (!(a > 0 && a < total)) out.amount_paid = `More than 0 and less than ${total}.`;
  }
  if (p.status === 'REFUNDED') {
    const a = Number(p.amount_paid);
    if (Number.isNaN(a) || a < 0 || a > total) out.amount_paid = `Between 0 and ${total}.`;
  }
  return out;
};

// Pending money on a paid subscription needs an approved trial / exception (server: payment_gate).
export const needsException = (p) => p.status === 'PENDING'
  && paymentAmounts(p.plan_price, p.discount, p.tax_percent, p.tax_inclusive).total > 0;
