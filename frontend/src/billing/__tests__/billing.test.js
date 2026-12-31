// Run: npm run test:billing   (Node's built-in test runner — no extra dependencies)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fieldText, rawField, formatMoney, formatDate, amountInWords, compatibleDocTypes, incompatibilityReason,
  BILL_FIELDS, ITEM_COLUMNS,
} from '../billFields.js';
import {
  blankConfig, createElement, normalizeConfig, convertLegacyTemplate, alignElements, snapBox, ELEMENT_LIBRARY,
} from '../billLayout.js';
import {
  paginate, layoutBill, renderVisualBillHtml, pageGeometry, createEstimateMeasurer,
} from '../renderBillLayout.js';
import { toBillModel, resolveCompany } from '../documentAdapters.js';
import { sampleBillModel } from '../sampleModels.js';
import { PRESET_TEMPLATES } from '../templatePresets.js';

const A4 = (config, over = {}) => ({ paper_size: 'A4', orientation: 'portrait', margins: { top: 10, right: 10, bottom: 10, left: 10 }, config, ...over });
const opts = { measure: 'estimate' };

// ---------------------------------------------------------------------------
// Authoritative values — never computed, never invented
// ---------------------------------------------------------------------------

test('adapter reads stored totals and leaves missing money null (no 18% back-calculation)', () => {
  const m = toBillModel({ invoice_number: 'INV-9', net_amount: '1180.00', items: [{ name: 'Frame', qty: 1, price: 1000, tax_rate: 18 }] }, 'SALES_INVOICE');
  assert.equal(m.totals.grandTotal, 1180);
  assert.equal(m.totals.tax, null, 'no tax recorded -> null, not 180');
  assert.equal(m.totals.paid, null, 'paid unknown -> null, not "fully paid"');
  assert.equal(m.totals.balance, null);
  assert.equal(m.items[0].total, null, 'a taxed line with no stored total is not recomputed');
});

test('adapter keeps the eye-test charge lines (rate x qty, nothing else) printable', () => {
  const m = toBillModel({ invoiceNumber: 'EYE-1', items: [{ name: 'Consultation', qty: 1, price: 300 }], total: 300, paidAmount: 300, balanceDue: 0 }, 'SALES_INVOICE');
  assert.equal(m.items[0].total, 300);
  assert.equal(m.totals.paid, 300);
  assert.equal(m.totals.balance, 0);
});

test('real API invoice row maps to the full model', () => {
  const m = toBillModel({
    invoice_number: 'INV-100', invoice_date: '2026-10-01', customer_name: 'Anitha', customer_phone: '900', customer_code: 'P-1',
    total_amount: '2000.00', discount_amount: '100.00', tax_amount: '228.00', net_amount: '2128.00', paid_amount: '1000.00', balance_due: '1128.00',
    payment_method: 'Cash', payment_splits: { cash: 600, upi: 400 }, fulfillment_status: 'In Lab Processing',
    items: [{ display_name: 'Blue Frame', quantity: 2, unit_price: '1000.00', tax_rate: '12.00', tax_amount: '228.00', subtotal: '2128.00', power: 'RE: SPH -1.00' }],
  }, 'ORDER_BILL');
  assert.equal(m.document.number, 'INV-100');
  assert.equal(m.party.code, 'P-1');
  assert.equal(m.totals.subtotal, 2000);
  assert.equal(m.totals.balance, 1128);
  assert.equal(m.document.fulfillmentStatus, 'In Lab Processing');
  assert.deepEqual(m.payment.splits.map((s) => s.mode), ['Cash', 'UPI']);
  assert.equal(m.items[0].name, 'Blue Frame');
  assert.equal(m.items[0].total, 2128);
  assert.equal(m.items[0].power, 'RE: SPH -1.00');
});

test('purchase, receipt and return adapters', () => {
  const p = toBillModel({ invoice_number: 'PE-1', supplier_name: 'Vision', grand_total: '500', paid_amount: '0', balance_amount: '500', cgst_amount: '20', sgst_amount: '20', items: [{ product_name: 'Lens', quantity: '5', free_quantity: '1', purchase_rate: '92', batch_number: 'B1', expiry_date: '2028-01-01', line_total: '460' }] }, 'PURCHASE_BILL');
  assert.equal(p.party.label, 'Supplier');
  assert.equal(p.items[0].batch, 'B1');
  assert.equal(p.items[0].freeQty, 1);
  assert.equal(p.totals.cgst, 20);
  const r = toBillModel({ receipt_no: 'R-1', amount: '2500', customer_name: 'A', method: 'UPI', invoice_number: 'INV-1' }, 'PAYMENT_RECEIPT');
  assert.equal(r.receipt.amount, 2500);
  assert.equal(r.receipt.invoiceNumber, 'INV-1');
  assert.equal(fieldText(r, 'totals.amountInWords'), 'Rupees Two Thousand Five Hundred Only');
  const w = toBillModel({ returnNo: 'WRET-1', invoiceNo: 'WINV-9', amount: 900, summary: { grandTotal: 900 }, items: [] }, 'RETURN_BILL');
  assert.equal(w.document.type, 'SALES_RETURN');
  assert.equal(w.document.number, 'WRET-1');
  assert.equal(w.return.originalInvoice, 'WINV-9');
  assert.equal(w.totals.refund, 900);
});

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

test('money, dates and words', () => {
  assert.equal(formatMoney(1234567.5), '₹12,34,567.50');
  assert.equal(formatMoney(1234567.5, { thousands: 'international', currencySymbol: '$', decimals: 0 }), '$1,234,568');
  assert.equal(formatMoney(-0.35), '-₹0.35');
  assert.equal(formatMoney(null), '');
  assert.equal(formatMoney(0, { zeroAsDash: true }), '—');
  assert.equal(formatDate('2026-10-16', 'DD MMM YYYY'), '16 Oct 2026');
  assert.equal(formatDate('2026-10-16', 'DD/MM/YYYY'), '16/10/2026');
  assert.equal(amountInWords(111682.9), 'Rupees One Lakh Eleven Thousand Six Hundred Eighty Two and Ninety Paise Only');
  assert.equal(amountInWords(25000000), 'Rupees Two Crore Fifty Lakh Only');
});

test('field catalog ids are unique and resolvable', () => {
  const ids = BILL_FIELDS.map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length);
  const m = sampleBillModel('SALES_INVOICE');
  assert.equal(rawField(m, 'party.name'), 'Anitha Krishnan');
  assert.ok(fieldText(m, 'totals.grandTotal').startsWith('₹'));
  assert.equal(new Set(ITEM_COLUMNS.map((c) => c.key)).size, ITEM_COLUMNS.length);
});

// ---------------------------------------------------------------------------
// Compatibility
// ---------------------------------------------------------------------------

test('compatibility follows the fields a layout uses', () => {
  const cfg = blankConfig();
  assert.ok(!compatibleDocTypes(cfg).includes('PAYMENT_RECEIPT'), 'items table excludes receipts');
  assert.match(incompatibilityReason(cfg, 'PAYMENT_RECEIPT'), /line items/);
  cfg.bands.items.table.columns.push({ key: 'batch', label: 'Batch', width: 10, visible: true });
  assert.deepEqual(compatibleDocTypes(cfg), ['PURCHASE_BILL', 'PURCHASE_RETURN']);
  const receipt = blankConfig();
  receipt.bands.items.visible = false;
  receipt.bands.summary.elements.push(createElement('field', { field: 'receipt.amount' }));
  assert.deepEqual(compatibleDocTypes(receipt), ['PAYMENT_RECEIPT']);
  assert.equal(compatibleDocTypes({ sections: [] }).length, 11, 'legacy templates adapt to every type');
  // A prescription print has no line items: an items table can't print one.
  assert.ok(!compatibleDocTypes(cfg).includes('PRESCRIPTION'));
  const rxOnly = blankConfig();
  rxOnly.bands.items.visible = false;
  assert.ok(compatibleDocTypes(rxOnly).includes('PRESCRIPTION'));
});

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

test('paginate: rows split across pages, summary kept whole, header repeat honoured', () => {
  const base = { contentH: 277, thermal: false, hH: 60, hS: 70, hF: 8, items: true, mt: 2, mb: 3, thead: 7, headerOnEveryPage: false, summaryAt: 'after-items', fillPage: false };
  const one = paginate({ ...base, rows: [8, 8, 8] });
  assert.equal(one.pages.length, 1);
  assert.equal(one.pages[0].summaryTop, 60 + 2 + 7 + 24 + 3);

  const many = paginate({ ...base, rows: Array(60).fill(8) });
  const covered = many.pages.filter((p) => p.table).reduce((s, p) => s + (p.table.end - p.table.start), 0);
  assert.equal(covered, 60, 'every row printed exactly once');
  many.pages.forEach((p) => {
    if (!p.table) return;
    const used = (p.table.end - p.table.start) * 8;
    assert.ok(p.table.top + 7 + used <= base.contentH - base.hF, 'rows never run into the footer');
  });
  const last = many.pages[many.pages.length - 1];
  assert.ok(last.summaryTop + base.hS <= base.contentH - base.hF + 0.01, 'summary fits above the footer');
  assert.equal(many.pages[1].showHeader, false);
  const rep = paginate({ ...base, headerOnEveryPage: true, rows: Array(60).fill(8) });
  assert.ok(rep.pages.every((p) => p.showHeader));
  assert.ok(rep.pages.length >= many.pages.length);

  const bottom = paginate({ ...base, summaryAt: 'page-bottom', rows: [8] });
  assert.equal(bottom.pages[0].summaryTop, 277 - 8 - 70);
  const fill = paginate({ ...base, fillPage: true, rows: [8] });
  assert.ok(fill.pages[0].table.filler > 50);

  const thermal = paginate({ ...base, thermal: true, contentH: null, hF: 0, rows: [5, 5, 5, 5] });
  assert.equal(thermal.pages.length, 1);
  assert.equal(thermal.height, 60 + 2 + 7 + 20 + 3 + 70);
});

test('a single very tall row still prints (on its own page) instead of looping', () => {
  const r = paginate({ contentH: 100, thermal: false, hH: 20, hS: 20, hF: 5, items: true, mt: 1, mb: 1, thead: 5, rows: [8, 300, 8], headerOnEveryPage: false, summaryAt: 'after-items' });
  const covered = r.pages.filter((p) => p.table).reduce((s, p) => s + (p.table.end - p.table.start), 0);
  assert.equal(covered, 3);
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

test('renders exact page boxes, repeats table header, numbers pages, no sample data in template', () => {
  const cfg = blankConfig();
  cfg.bands.footer = { height: 6, elements: [{ ...createElement('pageNumber'), id: 'pg', x: 150, y: 0, w: 40, h: 5 }] };
  const tpl = A4(cfg);
  const model = sampleBillModel('SALES_INVOICE', { itemCount: 60, longNames: true });
  const { html, layout } = renderVisualBillHtml(tpl, model, opts);
  assert.ok(layout.pages.length >= 3);
  assert.match(html, /@page\{size:210mm 297mm;margin:0\}/);
  assert.equal((html.match(/class="bd-page"/g) || []).length, layout.pages.length);
  const rxHeads = (html.match(/data-rx-box/g) || []).length;   // the Prescription box has its own header row
  assert.equal((html.match(/<thead>/g) || []).length - rxHeads, layout.pages.filter((p) => p.table).length, 'header row on every table page');
  assert.ok(html.includes(`Page ${layout.pages.length} of ${layout.pages.length}`));
  assert.ok(!JSON.stringify(cfg).includes('Anitha'), 'template config holds no transaction values');
  for (let i = 0; i < 60; i += 1) assert.ok(html.includes(`data-row="${i}"`), `row ${i} printed`);
});

test('escapes document text (no markup injection)', () => {
  const model = sampleBillModel('SALES_INVOICE');
  model.party.name = '<img src=x onerror=alert(1)>';
  model.items[0].name = '<script>bad()</script>';
  const { html } = renderVisualBillHtml(A4(blankConfig()), model, opts);
  assert.ok(!html.includes('<script>bad'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;img src=x'));
});

test('totals: zero rows skipped, missing figures never print as 0', () => {
  const cfg = blankConfig();
  const model = sampleBillModel('SALES_INVOICE');
  model.totals.discount = 0;
  model.totals.paid = null;
  const { html } = renderVisualBillHtml(A4(cfg), model, opts);
  assert.ok(!html.includes('data-k="discount"'));
  assert.ok(/Amount Paid<\/td><td class="bd-r">—/.test(html), 'unknown paid shows a dash');
});

test('text tokens resolve to live values', () => {
  const cfg = blankConfig();
  cfg.bands.summary.elements.push({ ...createElement('text'), id: 't1', text: 'Bill {{document.number}} for {{party.name}}', x: 0, y: 0, w: 100, h: 6 });
  const { html } = renderVisualBillHtml(A4(cfg), sampleBillModel('SALES_INVOICE'), opts);
  assert.ok(html.includes('Bill INV-002741 for Anitha Krishnan'));
});

test('thermal roll: one page exactly as long as the content', () => {
  const tpl = { paper_size: '80mm', margins: { top: 3, right: 3, bottom: 3, left: 3 }, config: convertLegacyTemplate(PRESET_TEMPLATES[2], 74) };
  const short = layoutBill(tpl, sampleBillModel('SALES_INVOICE', { itemCount: 2 }), opts);
  const long = layoutBill(tpl, sampleBillModel('SALES_INVOICE', { itemCount: 30 }), opts);
  assert.equal(short.pages.length, 1);
  assert.equal(long.pages.length, 1);
  assert.ok(long.geometry.pageH > short.geometry.pageH + 50);
});

test('roll receipt: a lens line keeps "1 Pair" under the name, Qty shows only the number', () => {
  const lensModel = () => {
    const m = sampleBillModel('ORDER_BILL', { itemCount: 2 });
    m.items[0] = { ...m.items[0], qty: 1, qtyUnit: 'PAIR', lensQty: '1 Pair (2 Lenses)', rate: 1200 };
    return m;
  };
  const roll = { paper_size: '80mm', margins: { top: 3, right: 3, bottom: 3, left: 3 }, config: convertLegacyTemplate(PRESET_TEMPLATES[2], 74) };
  const rollHtml = renderVisualBillHtml(roll, lensModel(), opts).html;
  assert.ok(rollHtml.includes('1 Pair (2 Lenses)'));
  assert.ok(!/>\s*1 Pair\s*</.test(rollHtml), 'the narrow Qty cell must not carry the unit word');
  const page = A4(convertLegacyTemplate(PRESET_TEMPLATES[0], 190));
  assert.ok(/>\s*1 Pair\s*</.test(renderVisualBillHtml(page, lensModel(), opts).html), 'A4 keeps "1 Pair" in Qty');
});

test('A5 / landscape / custom geometry', () => {
  assert.deepEqual([pageGeometry({ paper_size: 'A5' }).pageW, pageGeometry({ paper_size: 'A5' }).pageH], [148, 210]);
  const l = pageGeometry({ paper_size: 'A5', orientation: 'landscape', margins: { top: 8, right: 8, bottom: 8, left: 8 } });
  assert.deepEqual([l.pageW, l.pageH, l.contentW], [210, 148, 194]);
  const c = pageGeometry({ paper_size: 'CUSTOM', custom_width_mm: 100, custom_height_mm: '' });
  assert.equal(c.thermal, true);
});

test('every legacy preset converts to a renderable visual layout', () => {
  PRESET_TEMPLATES.forEach((t) => {
    const g = pageGeometry(t);
    const cfg = normalizeConfig(convertLegacyTemplate(t, g.contentW));
    assert.equal(cfg.schema, 2);
    const { layout } = renderVisualBillHtml({ ...t, config: cfg }, sampleBillModel('SALES_INVOICE', { itemCount: 5 }), opts);
    assert.ok(layout.pages.length >= 1, t.name);
  });
});

test('designer helpers', () => {
  ELEMENT_LIBRARY.forEach((it) => assert.ok(createElement(it.type, { preset: it.preset }).id));
  const els = [{ id: 'a', x: 5, y: 0, w: 10, h: 5 }, { id: 'b', x: 30, y: 4, w: 20, h: 5 }];
  assert.equal(alignElements(els, ['a', 'b'], 'left', 190)[1].x, 5);
  assert.equal(alignElements(els, ['b'], 'right', 190)[1].x, 170);
  const s = snapBox({ x: 4.6, y: 10, w: 10, h: 5 }, { others: [{ x: 5, y: 0, w: 10, h: 5 }], W: 190, H: 60 });
  assert.equal(s.x, 5);
  assert.ok(s.guides.length);
  assert.ok(createEstimateMeasurer({ fontSize: 9, lineHeight: 1.3 }, blankConfig().bands.items.table, 190).table('', [{ name: 'x' }], [{ key: 'name', width: 40 }]).rows[0] > 0);
});

// ---------------------------------------------------------------------------
// Bill language (Settings → Business & Localization → "Bills & Documents Print In")
// ---------------------------------------------------------------------------

test('bills print in English, Arabic, or English + Arabic', async () => {
  const { publishBusinessPrefs } = await import('../../utils/localeFormat.js');
  const { renderBillHtml } = await import('../renderBillHtml.js');
  const { billLabel } = await import('../billI18n.js');
  const model = sampleBillModel('SALES_INVOICE', { itemCount: 2 });
  const legacy = PRESET_TEMPLATES[0];
  const visual = A4(convertLegacyTemplate(PRESET_TEMPLATES[0], 190));
  const setMode = (language, mode) => publishBusinessPrefs({ preferences: { language, bill_language_mode: mode } });
  try {
    setMode('ar', 'EN');
    let html = renderBillHtml(legacy, model);
    assert.ok(html.includes('Grand Total') && !html.includes('الإجمالي الكلي'));

    setMode('ar', 'LOCAL');
    html = renderBillHtml(legacy, model);
    assert.ok(html.includes('الإجمالي الكلي'), 'Arabic grand total');
    assert.ok(!/>Grand Total</.test(html), 'no English label in Arabic-only mode');
    assert.ok(html.includes('dir="rtl"'), 'Arabic-only bill reads right to left');
    assert.ok(html.includes(model.items[0].name), 'item names print as entered');

    setMode('ar', 'BILINGUAL');
    html = renderBillHtml(legacy, model);
    assert.ok(html.includes('Grand Total / <span class="bl-loc" lang="ar" dir="rtl">الإجمالي الكلي</span>'));
    const v = renderVisualBillHtml(visual, model, opts).html;
    assert.ok(v.includes('الإجمالي الكلي') && v.includes('Grand Total'), 'visual templates are bilingual too');

    assert.equal(billLabel('Date:', { lang: { mode: 'BILINGUAL', lang: 'ml' } }),
      'Date / <span class="bl-loc" lang="ml" dir="ltr">തീയതി</span>:');
    assert.equal(billLabel('My own label', { lang: { mode: 'LOCAL', lang: 'ar' } }), 'My own label');

    setMode('fr', 'LOCAL'); // no bill wording for French → English
    assert.ok(renderBillHtml(legacy, model).includes('Grand Total'));
  } finally {
    setMode('en', 'EN');
  }
});

// ---------------------------------------------------------------------------
// Purchase bill summary: Lens / Frames & Other sub-totals, Total Quantity, Final Total Amount
// ---------------------------------------------------------------------------

test('purchase bill prints lens / other sub-totals and only total qty + final total', async () => {
  const { renderBillHtml } = await import('../renderBillHtml.js');
  const doc = {
    invoice_number: 'PE-9', supplier_name: 'Essilor', grand_total: '2750', paid_amount: '0', balance_amount: '2750',
    tax_amount: '0', lensOrderNumbers: ['ORD-12'], purchase_order_ref: 'ORD-12',
    items: [
      { product_name: 'HMC 1.56', quantity: '1', purchase_rate: '950', line_total: '950', item_group: 'LENS' },
      { product_name: 'Ray Frame', quantity: '2', purchase_rate: '900', line_total: '1800', item_group: '' },
    ],
  };
  const m = toBillModel(doc, 'PURCHASE_BILL');
  assert.deepEqual(m.items.map((it) => it.group), ['LENS', '']);
  assert.deepEqual(m.totals.purchaseSummary, {
    sections: [{ label: 'Lens', qty: 1, amount: 950 }, { label: 'Frames & Other Products', qty: 2, amount: 1800 }],
    totalQty: 3,
  });
  assert.equal(m.document.orderNumber, 'ORD-12');

  const legacy = renderBillHtml(PRESET_TEMPLATES[0], m);
  assert.ok(legacy.includes('Lens (Qty 1)'));
  assert.ok(/Frames (&amp;|&) Other Products \(Qty 2\)/.test(legacy));
  assert.ok(legacy.includes('Total Quantity') && legacy.includes('Final Total Amount'));
  assert.ok(!legacy.includes('Balance Amount'), 'no paid / balance clutter in the summary');

  const visual = renderVisualBillHtml(A4(convertLegacyTemplate(PRESET_TEMPLATES[0], 190)), m, opts).html;
  assert.ok(visual.includes('Lens (Qty 1)') && visual.includes('Final Total Amount'));

  // Lens-only (or frames-only) bill: no section rows, still the compact summary.
  const only = toBillModel({ ...doc, items: [doc.items[1]] }, 'PURCHASE_BILL');
  assert.deepEqual(only.totals.purchaseSummary, { sections: [], totalQty: 2 });
  // Returns keep their own totals.
  assert.equal(toBillModel({ ...doc, creditAmount: 100 }, 'PURCHASE_RETURN').totals.purchaseSummary, null);
});

// ---------------------------------------------------------------------------
// Store logo print branding (Store & Clinic Profile toggles)
// ---------------------------------------------------------------------------

const STORE_LOGO = 'data:image/png;base64,STORE';
const BRANCH_LOGO = 'data:image/svg+xml;base64,BRANCH';

test('logo: branch logo beats store logo; switched off prints none; store alignment carried', () => {
  const company = { name: 'Vision Care', branchLogoDataUrl: BRANCH_LOGO };
  assert.equal(resolveCompany({ company, branding: { logo_data_url: STORE_LOGO } }).logoDataUrl, BRANCH_LOGO);
  assert.equal(resolveCompany({ company: { name: 'x' }, branding: { logo_data_url: STORE_LOGO } }).logoDataUrl, STORE_LOGO);
  const off = resolveCompany({ company, branding: { logo_data_url: STORE_LOGO, show_logo_on_print: false } });
  assert.equal(off.logoDataUrl, '');
  assert.equal(resolveCompany({ company, branding: { logo_align: 'right' } }).logoAlign, 'right');
  assert.equal(resolveCompany({ company, branding: { logo_align: 'bogus' } }).logoAlign, '');
});

test('visual logo: fills its box with no size limit, print-colour exact, aligned by the store setting', () => {
  const cfg = blankConfig();
  cfg.bands.header.elements = [{ ...createElement('logo'), id: 'lg', x: 0, y: 0, w: 120, h: 40 }];
  const model = sampleBillModel('SALES_INVOICE');
  model.company = { ...model.company, logoDataUrl: STORE_LOGO, logoAlign: 'right' };
  const { html } = renderVisualBillHtml(A4(cfg), model, opts);
  assert.ok(html.includes(`src="${STORE_LOGO}"`));
  assert.ok(!/max-(width|height):\d+px/.test(html), 'no fixed pixel limit on the logo');
  assert.match(html, /width:120mm;height:40mm/);
  assert.match(html, /print-color-adjust:exact/);
  assert.match(html, /object-position:right/, 'store alignment overrides the element');
});

test('visual logo: with no logo the store name prints in its place, unless printed elsewhere', () => {
  const cfg = blankConfig();
  cfg.bands.header.elements = [{ ...createElement('logo'), id: 'lg', x: 0, y: 0, w: 40, h: 15 }];
  const model = sampleBillModel('SALES_INVOICE');
  model.company = { ...model.company, name: 'Vision Care Opticals', logoDataUrl: '' };
  assert.ok(renderVisualBillHtml(A4(cfg), model, opts).html.includes('class="bd-logo-text"'));
  cfg.bands.header.elements.push({ ...createElement('companyBlock'), id: 'co', x: 50, y: 0, w: 80, h: 20 });
  assert.ok(!renderVisualBillHtml(A4(cfg), model, opts).html.includes('class="bd-logo-text"'));
});

test('legacy header: logo capped, text fallback when no logo, store alignment applied', async () => {
  const { renderBillHtml } = await import('../renderBillHtml.js');
  const tpl = structuredClone(PRESET_TEMPLATES.find((t) => t.template_type === 'STANDARD') || PRESET_TEMPLATES[0]);
  const company = tpl.config.sections.find((s) => s.id === 'company');
  company.config = { ...company.config, showLogo: true, showName: false, logoHeightPx: 120 };
  const model = sampleBillModel('SALES_INVOICE');
  model.company = { ...model.company, name: 'Vision Care Opticals', logoDataUrl: STORE_LOGO, logoAlign: 'right' };
  let html = renderBillHtml(tpl, model);
  assert.match(html, /class="co-logo"[^>]*height:70px/);
  assert.match(html, /\.co-logo \{[^}]*max-height: 70px; max-width: min\(160px, 100%\)/);
  assert.match(html, /print-color-adjust: exact/);
  assert.ok(!/class="co-name"/.test(html), 'name hidden in the header by the template while a logo prints');
  model.company.logoDataUrl = '';
  html = renderBillHtml(tpl, model);
  assert.ok(html.includes('Vision Care Opticals</div>'), 'no logo -> the store name prints');
  model.company.logoAlign = 'center';
  assert.ok(renderBillHtml(tpl, model).includes('style="text-align:center;"'));
});


// ---------------------------------------------------------------------------
// Prescription box (Sales Orders / Invoices)
// ---------------------------------------------------------------------------

test('prescription box: sourced from New Sale grid, saved bill, lens line; blank when none', async () => {
  const { prescriptionFromDoc, wantsPrescriptionBox, prescriptionPayload, gridFromPrescription } = await import('../prescriptionBox.js');
  // New Sale grid
  const grid = { sphOD: '-1.25', cylOD: '-0.50', axisOD: '180', vaOD: '6/6', addOD: '+2.00', ipdOD: '31', sphOS: '-1.00', ipdOS: '32', prismOD: '1', baseOD: 'BU' };
  let rx = prescriptionFromDoc({ rxData: grid, testNo: '1024' });
  assert.deepEqual(rx.re, { sph: '-1.25', cyl: '-0.50', axis: '180', va: '6/6', add: '+2.00', pd: '31', prism: '1', base: 'BU' });
  assert.equal(rx.le.sph, '-1.00');
  assert.equal(rx.source, 'Test No 1024');
  assert.equal(rx.remarks, 'RE Prism 1 BU');
  // Saved bill (API) — round-trips through the save payload and edit mode
  const saved = prescriptionPayload(grid, { testNo: '1024' });
  assert.equal(saved.source, 'Test No 1024');
  rx = prescriptionFromDoc({ prescription: saved, items: [{ item_type: 'LENS', display_name: 'SV 1.56 HMC' }] });
  assert.equal(rx.re.axis, '180');
  assert.equal(rx.lens, 'SV 1.56 HMC');
  assert.equal(gridFromPrescription(saved).baseOD, 'BU');
  assert.deepEqual(prescriptionPayload({ sphOD: '', notes: 'x' }), {}, 'empty grid saves nothing');
  // Lens line Rx only
  rx = prescriptionFromDoc({ items: [{ lens_details: { rx: { re: { sph: '+1.00' }, le: {} }, rx_source: 'Prescription grid' } }] });
  assert.equal(rx.re.sph, '+1.00');
  // Nothing on record: blank cells, never placeholders
  rx = prescriptionFromDoc({ rxData: { sphOD: '—', cylOD: 'null' } });
  assert.equal(rx.re.sph, '');
  assert.equal(rx.re.cyl, '');
  // Which documents print it
  assert.ok(wantsPrescriptionBox('SALES_INVOICE', { docType: 'Order' }));
  assert.ok(wantsPrescriptionBox('ORDER_BILL', {}));
  assert.ok(!wantsPrescriptionBox('SALES_INVOICE', { docType: 'Quotation' }));
  assert.ok(!wantsPrescriptionBox('WHOLESALE_BILL', {}));
  assert.ok(!wantsPrescriptionBox('PURCHASE_BILL', {}));
});

test('prescription box prints on orders / invoices in both engines, blank when no Rx, before the items', async () => {
  const { renderBillHtml } = await import('../renderBillHtml.js');
  const doc = { invoice_number: 'ORD-7', document_type: 'ORDER', net_amount: '100', items: [{ name: 'Frame', qty: 1, price: 100, total: 100 }] };
  const blankModel = toBillModel(doc, 'SALES_INVOICE');
  assert.ok(blankModel.prescription, 'order carries a (blank) prescription');
  for (const tpl of PRESET_TEMPLATES) {
    const html = tpl.config?.schema === 2 ? renderVisualBillHtml(tpl, blankModel, opts).html : renderBillHtml(tpl, blankModel);
    assert.ok(html.includes('data-rx-box'), `${tpl.name}: box printed`);
    assert.ok(/IPD \/ PD|>PD</.test(html) && html.includes('Lens Type / Remarks'), `${tpl.name}: headers`);
    assert.ok(!/undefined|null<\/td>|>—</.test(html.slice(html.indexOf('data-rx-box'), html.indexOf('data-rx-box') + 1500)), `${tpl.name}: blank cells`);
    if (tpl.config?.schema !== 2) assert.ok(html.indexOf('data-rx-box') < html.indexOf('class="sec items'), `${tpl.name}: above the items`);
  }
  const filled = toBillModel({ ...doc, rxData: { sphOD: '-2.25', axisOD: '90' } }, 'ORDER_BILL');
  const v = renderVisualBillHtml(A4(blankConfig()), filled, opts);
  assert.ok(v.html.includes('>-2.25<') && v.html.includes('>90<'));
  assert.ok(v.layout.rxH > 10, 'space reserved for the box');
  assert.ok(v.layout.pages[0].table.top >= v.layout.rxH, 'items start below the box');
  // Quotations and purchases print no box
  assert.ok(!renderBillHtml(PRESET_TEMPLATES[0], toBillModel({ ...doc, document_type: 'QUOTATION' }, 'QUOTATION')).includes('data-rx-box'));
  assert.ok(!renderBillHtml(PRESET_TEMPLATES[0], toBillModel({ invoice_number: 'PE-1', items: [] }, 'PURCHASE_BILL')).includes('data-rx-box'));
});

test('Show Prescription OFF: no box in either engine, nothing else changes; sunglasses-only default', async () => {
  const { renderBillHtml } = await import('../renderBillHtml.js');
  const { withPrescriptionVisibility, defaultShowPrescription, HIDE_PRESCRIPTION_FLAG } = await import('../prescriptionBox.js');
  const doc = {
    invoice_number: 'INV-9', document_type: 'INVOICE', customer_name: 'Asha', net_amount: '1180', paid_amount: '500',
    prescription: { re: { sph: '-1.25' }, le: { sph: '-1.00' } },
    items: [{ name: 'Polarized Aviator', category_name: 'Sunglasses', qty: 1, price: 1000, tax_amount: 180, total: 1180 }],
  };
  const off = withPrescriptionVisibility(doc, false);
  assert.equal(off[HIDE_PRESCRIPTION_FLAG], true);
  assert.equal(doc[HIDE_PRESCRIPTION_FLAG], undefined, 'the source document is never modified');
  assert.equal(withPrescriptionVisibility(off, true)[HIDE_PRESCRIPTION_FLAG], undefined);
  const on = toBillModel(doc, 'SALES_INVOICE');
  const hidden = toBillModel(off, 'SALES_INVOICE');
  assert.ok(on.prescription && hidden.prescription === null);
  // Same totals, customer and lines: only the box goes.
  const same = (m) => ({ ...m, prescription: null, document: { ...m.document, printedAt: '' } });
  assert.deepEqual(same(hidden), same(on));
  for (const tpl of PRESET_TEMPLATES) {
    const visual = tpl.config?.schema === 2;
    const html = visual ? renderVisualBillHtml(tpl, hidden, opts).html : renderBillHtml(tpl, hidden);
    assert.ok(!html.includes('data-rx-box') && !html.includes('data-band="prescription"'), `${tpl.name}: no box, no heading`);
    if (visual) assert.equal(renderVisualBillHtml(tpl, hidden, opts).layout.rxH, 0, `${tpl.name}: no space reserved`);
  }
  // Detailed Rx documents (Lens Order / Order + Rx / Prescription) always keep it.
  assert.ok(toBillModel(off, 'ORDER_RX').prescription);
  // Defaults
  assert.equal(defaultShowPrescription(doc), false, 'sunglasses only -> OFF');
  assert.equal(defaultShowPrescription({ items: [{ display_name: 'RB Sunglass Frame 3025', category: 'FRAME' }, { item_type: 'SERVICE', name: 'Fitting' }] }), false, 'sunglass frame + service -> OFF');
  assert.equal(defaultShowPrescription({ items: [{ name: 'Titan 1234', category_name: 'Frames' }] }), false, 'frame only -> OFF');
  assert.equal(defaultShowPrescription({ items: [{ name: 'Titan 1234', category: 'Spectacle Frame' }, { name: 'Aviator', category: 'Sunglasses' }] }), false, 'frame + sunglasses, no lens -> OFF');
  assert.equal(defaultShowPrescription({ items: [{ name: 'Titan 1234', category: 'Frames' }, { name: 'SV 1.56', category_name: 'Prescription Lenses', selling_unit: 'PAIR' }] }), true, 'mixed frame + lens -> ON');
  assert.equal(defaultShowPrescription({ items: [{ name: 'Titan 1234', category: 'Frames', power: 'RE -1.00 / LE -1.25' }] }), true, 'frame with line power -> ON');
  assert.equal(defaultShowPrescription({ items: [{ name: 'Lens Cleaner', category: 'Accessories' }] }), true, 'unidentified product keeps the existing box');
  assert.equal(defaultShowPrescription({ items: [{ name: 'Frame Repair', item_type: 'PRODUCT' }] }), true, 'a product NAME saying frame is not enough');
  // The switch is offered on a Tax Invoice only — Orders / Quotations print as before.
  const { offersPrescriptionToggle } = await import('../prescriptionBox.js');
  assert.equal(offersPrescriptionToggle('SALES_INVOICE', { invoice_number: 'INV-1', document_type: 'INVOICE' }), true);
  assert.equal(offersPrescriptionToggle('SALES_INVOICE', { invoice_number: 'ORD-1', document_type: 'ORDER' }), false);
  assert.equal(offersPrescriptionToggle('SALES_INVOICE', { invoiceNumber: 'ORD-2026-0004' }), false);
  assert.equal(offersPrescriptionToggle('SALES_INVOICE', { documentType: 'Quotation' }), false);
  assert.equal(offersPrescriptionToggle('SALES_INVOICE', { documentType: 'Invoice' }), true);
  assert.equal(defaultShowPrescription({ items: [{ name: 'Aviator', category: 'Sunglasses' }, { item_type: 'LENS', name: 'SV 1.56' }] }), true, 'mixed with a lens -> ON');
  assert.equal(defaultShowPrescription({ items: [{ name: 'Power Sunglass', category: 'Sunglasses', power: 'RE -1.00' }] }), true, 'powered sunglass -> ON');
  assert.equal(defaultShowPrescription({ items: [] }), true);
});

// ---------------------------------------------------------------------------
// Optical order / prescription prints (Lens Order Confirmation, Order + Rx, Prescription)
// ---------------------------------------------------------------------------

test('detailed Rx: extras round-trip New Sale -> Invoice.prescription -> print, both engines', async () => {
  const { prescriptionPayload, prescriptionFromDoc, extrasFromPrescription, modelPrescriptionBox } = await import('../prescriptionBox.js');
  const { renderBillHtml } = await import('../renderBillHtml.js');
  const grid = { sphOD: '-1.25', cylOD: '-0.50', axisOD: '180', addOD: '+2.00', prismOD: '1', baseOD: 'UP', sphOS: '-1.00' };
  const extras = { prescriptionDate: '2026-12-10', doctorName: 'Opt. A. Kumar', nearPd: '60', distancePd: '63',
    nextReviewDate: '2027-12-10', notes: 'Computer use' };
  const saved = prescriptionPayload(grid, { testNo: '1024', extras });
  assert.equal(saved.doctor_name, 'Opt. A. Kumar');
  assert.equal(saved.near_pd, '60');
  assert.deepEqual(extrasFromPrescription(saved).nextReviewDate, '2027-12-10');
  const doc = { invoice_number: 'ORD-9', document_type: 'ORDER', order_status: 'ORDER_CONFIRMED', net_amount: '1000',
    paid_amount: '400', customer_name: 'Asha', prescription: saved, items: [{ name: 'Frame', qty: 1, total: 1000 }] };
  for (const type of ['LENS_ORDER', 'ORDER_RX', 'PRESCRIPTION']) {
    const model = toBillModel(doc, type);
    const box = modelPrescriptionBox(model);
    assert.ok(box.includes('data-rx-detailed'), `${type}: detailed box`);
    ['PRISM', 'BASE', 'Near PD', 'Opt. A. Kumar', '10-12-2026', '10-12-2027', 'Computer use', '>UP<'].forEach((t) => {
      assert.ok(box.includes(t), `${type}: ${t}`);
    });
    for (const tpl of PRESET_TEMPLATES) {
      const html = tpl.config?.schema === 2 ? renderVisualBillHtml(tpl, model, opts).html : renderBillHtml(tpl, model);
      assert.ok(html.includes('data-rx-detailed'), `${type} / ${tpl.name}: printed`);
    }
  }
  assert.equal(toBillModel(doc, 'LENS_ORDER').document.orderStatus, 'Order Confirmed');
  assert.equal(toBillModel(doc, 'LENS_ORDER').document.title, 'LENS ORDER CONFIRMATION');
  // Prescription print: no lines, no money.
  const rx = toBillModel(doc, 'PRESCRIPTION');
  assert.equal(rx.items.length, 0);
  assert.equal(rx.totals.grandTotal, null);
  assert.equal(rx.document.date, '2026-12-10');
  assert.equal(rx.document.salesperson, 'Opt. A. Kumar');
  // The compact box on invoices / order bills is unchanged.
  assert.ok(!modelPrescriptionBox(toBillModel(doc, 'ORDER_BILL')).includes('data-rx-detailed'));
  // A Prescription History record prints by itself.
  const record = { kind: 'RECORD', customer_name: 'Asha', customer_code: 'P-1001', prescription_date: '2025-01-05',
    re: { sph: '+1.00', axis: '' }, le: { sph: '+1.25' }, distance_pd: '62', doctor_name: 'Dr. Rao', invoice_number: 'INV-5' };
  const rm = toBillModel(record, 'PRESCRIPTION');
  assert.equal(rm.party.name, 'Asha');
  assert.equal(rm.party.code, 'P-1001');
  assert.equal(rm.prescription.re.sph, '+1.00');
  assert.equal(rm.prescription.distancePd, '62');
  assert.equal(rm.document.number, 'INV-5');
  assert.equal(prescriptionFromDoc(record).doctor, 'Dr. Rao');
  // 2026-12-16: a Prescription printed from an order names the order (Order No row); a record
  // without a source type and an invoice without an order stay blank (row hidden).
  assert.equal(rx.document.orderNumber, 'ORD-9');
  assert.equal(rm.document.orderNumber, '');
  assert.equal(toBillModel({ ...doc, document_type: 'INVOICE', invoice_number: 'INV-77' }, 'PRESCRIPTION').document.orderNumber, '');
  assert.equal(toBillModel({ ...doc, document_type: 'INVOICE', invoice_number: 'INV-78', order_number: 'ORD-9' }, 'PRESCRIPTION').document.orderNumber, 'ORD-9');
  assert.equal(toBillModel({ ...record, document_type: 'ORDER', invoice_number: 'ORD-31' }, 'PRESCRIPTION').document.orderNumber, 'ORD-31');
});

// ---------------------------------------------------------------------------
// Eye test / prescription documents in the designer (clinical block)
// ---------------------------------------------------------------------------
import { clinicalFallbackTemplate } from '../clinicalPresets.js';
import { defaultClinicalConfig, normalizeClinical } from '../clinicalBlock.js';
import { CLINICAL_FAMILY, DOC_TYPE_LABELS } from '../billFields.js';

const EXAM_VISIT = {
  __exam: true, id: 'P-2001_41', date: '2026-12-10', testNo: '41', patientId: 'P-2001', name: 'Anitha Raghavan',
  phone: '9847012345', age: '46', gender: 'Female', doctor: 'Opt. Rahul Menon', diagnosis: 'Presbyopia',
  subjectiveRefraction: { od: { sph: '-1.25', cyl: '-0.50', axis: '180', va: '6/6' }, os: { sph: '-1.50', cyl: '', axis: '', va: '' }, nearAdd: '+1.75', pd: '62' },
  diagnosisData: { testNo: '41', primary: 'Presbyopia', advice: 'Progressive lenses full time', nextReviewDate: '2027-06-10' },
};
const CLIN_TYPES = ['EYE_TEST_REPORT', 'CLINICAL_EXAM', 'PRESCRIPTION', 'EYE_TEST_RX'];

test('clinical doc types: labelled, in the clinical family, fallback templates compatible', () => {
  for (const t of CLIN_TYPES) {
    assert.ok([...CLINICAL_FAMILY].includes(t), t);
    assert.ok(DOC_TYPE_LABELS[t], t);
    const tpl = clinicalFallbackTemplate(t);
    assert.ok(compatibleDocTypes(tpl.config).includes(t), `${t} fallback compatible`);
    assert.ok(!compatibleDocTypes(tpl.config).includes('SALES_INVOICE'), 'clinical layout not offered to invoices');
  }
  assert.equal(incompatibilityReason(blankConfig(), 'EYE_TEST_REPORT') !== '', true, 'invoice layout refused for eye test');
});

test('clinical print: saved values only, blanks stay blank (no fabricated 0.00 / 6/6 / PD 63)', () => {
  for (const t of CLIN_TYPES) {
    const m = toBillModel(EXAM_VISIT, t, { company: { name: 'Vision Care' }, branding: {} });
    assert.equal(m.patient.name, 'Anitha Raghavan');
    const { html, layout } = renderVisualBillHtml(clinicalFallbackTemplate(t), m, opts);
    assert.equal(layout.pages.length, 1, `${t} fits one A4 page`);
    assert.ok(html.includes('-1.25') && html.includes('-0.50'), `${t} prints OD power`);
    assert.ok(!html.includes('0.00'), `${t} invents no 0.00`);
    assert.ok(!/\b63\b/.test(html), `${t} invents no PD 63`);
    assert.ok(html.includes('data-band="clinical"'), `${t} clinical band drawn`);
  }
});

test('clinical block: hidden / renamed fields honoured; unknown keys survive normalise', () => {
  const cfg = defaultClinicalConfig('PRESCRIPTION');
  const n = normalizeClinical(JSON.parse(JSON.stringify(cfg)));
  assert.deepEqual(n.sections.map((s) => s.key), cfg.sections.map((s) => s.key));
  const tpl = clinicalFallbackTemplate('PRESCRIPTION');
  const clin = tpl.config.bands.clinical;
  clin.rxColumns = clin.rxColumns.map((c) => (c.key === 'axis' ? { ...c, visible: false } : c.key === 'sph' ? { ...c, label: 'Sphere' } : c));
  const m = toBillModel(EXAM_VISIT, 'PRESCRIPTION', { company: { name: 'Vision Care' }, branding: {} });
  const { html } = renderVisualBillHtml(tpl, m, opts);
  assert.ok(html.includes('Sphere'), 'renamed column label printed');
  assert.ok(!html.includes('>180<'), 'hidden AXIS column not printed');
  // An eye-test visit has no order: the Order No row is hidden, Test No still printed.
  assert.ok(!html.includes('Order No'), 'no Order No row on an eye-test Rx');
  assert.ok(html.includes('Test No'), 'Test No row printed');
  // The same Prescription template printed from an order shows its number.
  const fromOrder = toBillModel({ invoice_number: 'ORD-2026-0004', document_type: 'ORDER', customer_name: 'Asha',
    prescription: { re: { sph: '-1.00' }, le: { sph: '-1.25' }, prescription_date: '2026-12-16' }, items: [] }, 'PRESCRIPTION',
  { company: { name: 'Vision Care' }, branding: {} });
  const orderHtml = renderVisualBillHtml(clinicalFallbackTemplate('PRESCRIPTION'), fromOrder, opts).html;
  assert.ok(orderHtml.includes('Order No') && orderHtml.includes('ORD-2026-0004'), 'Order No row printed for an order');
});

test('clinical print: A4 / A5, portrait / landscape all lay out without overflow', () => {
  for (const [paper_size, orientation] of [['A4', 'portrait'], ['A4', 'landscape'], ['A5', 'portrait'], ['A5', 'landscape']]) {
    const tpl = { ...clinicalFallbackTemplate('EYE_TEST_RX'), paper_size, orientation };
    const m = toBillModel(EXAM_VISIT, 'EYE_TEST_RX', { company: { name: 'Vision Care' }, branding: {} });
    const { layout } = renderVisualBillHtml(tpl, m, opts);
    assert.ok(layout.pages.length >= 1, `${paper_size} ${orientation}`);
  }
});
