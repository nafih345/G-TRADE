// HSN Code input with a "+" that opens the Brand-HSN Pattern modal (<BrandHSNModal />).
//
// Picking a brand: the parent bumps `brandCommit` ({ name, id, seq }) when the user commits a
// brand (Enter / pick). The brand's mappings are then read and
//   - one mapping, or a default → the code (and its tax %, via onTaxChange) is filled in;
//   - several, no default        → the cursor moves here and the modal opens on the brand's list;
//   - the field already holds one of the brand's codes, or none are mapped → nothing changes.
// After a pick from that brand-triggered modal the cursor goes back to where the user was
// heading (the field after Brand), so Enter keeps walking forward: Brand → HSN → next field.
//
// Keys in the field: F2, Alt+N or Ctrl + "+" open the modal; Enter is left to the form's own
// Enter chain.
import React, { useEffect, useRef, useState } from 'react';
import { IconButton, Stack, TextField, Tooltip, Typography, InputAdornment } from '@mui/material';
import { Add as AddIcon } from '@mui/icons-material';
import BrandHSNModal from './BrandHSNModal';
import { fetchBrandHsnMappings } from './brandHsnApi';
import { normalizeHsnCode, pickAutoFill } from './brandHsnLogic';
import { focusField, focusRelative } from '../../../pages/wholesale/keyboardNav';

const isOpenShortcut = (e) =>
  (e.key === 'F2' && !e.shiftKey && !e.ctrlKey && !e.altKey)
  || (e.altKey && !e.ctrlKey && (e.key === 'n' || e.key === 'N'))
  || (e.ctrlKey && !e.altKey && (e.key === '+' || e.key === '=' || e.code === 'NumpadAdd'));

// Next input after `el`: the keyboardNav chain where there is one, else the next visible input
// in the same dialog / form (Add Multiple Items has its own Enter handler, no nav scope).
function focusNextInput(el) {
  if (!el) return;
  if (focusRelative(el, 1)) return;
  const scope = el.closest('.MuiDialogContent-root, form') || document.body;
  const inputs = Array.from(scope.querySelectorAll('input:not([type="hidden"]):not([disabled]):not([type="checkbox"]), textarea:not([disabled])'))
    .filter((x) => x.offsetParent !== null && !x.closest('[role="grid"]'));
  const i = inputs.indexOf(el);
  if (i >= 0 && inputs[i + 1]) focusField(inputs[i + 1]);
  else focusField(el);
}

export default function BrandHSNSelector({
  value, onChange, onTaxChange, brandName, brandId, brandCommit,
  label = 'HSN / SAC Code', disabled = false, size = 'small', inputProps, testId = 'brand-hsn-input',
}) {
  const [modalOpen, setModalOpen] = useState(false);
  const [hint, setHint] = useState(null); // { code, label } of the pattern last picked / filled
  const inputRef = useRef(null);
  const resumeRef = useRef(null); // where the cursor goes after a brand-triggered pick
  const pickedRef = useRef(false);
  const cacheRef = useRef(new Map()); // brand key → mappings
  const valueRef = useRef(value);
  valueRef.current = value;

  const brandKey = (id, name) => (id ? `id:${id}` : `name:${String(name || '').trim().toLowerCase()}`);

  const apply = (row) => {
    const code = normalizeHsnCode(row.hsn_code);
    onChange?.(code);
    if (row.tax_percentage !== undefined && row.tax_percentage !== null && row.tax_percentage !== '') {
      onTaxChange?.(Number(row.tax_percentage), row);
    }
    setHint(row.pattern_label ? { code, label: row.pattern_label } : null);
  };

  const openModal = ({ resumeTo = null } = {}) => {
    if (disabled) return;
    resumeRef.current = resumeTo;
    pickedRef.current = false;
    setModalOpen(true);
  };

  // A committed brand → fill / offer its HSN patterns.
  useEffect(() => {
    if (!brandCommit?.seq) return undefined;
    const name = String(brandCommit.name || '').trim();
    if (!name && !brandCommit.id) return undefined;
    let alive = true;
    const key = brandKey(brandCommit.id, name);
    const cached = cacheRef.current.get(key);
    // Let the Brand field's own Enter finish moving the cursor on first (~30 ms) — the decision
    // below reads where it landed.
    const settled = new Promise((resolve) => setTimeout(resolve, 60));
    const lookup = cached ? Promise.resolve(cached) : fetchBrandHsnMappings({ brandId: brandCommit.id, brandName: name });
    Promise.all([lookup, settled])
      .then(([rows]) => {
        if (!alive) return;
        cacheRef.current.set(key, rows);
        const decision = pickAutoFill(rows, valueRef.current);
        if (decision.action === 'fill') apply(decision.mapping);
        else if (decision.action === 'keep') setHint(decision.mapping.pattern_label ? { code: decision.mapping.hsn_code, label: decision.mapping.pattern_label } : null);
        else if (decision.action === 'choose') {
          const active = document.activeElement;
          const resumeTo = active && active !== inputRef.current && active !== document.body ? active : null;
          focusField(inputRef.current);
          openModal({ resumeTo });
        }
      })
      .catch(() => { /* lookup failed: the field just stays as typed */ });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [brandCommit?.seq]);

  const onKeyDown = (e) => {
    if (!isOpenShortcut(e)) return;
    e.preventDefault(); // Ctrl + "+" would zoom the page
    e.stopPropagation();
    openModal();
  };

  const onPick = (row) => {
    pickedRef.current = true;
    apply(row);
    setModalOpen(false);
  };

  // After the modal has gone: a pick moves on (back to where the user was heading, else the
  // field after HSN); Esc / Close returns to the HSN field.
  const onModalExited = () => {
    const el = inputRef.current;
    const resume = resumeRef.current;
    resumeRef.current = null;
    if (!el) return;
    setTimeout(() => {
      // Resume only forward: a field after HSN (the Brand field sits after HSN in the default
      // Add New Product layout). If the cursor was still on Brand, or Brand comes first, the
      // field after HSN is next.
      const ahead = resume && resume.isConnected && !resume.disabled
        && (el.compareDocumentPosition(resume) & Node.DOCUMENT_POSITION_FOLLOWING);
      if (!pickedRef.current) focusField(el);
      else if (ahead) focusField(resume);
      else focusNextInput(el);
    }, 0);
  };

  const shownHint = hint && hint.code === normalizeHsnCode(value) ? hint.label : '';

  return (
    <>
      <Stack direction="row" spacing={0.5} alignItems="flex-start">
        <TextField
          label={label} fullWidth size={size} value={value || ''} disabled={disabled}
          inputRef={inputRef}
          onChange={(e) => { onChange?.(e.target.value); }}
          onKeyDown={onKeyDown}
          inputProps={{ 'data-testid': testId, ...inputProps }}
          InputProps={shownHint ? {
            endAdornment: (
              <InputAdornment position="end" sx={{ maxWidth: '45%' }}>
                <Typography variant="caption" color="text.secondary" noWrap title={shownHint}>{shownHint}</Typography>
              </InputAdornment>
            ),
          } : undefined}
        />
        <Tooltip title="HSN patterns for this brand (F2 / Alt+N)">
          <span>
            <IconButton size="small" color="primary" sx={{ mt: 0.3 }} disabled={disabled} tabIndex={-1}
              onClick={() => openModal()} data-testid="brand-hsn-plus" aria-label="HSN patterns">
              <AddIcon fontSize="small" />
            </IconButton>
          </span>
        </Tooltip>
      </Stack>

      <BrandHSNModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        onExited={onModalExited}
        brandId={brandId}
        brandName={brandName}
        currentCode={value}
        onSelect={onPick}
        onMappingsChanged={() => cacheRef.current.clear()}
      />
    </>
  );
}
