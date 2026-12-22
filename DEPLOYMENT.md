# Deployment — Vercel (frontend) + Render (backend) + Neon (Postgres)

## Why existing records vanished on 2026-10-30

The Neon project holds **two databases on the same host**: `neondb` (the real data — ~1,800
products, ~2,000 suppliers, the chart of accounts, sales/purchase history since the
2026-10-22 wipe) and `Uae client` (created and first migrated 2026-10-30 08:29 UTC, holding
only a handful of test entries). On 2026-10-30 Render's `DATABASE_URL` was changed to end in
`/Uae%20client` instead of `/neondb`, so every screen came up near-empty. Nothing was deleted
and tenant filtering hid nothing — the backend was simply reading the wrong database.

> **Superseded 2026-11-12 (owner decision, P1 N1):** the production database is **`Uae client`**
> (exact name, one space; `/Uae%20client` in the URL). Set `EXPECTED_DATABASE_NAME=Uae client`.
> `neondb` on the same Neon host is **not** production: do not migrate or modify it. The rest of
> this paragraph is kept as history.

Check which one is live: `curl https://g-trade-backend.onrender.com/api/health/` →
`db_target.name` must be `Uae client`. Set `EXPECTED_DATABASE_NAME=Uae client` on the service
(table in §1b) and a future swap turns `/api/health/` degraded and puts a red banner in the
app instead of failing silently. With row-level multi-tenancy in place, a new client is a new
**tenant** in the production database (Client Management, `/#/superadmin/tenants`), never a
separate database.

Browsers also mirror records into localStorage. `/api/health/` now reports `db_instance`
(an id of the database's contents that survives a region copy), and the app drops those
copies when it changes — and when a different tenant signs in on the same browser — so rows
from one database or client no longer resurface in another.

## Why the hosted database kept emptying itself

The old Render service was running with a `DATABASE_URL` pointing at Postgres instance
`dpg-da23a7j7uimc73dpqo70-a`, which **no longer exists**. Its health endpoint reported:

```
"database": "error: could not translate host name \"dpg-da23a7j7uimc73dpqo70-a\" to address"
```

Render's **free Postgres is deleted 30 days after creation**. When it expired, the web
service kept serving with a dead database handle, so entered data had nowhere to land.
Two things made that invisible instead of loud:

1. `DEBUG` defaulted to `True` on Render, because `settings.py` inferred "am I deployed?"
   from `$VERCEL`, which Render does not set. Production was serving full tracebacks and
   the entire URL map on any 404.
2. Nothing in the repo described the backend deployment, so the service was hand-configured
   and unreproducible — `render.yaml` now fixes that.
3. Nothing in the *app* said so either. Every request returned 500 and the UI still rendered
   a complete, calm dashboard: "₹0.00", "System Operations Normal", empty tables. That is
   indistinguishable from a business that has not traded yet, so the outage went unnoticed
   for weeks. `BackendStatusBanner` now puts a red bar across the top instead.

The fix is to keep the database off Render's free tier entirely — see
[§1a](#1a-create-the-database-on-neon).

### Why it could not be fixed by deploying the fix

The three faults above were all repaired in code on 29 Sep. Production did not pick any of
them up, and the reason is a loop worth naming:

`build.sh` ran `migrate` under `set -o errexit`. With the database deleted, `migrate` failed,
so **the build failed**, so Render kept serving the last release that built — the one from
before the fixes, still running `DEBUG=True`, still carrying the old `/api/health/` that
could not report which host it had resolved. A dead database had pinned the code in place,
and the only release able to diagnose the problem was the one that could not ship.

You can see which release is live without dashboard access, because the old and new health
endpoints answer with different shapes:

```
curl -s https://g-trade-backend.onrender.com/api/health/
```

If the JSON has **no `db_target` and no `debug` key**, the running build predates the fixes
regardless of what `git log` says, and the first thing to fix is the deploy, not the code.

`migrate` and `bootstrap_admin` are now non-fatal in `build.sh`: they still run on every
release, but a database outage can no longer stop the code from shipping. The schema is
caught up afterwards by `AUTO_MIGRATE` on boot, and `/api/health/` reports
`"migrations": "pending"` with the names until it is. That trade is deliberate — a visible,
self-correcting schema lag beats an invisible, self-locking release freeze.

*Superseded on 2026-11-11 (P1 decision 5):* migrations no longer run automatically on release
or boot; see [Database migrations](#database-migrations-release-procedure).

---

## Why production showed an older Wholesale POS

Two separate faults, often mistaken for one:

**1. The live frontend is a build from before 29 Sep.** The complete Wholesale POS —
Packing & Dispatch, Scheme Discount, Bulk Add, Excel Import, the delivery modes — landed in
`846215f1` on 2026-09-29, which grew `WholesaleSales.jsx` from 1305 to 2278 lines. Measured
against the live site:

| | live bundle | build from this commit |
| --- | --- | --- |
| `WholesaleSales` chunk | 33.0 kB | 98.9 kB |
| `Packing & Dispatch`, `Scheme Discount`, `Bulk Add`, `Shipping Address`, `Transport`… | absent | present |

So the code was never the problem and there is no second/simplified Wholesale component —
`WholesaleSales.jsx` is the only one, and `App.jsx` lazy-loads it for every `/wholesale/*`
route. Vercel simply had not built the 29 Sep commits. Nothing in the repo can fix that;
it is a project setting (see §2).

**2. `1e7a82c9` pointed the frontend at a backend that does not exist.** That commit —
itself a deploy fix — changed `main.jsx` and `vercel.json` from `g-trade-backend` to
`g-opticals-backend`:

```
-  (isLocalhost ? '' : 'https://g-trade-backend.onrender.com')
+  (isLocalhost ? '' : 'https://g-opticals-backend.onrender.com')
```

`g-opticals-backend.onrender.com` returns 404 (`x-render-routing: no-server`);
`g-trade-backend.onrender.com` is the service that is actually running. Because the live
site was stale it was still serving the *older*, correct URL — so the regression was
invisible, and would have taken the API down the moment the stale deployment was fixed.
Both files are now back on `g-trade-backend`, and `resolveApiBaseUrl()` is the single place
that decides.

The remaining fault is the database: `/api/health/` on the live backend still reports

```
"database": "error: could not translate host name \"dpg-da23a7j7uimc73dpqo70-a\" …"
```

— the deleted Render Postgres. The service is up; its `DATABASE_URL` is stale. That is
§1b, and it is the one thing here that can only be fixed in the Render dashboard.

---

## 1. Backend → Render

The backend service **`g-trade-backend`** already exists and is already reachable at
`https://g-trade-backend.onrender.com`. It does not need re-creating — it needs a database.
[`render.yaml`](render.yaml) is the written-down version of the settings below; it describes
that same service name so the two cannot drift, but applying it as a Blueprint while the
hand-made service exists would create a *second* service rather than adopt the first. So
either mirror these settings onto the existing service by hand (quickest), or delete it and
apply the Blueprint.

### 1a. Create the database on Neon

Render's free Postgres deletes itself after 30 days, which is what destroyed the last one.
The database therefore lives outside Render:

1. [neon.tech](https://neon.tech) → sign up → **Create project**, region **AWS Asia Pacific
   (Singapore)** — the same region as the Render service (`region: singapore` in
   `render.yaml`). This is not a nicety: see "Keep the database in the backend's region" below.
2. Copy the **connection string**. It looks like:

   ```
   postgresql://user:pass@ep-xxxx-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require
   ```

   Keep the `?sslmode=require` on the end. `settings.py` would require TLS anyway (it does
   that for any host with a dot in it), but an explicit `sslmode=` in the URL wins, so
   leaving it there is both correct and self-documenting.

Neon's free tier has no 30-day expiry. It does suspend an idle database, which costs a
second or two on the first query — far cheaper than losing the data again.

### 1b. Point Render at it

On the **`g-trade-backend`** service → *Environment*, set:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | the Neon connection string from 1a |
| `EXPECTED_DATABASE_NAME` | the database name in that string: exactly `Uae client` (owner decision 2026-11-12) |
| `DEBUG` | `False` |
| `FRONTEND_ORIGINS` | `https://g-trade-pi.vercel.app` |
| `DJANGO_SUPERUSER_USERNAME` | your admin login |
| `DJANGO_SUPERUSER_PASSWORD` | a strong password |
| `AUTO_MIGRATE` | `False` (P1 decision 5; see [Database migrations](#database-migrations-release-procedure)) |
| `RUN_MIGRATIONS` | `False` — set `True` only for an approved migration release, then back to `False` |
| `BOOTSTRAP_ADMIN_RESET` | `False` — set `True` for one deploy to repair the platform owner (`bootstrap_admin --reset-password`: resets `DJANGO_SUPERUSER_USERNAME`'s password and restores its Client Management rights; refuses any client account), then back to `False`. Every build log also prints `platform_admin_status`. See `G_OPTICALS_FINAL_PRODUCTION_DEPLOYMENT_READINESS.md`. |
| `SECRET_KEY` | any long random string, if not already set |

`DATABASE_URL` is no longer optional on a managed host. If it is missing, `settings.py`
raises `ImproperlyConfigured` and the service refuses to boot, naming the variable in the
build log. It used to fall back to SQLite on the container's ephemeral disk instead — which
looks perfectly healthy (`bootstrap_admin` even recreates a working login) while discarding
every row on each deploy. A refused start is the loud version of that.

Confirm under *Settings* that **Root Directory** is `backend` and **Build Command** is
`bash ./build.sh` — that script runs `collectstatic`, then `migrate` **only when
`RUN_MIGRATIONS=True`** (otherwise it lists pending migrations), then `bootstrap_admin`.
**A brand-new Neon database has no users at all, so without those two `DJANGO_SUPERUSER_*`
variables there is no way to sign in.**

Then **Manual Deploy → Deploy latest commit**.

### 1c. Verify

This is the check that would have caught the original outage:

```
curl https://g-trade-backend.onrender.com/api/health/
```

Expect all of:

- `"status": "ok"` — not `"degraded"`
- `"database": "connected"`
- `"db_target": { "name": "Uae client" }` — the production database (owner decision 2026-11-12)
- `"debug": false` — must be false
- `"migrations": "up_to_date"` with `"pending_migrations": []`
- `"db_target": { "host": "ep-….neon.tech" }` — the Neon host, not a `dpg-…` one
- `"db_target": { "source": "DATABASE_URL" }` — names the variable the connection string
  actually came from, which separates "`DATABASE_URL` is wrong" from "`DATABASE_URL` never
  reached the process"
- `"db_target": { "sslmode": "require" }` — a dotted public host reporting `disabled` means
  credentials are crossing the internet in the clear
- `"db_target": { "conn_health_checks": true }` — Neon suspends an idle database and drops
  its sockets; without this the first request after a quiet spell fails with "server closed
  the connection unexpectedly"

The endpoint reports host, port, database name and TLS state. It never reports the user or
the password, and it deliberately does not report row counts — how many invoices a shop has
written is not something to publish unauthenticated. Use `db_status` (below) for that.

If `"database"` still reports `could not translate host name "dpg-…"`, `DATABASE_URL` did
not take — it is still the deleted Render instance. If the response has no `db_target` key
at all, you are looking at a pre-29-Sep build and the deploy itself never went through.

> First request after ~15 minutes idle takes ~50s on the free plan — the instance spins
> down. That is why the frontend calls Render directly instead of through Vercel's proxy,
> which would time out first.

**Delete the old `g-opticals-backend` service if you ever created one.** As of this writing
that hostname resolves to nothing (`x-render-routing: no-server`), which is why the
`/api/*` rewrite in `vercel.json` and `DEFAULT_DEPLOYED_API_URL` in
[`frontend/src/utils/backendStatus.js`](frontend/src/utils/backendStatus.js) both name
`g-trade-backend` instead.

## 2. Frontend → Vercel

The live frontend is **`https://g-trade-pi.vercel.app`**. Note that `.vercel/project.json`
in this repo names a different project (`g-trade-3o94`), whose `.vercel.app` hostname no
longer resolves — so a `vercel` CLI deploy from this checkout would publish somewhere the
users are not looking. Deploy through the dashboard/Git integration, or re-link the CLI
first.

1. Vercel → **Add New → Project** → import `G-TRADE` (only if starting fresh).
2. **Root Directory: leave at the repository root**, not `frontend`.
   [`vercel.json`](vercel.json) supplies the build itself:
   `buildCommand: cd frontend && npm install && npm run build`, `outputDirectory: frontend/dist`.
   If Root Directory is `frontend`, Vercel never reads `vercel.json` and both rewrites are
   silently lost.
3. **Do not set `VITE_API_URL`.** Leaving it unset is what makes the build target Render —
   `resolveApiBaseUrl()` in `frontend/src/utils/backendStatus.js` falls back to
   `DEFAULT_DEPLOYED_API_URL` for any non-localhost host. `frontend/.env` sets it to
   `http://localhost:8000` for local dev and for the Electron build; that file is git-ignored
   so it never reaches Vercel, and `vite.config.js` prints a warning if a build ever does
   inline a localhost URL.
4. **Check Deployment Protection.** If *Vercel Authentication* is on, every request
   302-redirects to `vercel.com/sso-api`, so only people logged into the Vercel team can open
   the app — staff and customers get a login wall, not the ERP. Turn it off at
   *Settings → Deployment Protection → Vercel Authentication → Disabled*.
5. Framework Preset: *Other* (the build is driven by `vercel.json`, not auto-detection).
6. Deploy, then make sure `FRONTEND_ORIGINS` on Render matches the resulting URL. Without it,
   Django (now `DEBUG=False`) rejects admin logins from that origin.

### Confirm the deployment is not stale

Production has been observed serving a build older than `origin/main` even with the commits
pushed — so check what is actually live rather than what was committed:

```
curl -s https://g-trade-pi.vercel.app/ | grep -o 'assets/index-[^"]*\.js'
curl -s https://g-trade-pi.vercel.app/assets/index-<hash>.js | grep -o 'https://[a-z0-9.-]*onrender\.com'
```

The second command must print `https://g-trade-backend.onrender.com`. If it prints a
different host — or nothing — the live bundle is not built from this commit: check
*Deployments* for a failed build, and that the project is connected to the `main` branch of
`nafih345/G-TRADE`.

### Repointing a deployed frontend without rebuilding

Because the backend URL is baked into the bundle at build time, a stuck or stale deployment
cannot normally be aimed somewhere else. The escape hatch is a `localStorage` override read
by `resolveApiBaseUrl()` — in the browser console on the live site:

```js
localStorage.setItem('api_base_url', 'https://some-other-backend.onrender.com')
location.reload()
// localStorage.removeItem('api_base_url') to go back to the built-in default
```

It is per-browser, so it is a diagnostic and a stopgap, not a deployment mechanism.

### If the backend is down, the app now says so

A red bar across the top of every screen reports an unreachable or database-less backend,
quoting the API address and `/api/health/`'s own explanation. Before it existed, a total
outage looked exactly like a business with no data yet: the dashboard read "₹0.00" and
"System Operations Normal" while every request behind it returned 500.

### 1d. Proving the data is still there

`/api/health/` answers "is the database reachable", not "is my data still in it". For the
second question there is a read-only command that talks to whichever database
`DATABASE_URL` names — run it from your own machine, since Render's free plan has no shell:

```
# PowerShell, from the repo root
$env:DATABASE_URL = "<the same connection string the service uses>"
cd backend; python manage.py db_status
```

It prints the resolved target (password never read, username reduced to its first
character), whether the connection succeeds, any pending migrations, and a row count per
table. It writes nothing and migrates nothing.

Run it **before and after** any migration or `DATABASE_URL` change and compare the totals.
Equal or larger means nothing was dropped. A sudden zero means you are pointed at a
different — or brand-new — database, which is exactly the failure this deployment has
already had once.

---

## 3. Clearing all data on demand

```
python manage.py wipe_database                  # dry run — prints target DB + row counts
python manage.py wipe_database --yes-i-am-sure  # actually wipes
```

Empties every business table (sales, purchasing, inventory, products, accounts, financial,
masters, billing, company) while leaving the schema, migrations and **your login** intact.
On PostgreSQL it uses a single `TRUNCATE … RESTART IDENTITY CASCADE`, so foreign-key order
cannot leave rows behind and invoice numbers / Test No / patient codes restart from one.

Flags: `--keep-settings` (preserve company/branch/business settings), `--include-users`
(also drop non-superuser accounts; superusers are always kept).

**Render's free plan has no shell**, so run it from your own machine against the same Neon
connection string the service uses:

```
# PowerShell
$env:DATABASE_URL = "postgresql://user:pass@ep-xxxx.ap-southeast-1.aws.neon.tech/neondb?sslmode=require"
cd backend; python manage.py wipe_database
```

`settings.py` honours an explicit `sslmode=` in the URL, and enables `sslmode=require` by
itself for any host with a dot in it — which every Neon host has.

A freshly provisioned database is already empty, so you only need this to re-clear later.

---

## 4. System Security & Backup

Settings → **System Security & Backup** (`apps/security`) is real server-side functionality; it
needs the following to work as intended on each kind of install.

### What a backup is

A `.zip` with one JSON-lines file per table plus `manifest.json` (format version, database engine,
applied migrations, per-file row counts and SHA-256 hashes). It is taken through the ORM inside
one read transaction (REPEATABLE READ on PostgreSQL), so it is a consistent snapshot and works the
same on SQLite and PostgreSQL. A backup from the desktop can be restored on the hosted stack and vice
versa. `pg_dump` is **not** used, because neither Render nor the desktop build ships a matching binary.

**Not included:** Django sessions; the `security_*` tables (security policy, sign-in sessions,
lockout counters, 2FA secrets, the audit log and the backup history itself); uploaded media files
(product images, logos). A restore therefore never rewinds the audit trail or anyone's
authenticator.

### Where backups are stored

| Setting | Default | Meaning |
|---|---|---|
| `BACKUP_STORAGE` | `database` on Render/Vercel, `filesystem` otherwise | `filesystem` = files in `BACKUP_DIR`; `database` = 1 MB chunks in `security_backupchunk` |
| `BACKUP_DIR` | `<backend>/backups` | Folder for filesystem storage (git-ignored; never web-served) |
| `BACKUP_STORAGE_CAPACITY_MB` | `400` (database) / `5120` (filesystem) | The capacity the Backup Health card measures against |
| `BACKUP_MAX_UPLOAD_MB` | `1024` | Largest backup file accepted for restore |
| `BACKUP_MAX_UNCOMPRESSED_MB` | `8192` | Zip-bomb guard while validating an archive |
| `BACKUP_TEMP_DIR` | system temp | Scratch space while writing / validating |
| `BACKUP_SCHEDULER` | `True` | In-process scheduler thread (see below) |
| `LOGIN_RATE_LIMIT` / `REAUTH_RATE_LIMIT` | `20/min` / `10/min` | Per-address throttles on sign-in and password re-confirmation |

**Render:** the container disk is wiped on every deploy and restart, so leave `BACKUP_STORAGE`
at `database`. Backups then live in Neon. That keeps them safe from deploys but **not** from losing
the Neon database itself, and every backup counts toward Neon's free 0.5 GB. Download a backup
regularly and keep it off the server, and set retention low (7–15). The Health card warns when
storage passes 90%. For real off-site storage, an S3-compatible bucket would need to be
added as a third storage class in `apps/security/backup/storage.py`. That is not implemented.

### Scheduled backups

Every gunicorn worker runs a scheduler thread (started by `backend/gunicorn.conf.py`'s `post_fork`,
or by `config/wsgi.py` elsewhere). It sleeps until the next backup is due (at most 30 minutes,
`BACKUP_SCHEDULER_IDLE_SECONDS`), checking every minute only while a backup/restore job is live —
it used to query the database every minute, which kept Neon from ever suspending. Each run is
claimed with a conditional UPDATE, so Render's 2 gunicorn workers never run it twice.
**Render's free plan sleeps after 15 idle minutes**, and a sleeping service runs nothing. A backup
missed this way runs once when the service next wakes. If backups must run on time, either keep
the service awake or call this from any cron (Render Cron Job, GitHub Actions, Windows Task
Scheduler on the shop PC):

    python manage.py run_scheduled_backups   # runs the backup only if it is due; safe to overlap

Other commands: `python manage.py create_backup` (manual backup now) and
`python manage.py reset_two_factor <username>` (remove a lost authenticator).

### Restores

A restore validates the archive (structure, every hash, migration compatibility), takes and
verifies a **safety backup** of the current data, then replaces all tables in **one transaction**.
Any failure, including the process dying, leaves the data exactly as it was. While a restore runs,
other writes get `423 Locked`. Afterwards every other session is signed out. A backup made by a
*newer* version of the app is refused, and an older one is accepted with a warning. Only Super Admin
can upload, restore or delete backups, and every restore needs the operator's password.

### Sessions, lockout and 2FA

- Every token carries a server-side session id (`sid`). **After deploying this release, everyone is
  signed out once**, because older tokens have no session.
- The inactivity timeout is enforced by the API (`401 session_timeout`). The browser's own
  timer only warns a minute early.
- "Re-authentication for Sensitive Actions" asks for the password (and the 2FA code, if the user has
  one) before any DELETE and before changes to security, tax, numbering, financial-mapping,
  user-permission and restore endpoints (`SENSITIVE_WRITES` in `apps/security/policy.py`).
- 2FA is TOTP (any authenticator app). It can only be *enforced* once the admin enforcing it has
  set it up. Users without an authenticator then enrol at their next sign-in.

## Web process: gunicorn and the health check

`backend/gunicorn.conf.py` holds the web server settings and is loaded automatically, so the
Render **Start Command** must be just:

    gunicorn config.wsgi:application

(any `--workers/--threads/--timeout` flags there override the file). What it sets, each overridable
by an environment variable: 2 workers × 4 threads (`WEB_CONCURRENCY`, `GUNICORN_THREADS`),
`preload_app` (Django and every URLconf are imported once in the master — the boot-time migration
check runs once, workers fork in milliseconds; `GUNICORN_PRELOAD=False` turns it off), 120 s
request timeout, 30 s graceful shutdown, 120 s keep-alive (longer than the router's, so it never
closes a connection the router is about to reuse → no stray 502s), worker recycling every
~2000 requests, heartbeat files in `/dev/shm`, and the request duration in milliseconds at the
end of every access-log line (find slow endpoints in Render → Logs).

Render's **Health Check Path** must be `/api/health/live/`. It answers from the web process
alone, with no database query. `/api/health/` (≈10 queries) stays the diagnostic page and the
app's own status probe, but as Render's health check it ran every few seconds — Neon could never
suspend, and a slow database (Neon waking up) failed the web service's health check, which is
what Render answers by pulling the instance from routing or restarting it.

Database connections (`settings.py`): `connect_timeout=10` (`DB_CONNECT_TIMEOUT`) so a stalled
connect fails in seconds instead of pinning a worker until gunicorn kills it; TCP keepalives so a
silently dropped pooled connection is detected in ~1 minute; and on Neon's `-pooler` host
(PgBouncer, transaction mode) server-side cursors are disabled, as Django requires for
transaction pooling.

## Keep the database in the backend's region

Every SQL query is a network round trip from the backend to Postgres. In the same region that
is ~1 ms; between Singapore (Render) and us-east-2 (where the first Neon project was created by
default) it is ~200-250 ms. A single save runs dozens of queries and every API request runs a
few, so a cross-region database turns "instant" into 3-10 seconds per click and a dashboard
that stays blank for a long time. Code can reduce the number of round trips (and has — see
`apps/common/hot_cache.py`, `apps/financial/batch.py`, the batched stock helpers); only
co-location makes each one cheap.

Check: `/api/health/` → `db_target.host`. `…c-6.us-east-2.aws.neon.tech` is Ohio; a Singapore
project's host contains `ap-southeast-1`. Render's region is under the service's **Settings**.

**Moving the database to Singapore** (a few minutes; ask staff to stop entering data first):

1. Neon → **New project** → region **AWS Asia Pacific (Singapore)**, same Postgres version.
   Leave it empty — no tables.
2. On this machine, with the *direct* (non-`-pooler`) connection strings of both projects:

   ```
   cd backend
   set SOURCE_DATABASE_URL=postgresql://…old-project-direct-host…/neondb?sslmode=require
   set TARGET_DATABASE_URL=postgresql://…new-project-direct-host…/neondb?sslmode=require
   venv\Scripts\python.exe scripts\copy_database.py
   ```

   It refuses a target that already holds data, and finishes by comparing the row count of
   every table. Do not continue unless it prints `OK - all … tables match`.
3. Render → `g-trade-backend` → **Environment** → `DATABASE_URL` = the new project's
   **pooled** connection string (`…-pooler.ap-southeast-1.aws.neon.tech…`) → save (Render
   redeploys).
4. `/api/health/` should show the new host and `"migrations": "up_to_date"`. Keep the old
   Neon project for a week as a backup, then delete it.

(The alternative — moving the Render service to Ohio, next to the existing database — needs
no data copy but means a new Render service and URL, and puts every browser request from India
on a trans-Pacific hop instead.)

---

## Database migrations (release procedure)

Production schema changes are applied only by an administrator (P1 decision 5). For any
release that adds migrations:

1. **Freeze:** list the release's migrations (`python manage.py showmigrations --plan` against
   a copy) and read each one; note which are data migrations and their reverse.
2. **Back up:** create a Neon branch (point-in-time copy) of the production database *and* take
   a `pg_dump -Fc` kept off the host. Record its SHA-256.
3. **Rehearse on the Neon branch, never on production:** point a local checkout at the branch
   with `DATABASE_URL` + `EXPECTED_DATABASE_NAME`, print the target, then `migrate --plan`,
   `migrate`, the release's verification commands (for P1: `verify_branch_access`,
   `branch_backfill_report`, `relocate_media` dry run), `makemigrations --check`, `check`, and
   a second `migrate` (must say "No migrations to apply"). Rehearse the reverse too.
4. **Approve:** the owner signs off the rehearsal results.
5. **Apply:** set `RUN_MIGRATIONS=True` on the service and deploy (build.sh migrates, then the new
   code starts) — or run `python manage.py migrate` from the approved checkout against
   production, then deploy. Never deploy code that needs the schema first.
6. **Reset:** set `RUN_MIGRATIONS=False` again immediately after.
7. **Verify:** `/api/health/` → `"migrations": "up_to_date"`, correct `db_target`, `"debug": false`.
8. **Roll back** (if needed): the per-migration reverse commands in the release's migration
   report, or restore the Neon branch / dump from step 2 (loses writes made since).

Local development: set `AUTO_MIGRATE=False` in the shell before `runserver` if migrations must
be reviewed before they touch the local database (the boot hook otherwise applies new
migration files as soon as the auto-reloader picks them up).

## Known limitations

- **Never move the database back onto Render's free tier.** It is deleted 30 days after
  creation and takes the data with it. `render.yaml` deliberately declares no `databases:`
  block so that timer cannot be restarted by accident; `DATABASE_URL` points at Neon.
- **Neon suspends an idle free database**, so the first query after a quiet spell costs a
  second or two. That is latency, not data loss.
- **The backend URL is baked into the frontend bundle at build time.** Changing it means a
  rebuild *and* a successful deploy; the `api_base_url` localStorage override is the
  stopgap when that is not possible.
- **Uploaded files are ephemeral.** `MEDIA_ROOT` is on the container filesystem, so product
  images and the company logo used on printed bills survive only until the next deploy or
  restart. Object storage (S3/Cloudinary) is the durable fix.
- **Migrations are never automatic in production (P1 decision 5, 2026-11-11).**
  `AUTO_MIGRATE=False` and `RUN_MIGRATIONS=False` on the service; the boot hook in
  `apps/common/startup.py` is also off by default on Render/Vercel when the variable is
  missing. The trade-off: a release whose code needs a new schema must not go live before an
  administrator applies its migrations (procedure below). `/api/health/` reports
  `"migrations": "pending"` and the red banner names them until that is done.
- **One migration is unsafe to replay on a populated database.**
  `financial/0003_alter_journalentry_reference_id` drops `journalentry.reference_id` and
  re-adds it, because Postgres cannot cast integer to uuid in place. It was written against
  an empty table and is already applied everywhere it matters, so it is harmless on any
  database that has run it. But a database still sitting at `financial/0002` **with journal
  entries in it** would lose the invoice/payment back-references when it catches up. Check
  with `python manage.py db_status` before migrating such a database, and back it up first.

## Vercel Root Directory: both layouts are supported

There are two Vercel configs and they must stay identical apart from paths:

- `vercel.json` (repo root): used when the project's Root Directory is empty (the repo root).
  It runs `cd frontend && npm install && npm run build` and serves `frontend/dist`.
- `frontend/vercel.json`: used when the Root Directory is `frontend`. It runs
  `npm install && npm run build` and serves `dist`.

Without the second file, a project imported with Root Directory = `frontend` fails with
`sh: cd: frontend: No such file or directory`. If you change a rewrite or header, change it in
both files. The `/api/*` destination must also match `DEFAULT_DEPLOYED_API_URL` in
`frontend/src/utils/backendStatus.js`.
