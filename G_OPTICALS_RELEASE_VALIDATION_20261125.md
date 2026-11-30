# G-OPTICALS release validation — 2026-11-25 (RC B2EC15DA)

Statuses: PASS / FAIL / BLOCKED / NOT RUN. Nothing was committed, pushed or deployed. The live database was only read via its backups.

## Installer

| | |
|---|---|
| Path | `D:\G OPTICALS\windows\out\installer\G-OPTICALS-Setup-1.0.0.exe` |
| Build ID | `1.0.0-20261125T144145Z-1aa1c2d5` |
| Size | 206,752,858 bytes |
| SHA-256 | `B2EC15DA7074E8324996BEB53A47FA0021082A32DD31486458740B0DECBA2B69` (re-hashed 23:20) |
| Authenticode | **NotSigned** |
| Rebuilt? | No. The packaged backend/engine is byte-identical to the working tree (diff of backend, gtrade_ctl and gtrade_server) and no product defect was found, so a rebuild would only create an untested artifact. |

## Issues and root causes

| # | Issue | Root cause | Action | Status |
|---|---|---|---|---|
| 1 | Elevated Test 2 stopped at 22:05 after "payload is the release candidate" | The process tree was killed externally 1.4 s into the payload copy (707/10,766 files, all byte-identical). There was no traceback, no wrapper exit line and no done.txt, so even PowerShell's `finally` did not run. No WER or Defender event. Most likely the elevated console was closed while it showed no output. | Harness v2: hidden wrapper + status file, 45-min watchdog per test, progress log fsynced per line, the copy names the exact failing file and OS error, CTRL_CLOSE/logoff writes an INTERRUPTED marker, exit codes 0/1/2/3 | PASS (fixed and re-run) |
| 2 | Stray `C:\ProgramData\GTradeSelfTest-97b613` | Left behind by #1 (707 RC files only, no DB, no services) | Removed by Test 1 `--remove-stale` after its no-test-services precondition held | PASS |
| 3 | 25 errors in local-settings backend runs | All caused by the 1-client evaluation licence refusing a second test tenant (checked per traceback) | None: designed behaviour. The same tests pass under cloud settings. | PASS (expected) |
| 4 | Cloud `SaleSaveTests.test_query_count_does_not_grow_with_lines` 110≠111 | Flaky. The time-based cache is off in tests; root cause not identified. | Re-ran: 3/3 isolated + 530/530 combined | Open (flaky) |
| 5 | Cloud runs without the purchase-edit and supplier-outstanding fixes | Production is at commit `c517e95` (= HEAD). The fixes are uncommitted. | Needs approval to commit, push and deploy | BLOCKED (approval) |
| 6 | Cloud CORS is `allow-all` | `FRONTEND_ORIGINS` is not set on Render (health reports `cors: allow-all`, no origins) | Set `FRONTEND_ORIGINS=https://g-trade-pi.vercel.app` in the Render dashboard | BLOCKED (dashboard) |
| 7 | Cloud `SECRET_KEY` falls back to a public dev key if unset; it is also the JWT signing key | `config/settings.py:17`. The Windows edition refuses a weak or missing key (`settings_local.py:59-61`). | Owner: confirm `SECRET_KEY` is set in Render. Then a fail-closed guard can be added safely. | BLOCKED (dashboard check) |

Files changed: none in the product. The test harness lives only in the session scratchpad (`svctest2\rc_service_test.py`, `run_elevated.ps1`).

## Tests

| Area | Result |
|---|---|
| Elevated Test 1 (disposable services, ACLs, virtual accounts, crash recovery, real nginx) | **PASS** 76/76, cleaned up (23:12) |
| Elevated Test 2 (RC payload as 3 real services: provision, start, HTTPS health, login, DB write/read, clean stop, restart, cleanup, live services unchanged) | **PASS** 33/33 (23:17) |
| Cloud purchasing+inventory+financial+sales | **PASS** 530/530 |
| Cloud save-perf ×3 | **PASS** |
| Supplier outstanding | **PASS** 16/16 |
| Local purchasing/inventory/financial; local sales | 349/370; 159/160 — every error is licence-limit (expected) |
| Frontend unit + production build (final frontend source) | **PASS** |
| Windows unit suite | **PASS** 289 (45 skipped) |
| Package verification (incl. production licence public key embedded, no dev key, no private keys, no secret files) | **PASS** 44/44 |
| Independent payload scan for private keys / .env / .pfx | **PASS** (none) |
| Full cloud backend suite | **RUNNING** since 23:18 → `windows/out/final_tests_v8/14_cloud_full_suite.log` (NOT RUN until it finishes) |
| Fresh install via NSIS on a clean Windows PC/VM | **BLOCKED** — none available (Win11 Home, no Hyper-V/Sandbox, low RAM) |
| Browser E2E | Earlier runs only. **NOT RUN** this session. |

## Database, backup, migrations

- Live DB: service **GTrade-DB**, embedded PG17, data `C:\ProgramData\G-TRADE\pgsql\data`, `127.0.0.1/::1:5544`, database `gtrade`. System `postgresql-x64-17` (:5432) and `postgresql-x64-18` (:9961) are unrelated. There is no PG16.
- Backup `C:\ProgramData\G-TRADE\backups\db\gtrade-scheduled-20261125-213952`, made by the app's scheduler: db.dump 860,153 B, SHA-256 `db6cb21a709608b93f4d956a72bc3c68e0ebc8af2324f21f5833ffb05a1c72d7`, matches the manifest. **PASS.**
- Restored into an isolated cluster and migrated by the RC: 16 products / stock 41, 3 purchases (1,500.00), debit = credit 8,400.00. Supplier-balances dry run: **0 differences**, no `--commit` needed. **PASS.** The owner confirmed these counts are correct.
- Exactly 6 migrations are pending (authentication 0005, common 0013/0014, financial 0013/0014, sales 0040), all additive. Upgrade rehearsal from the previous build: 6 applied in 59 s. Rollback was proven for a failed migration and for an unhealthy release (isolated, `windows/out/rehearsal_20261125_rc2/`). **PASS.**

## Installation on the client PC — DONE 2026-11-25 23:27–23:35 (owner authorized)

| Check | Result |
|---|---|
| Installer SHA-256 before running | **PASS** `B2EC15DA…2B69` |
| Existing backup (21:39) | **PASS** (hash = manifest; isolated restore + migrate) |
| Installer (`/S`, elevated) | **PASS** exit 0 |
| Update log `logs\update\update-20261125-233222.jsonl` | **PASS**: database, compatibility, prechecks, stop, pre-update-backup, migrate (count **6**), collectstatic, switch, health, finalize-accounts all `ok` → `complete` |
| Pre-update backup `gtrade-pre-update-20261125-233359` | **PASS**: verified, sha `10209bed…62e6` = manifest, taken at the old migration state |
| Active build | **PASS** `1.0.0-20261125T144145Z-1aa1c2d5` |
| Windows services | **PASS** GTrade-DB/App/Web Running, Automatic, NT SERVICE accounts. No new PostgreSQL service. DB on loopback 5544 only. |
| HTTPS (port **8443**, TLS verified against the installation CA) | **PASS** health `ok`, database `connected`, migrations `up_to_date`, debug false. SPA 200. |
| Licence | **PASS** VALID, WINDOWS_LOCAL, not read-only. Installation ID `1c44bb77…` unchanged. |
| Login | Endpoint **PASS** (wrong password → 401). Real sign-in **NOT RUN** (no credentials used). |
| Products 16 / purchases 3 / customers 0 | **BLOCKED**: the elevated SELECT-only post-check's UAC prompt was cancelled twice |
| Full cloud suite | **NOT RUN** (stopped to free memory for the install) |

Remaining owner action: sign in to G OPTICALS and confirm Products = 16, Purchases = 3, Customers = 0. Or approve one UAC prompt for `scratchpad\postcheck\postcheck.ps1`.

Original procedure (elevated, at the PC):

1. Verify the hash: `Get-FileHash "D:\G OPTICALS\windows\out\installer\G-OPTICALS-Setup-1.0.0.exe"` → `B2EC15DA…2B69`.
2. Close the G OPTICALS desktop app. Leave the GTrade-* services alone (the installer stops them through SCM).
3. Run the installer as administrator (wizard, or silent `Start-Process "<path>" -ArgumentList '/S' -Verb RunAs -Wait`). The update step takes a pre-update backup, applies the 6 migrations, runs health checks, and rolls back automatically on failure (exit 70/71).
4. Verify:
   - `sc query GTrade-DB|GTrade-App|GTrade-Web` all RUNNING.
   - `https://localhost/api/health/` shows `status ok`, `database connected`, `migrations up_to_date`.
   - Sign in. Open Products (16), Purchases (3) and Licence (unchanged).
   - Only the 3 GTrade-* services exist and the DB is still on 5544.
5. If anything fails, the update log is under `C:\ProgramData\G-TRADE\logs\` and the pre-update backup is in `backups\db\gtrade-pre-update-*`.

## Verdict

**Is this installer fully validated and safe to install on the existing client PC? NO** — not *fully* validated. Two items remain open: the fresh-install test on a clean PC is impossible here, and the full cloud suite is still running. The installer is also unsigned.

The **upgrade path for this specific PC** is covered by: real services passing both elevated tests, upgrade and rollback rehearsed on a copy of this PC's data, a verified backup, and the installer's automatic pre-update backup and rollback. The remaining risk is low for an upgrade on this PC with your authorization.
