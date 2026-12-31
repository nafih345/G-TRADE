// Bill designer: resizing, rotation, picture colours, invoice import and the PDF writer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resizeBox, sizePatch, isAspectLocked, fitBoxToPicture, normalizeAngle, pointerAngle, rotatedBounds, effectiveDpi } from '../elementGeometry.js';
import { applyLook, cleanLook, removeEdgeBackground, visibleBounds } from '../imageLook.js';
import { storeAsset, templatePictures } from '../assetStore.js';
import {
  buildImportedConfig, fontFor, guessTable, joinRuns, paperFor, pictureSize, recordedDensity, suggestFields,
} from '../importLayout.js';
import { jpegPagesToPdf } from '../jpegPdf.js';
import { alignElements, blankConfig, createElement } from '../billLayout.js';
import { itemsBox, layoutBill, renderVisualBillHtml } from '../renderBillLayout.js';
import { sampleBillModel } from '../sampleModels.js';
import { compatibleDocTypes } from '../billFields.js';
import { resolveTemplate } from '../billingContext.js';

const A4 = (config, extra = {}) => ({ paper_size: 'A4', orientation: 'portrait', margins: { top: 10, right: 10, bottom: 10, left: 10 }, config, ...extra });
const near = (a, b, tol = 0.03) => assert.ok(Math.abs(a - b) <= tol, `${a} is not near ${b}`);

test('resize: every handle keeps the opposite side, no maximum, proportions locked or free', () => {
  const o = { x: 10, y: 10, w: 40, h: 20 };
  const big = resizeBox(o, 'se', 400, 0, { lock: true });
  assert.deepEqual(big, { x: 10, y: 10, w: 440, h: 220 });
  const small = resizeBox(o, 'se', -39.9, -19.9, { lock: true, min: 1 });
  near(small.w / small.h, 2, 0.02);
  assert.ok(small.h >= 1);
  for (const h of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) near(resizeBox(o, h, 6, 6, { lock: true }).w / resizeBox(o, h, 6, 6, { lock: true }).h, 2, 0.02);
  const free = resizeBox(o, 'e', 10, 50);
  assert.deepEqual(free, { x: 10, y: 10, w: 50, h: 20 });
  const nw = resizeBox(o, 'nw', -5, -5);
  assert.deepEqual([nw.x + nw.w, nw.y + nw.h], [50, 30]);
});

test('resize of a rotated element keeps the opposite corner still on the page', () => {
  const o = { x: 10, y: 10, w: 40, h: 20, rotation: 30 };
  const corner = (b) => {
    const t = (30 * Math.PI) / 180;
    const cx = b.x + b.w / 2; const cy = b.y + b.h / 2;
    return [cx + (-b.w / 2) * Math.cos(t) - (-b.h / 2) * Math.sin(t), cy + (-b.w / 2) * Math.sin(t) + (-b.h / 2) * Math.cos(t)];
  };
  const n = resizeBox(o, 'se', 12, 9);
  near(corner(n)[0], corner(o)[0]);
  near(corner(n)[1], corner(o)[1]);
});

test('width / height typing, aspect default, fit box, angles, dpi', () => {
  const logo = { type: 'logo', w: 40, h: 20, x: 0, y: 0 };
  assert.equal(isAspectLocked(logo), true);
  assert.equal(isAspectLocked({ ...logo, lockAspect: false }), false);
  assert.equal(isAspectLocked({ type: 'text' }), false);
  assert.deepEqual(sizePatch(logo, 'w', 160), { w: 160, h: 80 });
  assert.deepEqual(sizePatch({ ...logo, lockAspect: false }, 'w', 160), { w: 160 });
  assert.deepEqual(fitBoxToPicture({ x: 0, y: 0, w: 40, h: 40 }, 200, 100), { x: 0, y: 10, w: 40, h: 20 });
  assert.equal(normalizeAngle(270), -90);
  assert.equal(pointerAngle(0, 0, 10, 0), 90);
  assert.equal(pointerAngle(0, 0, 9, 1, 15), 90);
  near(rotatedBounds({ x: 0, y: 0, w: 40, h: 20, rotation: 90 }).w, 20);
  assert.equal(effectiveDpi(1000, 500, 25.4, 12.7), 1000);
});

test('one element aligns inside its section, up and down too', () => {
  const [e] = alignElements([{ id: 'a', x: 5, y: 5, w: 10, h: 10 }], ['a'], 'bottom', 190, 50);
  assert.equal(e.y, 40);
  assert.equal(alignElements([{ id: 'a', x: 5, y: 5, w: 10, h: 10 }], ['a'], 'vcenter', 190, 50)[0].y, 20);
});

// 4 × 1 picture: transparent, black, white, transparent
const px = () => new Uint8ClampedArray([9, 9, 9, 0, 0, 0, 0, 255, 255, 255, 255, 255, 9, 9, 9, 0]);

test('colours follow the visible logo and never touch transparency', () => {
  const alpha = (d) => [d[3], d[7], d[11], d[15]];
  for (const look of [{ mode: 'solid', color: '#ff0000' }, { mode: 'tint', color: '#ff0000' }, { mode: 'linear', stops: [{ at: 0, color: '#ff0000' }, { at: 100, color: '#0000ff' }], angle: 90 }, { mode: 'radial' }, { grayscale: 1, brightness: 1.2 }]) {
    assert.deepEqual(alpha(applyLook(px(), 4, 1, look)), [0, 255, 255, 0]);
  }
  const solid = applyLook(px(), 4, 1, { mode: 'solid', color: '#ff0000' });
  assert.deepEqual([...solid.slice(4, 7)], [255, 0, 0]);
  // The gradient spans the visible pixels: left one red-ish, right one blue-ish.
  const g = applyLook(px(), 4, 1, { mode: 'linear', stops: [{ at: 0, color: '#ff0000' }, { at: 100, color: '#0000ff' }], angle: 90 });
  assert.ok(g[4] > g[6] && g[10] > g[8]);
  assert.deepEqual(visibleBounds(px(), 4, 1), { x: 1, y: 0, w: 2, h: 1 });
  // Tint keeps white white.
  assert.deepEqual([...applyLook(px(), 4, 1, { mode: 'tint', color: '#ff0000' }).slice(8, 11)], [255, 255, 255]);
});

test('nothing set = original picture; plain background can be removed, the inside stays', () => {
  assert.equal(cleanLook({ mode: 'original', brightness: 1, grayscale: 0 }), null);
  // 5 × 5 white square with a black ring and a white middle
  const n = 5; const d = new Uint8ClampedArray(n * n * 4).fill(255);
  for (let y = 1; y < 4; y += 1) for (let x = 1; x < 4; x += 1) if (x !== 2 || y !== 2) { const i = (y * n + x) * 4; d[i] = 0; d[i + 1] = 0; d[i + 2] = 0; }
  removeEdgeBackground(d, n, n, 12);
  assert.equal(d[3], 0);
  assert.equal(d[(2 * n + 2) * 4 + 3], 255);
});

const LOGO = 'data:image/png;base64,iVBORw0KGgo=';
test('print: rotation, stretch, opacity, shadow, page picture, own logo, table place', () => {
  storeAsset('asset:11111111-1111-4111-8111-111111111111', { dataUrl: LOGO, width: 100, height: 100 });
  const cfg = blankConfig();
  cfg.page.bgImage = { src: 'asset:11111111-1111-4111-8111-111111111111', pages: 'all', opacity: 0.5 };
  cfg.bands.items.left = 20; cfg.bands.items.width = 100;
  cfg.bands.header.elements.push({ ...createElement('logo'), id: 'lg', x: 0, y: 0, w: 180, h: 38, rotation: 15, fit: 'fill', opacity: 0.6, src: 'asset:11111111-1111-4111-8111-111111111111', style: { shadow: { x: 1, y: 1, blur: 2, color: '#ff0000', opacity: 1 } } });
  const { html, layout } = renderVisualBillHtml(A4(cfg), sampleBillModel('SALES_INVOICE'), {});
  assert.match(html, /transform:rotate\(15deg\)/);
  assert.match(html, /object-fit:fill/);
  assert.match(html, /drop-shadow\(1mm 1mm 2mm #ff0000ff\)/);
  assert.match(html, /<img class="bd-page-pic"[^>]*opacity:0.5/);
  assert.match(html, /left:20mm;width:100mm/);
  assert.ok(layout.warnings.some((w) => /dots per inch/.test(w.message)), 'enlarged beyond its resolution');
  assert.deepEqual(itemsBox({}, 190), { left: 0, width: 190 });
  assert.equal(templatePictures(cfg, '').length, 2);
});

test('branch choice comes before the company choice', () => {
  const t = (id) => ({ id, is_active: true, config: blankConfig() });
  const ctx = { templates: [t('a'), t('b')], assignments: [{ document_type: 'SALES_INVOICE', template: 'a', branch_template: 'b' }], settings: { use_single_template: true, single_template: 'a' } };
  assert.equal(resolveTemplate('SALES_INVOICE', ctx).id, 'b');
  assert.equal(resolveTemplate('SALES_INVOICE', { ...ctx, assignments: [{ document_type: 'SALES_INVOICE', template: 'a' }] }).id, 'a');
});

// ---- import -------------------------------------------------------------------------------------
const P = (str, x, base, extra = {}) => ({ str, x, base, w: str.length * 1.8, size: 10, bold: false, italic: false, family: 'Arial', ...extra });
const PIECES = [
  P('OLD SHOP', 12, 20, { size: 18, bold: true, w: 40 }), P('GSTIN: 32AAAAA0000A1Z5', 12, 28),
  P('Invoice No: INV-77', 140, 20), P('Date:', 140, 27), P('01-02-2025', 160, 27),
  P('Bill To', 12, 45), P('Mr Old Customer', 12, 51),
  P('S.No', 12, 80), P('Description', 30, 80), P('Qty', 110, 80), P('Rate', 130, 80), P('Amount', 170, 80),
  P('1', 12, 88), P('Old frame', 30, 88), P('900.00', 170, 88),
  P('Sub Total', 130, 190), P('900.00', 175, 190), P('Grand Total', 130, 198), P('945.00', 175, 198), P('Thank you, come again', 80, 280),
];
const PAGE = { w: 210, h: 297 };

test('import: runs, table area and ERP field suggestions', () => {
  const runs = joinRuns([...PIECES, P('Split', 60, 120, { w: 9 }), P('word', 70, 120)]);
  assert.ok(runs.some((r) => r.str === 'Split word'));
  const table = guessTable(runs, PAGE);
  assert.equal(table.found, true);
  assert.ok(table.top < 80 && table.top > 70 && table.bottom < 190 && table.bottom > 180);
  const s = suggestFields(runs, table);
  const by = (str) => s[runs.find((r) => r.str === str).id];
  assert.deepEqual(by('Invoice No: INV-77'), { field: 'document.number', prefix: 'Invoice No: ' });
  assert.equal(by('01-02-2025').field, 'document.date');
  assert.equal(by('GSTIN: 32AAAAA0000A1Z5').field, 'company.gstin');
  assert.equal(by('Mr Old Customer').field, 'party.name');
  assert.equal(by('945.00').field, 'totals.grandTotal');
  assert.equal(by('Thank you, come again'), undefined);
  assert.equal(guessTable([], PAGE).found, false);
});

test('import: builds a printable template; removed, replaced and old table text never prints', () => {
  const runs = joinRuns(PIECES);
  const table = guessTable(runs, PAGE);
  const hints = suggestFields(runs, table);
  const texts = runs.map((r) => ({ ...r, action: r.str === 'OLD SHOP' ? 'remove' : hints[r.id] ? 'field' : 'keep', ...(hints[r.id] || {}) }));
  const cfg = buildImportedConfig({ page: PAGE, table, texts, covers: [{ x: 10, y: 10, w: 40, h: 15, logo: true }], bg: 'asset:11111111-1111-4111-8111-111111111111', source: { asset: 'asset:11111111-1111-4111-8111-111111111111', name: 'old.pdf', page: 1, mode: 'text' } });
  assert.ok(compatibleDocTypes(cfg).includes('SALES_INVOICE'));
  const model = sampleBillModel('SALES_INVOICE');
  const { html, layout } = renderVisualBillHtml({ ...A4(cfg), margins: { top: 0, right: 0, bottom: 0, left: 0 } }, model, {});
  for (const old of ['OLD SHOP', 'INV-77', 'Old frame', 'Mr Old Customer', '945.00', '32AAAAA0000A1Z5']) assert.ok(!html.includes(old), `${old} must not print`);
  assert.ok(html.includes(model.document.number) && html.includes(model.party.name) && html.includes('Thank you, come again'));
  assert.equal(layout.pages.length, 1);
  assert.ok(layout.warnings.some((w) => /print the same on every bill/.test(w.message)));
  assert.equal(layoutBill({ ...A4(cfg), margins: { top: 0, right: 0, bottom: 0, left: 0 } }, sampleBillModel('SALES_INVOICE', { itemCount: 40 }), {}).pages.length > 1, true);
});

test('import: paper detection, picture density, fonts', () => {
  assert.equal(paperFor(209.9, 297.1).paper_size, 'A4');
  assert.deepEqual([paperFor(210, 148).paper_size, paperFor(210, 148).orientation], ['A5', 'landscape']);
  assert.equal(paperFor(100, 200).custom_width_mm, 100);
  const png = new Uint8Array(60);
  png.set([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 9, 0x70, 0x48, 0x59, 0x73, 0, 0, 0x2e, 0x23, 0, 0, 0x2e, 0x23, 1]);
  near(recordedDensity(png).x, 11.811, 0.001);
  assert.deepEqual(pictureSize(1748, 2480, { x: 11.811, y: 11.811 }).certain, true); // 300 dpi A5
  assert.deepEqual(pictureSize(1240, 1754, { x: 2.83, y: 2.83 }), { w: 210, h: 297, certain: false });
  assert.match(fontFor('ABCDEF+TimesNewRomanPS-BoldMT'), /Times/);
  assert.match(fontFor('', 'monospace'), /Courier/);
});

test('PDF writer: offsets, page size and picture bytes', () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
  const out = jpegPagesToPdf([{ jpeg, width: 10, height: 14, widthMm: 210, heightMm: 297 }, { jpeg, width: 10, height: 14, widthMm: 80, heightMm: 120 }], { title: 'Bill ₹' });
  const text = Buffer.from(out).toString('latin1');
  assert.match(text, /MediaBox\[0 0 595.28 841.89\]/);
  assert.match(text, /\/Count 2/);
  const start = Number(/startxref\n(\d+)/.exec(text)[1]);
  assert.equal(text.slice(start, start + 4), 'xref');
  const first = Number(/xref\n0 \d+\n0000000000 65535 f \n(\d{10})/.exec(text)[1]);
  assert.equal(text.slice(first, first + 7), '1 0 obj');
});
