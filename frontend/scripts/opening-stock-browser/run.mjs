// Inventory -> Opening Stock in headless Chrome, against the built app and a real backend.
// Started by deploy/ci/opening_stock_browser.sh, which prepares the entries: see opening_stock_data.py.
//   node run.mjs <opening.json>    CHROME_PATH, API_URL and SHOTS_DIR are optional
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist');
const { entries, user, barcode } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const [GOOD, NOT_REBUILT, CORRECTED, FLAGGED, OTHER_CLIENT] = [1, 2, 3, 4, 5].map((n) => `OS-00090${n}`);
const API = new URL(process.env.API_URL || 'http://127.0.0.1:8000');
const SHOTS = process.env.SHOTS_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'opening-stock-shots-'));
const CHROME = process.env.CHROME_PATH || ['/usr/bin/google-chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(SHOTS, { recursive: true });

// ---- the app as nginx serves it: files from dist, /api/ passed to the backend
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
const web = http.createServer((req, res) => {
  if (/^\/(api|media)\//.test(req.url)) {
    const up = http.request({ host: API.hostname, port: API.port, path: req.url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers); r.pipe(res);
    });
    up.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(up);
    return;
  }
  const wanted = path.join(DIST, decodeURIComponent(req.url.split('?')[0]));
  const file = wanted.startsWith(DIST) && fs.existsSync(wanted) && fs.statSync(wanted).isFile() ? wanted : path.join(DIST, 'index.html');
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const APP = `http://127.0.0.1:${web.address().port}`;

// ---- Chrome over the DevTools protocol
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'opening-stock-chrome-'));
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--window-size=1600,1000', '--no-first-run', '--disable-gpu', 'about:blank'], { stdio: 'ignore' });
const problems = []; // script crashes and server errors: any of them fails the test
const pending = new Map();
let ws; let lastId = 0;
async function connect() {
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 120 && !ws; i++) {
    await sleep(250);
    if (!fs.existsSync(portFile)) continue;
    const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
    const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page');
    if (page) ws = new WebSocket(page.webSocketDebuggerUrl);
  }
  if (!ws) throw new Error('Chrome did not start');
  await new Promise((r) => ws.addEventListener('open', r));
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') problems.push(`script error: ${(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).slice(0, 300)}`);
    if (m.method === 'Network.responseReceived' && m.params.response.status >= 500) problems.push(`HTTP ${m.params.response.status} from ${m.params.response.url.replace(APP, '')}`);
  });
}
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const n = ++lastId;
  const t = setTimeout(() => { pending.delete(n); reject(new Error(`timeout: ${method}`)); }, 30000);
  pending.set(n, (m) => { clearTimeout(t); if (m.error) reject(new Error(m.error.message)); else resolve(m.result); });
  ws.send(JSON.stringify({ id: n, method, params }));
});
const page = async (body) => {
  const r = await send('Runtime.evaluate', { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'evaluation failed');
  return r.result.value;
};
const waitFor = async (what, condition, ms = 20000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (await page(`return Boolean(${condition});`)) return; } catch { /* page is loading */ }
    await sleep(150);
  }
  throw new Error(`waited ${ms / 1000} s for: ${what}`);
};
const shot = async (name) => fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));

// ---- helpers inside the page
const HELPERS = `
  window.$t = (id) => document.querySelector('[data-testid="' + id + '"]');
  window.$press = (el) => { if (!el) throw new Error('nothing to click'); if (el.disabled) throw new Error('button is disabled'); el.scrollIntoView({ block: 'center' }); el.click(); };
  window.$type = (el, v) => { if (!el) throw new Error('no such field'); if (el.readOnly) throw new Error('field is read-only');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
  window.$heads = () => [...document.querySelectorAll('[data-testid=os-editor] .vg-head [role=columnheader]')].map((h) => h.firstChild.textContent);
  window.$cell = (r, label) => { const c = $heads().indexOf(label); return c < 0 ? null : document.querySelector('[data-testid=os-editor] input[data-r="' + r + '"][data-c="' + c + '"]'); };
  window.$row = (name) => [...document.querySelectorAll('[data-testid=os-editor] .vg-row')].findIndex((r) => [...r.querySelectorAll('input')].some((i) => i.value === name));
  window.$chip = () => document.querySelector('[data-testid=os-editor] .MuiChip-label')?.textContent;
  window.$api = async (method, url, body) => { const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('access_token') }, body: body && JSON.stringify(body) });
    return { status: r.status, data: await r.json() }; };
  window.$asked = []; window.confirm = (m) => { $asked.push(m); return true; };`;
const open = async (hash) => { // a fresh load each time, so nothing is left over from the previous step
  await send('Page.navigate', { url: 'about:blank' });
  await send('Page.navigate', { url: `${APP}/#/inventory/opening-stock${hash}` });
};
const editorShows = (number, chip) => waitFor(`${number} shown as ${chip}`, `$t('os-number')?.textContent === '${number}' && $chip() === '${chip}'`);
// Entries and the user's rights arrive in separate answers; Edit is off until both are there.
const canEdit = (number) => waitFor(`Edit of ${number} to be on`, `$t('os-edit-${number}')?.disabled === false`);
const showCost = async () => { // for a layout that hides the cost under Customize Columns
  if (await page(`return $heads().includes('Cost / Purchase Price');`)) return;
  await page(`$press($t('os-columns'));`);
  await waitFor('column list', `$t('field-layout-cost_price')`);
  await page(`document.querySelector('[data-testid="field-layout-cost_price"] input[type=checkbox]').click();`);
  await waitFor('Cost / Purchase Price column', `$heads().includes('Cost / Purchase Price')`);
  await page(`document.querySelector('.MuiPopover-root .MuiBackdrop-root')?.click();`);
  await sleep(400);
};

const results = [];
const check = (name, got, want = true) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  results.push(ok);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) console.log(`::error title=Opening Stock in the browser::${name}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`.replace(/\n/g, '%0A'));
};
const LIST = '/api/inventory/opening-stock/';
const costs = `return Object.fromEntries(['Ray', 'Blue'].map((n) => [n, Number($cell($row(n), 'Cost / Purchase Price').value)]));`;

let step = 'start';
try {
  await connect();
  for (const domain of ['Runtime', 'Page', 'Network']) await send(`${domain}.enable`);
  await send('Page.addScriptToEvaluateOnNewDocument', { source: HELPERS });

  step = 'sign in';
  await send('Page.navigate', { url: `${APP}/` });
  await waitFor('sign-in form', `document.querySelector('#login-username')`, 40000);
  await page(`$type(document.querySelector('#login-username'), ${JSON.stringify(user)}); $type(document.querySelector('#login-password'), ${JSON.stringify(process.env.BROWSER_TEST_PASSWORD)});`);
  await sleep(200);
  await page(`$press(document.querySelector('form button[type=submit]'));`);
  await waitFor('signed in', `localStorage.getItem('access_token') && !document.querySelector('#login-username')`);

  step = 'list of entries';
  await open('?tab=entries');
  await waitFor('entries', `$t('os-entries')?.querySelectorAll('tbody tr').length >= 4`);
  await canEdit(GOOD);
  const list = await page(`return [...$t('os-entries').querySelectorAll('tbody tr')].map((r) => r.cells[0].textContent).sort();`);
  check('only this client’s entries are listed', list, [GOOD, NOT_REBUILT, CORRECTED, FLAGGED]);
  check('another client’s entry is not listed', list.includes(OTHER_CLIENT), false);
  for (const [number, locked] of [[GOOD, false], [CORRECTED, false], [NOT_REBUILT, true], [FLAGGED, true]]) {
    const b = await page(`const b = $t('os-edit-${number}'); return { disabled: b.disabled, why: b.parentElement.getAttribute('aria-label') || b.parentElement.title };`);
    check(`${number}: Edit is ${locked ? 'off, with the reason' : 'on'}`, [b.disabled, /locked for review/.test(b.why)], [locked, locked]);
  }
  await shot('1-list');

  for (const number of [NOT_REBUILT, FLAGGED]) {
    step = `locked entry ${number}`;
    await open(`?entry=${entries[number]}&mode=edit`); // the address of the edit screen, typed in by hand
    await editorShows(number, 'Needs review');
    await sleep(500);
    const s = await page(`return { why: $t('os-review-required')?.textContent || '', edit: Boolean($t('os-edit')), save: Boolean($t('os-save')),
      open: [...document.querySelectorAll('[data-testid=os-editor] .vg-input')].filter((i) => !i.readOnly).length };`);
    check(`${number}: explained, read-only, no Edit or Save`, [s.why.startsWith(`${number} is locked for review`), s.edit, s.save, s.open], [true, false, false, 0]);
    const put = await page(`const u = '${LIST}${entries[number]}/'; const e = (await $api('GET', u)).data;
      const r = await $api('PUT', u, { rows: e.rows.length ? e.rows : [{ name: 'X', quantity: 1 }], revision: e.revision, header: { entry_date: e.entry_date } }); return [r.status, r.data.code];`);
    check(`${number}: the server refuses a save as well`, put, [409, 'review_required']);
    await shot(`2-locked-${number}`);
  }

  step = 'edit a rebuilt entry';
  await open('?tab=entries');
  await canEdit(GOOD);
  await page(`$press($t('os-edit-${GOOD}'));`);
  await editorShows(GOOD, 'Editing');
  await showCost();
  check('rebuilt entry shows the cost it was posted at, not today’s 620', await page(costs), { Ray: 500, Blue: 150 });
  await page(`$type($cell($row('Ray'), 'Stock Quantity'), '5');`);
  await waitFor('new total', `$t('os-total-qty').textContent === '11'`);
  await shot('3-editing');
  await page(`$press($t('os-save'));`);
  await editorShows(GOOD, 'Posted');
  await sleep(1500);
  check('after saving, the entry stays closed for editing', await page(`return [$chip(), Boolean($t('os-save'))];`), ['Posted', false]);
  check('the question before saving names the right value', /11 units, .*3,400/.test(await page(`return $asked.at(-1) || '';`)));
  const edited = await page(`const e = (await $api('GET', '${LIST}${entries[GOOD]}/')).data; return [e.revision, e.total_quantity, Number(e.total_value)];`);
  check('saved once: 11 units, 3400', edited, [1, 11, 3400]);

  step = 'save a corrected entry unchanged';
  await open(`?entry=${entries[CORRECTED]}`);
  await editorShows(CORRECTED, 'Posted');
  await page(`$press($t('os-edit'));`);
  await editorShows(CORRECTED, 'Editing');
  await showCost();
  check('corrected entry shows the posted cost', await page(costs), { Ray: 500, Blue: 150 });
  await page(`$press($t('os-save'));`);
  await editorShows(CORRECTED, 'Posted');
  check('its value stays 2900', await page(`return Number((await $api('GET', '${LIST}${entries[CORRECTED]}/')).data.total_value);`), 2900);

  step = 'new entry: draft, error, post';
  await open('');
  await waitFor('empty entry', `$t('os-number')?.textContent.startsWith('New') && $cell(0, 'Product Name')`);
  await showCost();
  for (const [r, name, qty, cost, code] of [[0, 'Browser One', 3, 100, barcode], [1, 'Browser Two', 2, 200, 'BROWSER-2']]) {
    await page(`for (const [l, v] of ${JSON.stringify([['Product Name', name], ['Stock Quantity', qty], ['Cost / Purchase Price', cost], ['Barcode 1', code]])}) $type($cell(${r}, l), String(v));`);
  }
  await page(`$press($t('os-save-draft'));`);
  await waitFor('draft', `$t('os-number')?.textContent.startsWith('Draft') && location.hash.includes('entry=') && $cell(0, 'Product Name')?.value === 'Browser One'`);
  check('a draft is kept and posts nothing', await page(`const d = (await $api('GET', '${LIST}?status=DRAFT')).data; return [d.length, d[0]?.product_count, d[0]?.batch_number || ''];`), [1, 2, '']);
  await sleep(500);
  await page(`$press($t('os-validate'));`);
  await waitFor('list of errors', `$t('os-issues')`);
  check('a barcode that is already in an entry is refused', /Row 1/.test(await page(`return $t('os-issues').textContent;`)));
  await shot('4-draft-error');
  await showCost();
  await page(`$type($cell(0, 'Barcode 1'), 'BROWSER-1');`);
  await sleep(200);
  await page(`$press($t('os-save'));`);
  await waitFor('posted', `/^OS-\\d+$/.test($t('os-number')?.textContent) && $chip() === 'Posted'`);
  await shot('5-posted');
  await open('?tab=entries');
  await waitFor('five entries', `$t('os-entries')?.querySelectorAll('tbody tr').length === 5`);
  await canEdit(GOOD);
  check('the posted draft is the only new entry and can be edited', await page(`const rows = (await $api('GET', '${LIST}')).data.filter((b) => !${JSON.stringify(Object.values(entries))}.includes(b.id));
    return [rows.length, rows[0].status, rows[0].total_quantity, Number(rows[0].total_value), rows[0].review_required, $t('os-edit-' + rows[0].batch_number).disabled];`), [1, 'POSTED', 5, 700, '', false]);

  step = 'customize columns';
  const NQ = `return ['Product Name', 'Stock Quantity'].map((h) => $heads().includes(h));`;
  const toggle = async (key) => {
    await page(`document.querySelector('[data-testid="field-layout-${key}"] input[type=checkbox]').click();`);
    await sleep(250);
  };
  const saveLayout = async () => {
    await page(`$press($t('os-save-layout')); document.querySelector('.MuiPopover-root .MuiBackdrop-root').click();`);
    await sleep(500);
  };
  const newEntry = async () => { await open(''); await waitFor('new entry', `$t('os-number')?.textContent.startsWith('New') && $cell(0, 'Barcode 1')`); };
  await newEntry();
  check('no Purchase Quantity on the screen', await page(`return $t('os-editor').innerText.includes('Purchase Quantity');`), false);
  await page(`$press($t('os-columns'));`);
  await waitFor('column list', `$t('field-layout-name')`);
  check('every column can be unticked', await page(`return [...document.querySelectorAll('[data-testid^="field-layout-"] input[aria-label^="Show "]')].filter((i) => i.disabled).length;`), 0);
  await toggle('name');
  check('Product Name hidden', await page(NQ), [false, true]);
  await toggle('quantity');
  check('Stock Quantity hidden', await page(NQ), [false, false]);
  await shot('6-both-hidden');
  await saveLayout();
  await newEntry();
  check('both still hidden after reopening', await page(NQ), [false, false]);
  await page(`$press($t('os-columns'));`);
  await waitFor('column list', `$t('field-layout-name')`);
  await toggle('quantity');
  check('only Stock Quantity shown again', await page(NQ), [false, true]);
  await toggle('name');
  check('both shown again', await page(NQ), [true, true]);
  await toggle('name');
  await saveLayout();
  await newEntry();
  check('Product Name hidden, Stock Quantity shown after reopening', await page(NQ), [false, true]);

  step = 'import an old sheet with blank cells, Product Name hidden';
  const csv = path.join(profile, 'old-sheet.csv');
  fs.writeFileSync(csv, 'Barcode 1,Purchase Quantity,Color,Product Name,Remarks\nIMP-1,4,,Import One,keep me\nIMP-2,,Red,Import Two,\nIMP-X,9,,,\n,7,,,no item\n');
  await page(`$press($t('os-import'));`);
  await waitFor('file chooser', `$t('os-import-file')`);
  await send('DOM.enable');
  const { root } = await send('DOM.getDocument');
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-testid=os-import-file]' });
  await send('DOM.setFileInputFiles', { nodeId, files: [csv] });
  await waitFor('mapping', `$t('os-import-apply') && !$t('os-import-apply').disabled`);
  await page(`$press($t('os-import-apply'));`);
  await waitFor('imported rows', `$cell(0, 'Barcode 1')?.value === 'IMP-1'`);
  check('the old heading opens as Stock Quantity, other columns kept', await page(`return $heads().filter((h) => ['Barcode 1', 'Stock Quantity', 'Purchase Quantity', 'Color', 'Product Name', 'Remarks'].includes(h));`), ['Barcode 1', 'Stock Quantity', 'Color', 'Product Name', 'Remarks']);
  await page(`$press($t('os-validate'));`);
  await waitFor('row errors', `$t('os-issues')`);
  const issues = await page(`return $t('os-issues').textContent;`);
  check('a row that says nothing about its item is named by its Excel row; a barcode without a name is not refused', [/Excel row 5\b/i.test(issues), /row 4\b|IMP-X/i.test(issues)], [true, false]);
  await shot('7-import');
  await page(`$press($t('os-remove-invalid'));`);
  await sleep(400);
  await page(`const make = URL.createObjectURL; URL.createObjectURL = (b) => { window.$file = b; return make.call(URL, b); };
    $press([...document.querySelectorAll('[data-testid=os-editor] button')].find((b) => b.textContent === 'Export Excel'));`);
  await waitFor('exported file', `window.$file`);
  check('the exported file says Stock Quantity and keeps the values', await page(`const f = new FormData(); f.append('file', $file, 'out.xlsx');
    const r = await fetch('${LIST}parse/', { method: 'POST', headers: { Authorization: 'Bearer ' + localStorage.getItem('access_token') }, body: f });
    const s = (await r.json()).sheets[0]; return [s.headers.slice(0, 5), s.rows.map((x) => x.cells.slice(0, 5))];`),
  [['Barcode 1', 'Stock Quantity', 'Color', 'Product Name', 'Remarks'], [['IMP-1', '4', '', 'Import One', 'keep me'], ['IMP-2', '', 'Red', 'Import Two', ''], ['IMP-X', '9', '', '', '']]]);
  await page(`$press($t('os-save'));`);
  await waitFor('import posted', `/^OS-\\d+$/.test($t('os-number')?.textContent) && $chip() === 'Posted'`);
  check('the blank quantity was pointed out before saving', /1 item\(s\) have no Stock Quantity/.test(await page(`return $asked.at(-1);`)));
  const imported = await page(`const id = new URLSearchParams(location.hash.split('?')[1]).get('entry'); const e = (await $api('GET', '${LIST}' + id + '/')).data;
    return e.rows.map((r) => [r.barcode, r.quantity, r.on_hand]);`);
  check('the filled rows add their units, the blank one none, barcodes as written', imported, [['IMP-1', '4', 4], ['IMP-2', '0', 0], ['IMP-X', '9', 9]]);
  check('the barcode without a name is a product now, and is found by it', await page(`const r = await $api('POST', '${LIST}validate/', { rows: [{ barcode: 'IMP-X', quantity: 1 }] }); return /^IMP-X .*already has opening stock in OS-/.test(r.data.results[0].errors.name || '');`));

  step = 'end';
  check('no script errors and no server errors', problems, []);
} catch (err) {
  const seen = await page(`return [$chip(), $t('os-issues')?.textContent, $asked.at(-1), ($t('os-editor') || document.body).innerText.replace(/\\s+/g, ' ').slice(0, 300)].join(' / ');`).catch(() => '');
  check(`step "${step}"`, `${err.message} | page: ${seen} | ${problems.join('; ')}`, 'no error');
  await shot('error').catch(() => {});
}
const passed = results.filter(Boolean).length;
console.log(`::notice title=Opening Stock in the browser::${passed} of ${results.length} checks passed`);
ws?.close();
chrome.kill();
web.close();
process.exit(passed === results.length ? 0 : 1);
