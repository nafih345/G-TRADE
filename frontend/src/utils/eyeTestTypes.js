// Eye Test Master — the Test Types the Eye Test screen offers, each with its own price.
//
// Mirrors backend/apps/sales/eye_test_types.py. A visit keeps its own snapshot of what was picked
// ({ id, code, name, price }); a test already on the visit keeps the price it was picked at, so a
// later master price change never alters it. New picks take the master's current price and must
// be active. The picks' total fills the visit's Procedure Charge (still adjustable on the
// Payment Details screen). Pure (no imports) so Node's test runner can load it.

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const money = (v) => Math.max(0, round2(parseFloat(v) || 0));
export const cleanTestName = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const key = (v) => cleanTestName(v).toLowerCase();

export const EYE_TEST_TYPES_URL = '/api/sales/eye-test-types/';
export const DEFAULT_FREE_TEST_NAME = 'Free Eye Test';

/** A master row (API shape) → the snapshot a visit stores. */
export const snapshotOf = (t = {}) => ({
  id: String(t.id ?? ''),
  code: t.code || '',
  name: cleanTestName(t.name),
  price: money(t.price),
});

/** What the picked tests add up to. */
export const testTypesTotal = (snaps = []) =>
  round2((Array.isArray(snaps) ? snaps : []).reduce((sum, s) => sum + money(s?.price), 0));

/** "Comprehensive Eye Test + Contact Lens Evaluation" (or a legacy visit's free-text type). */
export const testTypesLabel = (snaps = [], legacy = '') => {
  const names = (Array.isArray(snaps) ? snaps : []).map((s) => cleanTestName(s?.name)).filter(Boolean);
  return names.length ? names.join(' + ') : cleanTestName(legacy);
};

/**
 * The visit's new picks for the chosen ids: duplicates collapse (one charge per test), a test
 * already picked keeps its own snapshot (price included), a new one is taken from the master.
 * Ids the master doesn't know (and that weren't picked before) are dropped.
 */
export function pickTestTypes(current = [], ids = [], master = []) {
  const prior = new Map((current || []).filter((s) => s?.id).map((s) => [String(s.id), s]));
  const byId = new Map((master || []).map((t) => [String(t.id), t]));
  const seen = new Set();
  const out = [];
  for (const raw of ids || []) {
    const id = String(raw ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (prior.has(id)) out.push(prior.get(id));
    else if (byId.has(id)) out.push(snapshotOf(byId.get(id)));
  }
  return out;
}

/**
 * Options for the picker: every active test, plus any test this visit already carries that is
 * now inactive or gone (flagged), so an old visit still shows — and can drop — what it had.
 */
export function selectableTestTypes(master = [], selected = []) {
  const active = (master || []).filter((t) => t?.is_active !== false).map((t) => ({ ...snapshotOf(t), inactive: false }));
  const activeIds = new Set(active.map((t) => t.id));
  const extra = (selected || [])
    .filter((s) => s?.id && !activeIds.has(String(s.id)))
    .map((s) => ({ ...snapshotOf(s), inactive: true }));
  return [...active, ...extra];
}

/** The test a new visit starts on: the active "Free Eye Test" (the old default), if any. */
export const defaultTestType = (master = []) =>
  (master || []).find((t) => t?.is_active !== false && key(t.name) === key(DEFAULT_FREE_TEST_NAME)) || null;

/**
 * Add / Edit form checks (the server checks the same): name required and not a duplicate
 * (case- and space-insensitive), price a number >= 0 (0 = free), code unique when given.
 * Returns { name?, price?, code? } — empty when valid.
 */
export function validateEyeTestTypeForm(form = {}, existing = [], editingId = null) {
  const errors = {};
  const others = (existing || []).filter((t) => String(t.id) !== String(editingId ?? ''));
  const name = cleanTestName(form.name);
  if (!name) errors.name = 'Test name is required.';
  else if (others.some((t) => key(t.name) === key(name))) errors.name = `An eye test named "${name}" already exists.`;
  const rawPrice = String(form.price ?? '').trim();
  const price = Number(rawPrice);
  if (rawPrice === '') errors.price = 'Enter a price (0 for a free test).';
  else if (!Number.isFinite(price)) errors.price = 'Price must be a number.';
  else if (price < 0) errors.price = 'Price cannot be negative.';
  const code = cleanTestName(form.code).toUpperCase();
  if (code && others.some((t) => cleanTestName(t.code).toUpperCase() === code)) {
    errors.code = `Code ${code} is already used by another eye test.`;
  }
  return errors;
}

/** The Add / Edit form → API body. */
export const eyeTestTypePayload = (form = {}) => {
  const body = {
    name: cleanTestName(form.name),
    price: money(form.price).toFixed(2),
    description: String(form.description ?? '').trim(),
    is_active: form.is_active !== false,
  };
  const code = cleanTestName(form.code).toUpperCase();
  if (code) body.code = code;
  return body;
};

/** A DRF 400 body → one readable message. */
export function apiErrorText(data, fallback = 'Could not save the eye test.') {
  if (!data) return fallback;
  if (typeof data === 'string') return data.length < 300 ? data : fallback;
  if (data.detail) return String(data.detail);
  const parts = Object.values(data).flat().map((v) => (typeof v === 'string' ? v : '')).filter(Boolean);
  return parts.length ? parts.join(' ') : fallback;
}
