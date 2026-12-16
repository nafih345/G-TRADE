// Doctor & Optometrist Master — pure naming / grouping rules (no network; node-testable).
//
// The server stores the bare name and builds the display name with the title for the type
// (apps/sales/professionals.py): Doctor → "Dr. <name>", Optometrist → "Opt. <name>". Appointments
// and eye tests keep storing that display text, so the title on a stored name tells which kind
// of professional it was — prints and reports use professionalRoleLabel() for their caption
// instead of always saying "Optometrist".

export const DOCTOR = 'DOCTOR';
export const OPTOMETRIST = 'OPTOMETRIST';
export const PROFESSIONAL_TYPES = [DOCTOR, OPTOMETRIST];
export const TITLES = { [DOCTOR]: 'Dr.', [OPTOMETRIST]: 'Opt.' };
export const TYPE_LABELS = { [DOCTOR]: 'Doctor', [OPTOMETRIST]: 'Optometrist' };
export const ID_PREFIX = { [DOCTOR]: 'DOC', [OPTOMETRIST]: 'OPT' };

const TITLE_RE = /^\s*(?:(?:dr|doctor|opt|optom|optometrist)\b\.?\s*)+/i;

export const stripTitle = (name) => {
  const text = String(name ?? '').split(/\s+/).filter(Boolean).join(' ');
  const stripped = text.replace(TITLE_RE, '').trim();
  return stripped || text;
};

export const displayName = (type, fullName) => {
  const bare = stripTitle(fullName);
  const title = TITLES[type] || '';
  return bare ? `${title} ${bare}`.trim() : '';
};

// Which kind of professional a stored name belongs to, from its title (null when untitled).
export const professionalTypeOfName = (name) => {
  const text = String(name ?? '').trim();
  if (/^opt(om(etrist)?)?\b\.?/i.test(text)) return OPTOMETRIST;
  if (/^(dr|doctor)\b\.?/i.test(text)) return DOCTOR;
  return null;
};

// Caption printed under / next to a professional's name.
export const professionalRoleLabel = (name, fallback = 'Optometrist / Doctor') =>
  TYPE_LABELS[professionalTypeOfName(name)] || fallback;

// Picker options: master records (active only) plus any extra names already on file (typed on an
// old appointment / eye test), grouped "Optometrists" / "Doctors" / "Other", each sorted by name.
// `first` decides which group leads (Eye Test lists Optometrists first, Appointments Doctors).
export const professionalOptions = (professionals = [], extraNames = [], { first = OPTOMETRIST } = {}) => {
  const seen = new Map();
  for (const p of professionals || []) {
    if (!p || p.is_active === false) continue;
    const name = p.display_name || displayName(p.professional_type, p.full_name);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.set(name.toLowerCase(), { name, type: p.professional_type, id: p.professional_id || '' });
  }
  for (const raw of extraNames || []) {
    const name = String(raw ?? '').trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.set(name.toLowerCase(), { name, type: professionalTypeOfName(name), id: '' });
  }
  const order = first === DOCTOR ? [DOCTOR, OPTOMETRIST] : [OPTOMETRIST, DOCTOR];
  const rank = (t) => (order.indexOf(t) === -1 ? 2 : order.indexOf(t));
  return [...seen.values()]
    .map((o) => ({ ...o, group: o.type === DOCTOR ? 'Doctors' : o.type === OPTOMETRIST ? 'Optometrists' : 'Other' }))
    .sort((a, b) => rank(a.type) - rank(b.type) || stripTitle(a.name).localeCompare(stripTitle(b.name)));
};

// Browser-only Doctor Master records (localStorage `optical_doctors_db`) still to carry over.
export const legacyRecordsToImport = (records, alreadyImported) => {
  if (alreadyImported || !Array.isArray(records)) return [];
  return records.filter((r) => r && typeof r === 'object' && String(r.name ?? '').trim());
};

// Client-side filter for the master list (the server applies the same rules to ?search=).
export const matchesProfessional = (p, query) => {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return true;
  const bare = stripTitle(q).toLowerCase();
  const digits = q.replace(/\D/g, '');
  const has = (v, needle) => String(v ?? '').toLowerCase().includes(needle);
  return has(p.full_name, bare) || has(p.display_name, q) || has(p.professional_id, q)
    || has(p.former_professional_id, q) || has(p.registration_number, q)
    || (digits.length >= 3 && String(p.phone ?? '').replace(/\D/g, '').includes(digits));
};
