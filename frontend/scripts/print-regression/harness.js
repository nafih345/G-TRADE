// Browser half of the print regression run (bundled by run.mjs, executed in headless Chrome inside
// a page that carries the app's own global CSS — so a measurement leak would show up here).
// For every template × scenario it renders the REAL print document (same code as printBill), then
// checks it in a clean frame = the print window: rows measured vs rendered, boxes still clipped
// after the fit guard, items overrunning their page. Emits the documents for PDF printing.
import { layoutBill, renderVisualBillHtml, PX_PER_MM } from '../../src/billing/renderBillLayout.js';
import { renderBillHtml } from '../../src/billing/renderBillHtml.js';
import { PRESET_TEMPLATES } from '../../src/billing/templatePresets.js';
import { sampleBillModel } from '../../src/billing/sampleModels.js';
import presets from './fixtures/visual-presets.json';
import { SCENARIOS, PRESET_DOC } from './scenarios.js';

function waitReady(win, ms = 8000) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const poll = () => {
      const r = win.__gtradePrintReport;
      if (r && r.ready) return resolve(r);
      if (Date.now() - t0 > ms) return resolve(r || null);
      return setTimeout(poll, 50);
    };
    poll();
  });
}

async function inspect(html, layout) {
  const f = document.createElement('iframe');
  f.style.cssText = 'position:absolute;left:-9000px;width:1600px;height:1200px;border:0';
  document.body.appendChild(f);
  const d = f.contentDocument; d.open(); d.write(html); d.close();
  const report = await waitReady(f.contentWindow);
  const out = { ready: !!report?.ready, overflowFixed: report?.overflowFixed?.length || 0, overflowLeft: report?.overflowLeft?.length || 0, rowDeltaMaxMm: 0, overflowPages: 0 };
  if (layout) {
    const actual = [...d.querySelectorAll('.bd-items tbody > tr')].map((r) => r.getBoundingClientRect().height / PX_PER_MM);
    layout.measured.rows.forEach((h, i) => { if (actual[i] !== undefined) out.rowDeltaMaxMm = Math.max(out.rowDeltaMaxMm, Math.abs(actual[i] - h)); });
    out.rowDeltaMaxMm = Math.round(out.rowDeltaMaxMm * 100) / 100;
    d.querySelectorAll('.bd-page').forEach((p) => {
      const items = p.querySelector('.bd-items'); if (!items) return;
      const top = items.getBoundingClientRect().top; const bottom = items.getBoundingClientRect().bottom;
      const below = [...p.querySelectorAll('.bd-band')].map((b) => b.getBoundingClientRect().top).filter((t) => t >= top + 1);
      if (bottom > Math.min(p.querySelector('.bd-content').getBoundingClientRect().bottom, ...below) + 1) out.overflowPages += 1;
    });
  }
  f.remove();
  return out;
}

(async () => {
  const cases = [];
  for (const p of presets) {
    const docType = PRESET_DOC[p.id] || 'SALES_INVOICE';
    for (const sc of SCENARIOS) {
      if (sc.docTypes && !sc.docTypes.includes(docType) && !sc.presets?.includes(p.id)) continue;
      if (sc.presets && !sc.presets.includes(p.id)) continue;
      const model = sc.build(sampleBillModel, docType);
      const layout = layoutBill(p, model, {});
      const { html } = renderVisualBillHtml(p, model, {});
      cases.push({ id: `visual/${p.id}/${sc.id}`, engine: 'visual', pages: layout.pages.length, html, check: await inspect(html, layout) });
    }
  }
  for (const t of PRESET_TEMPLATES) {
    for (const sc of SCENARIOS.filter((s) => s.legacy)) {
      const model = sc.build(sampleBillModel, 'SALES_INVOICE');
      const html = renderBillHtml(t, model, {});
      cases.push({ id: `legacy/${t.template_type}/${sc.id}`, engine: 'legacy', pages: null, html, check: await inspect(html, null) });
    }
  }
  const out = document.createElement('pre');
  out.id = 'out';
  out.textContent = `RESULT${JSON.stringify(cases)}END`;
  document.body.innerHTML = '';
  document.body.appendChild(out);
})();
