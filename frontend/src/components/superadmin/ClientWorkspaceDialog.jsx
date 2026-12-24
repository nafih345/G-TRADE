// One client's workspace in the platform console: Overview (client details, limits, status),
// Subscription & Plans (current subscription, renew / extend / change plan, history), Modules &
// Permissions, Users, Branches, Data & Audit (read-only records), Backups and History. Every save answers with the full client detail, which
// replaces what is shown here and is passed up (onUpdated) to refresh the list row.
import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import {
  Box, Dialog, DialogTitle, DialogContent, DialogActions, Button, Tabs, Tab, LinearProgress, Alert, Stack,
  Typography, TextField, Grid, Chip, Divider, CircularProgress, Table, TableHead, TableRow, TableCell, TableBody,
  MenuItem,
} from '@mui/material';
import { Save as SaveIcon, PowerSettingsNew as PowerIcon } from '@mui/icons-material';
import { notify } from '../../utils/notify';
import { apiErrorMessage } from '../../utils/apiError';
import ModuleAccessEditor from './ModuleAccessEditor';
import RolePermissionsEditor from './RolePermissionsEditor';
import ClientUsersPanel from './ClientUsersPanel';
import ClientBranchesPanel from './ClientBranchesPanel';
import ClientDataPanel from './ClientDataPanel';
import ClientBackupsPanel from './ClientBackupsPanel';
import { DeactivateDialog, ReactivateDialog } from './LifecycleDialogs';
import HostedSubscriptionsPanel from './licensing/HostedSubscriptionsPanel';
import ManualSubscriptionPanel from './ManualSubscriptionPanel';
import { SUBSCRIPTION_STATUS } from './licensing/HostedSubscriptionFields';
import { IS_LOCAL_EDITION } from '../../utils/edition';
import { useAuth } from '../../context/AuthContext';
import { MAIN_PC_NOTICE, clientAccess } from '../../utils/clientAccess';
import {
  API, STATUS_META, countryName, fmtDate, fmtDateTime, isReauth, lifecycleOf, packageLabel, planLabel, splitErrors,
} from './clientApi';

const ACTION_LABELS = {
  ONBOARDED: 'Client onboarded',
  DEACTIVATED: 'Deactivated',
  DEACTIVATION_SCHEDULED: 'Deactivation scheduled',
  DEACTIVATION_EFFECTIVE: 'Scheduled deactivation took effect',
  DEACTIVATION_CANCELLED: 'Scheduled deactivation cancelled',
  REACTIVATED: 'Reactivated',
  MODULES_CHANGED: 'Modules changed',
  PERMISSIONS_CHANGED: 'Role permissions changed',
  SEATS_CHANGED: 'Seat limit changed',
  SUBSCRIPTION_CHANGED: 'Subscription changed',
  INVITATION_ISSUED: 'Setup link issued',
  INVITATION_ACCEPTED: 'Setup link used (password set)',
  WORKSPACE_OPENED: 'Workspace opened by platform admin',
  COMPANY_LIMIT_CHANGED: 'Company limit changed',
  DEFAULTS_PROVISIONED: 'Default masters provisioned',
  PROFILE_UPDATED: 'Profile updated',
  USER_ADDED: 'User added',
  USER_UPDATED: 'User updated',
  PASSWORD_RESET: 'Password reset',
  BRANCH_ADDED: 'Branch added',
  BRANCH_UPDATED: 'Branch updated',
  DATA_VIEWED: 'Data viewed',
  DATA_EXPORTED: 'Data exported (CSV)',
  BACKUP_REQUESTED: 'Backup requested',
  BACKUP_COMPLETED: 'Backup completed',
  BACKUP_FAILED: 'Backup failed',
  BACKUP_DOWNLOADED: 'Backup downloaded',
  BACKUP_DELETED: 'Backup deleted',
  BACKUP_RETENTION_DELETED: 'Backup removed by retention',
  BACKUP_SCHEDULE_CHANGED: 'Backup schedule changed',
};

// Tab indexes (existing values unchanged). Subscription & Plans is shown second but keeps index 7,
// so links that open a tab by number keep working.
export const WORKSPACE_TABS = { overview: 0, modules: 1, users: 2, branches: 3, data: 4, backups: 5, history: 6, subscription: 7 };

const describe = (row, catalog) => {
  const d = row.details || {};
  if (d.backup) return `${d.backup} · ${d.sections}${d.rows != null ? ` · ${d.rows} records` : ''}${d.error ? ` · ${d.error}` : ''}`;
  if (d.dataset) return `${d.label || d.dataset}${d.rows != null ? ` · ${d.rows} rows` : ''}`;
  if (d.username) return `${d.username}${d.role ? ` · ${d.role.replace(/_/g, ' ')}` : ''}`;
  if (d.branch) return `${d.branch} (${d.code})`;
  if (d.package) return `${packageLabel(catalog, d.package)} · ${d.max_users} seats`;
  if (d.changes) {
    return Object.entries(d.changes).map(([k, v]) => {
      if (k === 'modules') return `modules: ${(v.to || []).join(', ')}`;
      if (k === 'role_permissions') return 'role permissions';
      if (k === 'settings_features') return `settings sections: ${v.to ? v.to.join(', ') : 'all'}`;
      if (k === 'module_features') return `module features: ${Object.keys(v.to || {}).filter((f) => v.to[f]).join(', ') || 'none'}`;
      if (k === 'sections') return `scope: ${(v || []).length ? v.join(', ') : 'full client'}`;
      if (typeof v !== 'object' || v === null) return `${k.replace(/_/g, ' ')}: ${v}`;
      if (k === 'package') return `package: ${packageLabel(catalog, v.from)} → ${packageLabel(catalog, v.to)}`;
      return `${k.replace(/_/g, ' ')}: ${v.from ?? '—'} → ${v.to ?? '—'}`;
    }).join(' · ');
  }
  if (d.category) return catalog.deactivation_categories.find((c) => c.key === d.category)?.label || d.category;
  return '';
};

// Overview form fields: [key, kind]. Numbers are compared / sent in their API shape. The plan and
// its dates are managed in the Subscription & Plans tab.
const OVERVIEW_FIELDS = [
  ['name', 'text'], ['owner_name', 'text'], ['contact_email', 'text'], ['contact_phone', 'text'],
  ['country', 'text'], ['address', 'text'], ['max_users', 'int'], ['max_branches', 'intOrNull'],
];

/** The client's current subscription for display: the signed one, else the workspace's own terms. */
export const subscriptionView = (t) => {
  const sub = t.subscription;
  if (sub) {
    return { signed: true, id: sub.subscription_id, clientId: sub.client_code, plan: sub.plan, startsOn: sub.starts_on,
      expiresOn: sub.expires_on, lifetime: sub.lifetime, installId: sub.install_id, status: sub.status,
      cloudHosted: !sub.install_id && !IS_LOCAL_EDITION };
  }
  return { signed: false, id: null, clientId: null, plan: t.subscription_plan, startsOn: t.subscription_starts_on,
    expiresOn: t.subscription_expires_on, lifetime: t.subscription_plan === 'PERPETUAL', installId: null,
    status: t.subscription_status, cloudHosted: !IS_LOCAL_EDITION };
};
const toApi = (kind, value) => {
  if (kind === 'int') return Number(value);
  if (kind === 'intOrNull' || kind === 'date') return value === '' || value == null ? null : (kind === 'date' ? value : Number(value));
  return value ?? '';
};

function Overview({ catalog, tenant, onSave, saving, onLifecycle, onSubscriptions, readOnly }) {
  const view = subscriptionView(tenant);
  const subMeta = SUBSCRIPTION_STATUS[view.status];
  // A licensed cloud client's seats and branches come from its licence; a Windows hosted workspace
  // keeps them editable (its subscription drives plan and dates only).
  const limitsManaged = !IS_LOCAL_EDITION && Boolean(tenant.licence);
  const [form, setForm] = useState({});
  const [errors, setErrors] = useState({});
  useEffect(() => {
    setForm(Object.fromEntries(OVERVIEW_FIELDS.map(([k]) => [k, tenant[k] ?? ''])));
    setErrors({});
  }, [tenant]);
  const set = (key) => (e) => { setForm((f) => ({ ...f, [key]: e.target.value })); setErrors((x) => ({ ...x, [key]: undefined })); };
  // An inferred country (blank on the client, taken from its store profile) counts as a change so
  // Save stores it on the client.
  const changed = OVERVIEW_FIELDS.filter(([k, kind]) => toApi(kind, form[k]) !== toApi(kind, tenant[k] ?? '')
    || (k === 'country' && tenant.country_inferred && form.country));
  const dirty = changed.length > 0;
  const status = STATUS_META[tenant.status] || STATUS_META.ACTIVE;

  const submit = async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(changed.map(([k, kind]) => [k, toApi(kind, form[k])]));
    if (limitsManaged) { delete body.max_users; delete body.max_branches; }
    const fieldErrors = await onSave(body, OVERVIEW_FIELDS.map(([k]) => k));
    if (fieldErrors) setErrors(fieldErrors);
  };
  const field = (key, label, props = {}) => (
    <TextField fullWidth size="small" label={label} value={form[key] ?? ''} onChange={set(key)}
      error={Boolean(errors[key])} helperText={errors[key] || props.helperText || ' '} {...props}
      disabled={readOnly || props.disabled} />
  );

  return (
    <Grid container spacing={3}>
      <Grid item xs={12} md={7}>
        <Box component="form" noValidate onSubmit={submit}>
          <Typography variant="subtitle2" fontWeight={700} gutterBottom>Client profile</Typography>
          <Grid container columnSpacing={2}>
            <Grid item xs={12} sm={6}>{field('name', 'Client / Organization Name', { inputProps: { maxLength: 150 } })}</Grid>
            <Grid item xs={12} sm={6}>{field('owner_name', 'Owner Name', { inputProps: { maxLength: 150 } })}</Grid>
            <Grid item xs={12} sm={6}>{field('contact_email', 'Contact email', { type: 'email' })}</Grid>
            <Grid item xs={12} sm={6}>{field('contact_phone', 'Contact phone', { type: 'tel', inputProps: { maxLength: 20 } })}</Grid>
            <Grid item xs={12} sm={6}>
              {field('country', 'Country', {
                select: true,
                helperText: tenant.country_inferred ? 'Taken from the store profile — Save to keep it on the client' : undefined,
                children: [<MenuItem key="" value="">—</MenuItem>,
                  ...(catalog.localization?.countries || []).map((c) => <MenuItem key={c.code} value={c.code}>{c.name}</MenuItem>)],
              })}
            </Grid>
            <Grid item xs={12} sm={6}>{field('address', 'Address', { inputProps: { maxLength: 1000 } })}</Grid>
          </Grid>
          {!tenant.is_platform && (
            <>
              <Typography variant="subtitle2" fontWeight={700} gutterBottom>Limits</Typography>
              {limitsManaged && (
                <Alert severity="info" sx={{ mb: 2 }}
                  action={<Button size="small" color="inherit" onClick={onSubscriptions}>Subscription &amp; Plans</Button>}>
                  Seats, branches and modules come from subscription <b>{tenant.licence.lic_id}</b>. Change the plan to change them.
                </Alert>
              )}
              <Grid container columnSpacing={2}>
                <Grid item xs={6} sm={4}>
                  {field('max_users', 'Max users (seats)', { type: 'number', inputProps: { min: 1, max: 10000 }, disabled: limitsManaged,
                    helperText: `${tenant.active_user_count} active now` })}
                </Grid>
                <Grid item xs={6} sm={4}>
                  {field('max_branches', 'Max branches', { type: 'number', inputProps: { min: 1, max: 1000 }, disabled: limitsManaged,
                    helperText: `${tenant.active_branch_count ?? tenant.branch_count} active · blank = no limit` })}
                </Grid>
              </Grid>
            </>
          )}
          <Stack direction="row" justifyContent="flex-end" sx={{ display: readOnly ? 'none' : 'flex' }}>
            <Button type="submit" variant="contained" disabled={!dirty || saving}
              startIcon={saving ? <CircularProgress size={16} color="inherit" /> : <SaveIcon />}>Save</Button>
          </Stack>
        </Box>
      </Grid>
      <Grid item xs={12} md={5}>
        <Typography variant="subtitle2" fontWeight={700} gutterBottom>Account</Typography>
        <Box component="dl" sx={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: 2, rowGap: 0.75, m: 0, fontSize: 14 }}>
          <dt>Status</dt><dd style={{ margin: 0 }}><Chip size="small" label={status.label} color={status.color} /></dd>
          <dt>Tenant ID</dt><dd style={{ margin: 0 }}>#{tenant.id} · {tenant.code}</dd>
          <dt>Client ID</dt><dd style={{ margin: 0, fontFamily: 'monospace' }}>{view.clientId || tenant.code}</dd>
          <dt>Company</dt><dd style={{ margin: 0 }}>{tenant.company_name || '—'}</dd>
          <dt>Country</dt><dd style={{ margin: 0 }}>{tenant.country ? countryName(catalog, tenant.country) : '—'}</dd>
          <dt>Created</dt><dd style={{ margin: 0 }}>{fmtDate(tenant.created_at)}</dd>
          <dt>Owner login</dt><dd style={{ margin: 0, fontFamily: 'monospace' }}>{tenant.primary_admin || '—'}</dd>
          <dt>Branches</dt><dd style={{ margin: 0 }}>{tenant.active_branch_count ?? tenant.branch_count} active{tenant.max_branches ? ` of ${tenant.max_branches}` : ''}</dd>
          <dt>Enabled modules</dt>
          <dd style={{ margin: 0 }}>{tenant.is_platform ? 'All' : `${(tenant.modules || []).length} · ${packageLabel(catalog, tenant.package)}`}</dd>
          {!tenant.is_platform && (
            <>
              <dt>Subscription ID</dt><dd style={{ margin: 0, fontFamily: 'monospace' }}>{view.id || '— (manual terms)'}</dd>
              <dt>Installation ID</dt>
              <dd style={{ margin: 0, fontFamily: 'monospace', wordBreak: 'break-all' }}>
                {view.installId || (view.cloudHosted ? 'Cloud-hosted' : (view.signed ? 'Not bound yet' : '—'))}
              </dd>
              <dt>Plan</dt><dd style={{ margin: 0 }}>{view.signed ? view.plan : planLabel(catalog, view.plan)}</dd>
              <dt>Start date</dt><dd style={{ margin: 0 }}>{fmtDate(view.startsOn)}</dd>
              <dt>Expiry date</dt>
              <dd style={{ margin: 0 }}>
                {view.lifetime || !view.expiresOn ? 'Never'
                  : `${fmtDate(view.expiresOn)} (${tenant.days_to_expiry >= 0 ? `${tenant.days_to_expiry} days left` : 'ended'})`}
              </dd>
              <dt>Subscription</dt>
              <dd style={{ margin: 0 }}>{subMeta ? <Chip size="small" variant="outlined" label={subMeta.label} color={subMeta.color} /> : '—'}</dd>
            </>
          )}
          {tenant.status !== 'ACTIVE' && (
            <>
              <dt>{tenant.status === 'SCHEDULED' ? 'Deactivates on' : 'Deactivated from'}</dt>
              <dd style={{ margin: 0 }}>{fmtDate(tenant.deactivation_effective_date)}{tenant.deactivation_until ? ` (planned until ${fmtDate(tenant.deactivation_until)})` : ''}</dd>
              <dt>Recorded</dt><dd style={{ margin: 0 }}>{fmtDateTime(tenant.deactivated_at)} by {tenant.deactivated_by || '—'}</dd>
              <dt>Reason</dt><dd style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{tenant.deactivation_reason}</dd>
            </>
          )}
        </Box>
        {!tenant.is_platform && (
          <Stack direction="row" spacing={1} sx={{ mt: 2 }} flexWrap="wrap" useFlexGap>
            {onSubscriptions && <Button variant="outlined" onClick={onSubscriptions}>Manage subscription</Button>}
            {!readOnly && (
              <Button variant="outlined" color={lifecycleOf(tenant.status).color} startIcon={<PowerIcon />}
                onClick={onLifecycle}>
                {`${lifecycleOf(tenant.status).label} client…`}
              </Button>
            )}
          </Stack>
        )}
      </Grid>
    </Grid>
  );
}

const subscriptionOf = (t) => ({
  package: t.package, modules: t.modules, settings_features: t.settings_features ?? null,
  module_features: { ...(t.module_features || {}) },
});
const featuresKey = (f) => JSON.stringify(Object.keys(f || {}).sort().filter((k) => f[k]));

function ModulesTab({ catalog, tenant, onSave, saving }) {
  const [value, setValue] = useState(() => subscriptionOf(tenant));
  const sectionsKey = (tenant.settings_features ?? []).join();
  const tenantFeatures = featuresKey(tenant.module_features);
  useEffect(() => { setValue(subscriptionOf(tenant)); }, [tenant.package, tenant.modules, sectionsKey, tenantFeatures]); // eslint-disable-line react-hooks/exhaustive-deps
  const featuresDirty = featuresKey(value.module_features) !== tenantFeatures;
  const dirty = value.package !== tenant.package || value.modules.join() !== tenant.modules.join()
    || JSON.stringify(value.settings_features ?? null) !== JSON.stringify(tenant.settings_features ?? null)
    || featuresDirty;
  const [error, setError] = useState('');

  const save = async () => {
    setError('');
    // Settings off: the section pick is kept as it was (it only applies while Settings is on).
    // The platform account keeps every module: only its optional features are saved.
    const body = tenant.is_platform ? {} : { package: value.package, modules: value.modules };
    if (!tenant.is_platform && value.modules.includes('settings')) body.settings_features = value.settings_features;
    if (featuresDirty) body.module_features = value.module_features;
    const fieldErrors = await onSave(body, ['modules', 'settings_features', 'module_features']);
    if (fieldErrors?.modules || fieldErrors?.settings_features || fieldErrors?.module_features) {
      setError(fieldErrors.modules || fieldErrors.settings_features || fieldErrors.module_features);
    }
  };

  return (
    <Stack spacing={3}>
      <Box>
        {tenant.is_platform && <Alert severity="info" sx={{ mb: 2 }}>The platform account always has every module. Its optional features (such as Wholesale Order Status) can be switched below.</Alert>}
        {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
        <ModuleAccessEditor catalog={catalog} value={value} onChange={setValue} disabled={tenant.is_platform || saving} featuresDisabled={saving} />
        {(!tenant.is_platform || featuresDirty) && (
          <Stack direction="row" spacing={1} justifyContent="flex-end" sx={{ mt: 1.5 }}>
            <Button disabled={!dirty || saving} onClick={() => setValue(subscriptionOf(tenant))}>Discard</Button>
            <Button variant="contained" disabled={!dirty || saving} onClick={save}
              startIcon={saving ? <CircularProgress size={16} color="inherit" /> : <SaveIcon />}>{tenant.is_platform ? 'Save features' : 'Save modules'}</Button>
          </Stack>
        )}
      </Box>
      <Divider />
      <Box>
        <Typography variant="subtitle1" fontWeight={700} gutterBottom>Role permissions</Typography>
        <RolePermissionsEditor catalog={catalog} tenant={tenant} saving={saving}
          onSave={(levels) => onSave({ role_permissions: levels }, [])} />
      </Box>
    </Stack>
  );
}

function HistoryTab({ catalog, tenantId, version }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    axios.get(`${API}${tenantId}/audit/`)
      .then(({ data }) => { if (live) setRows(data); })
      .catch((err) => { if (live) setError(apiErrorMessage(err, 'Could not load the history.')); });
    return () => { live = false; };
  }, [tenantId, version]);

  if (error) return <Alert severity="error">{error}</Alert>;
  if (!rows) return <LinearProgress />;
  if (!rows.length) return <Typography color="text.secondary">No recorded changes yet (clients onboarded before this history existed start empty).</Typography>;
  return (
    <Table size="small" aria-label="Client history">
      <TableHead>
        <TableRow sx={{ '& th': { fontWeight: 700 } }}>
          <TableCell>When</TableCell><TableCell>Event</TableCell><TableCell>Details</TableCell><TableCell>By</TableCell>
        </TableRow>
      </TableHead>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={r.id}>
            <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmtDateTime(r.created_at)}</TableCell>
            <TableCell sx={{ whiteSpace: 'nowrap', fontWeight: 600 }}>{ACTION_LABELS[r.action] || r.action}</TableCell>
            <TableCell>
              <Typography variant="body2">{describe(r, catalog)}</Typography>
              {r.effective_date && <Typography variant="caption" color="text.secondary" component="div">Effective {fmtDate(r.effective_date)}</Typography>}
              {r.reason && <Typography variant="caption" color="text.secondary" component="div" sx={{ whiteSpace: 'pre-wrap' }}>“{r.reason}”</Typography>}
            </TableCell>
            <TableCell sx={{ fontFamily: 'monospace' }}>{r.actor || '—'}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export default function ClientWorkspaceDialog({ catalog, tenantId, initialTab = 0, onClose, onUpdated }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState(initialTab);
  const [saving, setSaving] = useState(false);
  const { user, refreshProfile } = useAuth() || {};
  const access = clientAccess(user);
  const can = (op) => access.operations.includes(op);
  const [lifecycle, setLifecycle] = useState(false);
  const [version, setVersion] = useState(0);

  const load = useCallback(() => {
    setError('');
    return axios.get(`${API}${tenantId}/`)
      .then(({ data: d }) => setData(d))
      .catch((err) => setError(apiErrorMessage(err, 'Could not load the client.')));
  }, [tenantId]);

  useEffect(() => { setData(null); setTab(initialTab); load(); }, [load, initialTab]);

  const changed = (detail) => {
    setData(detail);
    setVersion((v) => v + 1);
    onUpdated(detail);
  };

  // PATCH the client; returns field errors (for the caller's form) or null.
  const save = async (body, knownFields) => {
    if (!Object.keys(body).length) return null;
    setSaving(true);
    try {
      const { data: d } = await axios.patch(`${API}${tenantId}/`, body);
      changed(d);
      notify('Saved.', 'success');
      // The platform account is the admin's own: refresh the profile so the menu shows / hides
      // the feature's screens (e.g. Wholesale → Wholesale Order Status) without a reload.
      if (d?.is_platform && body.module_features && typeof refreshProfile === 'function') refreshProfile();
      return null;
    } catch (err) {
      if (isReauth(err)) return null;
      const { fields, general } = splitErrors(err, knownFields, 'The change could not be saved.');
      if (general) notify(general, 'error');
      return fields;
    } finally {
      setSaving(false);
    }
  };

  const lifecycleDone = async (row) => {
    setLifecycle(false);
    notify(`${row.name}: ${(STATUS_META[row.status] || STATUS_META.ACTIVE).label.toLowerCase()}.`, 'success');
    onUpdated(row);
    await load();
    setVersion((v) => v + 1);
  };

  return (
    <Dialog open onClose={onClose} maxWidth="lg" fullWidth aria-labelledby="client-workspace-title"
      PaperProps={{ sx: { height: { md: '88vh' } } }}>
      <DialogTitle id="client-workspace-title" sx={{ pb: 0 }}>
        <Stack direction="row" spacing={1.5} alignItems="center">
          <span>{data ? data.name : 'Client'}</span>
          {data && <Chip size="small" label={(STATUS_META[data.status] || STATUS_META.ACTIVE).label} color={(STATUS_META[data.status] || STATUS_META.ACTIVE).color} />}
          {data && <Chip size="small" variant="outlined" label={packageLabel(catalog, data.package)} />}
        </Stack>
        <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable" sx={{ mt: 1 }}>
          <Tab label="Overview" value={0} />
          {data && !data.is_platform && access.owner && <Tab label="Subscription & Plans" value={WORKSPACE_TABS.subscription} />}
          {can('clients') && <Tab label="Modules & Permissions" value={1} />}
          {can('users') && <Tab label={data ? `Users (${data.users.length})` : 'Users'} value={2} />}
          {can('clients') && <Tab label={data ? `Branches (${data.branches.length})` : 'Branches'} value={3} />}
          {can('data') && <Tab label="Data & Audit" value={4} />}
          {can('data') && <Tab label="Backups" value={5} />}
          <Tab label="History" value={6} />
        </Tabs>
      </DialogTitle>
      <DialogContent dividers>
        {error && <Alert severity="error">{error}</Alert>}
        {!data && !error && <LinearProgress />}
        {data && tab === 0 && <Overview catalog={catalog} tenant={data} onSave={save} saving={saving} onLifecycle={() => setLifecycle(true)}
          readOnly={!can('clients')} onSubscriptions={access.owner ? () => setTab(WORKSPACE_TABS.subscription) : undefined} />}
        {data && tab === WORKSPACE_TABS.subscription && !data.is_platform && access.owner && !access.manageSubscription && (
          <Alert severity="info">{MAIN_PC_NOTICE} The current plan and dates are shown under Overview.</Alert>
        )}
        {data && tab === WORKSPACE_TABS.subscription && !data.is_platform && access.manageSubscription && (
          <>
            {!data.licence && !data.subscription && (
              <ManualSubscriptionPanel catalog={catalog} tenant={data} onSave={save} saving={saving} />
            )}
            {access.licenceConsole && (
              <HostedSubscriptionsPanel tenant={data}
                onChanged={() => axios.get(`${API}${tenantId}/`).then(({ data: d }) => changed(d)).catch(() => {})} />
            )}
          </>
        )}
        {data && tab === 1 && can('clients') && <ModulesTab catalog={catalog} tenant={data} onSave={save} saving={saving} />}
        {data && tab === 2 && can('users') && <ClientUsersPanel catalog={catalog} tenant={data} onChanged={changed} />}
        {data && tab === 3 && can('clients') && <ClientBranchesPanel tenant={data} onChanged={changed} />}
        {data && tab === 4 && can('data') && <ClientDataPanel tenant={data} />}
        {data && tab === 5 && can('data') && <ClientBackupsPanel tenant={data} />}
        {data && tab === 6 && <HistoryTab catalog={catalog} tenantId={tenantId} version={version} />}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>

      {lifecycle && data && (lifecycleOf(data.status).kind === 'deactivate'
        ? <DeactivateDialog catalog={catalog} tenant={data} onClose={() => setLifecycle(false)} onDone={lifecycleDone} />
        : <ReactivateDialog tenant={data} onClose={() => setLifecycle(false)} onDone={lifecycleDone} />)}
    </Dialog>
  );
}
