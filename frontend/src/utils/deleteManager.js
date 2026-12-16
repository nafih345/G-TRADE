// Delete Management in the browser.
//
// The rules live on the server (backend/apps/deletions): each document type has a policy that
// decides whether a record is a Draft / Unposted (→ Delete), Posted (→ Void / Reverse, never a
// hard delete) or already Voided, what depends on it, and whether this user may act. This module
// only asks and shows.
//
//   confirmDelete({ docType, id, label, number, party })  → Promise<result | null>
//     Opens the standard "PERMANENT DELETE CONFIRMATION" dialog (<DeleteManagerHost />) for one
//     record. Resolves with the server's result ({ removed, new_status, action, ... }) after a
//     successful delete / void / reverse, or null when the user cancelled. Never deletes on click.
//
//   confirmBulkDelete(items: [{ docType, id }])  → Promise<{ deleted, failed, results } | null>
//     Multi-select: lists eligible and blocked records (with why) before anything is removed.
//     Only Draft / Unposted records are ever deleted in bulk.
//
//   confirmLocalDelete({ label, number, party })  → Promise<boolean>
//     For a row that exists only in this browser (an offline copy never saved to the server):
//     same dialog, nothing is sent.
import axios from 'axios';

const API = '/api/deletions';

export const isServerId = (id) =>
  typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

export const deleteApi = {
  preview: (docType, id) => axios.get(`${API}/preview/`, { params: { doc_type: docType, id }, __silentError: true })
    .then(r => r.data),
  execute: (body) => axios.post(`${API}/execute/`, body, { __silentError: true }).then(r => r.data),
  bulkPreview: (items) => axios.post(`${API}/bulk-preview/`, { items }, { __silentError: true }).then(r => r.data),
  bulkExecute: (body) => axios.post(`${API}/bulk-execute/`, body, { __silentError: true }).then(r => r.data),
  sendRequest: (body) => axios.post(`${API}/requests/`, body, { __silentError: true }).then(r => r.data),
  requests: (params) => axios.get(`${API}/requests/`, { params }).then(r => r.data),
  pendingCount: () => axios.get(`${API}/requests/pending-count/`, { __silentError: true })
    .then(r => r.data?.count || 0).catch(() => 0),
  decide: (id, verb, note) => axios.post(`${API}/requests/${id}/${verb}/`, { note }, { __silentError: true })
    .then(r => r.data),
  audit: (params) => axios.get(`${API}/audit/`, { params }).then(r => r.data),
  myPermissions: () => axios.get(`${API}/permissions/me/`, { __silentError: true }).then(r => r.data),
  permissions: () => axios.get(`${API}/permissions/`).then(r => r.data),
  setPermissions: (userId, body) => axios.patch(`${API}/permissions/${userId}/`, body, { __silentError: true })
    .then(r => r.data),
  catalog: () => axios.get(`${API}/catalog/`).then(r => r.data),
};

// The server's refusal as one readable sentence (detail, then field errors).
export const describeDeleteError = (err) => {
  const d = err?.response?.data;
  if (!err?.response) return 'The server could not be reached. Nothing was changed — try again.';
  if (typeof d === 'string') return d.slice(0, 300);
  if (d?.detail) return String(d.detail);
  if (d && typeof d === 'object') {
    const first = Object.entries(d)[0];
    if (first) return `${first[0]}: ${Array.isArray(first[1]) ? first[1][0] : first[1]}`;
  }
  return `The request failed (HTTP ${err.response.status}). Nothing was changed.`;
};

// ---- dialog bus (rendered by components/DeleteManagerHost.jsx) --------------------------------
const listeners = new Set();
let current = null;
const emit = () => listeners.forEach(fn => fn(current));

export const subscribeDeleteDialog = (fn) => {
  listeners.add(fn);
  fn(current);
  return () => listeners.delete(fn);
};

const open = (info) => new Promise((resolve) => {
  // A second request while one is open replaces it (the first resolves as cancelled).
  if (current?.resolve) current.resolve(null);
  current = { ...info, resolve, openedAt: Date.now() };
  emit();
});

export const closeDeleteDialog = (result = null) => {
  const resolve = current?.resolve;
  current = null;
  emit();
  if (resolve) resolve(result);
};

export const confirmDelete = ({ docType, id, label = '', number = '', party = '' }) =>
  open({ mode: 'single', docType, id: String(id), hint: { label, number, party } });

export const confirmBulkDelete = (items) =>
  open({ mode: 'bulk', items: (items || []).map(i => ({ doc_type: i.docType, id: String(i.id) })) });

export const confirmLocalDelete = ({ label = 'Record', number = '', party = '' }) =>
  open({ mode: 'local', hint: { label, number, party } }).then(Boolean);
