# G OPTICALS — Print Engine Fix & Unified Update System

Date: 2026-12-11 · Branch: `main` (uncommitted working tree) · Status: **implemented and tested; not built into an installer, not deployed, not committed**

---

## 1. Root cause of the printing problem

Preview and print already used one HTML producer (`billing/printBill.js` → `renderBillLayout.js` / `renderBillHtml.js`), so the differences were not "two templates". Four concrete causes were found. Each was reproduced in headless Chrome before it was fixed.

| # | Cause | Layer | Evidence | Affected |
|---|---|---|---|---|
| 1 | **Measurement leak.** The visual engine measured row heights and box fit inside the *app page*. That page carries MUI's body `letter-spacing: 0.00938em`, `text-rendering: optimizeLegibility` and `font-synthesis: none`, and these were inherited by the measured text. The print window and preview have none of them. So the page breaks and box sizes were planned for text that was wider, or kerned differently, from the text that was printed. | Application (CSS) | Rows were mis-measured by up to **3.89 mm each**. Wholesale A4 with 40 items planned **6 pages but needed 5**. Purchase A4 / thermal-58 / wholesale had a 2.7–3.9 mm drift per row. After the fix the drift is **0.00 mm on 24/24 cases**. | Visual templates (Cloud and Local) |
| 2 | **Silent clipping.** Each element box has `overflow:hidden`. When real data (a long address, many totals rows) was taller than the box, printing cut it off. Shrink-to-fit only applied to non-English bills. The designer warned about this, but nobody sees that warning at print time. | Application (template engine) | With sample data, 17 preset/scenario cases clipped text. Examples: the **thermal totals box lost its bottom rows** (30.7 mm of content in a 25.9 mm box), and A4 "Bill To" boxes lost their last address line. After the fix: **0 clipped** in the 103-document regression. | Visual templates |
| 3 | **Invalid receipt page size.** Legacy thermal templates and the eye-test receipt used `@page { size: 80mm auto }`. That is invalid CSS, and Chromium drops it. | Application (print CSS) | A legacy 80 mm receipt printed from a browser came out as **5 pages of US Letter (216×279 mm)**. After the fix: **1 page of 80×1101 mm**. The desktop app had already hidden this by measuring the roll itself, which is why it looked like a Cloud-only problem. | Legacy thermal bills, eye-test receipt (mainly Cloud/browser) |
| 4 | **Save PDF ignored the previewed paper.** In the print modal, if you chose A4/A5/Thermal in the preview, **Save PDF** still used the assigned template. | Application | Code path: `downloadPdfInvoice(invoice, documentType)` received no paper size. | Sales print modal |

Contributing factors (now handled):
- **Fixed 250 ms timer.** Every print window called `window.print()` 250 ms after `load`, without waiting for fonts or for images to decode.
- **No final check.** Nothing verified the layout in the real print document.

**Printer / hardware causes, separated from the software ones.** These can still make paper differ from the preview, and the code cannot fix them:
- **Hardware unprintable margin.** Office printers cannot print the outer ~3–6 mm. Visual templates use `@page margin:0` with internal margins, so a template margin below ~5 mm gets cut on paper even though the PDF is complete.
- **Print-dialog settings:** Scale / Fit to page, Background graphics, Headers & footers, and the chosen paper.
- Missing fonts on another PC.
- Toner, ribbon or print-head faults.

The new **Print Diagnostics** module identifies each of these (see §7).

## 2. Files and components modified

**Print engine (frontend)**
- `frontend/src/billing/renderBillLayout.js`: isolated measuring document (same-origin hidden iframe with only the bill CSS; fallback is `all:initial`); real prints always shrink-to-fit instead of clipping; shared ready script.
- `frontend/src/billing/renderBillHtml.js`: roll-receipt meta (`gtrade-roll-width`, `gtrade-print-kind`) and the shared ready script.
- `frontend/src/utils/printReady.js` **(new)**: the single "ready, then print" routine.
- `frontend/src/utils/printInvoice.js`, `components/sales/PrintInvoiceModal.jsx`: Save PDF now uses the previewed paper.
- Pop-up printers moved to the shared routine:
  - `components/accounts/reportKit.jsx`, `VoucherReport.jsx`
  - `components/financial/Cashbook.jsx`, `DayBook.jsx`, `BankBook.jsx`, `ChequeRegister.jsx`
  - `pages/BranchTransfers.jsx`
  - `utils/printEyeTestBill.js`, `utils/printLensPO.js`
  - `utils/eyeTestBill.js` (roll meta)

**Print diagnostics**
- `frontend/src/utils/printDiagnostics.js` **(new)**
- `components/settings/billing/PrintDiagnosticsDialog.jsx` **(new)**
- `BillDesignerDashboard.jsx` (adds the "Print diagnostics" button)

**Update system**
- Backend:
  - `backend/apps/releases/` **(new app)**: `manifest.py`, `models.py`, `service.py`, `views.py`, `urls.py`, `public_urls.py`, `migrations/0001_initial.py`, `release_public_keys.json`, `tests.py`
  - `backend/config/settings.py`: app, `GTRADE_VERSION`, throttle
  - `settings_local.py`: excludes the app
  - `urls.py`: cloud-only routes
  - `backend/apps/security/views.py` + `urls.py`: `GET /api/security/update-readiness/`, plus test `tests/test_update_readiness.py`
- Desktop:
  - `windows/desktop/lib/updater.js` **(new)**, `lib/release-keys.json` **(new)**, `lib/update-config.json` **(new)**
  - `main.js` (IPC + periodic check + post-restart outcome), `preload.js` (`gtradeDesktop.updates`)
  - `test/updater.test.js` **(new)**
- Tooling: `windows/tooling/sign_release.py` **(new)**: generate-key / sign / verify.
- UI: `frontend/src/pages/SoftwareUpdates.jsx` **(new)**; `App.jsx` (route `/software-updates`); `components/Sidebar.jsx` (menu entry).

**Tests and tools**
- `frontend/src/utils/__tests__/printEngine.test.js` **(new)**
- `frontend/scripts/print-regression/` **(new)**: `run.mjs`, `harness.js`, `scenarios.js`, `fixtures/visual-presets.json`, `baseline.json`, `export_presets.py`
- `frontend/package.json`: adds `test:print-engine` and `test:print-regression`

No financial calculation, API contract, permission, existing migration or stored document was changed. The only new migration is `releases 0001` (three new tables, cloud only).

## 3. Print rendering architecture

```
ERP document ──► documentAdapters.toBillModel (amounts as stored; null = "—")
                     │
          resolveTemplate / applyPaperOverride (Bill & Invoice Designer assignment)
                     │
     ┌───────────────┴────────────────┐
 visual (schema 2)                legacy (sections)
 layoutBill: measures in an       renderBillHtml
 ISOLATED document = print env    (roll receipts get gtrade-roll-width)
 renderVisualBillHtml
     └───────────────┬────────────────┘
         ONE self-contained HTML document + printReadyScript
                     │
   ┌─────────────────┼─────────────────────────┐
 BillPreview iframe   printBill pop-up            Print Diagnostics hidden frame
 (autoPrint off)      (autoPrint on)              (autoPrint off, reads report)
                     │
   browser print dialog (Cloud)  |  desktop app preview → printToPDF → webContents.print (Local)
```

`printReadyScript` runs inside the document itself, in this order:
1. Waits for `load`, `document.fonts.ready` and the decoding of every `<img>` (capped at 4 s).
2. Gives roll receipts an exact `@page { size: W mm × measured mm }`.
3. Runs a last-resort fit guard in the real print document. Any box that still overflows is shrunk; it is never cut.
4. Records `window.__gtradePrintReport` (paper, pages, fonts, images, fixes). This report stays on the computer.
5. Calls `window.print()`. In the desktop app this opens the app's own preview.

Preview and print use the same document and differ only in that one `print()` call. A unit test asserts that the two HTML strings are identical apart from the script.

## 4. Local and Cloud compatibility results

| Check | Cloud (browser) | Local (desktop) |
|---|---|---|
| Same template code | Yes: the same SPA build (`vite build` OK; the local build uses the same sources) | Same |
| Row measurement = print | 0.00 mm drift (Chrome 24/24, regression 103/103) | Same engine; Electron 44 = Chromium |
| Roll receipts | Now exact (1 page) | Already exact via the preview; now also requested by the document |
| Backend tests (cloud settings) | `apps.billing apps.security apps.releases apps.common.tests_production_reliability`: **123 OK** | `run_local_django_tests.py apps.security.tests.test_update_readiness apps.billing`: **23 OK** (releases app correctly absent) |
| Desktop shell tests | n/a | `npm test` in `windows/desktop`: **54/54** (14 new updater tests) |

**Not verified:**
- Physical paper output on a real laser, inkjet, thermal or label printer. This dev PC has no physical printer, as recorded before.
- The installer was not rebuilt, so the desktop changes have not run in a packaged app.

## 5. Fixed / validated document templates

**Automated (sample data), all 12 visual presets:**
- Classic A4 tax invoice
- Modern A4
- Compact A5
- Thermal 80 mm
- Thermal 58 mm
- Wholesale A4
- Order / Job Slip A5
- Quotation / Estimate A4
- Purchase bill A4
- Payment receipt A5
- Sales return / Credit note A4
- Purchase return / Debit note A4

**Automated, all 5 legacy layouts:** Standard, Compact, Thermal 80, Thermal 58, Wholesale/Jewellery.

These cover the Tax / Sales Invoice, Order / Job Slip, Quotation / Estimate, Purchase Invoice, Payment Receipt, Credit Note and Debit Note.

**Moved to the shared ready routine (no layout change):**
- Day Book, Cash Book, Bank Book, Cheque Register
- Voucher report and every `reportKit` accounts report (P&L, Ledger, Outstanding, Expense, Activity, Statements)
- Stock Transfer note
- Eye-test clinical record (A4/A5) and eye-test receipt (now with exact roll size)
- Lens Purchase Order

**Not covered:**
- On-page `window.print()` reports (Reports, P&L screen print, Prescription card) still print the app page through `index.css @media print`; their behaviour is unchanged.
- **Customer / Supplier statement:** I found no dedicated printable statement template. Statements print through the accounts `reportKit`, which is included above.
- Barcode / label printing has its own engine. It was not changed.

## 6. Automated test results

| Suite | Result |
|---|---|
| Frontend unit tests: all 36 `npm run test:*` scripts | **285 pass, 0 fail** (new `test:print-engine` 9/9; `test:billing` 23/23) |
| Print regression (`npm run test:print-regression`, headless Chrome → PDF) | **103 documents, all invariants pass; a second run matches the baseline exactly** |
| Desktop shell (`windows/desktop`, `npm test`) | **54/54** |
| Backend (cloud settings) | **123 OK** |
| Backend (Windows settings, disposable PG17) | **23 OK** |
| Production SPA build (`vite build`, to a scratch folder) | **Built in 40 s** |

**Print regression scenarios:**
- One item; multiple items
- Long customer name and address
- Long product descriptions
- Multiple discounts
- Partially paid; fully paid
- 80-item multi-page invoice
- Job slip with prescription
- Payment receipt

**Print regression invariants (each must hold for every document):**
- The document becomes ready.
- Measured rows are within 0.5 mm of the printed rows.
- No items table overruns its page.
- The pages planned equal the PDF pages.
- A roll receipt prints as one page.

**Update tests (desktop):**
- Valid / forged / wrong-key / unknown-key / licence-key-as-release manifests
- Version compatibility, including "too old: install the intermediate release" and beta vs stable
- Download verified by SHA-256; tampered package deleted
- Installer altered after verification is refused
- **Interrupted download resumes with HTTP Range**; a server that ignores Range restarts cleanly
- **Insufficient disk space** is refused before any bytes are downloaded
- Busy installation needs confirmation; **cancelled UAC** leaves nothing pending
- Post-restart **SUCCEEDED / ROLLED_BACK** detection and reporting
- Desktop and server trust the same keys

**Update tests (backend):** publish verifies the signature; duplicates are refused; pause / resume / withdraw; latest-release selection per channel; reports and dashboard counts; tokens are stored hashed; the console is platform-owner only.

**Cross-language check:** a manifest signed by `sign_release.py` (Python) verifies in `updater.js` (Node).

**Not automated in this pass:**
- Database-migration failure and rollback. These are existing `gtrade-ctl update` behaviours, proven in the 2026-11-25 rehearsals (failed migration → restore; unhealthy release → rollback).
- A real elevated install on a second Windows PC.

## 7. Update management architecture

```
Developer → tests → build_runtime + electron-builder → G-OPTICALS-Setup-X.Y.Z.exe
   → upload the installer to an HTTPS download location
   → sign_release.py sign (offline, private key)  ──►  GTR1.<payload>.<Ed25519 sig>
   → Super Admin › Software Updates › Publish (server VERIFIES; never signs)  [beta first]
Cloud: deployed by its own pipeline (push → Render/Vercel); shows its version beside the releases.
Windows PC (desktop app, every 12 h + "Check for updates"):
   GET /api/updates/v1/latest → verify signature with embedded public keys → compatibility
   → Download (https, resumable, disk-space check, SHA-256 must match the signed manifest)
   → admin presses Install → readiness (other active users, last backup) → SHA-256 re-check
   → Setup.exe /S --force-run with UAC (Windows administrator approval)
   → existing gtrade-ctl update engine: verified pre-update backup → migrate → health gate
     → on failure: restore backup + previous app version automatically
   → app restarts → SUCCEEDED / ROLLED_BACK reported (versions + status text only)
```

**Release manifest fields:**
- product / edition, channel (stable / beta), version, build_id, release_id, released_at
- title / notes, min_supported_version
- db: migration count + hash, requires_migrations, irreversible list
- package: https url, sha256, size
- rollback policy, key_id

**Central dashboard** (cloud, platform owner) shows:
- latest stable version, cloud version + commit
- active installations (30 days), installations needing an update
- update success and failure counts, last update time, versions in use
- release history with Pause / Resume / Withdraw (reason required)
- per-installation update log

**Security:**
- The private key exists only on the release PC.
- The server stores manifests that verify against the trusted public keys; the server cannot forge one.
- Installations identify themselves only by a random token, stored hashed.
- No customer data or diagnostics are sent.
- The installer is never launched without both a signature check and a hash check.

**Not built (by design or still pending):**
- No delta or partial patching. An "update without reinstalling" is the silent in-place upgrade by the existing installer: it keeps all data, configuration, services and licence, and touches no uninstall entry. The download is the full installer (~206 MB).
- No forced or automatic installs. An administrator always approves the install, as required.

## 8. Local update installation procedure

1. Sign in to the **desktop app on the server PC** as Super Admin or Administrator, then open **Software Updates**.
2. Press **Check for updates**. Review the version, notes, migrations note and size.
3. Press **Download update**. Progress is shown. An interrupted download resumes when you press Download again.
4. At a quiet time, press **Install update & restart**. The dialog shows other active users and the last backup.
5. Approve the Windows UAC prompt. The app closes. The installer:
   - takes and verifies a backup,
   - updates the app and the database,
   - health-checks the result,
   - restarts the app.
6. When the app reopens, a green "Updated from … to …" banner confirms success. A red banner means the previous version was restored automatically.

**LAN workstations:** run the same steps in each workstation's desktop app after the server PC has been updated. The browser shows an explanation instead of the install buttons.

**Manual fallback, unchanged:** run the new `G-OPTICALS-Setup-X.Y.Z.exe` as administrator.

## 9. Cloud deployment procedure

1. Run the full test set: `npm run test:*`, `npm run test:print-regression`, the backend suites, and `windows/desktop npm test`.
2. Commit and push to `main`. Render runs `migrate` (new `releases 0001`, additive) and Vercel rebuilds the SPA.
3. Check `GET /api/health/` (`commit` = the new head) and `GET /api/updates/v1/health` (`trusted_keys` ≥ 1 after the key ceremony).
4. Optionally set the `GTRADE_VERSION` env variable on Render, so the dashboard shows the cloud version next to the Windows releases.

## 10. Backup and rollback procedure

- **Automatic:** the installer's `gtrade-ctl update` takes a **verified pre-update backup** before anything changes.
  - Any failure after that point restores the backup into a new database, swaps it in and switches the services back to the previous code. The failed database is kept for investigation.
  - Migrations are **never reversed** (no downgrade migrations). The verified backup is the only way back for the database.
- **Manual recovery:**
  - Run `gtrade-ctl update status` and read `logs\update\update-*.jsonl` on the server PC.
  - `C:\ProgramData\G-TRADE\backups\gtrade-pre-update-*` holds the backup.
  - To return to the previous release, an elevated `gtrade-ctl update rollback` switches back to the kept rollback snapshot (`app\rollback\`). Reinstalling the previous `Setup.exe` also works.
- **Release-level:** pause or withdraw a bad release in Software Updates. Installations stop being offered it at once.
- **Pilot first:** publish to **beta**, install on one PC, confirm printing and backups, then publish to **stable**.
- **Keep the previous release:** keep the previous working installer and manifest; withdrawing a release never deletes it.

## 11. Known limitations

1. **Physical printers not tested.** The dev PC has no physical printer: printing was validated as PDF through Chromium's print engine, not on real paper. Hardware margins and driver scaling can only be confirmed on site. Use Print Diagnostics → **Print test page** on each customer printer.
2. **No release-signing key exists yet.** `release_public_keys.json` and `release-keys.json` are empty by design: the owner must run `sign_release.py generate-key` and keep the private key offline. Until a build carries the public key, the desktop app refuses online updates and says so.
3. **Bootstrap.** Installations running a build from **before** this change have no updater. They need **one** manual install of a build that includes it; every update after that can be online.
4. **No code-signing certificate.** The installer is still unsigned (commercial gate noted earlier). Integrity comes from the Ed25519 manifest + SHA-256. A code-signing certificate would also remove the SmartScreen warning.
5. **Update service URL.** The default is `https://g-trade-backend.onrender.com/api/updates` (`lib/update-config.json`); it can be overridden with `GTRADE_UPDATE_SERVICE_URL`. Hosting the ~206 MB installer is outside the app: use any HTTPS location (for example GitHub Releases or object storage) and put its URL in the manifest.
6. **Readiness warning is advisory.** It counts recent sign-ins; it cannot see a half-typed bill in another browser. Staff should be warned before installing.
7. **Text may print smaller.** When real data is far larger than a box, the text now shrinks (down to ~50–55 %) instead of being cut off. Enlarging the box in the designer gives full-size text.
8. **Unchanged print paths.** On-page report prints and barcode labels were not changed.

## 12. Release version and build information

- **Code version:** 1.0.0 (unchanged). **No installer was built and nothing was deployed or committed in this pass.** RC B2EC15DA (installed 2026-11-25) remains the live Windows build.
- **Suggested next release:** **1.0.1**, "Print engine improvements + signed online updates":
  1. Bump `windows/desktop/package.json` and the build-runtime version.
  2. Run the key ceremony and embed the public key.
  3. Rebuild with `build_frontend.py`, `build_runtime.py --version 1.0.1` and `electron-builder`.
  4. Run `verify_package.py`.
  5. Sign, publish to **beta**, and pilot on a separate Windows PC (install, print test page, verify a backup restore).
  6. Publish to **stable**.
