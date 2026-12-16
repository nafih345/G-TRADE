import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bindingText, daysLeftText, durationText, emptyPayment, emptyPlanForm, featureOn, limitText, needsException, paymentAmounts, paymentBody,
  paymentErrors, planBody, planErrors, planToForm,
} from '../../components/superadmin/licensing/licenceApi.js';

test('unlimited is explicit: a blank limit is an error, a ticked box is null', () => {
  const form = { ...emptyPlanForm('WINDOWS_LOCAL', ['sales', 'admin']), name: 'Pro', price: '100', max_users: '' };
  assert.ok(planErrors(form).max_users);
  const ticked = { ...form, unlimited: { users: true } };
  assert.equal(planErrors(ticked).max_users, undefined);
  const body = planBody(ticked);
  assert.equal(body.max_users, null);
  assert.equal(body.max_companies, 1);
  assert.equal(body.max_clients, 0, 'zero clients is a real limit for Windows plans');
});

test('cloud plans never send a client limit and lifetime has no duration', () => {
  const form = { ...emptyPlanForm('CLOUD', ['sales', 'admin']), name: 'Cloud', billing_cycle: 'LIFETIME', duration: 7, price: '1' };
  const body = planBody(form);
  assert.equal(body.max_clients, null);
  assert.equal(body.duration, 1);
  assert.deepEqual(planErrors(form), {});
});

test('both accounting tiers and bad currency are refused before sending', () => {
  const form = { ...emptyPlanForm(), name: 'X', price: '1', currency: 'RUPEES', modules: ['accounts', 'financial'] };
  const errs = planErrors(form);
  assert.ok(errs.currency);
  assert.ok(errs.modules);
});

test('planToForm round-trips unlimited flags and feature permissions', () => {
  const plan = { id: 'p', name: 'Y', edition: 'WINDOWS_LOCAL', billing_cycle: 'YEARLY', duration: 1, price: '9.00',
    currency: 'INR', max_clients: 0, max_companies: null, max_branches: 3, max_users: 5, modules: ['sales'],
    settings_features: ['store'], grace_days: 7 };
  const form = planToForm(plan);
  assert.equal(form.unlimited.companies, true);
  assert.equal(form.unlimited.users, false);
  assert.equal(form.all_features, false);
  const body = planBody(form);
  assert.equal(body.max_companies, null);
  assert.deepEqual(body.settings_features, ['store']);
});

test('labels', () => {
  assert.equal(limitText(null), 'Unlimited');
  assert.equal(limitText(0), '0');
  assert.equal(durationText('MONTHLY', 3), '3 months');
  assert.equal(durationText('YEARLY', 1), '1 year');
  assert.equal(durationText('LIFETIME', 1), 'Lifetime (no expiry)');
  assert.equal(daysLeftText({ lifetime: true }), 'Never expires');
  assert.equal(daysLeftText({ lifetime: false, days_left: -1 }), 'Ended 1 day ago');
  assert.equal(bindingText({ edition: 'WINDOWS_LOCAL', install_id: '' }), 'First activation');
  assert.equal(bindingText({ edition: 'WINDOWS_LOCAL', install_id: '5b0c1f7e-aaaa', hardware_bound: true }), '5b0c1f7e… + machine');
  assert.equal(bindingText({ edition: 'CLOUD', client: { tenant_id: 4 } }), 'Workspace #4');
});

test('Client Management labels: Windows activation, renewal status and the five subscriptions', async () => {
  const { activationMeta, RENEWAL_STATUS, LOCAL_SUBSCRIPTIONS } = await import('../../components/superadmin/licensing/licenceApi.js');
  const win = { edition: 'WINDOWS_LOCAL' };
  assert.equal(activationMeta({ ...win, activation_status: 'NOT_ACTIVATED' }, true).label, 'Awaiting Installation ID');
  assert.equal(activationMeta({ ...win, activation_status: 'BOUND' }, true).label, 'Key issued');
  assert.equal(activationMeta({ ...win, activation_status: 'ACTIVATED' }, true).label, 'Activated');
  // The cloud console keeps its online-activation wording.
  assert.equal(activationMeta({ ...win, activation_status: 'NOT_ACTIVATED' }, false).label, 'Awaiting activation');
  assert.deepEqual(Object.keys(RENEWAL_STATUS).sort(), ['CLOSED', 'DUE', 'NONE', 'NOT_REQUIRED', 'OK', 'OVERDUE', 'RENEWED', 'SUSPENDED', 'UPCOMING']);
  assert.deepEqual(LOCAL_SUBSCRIPTIONS.map(([, label]) => label), ['Monthly', 'Quarterly', 'Half-Yearly', 'Yearly', 'Lifetime']);
});

test('Free and Custom plans: months + days, Free costs nothing and may never expire', () => {
  assert.equal(durationText('FREE', 0, 0), 'No expiry');
  assert.equal(durationText('CUSTOM', 1, 15), '1 month + 15 days');
  assert.equal(durationText('CUSTOM', 0, 45), '45 days');
  const custom = { ...emptyPlanForm('WINDOWS_LOCAL', ['sales', 'admin']), name: 'Trial', billing_cycle: 'CUSTOM', duration: 0, duration_days: 0, price: '0' };
  assert.ok(planErrors(custom).duration, 'a custom plan needs some duration');
  const ok = { ...custom, duration_days: 45 };
  assert.equal(planErrors(ok).duration, undefined);
  const body = planBody(ok);
  assert.equal(body.duration, 0);
  assert.equal(body.duration_days, 45);
  const free = { ...custom, billing_cycle: 'FREE', price: '10' };
  assert.ok(planErrors(free).price);
  assert.equal(planBody(free).price, '0');
  assert.equal(planBody({ ...custom, billing_cycle: 'YEARLY', duration: 1, duration_days: 9 }).duration_days, 0);
});

test('new plan fields: storage "not limited", installations, features round-trip', () => {
  const form = { ...emptyPlanForm('WINDOWS_LOCAL', ['sales', 'wholesale']), name: 'Ent', price: '5000',
    features: { wholesale_order_status: true, multi_branch: false } };
  assert.equal(planBody(form).storage_gb, null);
  assert.equal(planBody(form).max_installations, 1);
  const limited = { ...form, unlimited: {}, storage_gb: '0' };
  assert.ok(planErrors(limited).storage_gb);
  assert.equal(planBody({ ...limited, storage_gb: '20' }).storage_gb, 20);
  const back = planToForm({ ...planBody({ ...limited, storage_gb: '20' }), id: 'x' });
  assert.equal(back.unlimited.storage_gb, false);
  assert.equal(back.storage_gb, 20);
  assert.deepEqual(back.features, { wholesale_order_status: true, multi_branch: false });
  assert.equal(planToForm({ ...planBody(form), id: 'y' }).unlimited.storage_gb, true);
});

test('paymentAmounts mirrors the server: exclusive and inclusive tax, discount bounds', () => {
  assert.deepEqual(
    (({ taxable, tax_amount, total }) => ({ taxable, tax_amount, total }))(paymentAmounts('10000', '1000', '18', false)),
    { taxable: 9000, tax_amount: 1620, total: 10620 });
  const inc = paymentAmounts('1180', '0', '18', true);
  assert.equal(inc.tax_amount, 180);
  assert.equal(inc.total, 1180);
  assert.ok(paymentAmounts('100', '150', '0').errors.discount);
  assert.equal(paymentAmounts('0', '0', '18').total, 0);
});

test('payment form: paid needs a method, partial is strictly between, pending money needs an exception', () => {
  const p = emptyPayment({ price: '1000', tax_percent: '18', currency: 'INR' });
  assert.equal(needsException(p), true);
  assert.equal(needsException({ ...p, plan_price: '0' }), false, 'nothing to collect');
  assert.ok(paymentErrors({ ...p, status: 'PAID' }).method);
  assert.deepEqual(paymentErrors({ ...p, status: 'PAID', method: 'UPI' }), {});
  assert.ok(paymentErrors({ ...p, status: 'PARTIAL', method: 'CASH', amount_paid: '1180' }).amount_paid);
  assert.deepEqual(paymentErrors({ ...p, status: 'PARTIAL', method: 'CASH', amount_paid: '500' }), {});
  const body = paymentBody({ ...p, status: 'PAID', method: 'UPI', amount_paid: '5', paid_on: '2026-12-01' });
  assert.equal(body.amount_paid, undefined, 'paid is always the full total, computed by the server');
  assert.equal(body.paid_on, '2026-12-01');
  assert.equal(paymentBody(p).method, '', 'no method on a pending payment');
});

test('features: module features default off, Multi-Company / Multi-Branch default on', () => {
  assert.equal(featureOn({ key: 'wholesale_order_status', kind: 'module_feature' }, {}), false);
  assert.equal(featureOn({ key: 'multi_branch', kind: 'limit' }, {}), true);
  assert.equal(featureOn({ key: 'multi_branch', kind: 'limit' }, { multi_branch: false }), false);
});
