// Date maths for a client's manual subscription (Client Management → Manage → Subscription & Plans,
// client without a signed licence). Same rule as the licences: calendar months to the same date
// (19 Nov + 1 month = 19 Dec, the last usable day), clamped to the month's end. The server
// validates the dates again on save. Covered by src/utils/__tests__/subscriptionTerms.test.js.

export const PLAN_MONTHS = { MONTHLY: 1, QUARTERLY: 3, HALF_YEARLY: 6, ANNUAL: 12 };

const parseIso = (iso) => { const [y, m, d] = String(iso).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };

/** ISO date + n calendar months, clamped to the month's last day (31 Jan + 1 = 28/29 Feb). */
export const addMonths = (iso, months) => {
  const d = parseIso(iso);
  const day = d.getUTCDate();
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, last));
  return target.toISOString().slice(0, 10);
};

/** New expiry after renewing `periods` terms of `plan`: continues from the current expiry, or from
 *  today when the subscription has already ended. null for plans without a fixed term. */
export const renewedExpiry = (plan, expiresOn, periods, today) => {
  const months = PLAN_MONTHS[plan];
  if (!months) return null;
  const base = expiresOn && expiresOn >= today ? expiresOn : today;
  return addMonths(base, months * Math.max(1, Number(periods) || 1));
};
