#!/usr/bin/env node
// Print regression: renders every bill template × scenario with the real engine in headless
// Chrome / Edge, checks layout parity in a clean print-window document, prints every document to
// PDF with Chromium's print engine and compares page counts / page sizes against baseline.json.
//
//   node scripts/print-regression/run.mjs            compare with baseline.json (exit 1 on regressions)
//   node scripts/print-regression/run.mjs --update   write a new baseline.json
//   CHROME_PATH=...  to choose the browser; PRINT_REGRESSION_OUT=dir to keep the PDFs
//
// Hard invariants (fail even with --update): the document becomes ready, rows measured for
// pagination match the printed rows within 0.5 mm, no items table overruns its page, a visual
// bill prints exactly the pages it planned, and a roll receipt prints as ONE page of its width.
// fixtures/visual-presets.json = backend presets (refresh: backend/venv python export_presets.py <file>).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND = path.resolve(HERE, '..', '..');
const UPDATE = process.argv.includes('--update');
const OUT = process.env.PRINT_REGRESSION_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'gtrade-print-regression-'));
const CHROME = process.env.CHROME_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((p) => fs.existsSync(p));
if (!CHROME) { console.error('No Chrome / Edge found: set CHROME_PATH.'); process.exit(2); }

const esbuild = [path.join(FRONTEND, 'node_modules/@esbuild/win32-x64/esbuild.exe'), path.join(FRONTEND, 'node_modules/.bin/esbuild')].find((p) => fs.existsSync(p));
const profile = path.join(OUT, 'chrome-profile');
const chrome = (args) => spawnSync(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${profile}`, ...args],
  { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout: 240000 });

// 1. bundle the harness and load it in a page that carries the app's global CSS + MUI baseline.
execFileSync(esbuild, [path.join(HERE, 'harness.js'), '--bundle', '--format=iife', `--outfile=${path.join(OUT, 'bundle.js')}`, '--loader:.json=json', '--log-level=error']);
fs.copyFileSync(path.join(FRONTEND, 'src/index.css'), path.join(OUT, 'index.css'));
fs.writeFileSync(path.join(OUT, 'app.html'), `<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="stylesheet" href="index.css">
<style>html{-webkit-font-smoothing:antialiased;box-sizing:border-box}*,*::before,*::after{box-sizing:inherit}
body{margin:0;font-family:'Plus Jakarta Sans',system-ui,sans-serif;font-size:1rem;line-height:1.5;letter-spacing:0.00938em}</style>
</head><body><script src="bundle.js"></script></body></html>`);
const dom = chrome(['--allow-file-access-from-files', '--virtual-time-budget=120000', '--dump-dom', `file:///${path.join(OUT, 'app.html').replace(/\\/g, '/')}`]).stdout || '';
const m = /RESULT([\s\S]*)END/.exec(dom);
if (!m) { console.error('The harness produced no result.', dom.slice(0, 500)); process.exit(2); }
const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const cases = JSON.parse(unescape(m[1]));

// 2. print every document to PDF and read its pages back.
const pdfPages = (file) => {
  const b = fs.readFileSync(file).toString('latin1');
  return [...b.matchAll(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/g)].map((x) => [Math.round(+x[1] / 72 * 25.4), Math.round(+x[2] / 72 * 25.4)]);
};
const results = {};
const failures = [];
for (const c of cases) {
  const base = c.id.replace(/[^\w.-]+/g, '_');
  const html = path.join(OUT, `${base}.html`);
  const pdf = path.join(OUT, `${base}.pdf`);
  fs.writeFileSync(html, c.html);
  chrome(['--no-pdf-header-footer', '--virtual-time-budget=8000', `--print-to-pdf=${pdf}`, `file:///${html.replace(/\\/g, '/')}`]);
  const pages = fs.existsSync(pdf) ? pdfPages(pdf) : [];
  const sizes = [...new Set(pages.map((p) => p.join('x')))];
  const r = { pdfPages: pages.length, sizes, planned: c.pages, ...c.check };
  results[c.id] = r;
  const bad = (msg) => failures.push(`${c.id}: ${msg}`);
  if (!r.ready) bad('document never became ready to print');
  if (r.rowDeltaMaxMm > 0.5) bad(`row heights differ from the planned layout by ${r.rowDeltaMaxMm} mm`);
  if (r.overflowPages) bad(`${r.overflowPages} page(s) where the items run into the next section`);
  if (c.engine === 'visual' && c.pages !== pages.length) bad(`planned ${c.pages} page(s), printed ${pages.length}`);
  if (/thermal|THERMAL/.test(c.id) && (pages.length !== 1)) bad(`roll receipt printed on ${pages.length} pages`);
  if (!pages.length) bad('no PDF produced');
}

// 3. compare with the baseline.
const baseFile = path.join(HERE, 'baseline.json');
const baseline = fs.existsSync(baseFile) ? JSON.parse(fs.readFileSync(baseFile, 'utf8')) : null;
const diffs = [];
if (baseline && !UPDATE) {
  for (const [id, r] of Object.entries(results)) {
    const b = baseline[id];
    if (!b) { diffs.push(`${id}: new case (not in baseline)`); continue; }
    if (b.pdfPages !== r.pdfPages) diffs.push(`${id}: pages ${b.pdfPages} -> ${r.pdfPages}`);
    if (b.sizes.join() !== r.sizes.join()) diffs.push(`${id}: page size ${b.sizes} -> ${r.sizes}`);
    if (r.overflowLeft > b.overflowLeft) diffs.push(`${id}: boxes still clipped ${b.overflowLeft} -> ${r.overflowLeft}`);
  }
  for (const id of Object.keys(baseline)) if (!results[id]) diffs.push(`${id}: case disappeared`);
}
if (UPDATE) {
  const slim = Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { pdfPages: v.pdfPages, sizes: v.sizes, overflowLeft: v.overflowLeft }]));
  fs.writeFileSync(baseFile, `${JSON.stringify(slim, null, 1)}\n`);
}
console.log(`print regression: ${cases.length} documents, browser ${path.basename(CHROME)}, output ${OUT}`);
for (const f of failures) console.log(`FAIL ${f}`);
for (const d of diffs) console.log(`DIFF ${d}`);
console.log(failures.length || diffs.length ? `${failures.length} invariant failure(s), ${diffs.length} baseline difference(s)` : 'all documents match');
process.exit(failures.length || diffs.length ? 1 : 0);
