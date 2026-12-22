// Pure helpers for the Mini Chart of Accounts (components/accounts/MiniChartOfAccounts.jsx) and the
// account picker of Opening Entries. The server (apps/financial/mini_coa.py) stays the authority:
// it allocates codes, validates, and refuses postings to group / inactive accounts.

export const ACCOUNT_TYPES = ['Asset', 'Liability', 'Equity', 'Income', 'Expense'];
export const FINANCE_ADMIN_ROLES = ['SUPER_ADMIN', 'ADMINISTRATOR', 'ACCOUNTANT'];

/** Asset / Expense normally carry a debit balance; Liability / Equity / Income a credit balance. */
export const normalSide = (accountType) => (accountType === 'Asset' || accountType === 'Expense' ? 'Debit' : 'Credit');

export function canManageAccounts(user) {
  if (!user) return false;
  if (user.is_superuser) return true;
  return FINANCE_ADMIN_ROLES.includes(String(user.role || '').toUpperCase());
}

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export const PERIODS = [
  ['week', 'This Week'], ['month', 'This Month'], ['year', 'This Year'], ['custom', 'Custom Date Range'], ['all', 'All Transactions'],
];

/** [from, to] (YYYY-MM-DD or '' for open) of a period. Weeks start on Monday; "This Year" is the
 *  financial year (fyStartMonth, default April) to date. */
export function periodRange(key, { today = new Date(), fyStartMonth = 4, custom = {} } = {}) {
  const t = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (key === 'week') {
    const s = new Date(t);
    s.setDate(t.getDate() - ((t.getDay() + 6) % 7));
    return [ymd(s), ymd(t)];
  }
  if (key === 'month') return [ymd(new Date(t.getFullYear(), t.getMonth(), 1)), ymd(t)];
  if (key === 'year') {
    const m = Number(fyStartMonth) || 4;
    const year = t.getMonth() + 1 >= m ? t.getFullYear() : t.getFullYear() - 1;
    return [ymd(new Date(year, m - 1, 1)), ymd(t)];
  }
  if (key === 'custom') return [custom.from || '', custom.to || ''];
  return ['', ''];
}

/** Ids of every account that has at least one ACTIVE sub-account (from a plain COA list). */
export function parentsWithActiveChildren(accounts) {
  const out = new Set();
  (accounts || []).forEach((a) => {
    if (a.parent_account && a.status !== 'Inactive' && !a.is_deleted) out.add(String(a.parent_account));
  });
  return out;
}

/** Accounts a posting picker may offer: active, not a group heading, and — for user accounts — not a
 *  parent that has active sub-accounts (system control accounts keep their own postings).
 *  Mirrors mini_coa._is_postable. */
export function postableAccounts(accounts, { types = null, subtype = null } = {}) {
  const parents = parentsWithActiveChildren(accounts);
  return (accounts || []).filter((a) => a.status !== 'Inactive' && !a.is_deleted && !a.is_group
    && (a.is_system || !parents.has(String(a.id)))
    && (!types || types.includes(a.account_type))
    && (!subtype || a.account_subtype === subtype));
}

/** {debit, credit} to pre-fill an opening row from an account's typed (not yet posted) opening
 *  balance. Rows that already have an amount, and posted openings, are left alone. */
export function openingPrefill(account, row = {}) {
  const has = (v) => v !== '' && v !== null && v !== undefined && Number(v) !== 0;
  if (!account || has(row.debit) || has(row.credit)) return null;
  const typed = account.typed_opening || null;
  let amount = typed ? Number(typed.amount) : Number(account.opening_balance);
  let side = typed ? typed.side : null;
  if (!typed) {
    // Plain COA row: opening_balance is signed against the normal side.
    if (!amount) return null;
    side = amount > 0 ? normalSide(account.account_type) : (normalSide(account.account_type) === 'Debit' ? 'Credit' : 'Debit');
    amount = Math.abs(amount);
  }
  if (account.opening_posted || !amount || !side) return null;
  return side === 'Debit' ? { debit: String(amount), credit: '' } : { debit: '', credit: String(amount) };
}

/** "1,234.00 Dr" style label for an {amount, side} pair. */
export function withSide(amount, side, fmt = (v) => Number(v || 0).toFixed(2)) {
  const n = Number(amount || 0);
  if (!n) return fmt(0);
  return `${fmt(n)} ${side === 'Credit' ? 'Cr' : 'Dr'}`;
}

/** Signed running balance (debit-positive, as the statement engine returns it) → {amount, side}. */
export function drcr(value) {
  const n = Number(value || 0);
  return { amount: Math.abs(n), side: n > 0 ? 'Debit' : n < 0 ? 'Credit' : '' };
}

/** Ids of an account and every account under it (a parent cannot be moved under its own child). */
export function subtreeIds(rows, rootId) {
  const kids = {};
  (rows || []).forEach((r) => { if (r.parent_id) (kids[r.parent_id] = kids[r.parent_id] || []).push(r.id); });
  const out = new Set();
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop();
    if (out.has(id)) continue;
    out.add(id);
    (kids[id] || []).forEach((k) => stack.push(k));
  }
  return out;
}
