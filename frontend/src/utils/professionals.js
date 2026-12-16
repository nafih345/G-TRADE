// Doctor & Optometrist Master — server access shared by Administration, Eye Test and
// Appointments. The server (/api/sales/professionals/) is the source of truth and assigns every
// id; localStorage only keeps a cache so pickers paint instantly / work while the hosted server
// wakes up.
import axios from 'axios';
import { fetchAllPages } from './fetchAllPages.js';
import { legacyRecordsToImport, professionalOptions } from './professionalNames.js';

export const API = '/api/sales/professionals/';
const LEGACY_KEY = 'optical_doctors_db';          // the old browser-only Doctor Master
const LEGACY_DONE_KEY = 'optical_doctors_db_imported';
export const PROFESSIONALS_EVENT = 'optical_doctors_updated';

// Per signed-in client (JWT tenant_id), like utils/masterDataCache.js: two clients sharing a
// browser never see each other's professionals.
const cacheKey = () => {
  let scope = 'local';
  try {
    const token = localStorage.getItem('access_token');
    if (token && !token.startsWith('mock_jwt_token')) {
      const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      if (payload.tenant_id != null) scope = `t${payload.tenant_id}`;
    }
  } catch { /* unreadable token: local scope */ }
  return `optical_professionals_cache:${scope}`;
};

const readJson = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key) || '') ?? fallback; } catch { return fallback; }
};

export const readCachedProfessionals = () => {
  const rows = readJson(cacheKey(), []);
  return Array.isArray(rows) ? rows : [];
};

// Legacy records not yet on the server — still offered in pickers until they are carried over.
export const pendingLegacyRecords = () =>
  legacyRecordsToImport(readJson(LEGACY_KEY, []), localStorage.getItem(LEGACY_DONE_KEY) === '1');

let importPromise = null;
// Carry this browser's old Doctor Master over to the server once (as Doctors, keeping their ids
// and names). Needs Administration write access; without it the records stay in the pickers and
// the next administrator to open the app carries them over. The old copy is left in place.
export const importLegacyProfessionals = () => {
  const records = pendingLegacyRecords();
  if (!records.length) return Promise.resolve(null);
  if (!importPromise) {
    importPromise = axios.post(`${API}import-legacy/`, { records })
      .then((res) => { localStorage.setItem(LEGACY_DONE_KEY, '1'); return res.data; })
      .catch(() => null)
      .finally(() => { importPromise = null; });
  }
  return importPromise;
};

// Every professional this user may see (all branches for an administrator). Falls back to the
// cache when the server can't be reached.
export const loadProfessionals = async ({ allBranches = false } = {}) => {
  await importLegacyProfessionals();
  try {
    const rows = await fetchAllPages(allBranches ? `${API}?branches=all` : API);
    try { localStorage.setItem(cacheKey(), JSON.stringify(rows)); } catch { /* quota */ }
    return rows;
  } catch (e) {
    const cached = readCachedProfessionals();
    if (cached.length) return cached;
    throw e;
  }
};

// Picker options (active professionals, grouped by type) plus names already used on file.
export const loadProfessionalOptions = async (extraNames = [], opts = {}) => {
  let rows;
  try { rows = await loadProfessionals(); } catch { rows = readCachedProfessionals(); }
  const legacyNames = pendingLegacyRecords()
    .filter((r) => String(r.status || 'Active').toLowerCase() !== 'inactive').map((r) => r.name);
  return professionalOptions(rows, [...legacyNames, ...extraNames], opts);
};

export const cachedProfessionalOptions = (extraNames = [], opts = {}) => {
  const legacyNames = pendingLegacyRecords()
    .filter((r) => String(r.status || 'Active').toLowerCase() !== 'inactive').map((r) => r.name);
  return professionalOptions(readCachedProfessionals(), [...legacyNames, ...extraNames], opts);
};

export const notifyProfessionalsChanged = () => {
  try { window.dispatchEvent(new Event(PROFESSIONALS_EVENT)); } catch { /* not a browser */ }
};

// DRF error body → one readable line.
export const professionalErrorText = (e) => {
  const data = e?.response?.data;
  if (!data) return e?.message || 'Could not reach the server.';
  if (typeof data === 'string') return data.slice(0, 200);
  if (data.duplicate) return [].concat(data.duplicate)[0];
  if (data.detail) return String(data.detail);
  const labels = {
    professional_type: 'Professional Type', full_name: 'Full Name', qualification: 'Qualification',
    registration_number: 'Registration Number', phone: 'Phone Number', email: 'Email Address', branch: 'Branch',
  };
  return Object.entries(data).map(([k, v]) => `${labels[k] || k}: ${[].concat(v)[0]}`).join(' · ');
};
