// "Apply template to invoices": choose which invoices and branches print with a template, see what
// will change, confirm. Only invoice types are offered; saved invoices keep all their figures.
import React, { useEffect, useMemo, useState } from 'react';
import {
  Alert, Button, Checkbox, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Radio, RadioGroup, Stack, Typography,
} from '@mui/material';
import { applyTemplate, apiError } from '../../../../billing/billingApi';
import { DOC_TYPE_LABELS, incompatibilityReason } from '../../../../billing/billFields';
import { useBranch } from '../../../../context/BranchContext';
import { notify } from '../../../../utils/notify';

const INVOICES = ['SALES_INVOICE', 'WHOLESALE_BILL'];

export default function ApplyTemplateDialog({ open, template, currentType, onClose, onApplied }) {
  const { multiBranchEnabled, branches = [], activeBranch } = useBranch();
  const [what, setWhat] = useState('all');
  const [where, setWhere] = useState('all');
  const [picked, setPicked] = useState([]);
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const thisType = currentType || INVOICES.find((t) => !incompatibilityReason(template?.config, t)) || INVOICES[0];

  useEffect(() => {
    if (!open) return;
    setWhat('type'); setWhere('all'); setPicked(activeBranch ? [activeBranch.id] : []); setPlan(null); setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const payload = useMemo(() => ({
    ...(what === 'all' ? { all_invoices: true } : { document_types: [thisType] }),
    branches: multiBranchEnabled && where === 'some' ? picked : 'all',
  }), [what, thisType, where, picked, multiBranchEnabled]);

  // Ask the server what would change, so the confirmation shows facts and permission problems.
  useEffect(() => {
    if (!open || !template?.id) return undefined;
    let alive = true;
    setPlan(null); setError('');
    if (Array.isArray(payload.branches) && !payload.branches.length) { setError('Choose at least one branch.'); return undefined; }
    applyTemplate(template.id, { ...payload, dry_run: true })
      .then((p) => { if (alive) setPlan(p); })
      .catch((e) => { if (alive) setError(apiError(e, 'This could not be checked.')); });
    return () => { alive = false; };
  }, [open, template?.id, payload]);

  const confirm = async () => {
    setBusy(true);
    try {
      const done = await applyTemplate(template.id, payload);
      notify(`“${done.template_name}” now prints ${done.document_types.map((d) => d.label).join(' and ')}.`, 'success');
      onApplied?.(done);
    } catch (e) { setError(apiError(e, 'The template could not be applied.')); } finally { setBusy(false); }
  };

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Apply “{template?.name}” to invoices</DialogTitle>
      <DialogContent dividers>
        <Typography variant="subtitle2" fontWeight={800}>Which invoices</Typography>
        <RadioGroup value={what} onChange={(e) => setWhat(e.target.value)}>
          <FormControlLabel value="type" control={<Radio size="small" inputProps={{ 'data-testid': 'apply-type' }} />} label={`Only ${DOC_TYPE_LABELS[thisType] || thisType}`} />
          <FormControlLabel value="all" control={<Radio size="small" inputProps={{ 'data-testid': 'apply-all-types' }} />} label={`All invoice types (${INVOICES.map((t) => DOC_TYPE_LABELS[t]).join(', ')})`} />
        </RadioGroup>
        {multiBranchEnabled && (
          <>
            <Typography variant="subtitle2" fontWeight={800} sx={{ mt: 1.5 }}>Where</Typography>
            <RadioGroup value={where} onChange={(e) => setWhere(e.target.value)}>
              <FormControlLabel value="all" control={<Radio size="small" />} label="All branches I may manage" />
              <FormControlLabel value="some" control={<Radio size="small" inputProps={{ 'data-testid': 'apply-some-branches' }} />} label="Selected branches" />
            </RadioGroup>
            {where === 'some' && (
              <Stack sx={{ pl: 3 }}>
                {branches.map((b) => (
                  <FormControlLabel key={b.id} label={b.name} control={(
                    <Checkbox size="small" checked={picked.includes(b.id)} onChange={(e) => setPicked((p) => (e.target.checked ? [...p, b.id] : p.filter((x) => x !== b.id)))} />
                  )} />
                ))}
              </Stack>
            )}
          </>
        )}
        {error && <Alert severity="error" sx={{ mt: 2 }}>{error}</Alert>}
        {!error && !plan && <CircularProgress size={18} sx={{ mt: 2 }} />}
        {plan && (
          <Alert severity="info" sx={{ mt: 2 }} data-testid="apply-plan">
            {plan.document_types.map((d) => d.label).join(' and ')} will print with this template
            {multiBranchEnabled ? (plan.scope === 'company' ? ' in every branch' : ` in ${plan.branches.join(', ')}`) : ''}.
            {plan.branch_choices_replaced > 0 && ` ${plan.branch_choices_replaced} branch(es) with their own choice will use this one instead.`}
            {plan.skipped.map((s) => ` ${s.label} is left as it is: ${s.reason}.`)}
            {' '}Saved invoices look different when printed again, but no amount, tax or number changes. Purchase orders, quotations, receipts and other documents keep their templates.
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" disabled={!plan || busy} onClick={confirm} data-testid="apply-confirm">Apply</Button>
      </DialogActions>
    </Dialog>
  );
}
