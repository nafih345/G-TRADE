// Unified print engine: the shared ready routine, roll receipts, Save-PDF paper, diagnostics.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { printReadyScript, withPrintReady, stripLegacyAutoPrint } from '../printReady.js';
import { buildTestPageHtml, templateIssues, classifyReport, SYMPTOMS, PAPERS, reportText } from '../printDiagnostics.js';
import { renderBillHtml } from '../../billing/renderBillHtml.js';
import { renderVisualBillHtml } from '../../billing/renderBillLayout.js';
import { PRESET_TEMPLATES } from '../../billing/templatePresets.js';
import { sampleBillModel } from '../../billing/sampleModels.js';
import { blankConfig } from '../../billing/billLayout.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('ready script prints only when asked, after fonts and images', () => {
  const on = printReadyScript({ autoPrint: true });
  const off = printReadyScript({ autoPrint: false });
  assert.match(on, /window\.print\(\)/);
  assert.doesNotMatch(off, /window\.print\(\)/);
  for (const s of [on, off]) {
    assert.match(s, /document\.fonts/);
    assert.match(s, /document\.images/);
    assert.match(s, /__gtradePrintReport/);
    assert.match(s, /gtrade-roll-width/);
  }
  // The inline script is valid JavaScript.
  assert.doesNotThrow(() => new Function(on.replace(/^<script>|<\/script>$/g, '')));
});

test('withPrintReady inserts once before </body>; legacy timers are recognised', () => {
  const html = withPrintReady('<html><body><p>x</p></body></html>');
  assert.equal(html.match(/__gtradePrintReport=R/g).length, 1);
  assert.ok(html.indexOf('__gtradePrintReport') < html.indexOf('</body>'));
  const legacy = '<body><script>window.onload = function () { setTimeout(function () { window.print(); }, 250); };</script></body>';
  assert.doesNotMatch(stripLegacyAutoPrint(legacy), /window\.print/);
});

test('no print window still uses the old fixed 250 ms timer', () => {
  const files = ['components/accounts/reportKit.jsx', 'components/accounts/VoucherReport.jsx', 'components/financial/Cashbook.jsx',
    'components/financial/DayBook.jsx', 'components/financial/BankBook.jsx', 'components/financial/ChequeRegister.jsx',
    'pages/BranchTransfers.jsx', 'utils/printEyeTestBill.js', 'utils/printLensPO.js', 'billing/renderBillHtml.js', 'billing/renderBillLayout.js'];
  for (const f of files) {
    const src = fs.readFileSync(path.join(SRC, f), 'utf8');
    assert.doesNotMatch(src, /setTimeout\(function \(\) \{ window\.print\(\); \}, 250\)|window\.onload=\(\)=>window\.print\(\)|setTimeout\(\(\) => win\.print\(\), 250\)/, f);
    assert.match(src, /printReadyScript|withPrintReady/, f);
  }
});

test('legacy roll receipt asks for an exact roll length; sheet bills do not', () => {
  const thermal = PRESET_TEMPLATES.find((t) => t.template_type === 'THERMAL_80');
  const a4 = PRESET_TEMPLATES.find((t) => t.template_type === 'STANDARD');
  const model = sampleBillModel('SALES_INVOICE', { itemCount: 3 });
  const r = renderBillHtml(thermal, model, { autoPrint: true });
  assert.match(r, /<meta name="gtrade-roll-width" content="80"/);
  assert.match(r, /<meta name="gtrade-print-kind" content="receipt"/);
  assert.equal((r.match(/window\.print\(\)/g) || []).length, 1);
  const s = renderBillHtml(a4, model, { autoPrint: false });
  assert.doesNotMatch(s, /<meta name="gtrade-roll-width"/);
  assert.doesNotMatch(s, /window\.print\(\)/);
});

test('visual bills: preview and print share one document; only print calls print()', () => {
  const tpl = { paper_size: 'A4', orientation: 'portrait', margins: { top: 10, right: 10, bottom: 10, left: 10 }, config: blankConfig() };
  const model = sampleBillModel('SALES_INVOICE', { itemCount: 5 });
  const preview = renderVisualBillHtml(tpl, model, { measure: 'estimate' }).html;
  const print = renderVisualBillHtml(tpl, model, { measure: 'estimate', autoPrint: true }).html;
  const strip = (h) => h.replace(/<script>[\s\S]*?<\/script>/g, '');
  assert.equal(strip(preview), strip(print));
  assert.doesNotMatch(preview, /window\.print\(\)/);
  assert.match(print, /window\.print\(\)/);
});

test('real prints shrink overflowing text instead of clipping it; the designer still shows it', () => {
  const src = fs.readFileSync(path.join(SRC, 'billing/renderBillLayout.js'), 'utf8');
  assert.match(src, /const shrink = !!el\.style\?\.shrinkToFit \|\| !opts\.editor;/);
  assert.match(src, /measuringDocument\(css, widthMm\)/); // isolated measuring document
});

test('Save PDF follows the paper chosen in the print preview', () => {
  const modal = fs.readFileSync(path.join(SRC, 'components/sales/PrintInvoiceModal.jsx'), 'utf8');
  // printDoc = the invoice as the print engine should see it (Show Prescription ON/OFF applied).
  assert.equal((modal.match(/downloadPdfInvoice\(printDoc, documentType, paperSize\)/g) || []).length, 2);
  assert.match(modal, /printSalesInvoiceReceipt\(printDoc, paperSize, documentType\)/);
  assert.match(modal, /<BillPreview doc=\{printDoc\}/);
  assert.match(fs.readFileSync(path.join(SRC, 'utils/printInvoice.js'), 'utf8'), /paperOverride: paperSize/);
});

test('diagnostics test page: every paper, no business data, two sheets for A4/A5', () => {
  for (const paper of Object.keys(PAPERS)) {
    const html = buildTestPageHtml(paper, { now: new Date('2026-12-11T10:00:00Z') });
    assert.match(html, /print test/);
    assert.match(html, /contains no business data/);
    const pages = (html.match(/class="pg"/g) || []).length;
    assert.equal(pages, PAPERS[paper].h ? 2 : 1, paper);
    if (!PAPERS[paper].h) assert.match(html, /<meta name="gtrade-roll-width"/);
    assert.doesNotMatch(html, /window\.print\(\)/);
  }
  assert.match(buildTestPageHtml('A4', { autoPrint: true }), /window\.print\(\)/);
});

test('diagnostics: tight margins and report findings are explained', () => {
  const tight = templateIssues({ paper_size: 'A4', margins: { top: 2, right: 10, bottom: 10, left: 3 } });
  assert.equal(tight[0].level, 'warning');
  assert.match(tight[0].message, /top 2 mm, left 3 mm/);
  assert.deepEqual(templateIssues({ paper_size: 'A4', margins: { top: 10, right: 10, bottom: 10, left: 10 } }), []);
  assert.deepEqual(templateIssues({ paper_size: '80mm', template_type: 'THERMAL_80', margins: { top: 3, right: 3, bottom: 3, left: 3 } }), []);
  assert.equal(classifyReport(null)[0].level, 'error');
  const f = classifyReport({ ready: true, images: { failed: 1 }, overflowLeft: [{}], overflowFixed: [], fonts: [{ family: 'Calibri, sans-serif', primaryAvailable: false }], page: { widthMm: 210 } }, { expectPaper: { w: 148 } });
  assert.deepEqual(f.map((x) => x.area).sort(), ['Fonts', 'Images', 'Paper', 'Template']);
  assert.ok(SYMPTOMS.length >= 8);
  const text = reportText({ env: { browser: 'Chrome 1', devicePixelRatio: 1, fonts: [] }, docs: [{ documentType: 'SALES_INVOICE', findings: f }] });
  assert.match(text, /contains no business data/);
});
