# G-OPTICALS Cloud Performance Optimization Report

**Date:** 2026-12-18 | **Commit:** `712b2c6f` on `main` | **Render:** live (`/api/health/` commit `712b2c6`, migrations up to date) | **Vercel:** live (bundle `index-BvuyK5Oi.js`)

## 1. Summary

The ₹0.00 flash was a **frontend state bug**: the Sales screens had no loading state, so before the bills arrived every KPI was `formatCurrency(0)` and every list said "nothing entered yet". The first paint also drew this browser's localStorage copies, and the database figures then replaced them. That is now fixed: placeholders show until the database answers, and the figures shown are always the server's stored values.

The slowness has three causes:

| # | Root cause | Evidence | Status |
|---|---|---|---|
| 1 | **Database in a different continent.** Render runs in Singapore and Neon runs in us-east-2. | The new `Server-Timing` header on production shows **207–216 ms per SQL query**. A Sales list request runs about 8–10 queries, so it carries ~1.5–2 s of DB round trip whatever the code does. | **Not fixable in code.** Needs your action (§7). |
| 2 | **Frontend loading waterfall and duplicate downloads.** Every Sales tab waited on one `Promise.all` covering all bills, all patients, all receipts and the whole product catalogue (1.8 MB). New Sale fetched the catalogue again, plus again on every window focus. The wizard re-downloaded every patient and 500 eye exams (810 KB). | CDP network traces (§4) | Fixed |
| 3 | **Rendering every row.** The Orders and Dashboard tables rendered all documents at once (400+ heavy MUI rows). | DOM row counts (§4) | Fixed: 50 rows per page |

There was **no N+1 problem**. The list endpoints already ran a constant 5–8 queries at any row count, and PostgreSQL itself is fast: at 6,000 bills the slowest list query takes 9.9 ms.

## 2. Changes

### Frontend
- **`frontend/src/pages/SalesInvoice.jsx`**
  - Bills+receipts, patients and services now load as three independent requests, and each one shows as soon as it lands.
  - `docsLoad` and `customersLoading` states are passed to the tabs.
  - The first paint from stale local copies is removed. If the database fails, the tabs show local copies with a red error banner.
  - The product catalogue loads **only on the New Sale and POS tabs**. Requests in flight are de-duplicated. Focus and visibility refreshes are throttled to one per 30 s. After a sale, `optical_stock_updated` forces a reload, and a forced reload queues behind an in-flight one so it never reuses stock read before the sale.
  - Opened straight on New Sale, the bill list waits until another tab needs it.
  - The bill list uses `?view=summary`.
- **`OrdersManagerView.jsx` and `SalesDashboardView.jsx`:** KPI skeletons, list skeletons, "…" counts while loading, a load-error banner, and 50-row pagination. All rows stay loaded, so search, filters and KPIs still cover everything.
- **`PaymentsManagerView.jsx`:** total and list skeletons while loading.
- **`NewSaleWizard.jsx`**
  - The totals panel shows placeholders while a saved document loads for edit, not ₹0.00 from the empty form.
  - The wizard's own patient and eye-exam fetch is now only a fallback, so it no longer duplicates the page's load.

### Backend
- **`GET /api/sales/invoices/?view=summary`** (`InvoiceSummarySerializer`)
  - Returns only the fields the Sales screens read, using the same serializer logic and the same stored figures (`net_amount`, `paid_amount`, `balance_due`, `payment_status`).
  - Payload is about **41% smaller**.
  - The detail endpoint and the default list are unchanged; every other consumer still gets full rows.
- **`apps/common/server_timing.py`:** adds a `Server-Timing: db;dur=…;desc="N queries", app;dur=…` header to every `/api/` response. You can see it in DevTools → Network → Timing. Turn it off with `SERVER_TIMING=0`.
- **`apps/sales/tests/test_list_perf.py`:**
  - Pins the query budget: the bills, patients and receipts lists must run the same number of queries at 10 rows as at 500, and at most 10.
  - Checks each summary row field-by-field against the full row.
  - Checks the Server-Timing header.

### Database
- **No migration and no new index.** At 6,000 bills, 2,000 patients and 2,000 products, EXPLAIN ANALYZE (scratch DB, never production) gave:

  | Query | Time |
  |---|---|
  | `COUNT` | 1.6 ms |
  | List page (top-N heapsort) | 9.9 ms |
  | Line prefetch (existing `invoice_id` index) | 4.3 ms |

  An index would save microseconds against ~210 ms of network per query, so it isn't justified.
- Caching was **not** added for bills, balances, stock or order status, as you required. The existing master-data cache (`masterDataCache.js`) is unchanged.

## 3. Test results

| Test | Result |
|---|---|
| Backend full suite (`manage.py test`, 1,609 tests) | **PASS** (9 skipped) |
| New `test_list_perf` (6 tests) | **PASS** |
| Frontend unit suites (44 `test:*` scripts) | **PASS** |
| Production build (`vite build`) | **PASS** |
| Secret scan of the pushed diff | **PASS** (none found) |
| `test:print-regression` (needs Chrome visual run) | **SKIPPED** |

## 4. Before / after: real browser, production-like data

Headless Chrome drove the **production build** of each version against a scratch database:

- 1,800 products, 600 patients, 1,200 bills (2,400 lines), 1,200 receipts.
- An emulated 250 ms network round trip.
- Baseline = live commit `b55974f8`. Optimized = this change, measured **before** the summary-view and New-Sale-deferral steps, so the deployed code is somewhat better than shown here.

| Screen | Baseline | Optimized |
|---|---|---|
| Sales → Orders, usable | **11.4 s** | **5.2 s** |
| Orders ₹0.00 flash | **yes** | **no** |
| Orders "No Orders Found" flash | **yes** | **no** |
| Sales Dashboard, usable | **7.7 s** | **4.0 s** |
| Dashboard ₹0.00 / "Database Empty" flash | **yes** | **no** |
| Table rows rendered | 400 | 50 (paged) |
| Product catalogue (1.8 MB) downloaded on Orders / Dashboard | yes | **no** |
| Console errors | 0 | 0 |

Final KPI values were identical in both versions, for example Order Value 7,20,000.00 and 400 orders.

## 5. Production verification (after deploy)

| Check | Result |
|---|---|
| Render health: `ok`, DB connected, migrations up to date, `debug: false`, commit `712b2c6` | **PASS** |
| Vercel serves the new bundle, and the `SalesInvoice` chunk requests `view=summary` | **PASS** |
| Vercel `/api` proxy reaches the backend | **PASS** |
| `?view=summary` endpoint answers 200 | **PASS** |
| Server-Timing live: measured **~210 ms per SQL query** | **PASS** (measurement) |
| Signed-in Sales / Orders / Invoice opening, no ₹0.00 flash, printing, payments, customer ledger on the live site | **NOT TESTED**: no production login is available to me |
| Live invoice totals vs accounting records | **NOT TESTED**: same reason. Locally, the summary rows equal the full rows field-by-field (test). |
| Login, product/customer search, purchase entry and customer ledger timings | **NOT TESTED**: these screens weren't changed |

**Please verify while signed in:** open Sales → Orders with DevTools → Network open.

- KPIs should show grey placeholders, then real figures, never 0.00 first.
- `invoices/?view=summary…` should appear once per page.
- `products/products/` should not be requested on Orders.
- Each response's Timing tab shows its `db` time and query count.

## 6. Remaining limitations
- Every authenticated request still pays ~210 ms per query because of the database's location (§7). Under that latency, Orders cannot reach the 2-second target in code alone.
- The Sales screens still load **all** bills, patients and receipts, because search, filters, KPIs and POS loyalty run on the client. True server-side paging and search for Orders would need those features rebuilt on the server. I recommend that as the next step once the data grows.
- New Sale still downloads the full product catalogue once per visit, because its barcode scan and picker work client-side. Server-side search in the wizard would be a larger, separate change.
- Render free plan: 0.1 CPU, which slows serialization (~2 ms per bill locally). It sleeps after inactivity, with a measured cold start of ~43 s.

## 7. Infrastructure recommendations (need your approval; nothing was changed)
1. **Move the Neon database to AWS ap-southeast-1 (Singapore)**, next to Render. This is the largest single gain: ~210 ms down to ~2 ms per query. The procedure is in `DEPLOYMENT.md` ("Keep the database in the backend's region") together with `backend/scripts/copy_database.py`; then you swap `DATABASE_URL` on Render.
2. **Render Starter plan** (paid): no sleep or cold start, and 0.5 CPU instead of 0.1.
3. An external 5-minute uptime pinger on `/api/health/live/`, if you stay on the free plan.

## 8. Files changed (commit `712b2c6f`)
`backend/apps/common/server_timing.py` (new), `backend/apps/sales/tests/test_list_perf.py` (new), `backend/apps/sales/views.py`, `backend/config/settings.py`, `frontend/src/pages/SalesInvoice.jsx`, `frontend/src/components/sales/NewSaleWizard.jsx`, `OrdersManagerView.jsx`, `SalesDashboardView.jsx`, `PaymentsManagerView.jsx`.

The other session's uncommitted print and financial work on `release/1.0.1-print-updates` was not touched or committed.
