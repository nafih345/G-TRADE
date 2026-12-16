# G OPTICALS — Windows Local Subscriptions (cloud vendor console)

Status 2026-12-16 · built and tested on the developer PC · **not deployed, not committed**

Cloud console page: `/#/superadmin/licences`, sidebar **Windows Local Subscriptions** (platform owner only).
Public customer page: `/#/installation-request` (cloud build only).

## 1. What was built

| Area | Delivered |
|---|---|
| Client integration | Wizard step 1 "Select existing client": searches Windows Local clients **and** Cloud Client Management workspaces. It fills in Client ID, business, owner, contact person, e-mail, mobile, address, GST, country, registration date and subscription status. Choosing a workspace creates its Windows Local client once (`source_tenant`); later subscriptions reuse it, so there are no duplicates. |
| Client profile | Client dialog: details (contact person and GST added), subscriptions with masked keys, payments, installations, installation requests and history. |
| Plans | Monthly, Yearly, Lifetime, **Free** (months + days; 0/0 = no expiry) and **Custom** (months + days).<br>Customer edition (Standard / Professional / Enterprise; set in Settings).<br>Price, currency, tax name/%/inclusive, trial days.<br>Users, companies, branches, branches per company and installations: each a number or explicit Unlimited. Storage is a number or "Not limited".<br>Host requirements; modules from the real registry; Settings sections; feature switches.<br>Editing a plan never changes subscriptions already sold (they keep their snapshot). |
| Features | Wholesale Order Status (the real module feature, which needs Wholesale), Multi-Company, Multi-Branch. Turning a structural feature OFF caps its limit at 1. **Advanced Reports was not added: no such module or feature exists in the ERP**, and the spec says not to invent modules. |
| Wizard (7 steps) | 1 Client → 2 Subscription (plan, start date, expiry calculated by the server, override with an audited reason, trial) → 3 Edition & limits → 4 Modules & features → 5 Installation (register now, with installation date ≠ start date, or later by customer request) → 6 Payment → 7 Review (server preview, changes from the plan, reason). Buttons: Back / Save draft / Generate license / Cancel. |
| Payment rule | Pending money on a paid plan blocks generation (`payment_pending`) unless approved as a Trial or Exception with a reason (audited). Total 0 is stored as Complimentary. Paid = full total. Partial = strictly between 0 and the total. Refund needs a reason and is final. |
| Licence generation | Reuses the existing Ed25519 `GTL1` v2 signing; the private key stays on the server. New payload keys (`features`, `trial`, `plan.days`) are ignored by the shipped Windows verifier, which is proven by tests. Customers still activate offline. |
| Dashboard | Clients; active / paid / trial / free / lifetime; expiring; in grace; expired; suspended; revoked; not activated; installation requests; pending payments with amount due; revenue for the month and year (by currency, refunds subtracted); drafts. Cards open the filtered list. |
| Subscriptions list | Search and filters: status, edition, customer edition, billing, payment, trial, activation. Shows payment and installation counts. |
| Actions | View, renew (+ payment), upgrade / change plan (+ payment), **change edition / modules / limits / features** (preview → reason → re-sign), **add installation** (first one binds; more PCs each get their own signed key within the limit), release installation, record / update payment, suspend, reactivate, revoke, replacement key, history and audit. |
| Installation requests | Public form (request code GTR1, business, e-mail, mobile, reference), rate-limited 10/hour per IP and deduplicated per PC. The console approves (signs the key for that PC, with installation limit and same-client checks) or rejects with a reason. |
| Duplicate installations | On the cloud console an Installation ID can hold only one client's licence (409 `installation_in_use`). The Windows Local vendor flow is unchanged (the customer's PC refuses a wrong client's key). |
| Expiry | Reminder days (default 30/15/7/1), default grace and e-mail on/off in Settings. Each notice is recorded once (Expiring / Expired / Grace ended) and audited. E-mail is sent only when the server has SMTP configured; otherwise it is recorded as SKIPPED. Nothing is ever deleted. |
| Drafts | Saved wizard state; resume or discard (discarded drafts are kept). |

## 2. API (all under `/api/superadmin/licensing/`, platform owner only; writes need the password re-check and are audited)

| Method | Path | Body / query → result |
|---|---|---|
| GET | `catalog/` | + `tier_options`, `features`, `payment_statuses/methods/kinds`, `settings` |
| GET | `dashboard/` | counts, revenue, pending, expiring, in_grace, recent reminders |
| GET/PATCH | `settings/` | `{tiers:[{key,label}], reminder_days:[..], default_grace_days, email_reminders}` |
| GET | `clients/picker/?search=` | client profiles (`kind` = client or tenant) |
| POST | `subscriptions/preview/` | `{plan_id, starts_on, terms?, trial?, payment?}` → final terms, expiry, amounts, changes |
| POST | `subscriptions/` | preview body + `client_id` or `cloud_tenant_id`, `installation?{code,name,device_name,installed_on}`, `payment_exception?{kind,reason}`, `override_reason?`, `draft_id?` → licence (+ `key` when an installation was given) + payment |
| GET/POST | `drafts/` · GET/PATCH/DELETE `drafts/<id>/` | `{data}` |
| GET | `payments/?status=&search=&client=&licence=&edition=` | payments |
| GET/POST | `licences/<id>/payments/` | record `{plan_price, discount, tax_percent, tax_inclusive, status, amount_paid?, method, reference, paid_on, notes, kind}` |
| PATCH | `payments/<id>/` | status / amount / method / reference / date / notes / reason |
| POST | `licences/<id>/change-terms/` | `{terms, confirm, reason}` → preview, then re-signed licence |
| GET/POST | `licences/<id>/installations/` | list with limit and usage / `{installation, name, device_name, installed_on}` |
| POST | `installations/<id>/key/` · `installations/<id>/release/` | audited key copy / `{reason}` |
| GET | `installation-requests/?status=` | PENDING / APPROVED / REJECTED / ALL |
| POST | `installation-requests/<id>/approve/` · `…/reject/` | `{licence_id, name?, device_name?, installed_on?}` / `{reason}` |
| GET / POST | `reminders/` · `expiry/run/` | notices / run the expiry check now |
| POST | `licences/<id>/renew/`, `licences/<id>/change-plan/` | now also accept `payment`, `payment_exception` (one transaction) |

Public: `POST /api/licence-authority/v1/installation-request` `{request_code, business_name, email, phone?, reference?, installation_name?, device_name?, message?}` → 201 / 400 / 409 / 429.
Setting: `INSTALLATION_REQUEST_RATE_LIMIT` (default `10/hour`).

## 3. Test report

| Suite | Settings | Result |
|---|---|---|
| `apps.vendor_licensing` (24 existing + 17 new in `tests_subscriptions.py`) | cloud (`config.settings`) | **41/41 OK** |
| `apps.licensing`, the whole suite (incl. `tests_vendor_keys`, `tests_local_vendor_workflow`, `tests_client_subscription_workflow`, `tests_hosted_workspace_subscriptions`, new `tests_cloud_subscription_keys`) | Windows (`settings_local`) | **88/88 OK** |
| `npm run test:vendor-licensing` | node | **11/11 OK** (5 new: Free/Custom, new plan fields, payment maths, payment form, features) |
| Frontend compile | esbuild bundle of LicenceManagement, InstallationRequest, TenantManagement | clean. A full `vite build` was not run: the PC had about 0.4 GB free RAM |

What the new tests prove:
- **Plans:** Free and Custom duration and expiry maths; Unlimited is explicit; snapshot kept after a plan edit; features cleaned (a module feature without its module is stored off); multi-branch OFF caps the limits.
- **Wizard:** existing client and Cloud workspace (created once, reused); expiry override needs a reason; trial; terms override needs a reason; drafts are converted.
- **Payments:** Paid / Partial / Complimentary / Refunded rules; pending payment blocked without an exception; exception audited; renewal with payment.
- **Installations:** within the limit; over the limit gives 409; duplicate install on another client gives 409; additional-PC key; release; customer request deduplicated → approve / reject; additional installation activates and checks in online.
- **Lifecycle:** suspend, reactivate, revoke, renew; expiry reminders recorded once; grace period.
- **Security:** anonymous 401; non-platform user refused; settings validation.
- **Windows compatibility, unchanged Local code:** a 45-day Custom trial key, a Free no-expiry key, an exact 6-month Custom expiry, an expired key refused, an additional-installation key that activates only on its own PC, and Wholesale refused (403 `module_disabled`) until licensed.

**Not done:** a browser click-through of the new console screens (they compile and bundle; the server rules behind them are covered by the tests above). That is planned for the cloud rehearsal (section 4).

## 4. Cloud deployment report: NOT deployed (needs owner approval)

The schema change is migration **`vendor_licensing 0002_subscriptions_payments_installations`**:
- 5 new tables;
- 21 added columns on the existing vendor tables, all with database defaults, so a code-only rollback still works;
- 2 choice-list changes (no SQL);
- **no change to any other app.**

Where it is now: `backend/pending_migrations/vendor_licensing_0002_subscriptions_payments_installations.py`. It is deliberately **not** in `apps/vendor_licensing/migrations/` yet, because the four `manage.py runserver` processes on this PC auto-apply new migrations to the dev database. `makemigrations --check` with it in place reports no changes.

Steps, in order:
1. Stop runserver, then move the file to `backend/apps/vendor_licensing/migrations/0002_subscriptions_payments_installations.py`.
2. Back up Neon (`pg_dump`, as on 2026-11-19), restore the backup into a throwaway cluster, and run `migrate vendor_licensing` there (rehearsal).
3. Smoke-test on that copy: dashboard, wizard (existing client + workspace), payment gate, installation request → approve, renew with payment.
4. Commit and push to `main` (Render/Vercel deploy from `main`), then `migrate` on production.
5. The production signing key is still not generated: see `PRODUCTION_LICENCE_GO_LIVE.md` step 2. Until then the console shows "signing not configured" and refuses to generate keys.
6. Optional: SMTP settings (`EMAIL_HOST`, etc.) for e-mailed reminders.

## 5. Windows Local: changes NOT made (each needs approval first)

No Local code, installer, database or activation logic was changed, and no Local update is needed: existing keys and offline activation work as before.

**Packaging note:** `vendor_licensing` is also installed in the Windows build (Local vendor console). Migration 0002 is additive and would apply on the next Windows build, adding empty tables and defaulted columns.

The following would need Local changes. They are documented here and not implemented:
1. **Feature switches inside the Windows app.**
   - Today the licence carries `features`, but Wholesale Order Status on a Windows PC is still switched by its installation admin.
   - Enforcing it from the licence needs a small change in `apps/licensing/enforcement.py`.
2. **Installation limit and storage on the PC.**
   - Both are enforced by the cloud (keys are only signed within the limit).
   - Storage is recorded, not measured on the PC.
3. **Release of an additional installation.**
   - The released key keeps working offline until it expires or the PC checks in online.
   - Instant offline revocation needs per-installation CRL entries, which is a Local verifier change.
4. **Showing "Free" / "Custom" in Licence Details.** The Local page shows the plan name for these cycles, not a cycle label (cosmetic).

## 6. Changed files

- **Backend:** `apps/vendor_licensing/` `tokens.py`, `models.py`, `service.py`, `serializers.py`, `views.py`, `urls.py`, `authority_views.py`, `authority_urls.py`; new `subscriptions.py`, `views_subscriptions.py`, `tests_subscriptions.py`; new `apps/licensing/tests_cloud_subscription_keys.py`; `config/settings.py` (one throttle rate).
- **Frontend:** `components/superadmin/licensing/` `licenceApi.js`, `PlanDialog.jsx`, `CustomerTermsFields.jsx`, `LicenceDetailDialog.jsx`, `CustomerClientsPanel.jsx`; new `SubscriptionWizard.jsx`, `SubscriptionParts.jsx`, `SubscriptionTabs.jsx`; `pages/LicenceManagement.jsx`; new `pages/InstallationRequest.jsx`; `App.jsx` (public route); `components/Sidebar.jsx` (label); `utils/__tests__/vendorLicensing.test.js`.
