// The Prescription box printed on retail Sales Orders and Invoices.
//
// Same grid as the Eye Test's printed Clinical Record (utils/eyeTestBill.js → "Examination /
// Prescription"): one row per eye, RE (OD) then LE (OS), under SPH / CYL / AXIS / VA / ADD, with
// the same 1px #94a3b8 cell borders and #e2e8f0 header. A bill adds PD as a column and a
// "Lens Type / Remarks" row, because those are what the lab and the customer read off a bill.
//
// The box always prints on these documents. With no prescription on record its value cells stay
// blank (never "—", "null" or a made-up 0.00), so it can be filled in by hand.
//
// Where the values come from, first found wins:
//   1. doc.rxData        — New Sale's prescription grid (a sale just completed / Show Bill)
//   2. doc.prescription  — the saved bill's Rx from the API (stored with the bill, else what the
//                          backend resolved: linked eye test → lens-line Rx → latest eye test →
//                          the customer's own Rx; see backend apps/sales/invoice_prescription.py)
//   3. a lens line's own Rx (lens_details.rx / lens.rx)
//
// Pure module (no DOM / React): both bill engines and `node --test` import it.
import { salesDocKind } from '../utils/salesReceipt.js';

const EYE_KEYS = ['sph', 'cyl', 'axis', 'va', 'add', 'pd'];
// Optical order / prescription prints carry the FULL prescription (prism, base, near / distance
// PD, doctor, Rx date, next review, notes) — see prescriptionBoxHtml({ detailed }).
export const DETAILED_RX_TYPES = ['LENS_ORDER', 'ORDER_RX', 'PRESCRIPTION'];
const EXTRA_KEYS = ['distancePd', 'nearPd', 'doctor', 'date', 'nextReview', 'notes'];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clean = (v) => {
  if (v === undefined || v === null) return '';
  const s = String(v).trim();
  // Placeholders older screens saved in place of "no value".
  return /^(?:[-–—]+|null|undefined|n\/?a)$/i.test(s) ? '' : s;
};
const emptyEye = () => Object.fromEntries(EYE_KEYS.map((k) => [k, '']));

/** Retail documents that print the box: Sales Orders and Invoices (not quotations, wholesale,
 *  purchases or returns). New Sale prints orders under SALES_INVOICE, so the kind decides. */
export function wantsPrescriptionBox(documentType, doc = {}) {
  const t = String(documentType || '').toUpperCase();
  if (t === 'ORDER_BILL' || DETAILED_RX_TYPES.includes(t)) return true;
  if (t !== 'SALES_INVOICE') return false;
  return salesDocKind(doc) !== 'QUOTATION';
}

// ── Print-only "Show Prescription" switch ────────────────────────────────────────────────────
// The invoice print dialog (PrintInvoiceModal) can leave the box off one print. It is a flag on
// the copy of the document handed to the print engine (like `__title`); it never touches the
// saved bill, the customer's Rx or any total. toBillModel reads it and sets model.prescription to
// null, which both engines already treat as "no box" (no heading, no reserved height).
export const HIDE_PRESCRIPTION_FLAG = '__hidePrescription';

/** The document as the print engine should see it for the chosen Show Prescription state. */
export function withPrescriptionVisibility(doc, show) {
  if (!doc) return doc;
  if (show) {
    if (!doc[HIDE_PRESCRIPTION_FLAG]) return doc;
    const { [HIDE_PRESCRIPTION_FLAG]: _drop, ...rest } = doc;
    return rest;
  }
  return { ...doc, [HIDE_PRESCRIPTION_FLAG]: true };
}

const SUNGLASS_RE = /sun\s*-?\s*glass|\bshades?\b|\bgoggles?\b/i;

/** True for a product line that is sunglasses (category / group / product name says so). */
export function isSunglassLine(row = {}) {
  return [row.category, row.category_name, row.categoryName, row.group, row.product_group,
    row.productGroup, row.type, row.product_type, row.display_name, row.name, row.item,
    row.product_name, row.productName]
    .some((v) => typeof v === 'string' && SUNGLASS_RE.test(v));
}

const isServiceRow = (row = {}) => {
  const t = String(row.itemType || row.item_type || '').toUpperCase();
  return t === 'SERVICE' || t === 'EYE_TEST_FEE' || String(row.category || '').toUpperCase() === 'SERVICE';
};
const isLensRow = (row = {}) => {
  if (row.lens || row.lens_details?.rx || row.lensDetails) return true;
  const unit = String(row.sellingUnit || row.selling_unit || '').toUpperCase();
  if (unit === 'PAIR' || unit === 'PIECE') return true;
  const t = String(row.itemType || row.item_type || '').toUpperCase();
  return t === 'LENS' || /\blens(es)?\b|ophthalmic/i.test(String(row.category || row.category_name || ''));
};

const FRAME_RE = /\b(spectacle\s*|optical\s*)?frames?\b/i;

/** True for a spectacle-frame product line — by its CATEGORY (never the product name, which may
 *  say "frame" for anything). */
export function isFrameLine(row = {}) {
  return [row.category, row.category_name, row.categoryName, row.group, row.product_group,
    row.productGroup, row.type, row.product_type]
    .some((v) => typeof v === 'string' && FRAME_RE.test(v) && !/\blens/i.test(v));
}

/**
 * The Show Prescription default for one Tax Invoice print:
 * - OFF when every product line is sunglasses or a frame (services / fees ignored) and no line
 *   is a lens or carries a per-line power — the prescription isn't part of what was sold;
 * - ON when any line is a lens or has a power (prescription-lens sale, or a mixed frame + lens
 *   sale), and whenever a line can't be identified (accessories, custom lines): the existing
 *   behaviour. The user can always switch it before printing.
 */
export function defaultShowPrescription(doc = {}) {
  const items = (Array.isArray(doc.items) ? doc.items : []).filter((r) => r && !isServiceRow(r));
  if (!items.length) return true;
  const hasPower = (r) => [r.power, r.powerText, r.rxPower].some((v) => typeof v === 'string' && clean(v));
  if (items.some((r) => isLensRow(r) || hasPower(r))) return true;
  return !items.every((r) => isSunglassLine(r) || isFrameLine(r));
}

/** The switch is offered on the (Complete) Tax Invoice only — never on an Order / Quotation print. */
export function offersPrescriptionToggle(documentType, doc = {}) {
  return !!doc && salesDocKind(doc) === 'INVOICE' && wantsPrescriptionBox(documentType, doc);
}

export function emptyPrescription() {
  return {
    re: { ...emptyEye(), prism: '', base: '' }, le: { ...emptyEye(), prism: '', base: '' },
    pd: '', lens: '', remarks: '', source: '', ...Object.fromEntries(EXTRA_KEYS.map((k) => [k, ''])),
  };
}

/** The extra (non-grid) prescription details, from any of the shapes they are saved in:
 *  Invoice.prescription / CustomerPrescription (snake_case) or New Sale's rxExtras (camelCase). */
function extrasFrom(p = {}) {
  const pick = (...keys) => { for (const k of keys) { const v = clean(p?.[k]); if (v) return v; } return ''; };
  return {
    distancePd: pick('distance_pd', 'distancePd'),
    nearPd: pick('near_pd', 'nearPd'),
    doctor: pick('doctor_name', 'doctor', 'doctorName'),
    date: pick('prescription_date', 'prescriptionDate'),
    nextReview: pick('next_review_date', 'nextReviewDate', 'nextReview'),
    notes: pick('notes', 'rxNotes'),
  };
}

export function hasPrescriptionValues(rx) {
  if (!rx) return false;
  return ['re', 'le'].some((e) => EYE_KEYS.some((k) => clean(rx[e]?.[k]))) || !!clean(rx.pd);
}

const prismText = (prism, base) => [clean(prism), clean(base)].filter(Boolean).join(' ');

function fromGrid(g) {
  const rx = emptyPrescription();
  [['re', 'OD'], ['le', 'OS']].forEach(([eye, k]) => {
    rx[eye] = {
      sph: clean(g[`sph${k}`]), cyl: clean(g[`cyl${k}`]), axis: clean(g[`axis${k}`]),
      va: clean(g[`va${k}`]), add: clean(g[`add${k}`]), pd: clean(g[`ipd${k}`]),
      prism: clean(g[`prism${k}`]), base: clean(g[`base${k}`]),
    };
  });
  const prisms = [['RE', prismText(g.prismOD, g.baseOD)], ['LE', prismText(g.prismOS, g.baseOS)]]
    .filter(([, v]) => v).map(([e, v]) => `${e} Prism ${v}`);
  rx.remarks = prisms.join(', ');
  return rx;
}

function fromStored(p) {
  // The Customer master's own shape (sphRight / cylLeft / distancePD …).
  if (p.sphRight !== undefined || p.sphLeft !== undefined || p.distancePD !== undefined) {
    const rx = emptyPrescription();
    rx.re = { ...emptyEye(), sph: clean(p.sphRight), cyl: clean(p.cylRight), axis: clean(p.axisRight), add: clean(p.addRight) };
    rx.le = { ...emptyEye(), sph: clean(p.sphLeft), cyl: clean(p.cylLeft), axis: clean(p.axisLeft), add: clean(p.addLeft) };
    rx.pd = clean(p.distancePD);
    return rx;
  }
  const eye = (e = {}) => Object.fromEntries([...EYE_KEYS, 'prism', 'base'].map((k) => [k, clean(e[k])]));
  const rx = { ...emptyPrescription(), re: eye(p.re), le: eye(p.le), pd: clean(p.pd), lens: clean(p.lens), remarks: clean(p.remarks), source: clean(p.source) };
  const prisms = [['RE', prismText(p.re?.prism, p.re?.base)], ['LE', prismText(p.le?.prism, p.le?.base)]]
    .filter(([, v]) => v).map(([e, v]) => `${e} Prism ${v}`);
  if (!rx.remarks && prisms.length) rx.remarks = prisms.join(', ');
  return rx;
}

function fromLensLines(items = []) {
  for (const it of items) {
    const r = it?.lens_details?.rx || it?.lens?.rx;
    if (!r) continue;
    const rx = fromStored({ re: r.re, le: r.le });
    if (hasPrescriptionValues(rx)) {
      rx.source = clean(it.lens_details?.rx_source || it.lens?.rxSource);
      return rx;
    }
  }
  return null;
}

const isLensLine = (it) => {
  const type = String(it?.itemType || it?.item_type || '').toUpperCase();
  const unit = String(it?.selling_unit || it?.lens?.sellingUnit || '').toUpperCase();
  return type === 'LENS' || unit === 'PAIR' || unit === 'PIECE' || !!it?.lens;
};

/** The lenses on the bill, by name, for the "Lens Type" cell. */
function lensNames(doc) {
  const names = [];
  (Array.isArray(doc.items) ? doc.items : []).forEach((it) => {
    if (!isLensLine(it)) return;
    const n = clean(it.display_name || it.item || it.name || it.description || it.product_name);
    if (n && !names.includes(n)) names.push(n);
  });
  if (!names.length) {
    const n = clean(doc.lens_name || (typeof doc.lens === 'string' ? doc.lens : ''));
    if (n) names.push(n);
  }
  return names.join(', ');
}

/** Any sales document shape → {re, le, pd, lens, remarks, source}; blank strings where unknown. */
export function prescriptionFromDoc(doc = {}) {
  const d = doc || {};
  let rx = null;
  let extras = {};
  // A CustomerPrescription record (Prescription History): the Rx is the document itself.
  if (d.re && d.le && (d.prescription_date || d.kind === 'RECORD' || d.kind === 'EYE_TEST')) {
    const s = fromStored({ re: d.re, le: d.le, pd: d.distance_pd, lens: d.lens_type, source: '' });
    if (hasPrescriptionValues(s) || clean(d.near_pd)) rx = s;
    extras = extrasFrom(d);
  }
  if (!rx && d.rxData && typeof d.rxData === 'object') {
    const g = fromGrid(d.rxData);
    if (hasPrescriptionValues(g)) { rx = g; extras = extrasFrom(d.rxExtras || {}); }
  }
  if (!rx && d.prescription && typeof d.prescription === 'object') {
    const s = fromStored(d.prescription);
    if (hasPrescriptionValues(s)) { rx = s; extras = extrasFrom(d.prescription); }
  }
  if (!rx) rx = fromLensLines(Array.isArray(d.items) ? d.items : []);
  const out = { ...emptyPrescription(), ...(rx || {}) };
  EXTRA_KEYS.forEach((k) => { if (!clean(out[k])) out[k] = extras[k] || ''; });
  if (!out.pd && out.distancePd) out.pd = out.distancePd;
  if (!out.lens) out.lens = lensNames(d);
  if (!out.source) {
    const tno = clean(d.testNo || d.test_no);
    if (tno && rx) out.source = `Test No ${tno}`;
  }
  return out;
}

/** The New Sale grid → what the bill saves on the API (Invoice.prescription). Empty grid → {}. */
export function prescriptionPayload(rxData = {}, { testNo = '', extras = null } = {}) {
  const g = rxData || {};
  const eye = (k) => ({
    sph: clean(g[`sph${k}`]), cyl: clean(g[`cyl${k}`]), axis: clean(g[`axis${k}`]),
    va: clean(g[`va${k}`]), add: clean(g[`add${k}`]), pd: clean(g[`ipd${k}`]),
    prism: clean(g[`prism${k}`]), base: clean(g[`base${k}`]),
  });
  const out = { re: eye('OD'), le: eye('OS') };
  const any = ['re', 'le'].some((e) => Object.values(out[e]).some(Boolean));
  if (!any) return {};
  const tno = clean(testNo);
  const x = extras || {};
  const more = {
    prescription_date: clean(x.prescriptionDate), doctor_name: clean(x.doctorName), professional: clean(x.professional),
    near_pd: clean(x.nearPd), distance_pd: clean(x.distancePd), next_review_date: clean(x.nextReviewDate),
    notes: clean(x.notes),
  };
  Object.keys(more).forEach((k) => { if (!more[k]) delete more[k]; });
  return { ...out, ...more, source: tno ? `Test No ${tno}` : 'Prescription grid' };
}

/** The saved bill's Rx → New Sale's "Rx details" boxes (edit mode). */
export function extrasFromPrescription(p) {
  const x = extrasFrom(p || {});
  return {
    prescriptionDate: x.date, doctorName: x.doctor, professional: clean(p?.professional), nearPd: x.nearPd,
    distancePd: x.distancePd, nextReviewDate: x.nextReview, notes: x.notes,
  };
}

/** The saved bill's Rx (Invoice.prescription) → New Sale grid fields, for edit mode. */
export function gridFromPrescription(p) {
  if (!p || typeof p !== 'object') return {};
  const rx = fromStored(p);
  if (!hasPrescriptionValues(rx)) return {};
  const out = {};
  [['re', 'OD'], ['le', 'OS']].forEach(([eye, k]) => {
    out[`sph${k}`] = rx[eye].sph; out[`cyl${k}`] = rx[eye].cyl; out[`axis${k}`] = rx[eye].axis;
    out[`va${k}`] = rx[eye].va; out[`add${k}`] = rx[eye].add; out[`ipd${k}`] = rx[eye].pd;
    out[`prism${k}`] = clean(p[eye]?.prism); out[`base${k}`] = clean(p[eye]?.base);
  });
  if (!out.ipdOD && !out.ipdOS && rx.pd) out.ipdOD = rx.pd;
  return out;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** CSS for the box. `scope` prefixes every rule (the visual engine scopes under .bd-root). */
export function prescriptionBoxCss(scope = '', { thermal = false } = {}) {
  const s = scope ? `${scope} ` : '';
  const pad = thermal ? '1px 2px' : '4px 6px';
  return [
    `${s}.rx-box{width:100%;margin:0 0 ${thermal ? '6px' : '10px'};break-inside:avoid;page-break-inside:avoid}`,
    `${s}.rx-box .rx-title{display:flex;justify-content:space-between;align-items:baseline;gap:8px;font-size:.95em;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:#334155;margin:0 0 4px}`,
    `${s}.rx-box .rx-src{font-size:.85em;font-weight:600;text-transform:none;letter-spacing:0;color:#475569}`,
    `${s}.rx-box table{width:100%;border-collapse:collapse;table-layout:fixed}`,
    `${s}.rx-box th,${s}.rx-box td{border:1px solid #94a3b8;padding:${pad};text-align:center;vertical-align:middle;overflow-wrap:anywhere;color:#0f172a}`,
    `${s}.rx-box th{background:#e2e8f0;font-size:.9em;font-weight:700}`,
    `${s}.rx-box td{height:${thermal ? '1.6em' : '1.9em'}}`,
    `${s}.rx-box td.rx-eye{font-weight:700;white-space:nowrap}`,
    `${s}.rx-box td.rx-note{text-align:left}`,
    `${s}.rx-box td.rx-note-k{font-weight:700;text-align:left;background:#f8fafc}`,
    `${s}.rx-box{-webkit-print-color-adjust:exact;print-color-adjust:exact}`,
    `${s}.rx-box.rx-detailed table + table{margin-top:${thermal ? '3px' : '4px'}}`,
    `${s}.rx-box.rx-detailed td.rx-note{white-space:pre-line}`,
    // Roll receipts (58 / 80 mm, monospace): seven equal fixed columns are ~6 mm wide on a 58 mm
    // roll, so `overflow-wrap:anywhere` broke values mid-number ("-1.2" over "5"), which misreads
    // as a different power. Size the columns to their content and never wrap a value; only the
    // free-text Lens Type / Remarks cell may wrap.
    ...(thermal ? [
      `${s}.rx-box table{table-layout:auto;font-size:.82em}`,
      `${s}.rx-box th,${s}.rx-box td{padding:1px;white-space:nowrap;overflow-wrap:normal;word-break:keep-all}`,
      `${s}.rx-box td.rx-note,${s}.rx-box td.rx-note-k{white-space:normal;overflow-wrap:anywhere}`,
    ] : []),
  ].join('\n');
}

const cellOf = (v) => (clean(v) ? esc(clean(v)) : '&nbsp;');

/**
 * The box's HTML. `label` translates fixed wording (the bill's language setting); value cells are
 * blank when there is nothing on record.
 */
export function prescriptionBoxHtml(rx, { thermal = false, label = (t) => esc(t), detailed = false } = {}) {
  if (detailed) return detailedBoxHtml(rx, { thermal, label });
  const p = rx || emptyPrescription();
  const perEyePd = !!(clean(p.re?.pd) || clean(p.le?.pd));
  const eyeCol = thermal ? '13%' : '12%';
  const eyeRow = (name, e = {}, first) => {
    let pd = '';
    if (perEyePd) pd = `<td>${cellOf(e.pd)}</td>`;
    else if (first) pd = `<td rowspan="2">${cellOf(p.pd)}</td>`;
    return `<tr><td class="rx-eye">${name}</td><td>${cellOf(e.sph)}</td><td>${cellOf(e.cyl)}</td><td>${cellOf(e.axis)}</td>`
      + `<td>${cellOf(e.va)}</td><td>${cellOf(e.add)}</td>${pd}</tr>`;
  };
  const note = [clean(p.lens), clean(p.remarks)].filter(Boolean).join(' — ');
  const src = clean(p.source) ? `<span class="rx-src">${esc(clean(p.source))}</span>` : '';
  return `<div class="rx-box" data-rx-box="1">`
    + `<div class="rx-title"><span>${label('Prescription')}</span>${src}</div>`
    + `<table><colgroup><col style="width:${eyeCol}"/><col/><col/><col/><col/><col/><col/></colgroup>`
    + `<thead><tr><th>${label('Eye')}</th><th>SPH</th><th>CYL</th><th>AXIS</th><th>VA</th><th>ADD</th><th>${thermal ? 'PD' : 'IPD / PD'}</th></tr></thead>`
    + `<tbody>${eyeRow(thermal ? 'RE' : 'RE (OD)', p.re, true)}${eyeRow(thermal ? 'LE' : 'LE (OS)', p.le, false)}`
    + `<tr><td class="rx-note-k" colspan="2">${label('Lens Type / Remarks')}</td><td class="rx-note" colspan="5">${cellOf(note)}</td></tr>`
    + '</tbody></table></div>';
}

const fmtDay = (v) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(clean(v));
  return m ? `${m[3]}-${m[2]}-${m[1]}` : clean(v);
};

/**
 * The full prescription (Lens Order Confirmation, Order + Prescription, Prescription / Rx):
 * Eye | SPH | CYL | AXIS | ADD | PRISM | BASE | VA | PD, then PDs, lens, doctor, dates and notes.
 * Roll receipts split the eye grid into two narrower tables so no value is broken mid-number.
 */
function detailedBoxHtml(rx, { thermal = false, label = (t) => esc(t) } = {}) {
  const p = { ...emptyPrescription(), ...(rx || {}) };
  const re = { ...emptyEye(), ...(p.re || {}) };
  const le = { ...emptyEye(), ...(p.le || {}) };
  const eyeName = (k) => (thermal ? k : `${k} (${k === 'RE' ? 'OD' : 'OS'})`);
  const grid = (cols) => {
    const head = cols.map(([, h]) => `<th>${h}</th>`).join('');
    const row = (name, e) => `<tr><td class="rx-eye">${eyeName(name)}</td>${cols.map(([k]) => `<td>${cellOf(e[k])}</td>`).join('')}</tr>`;
    return `<table><thead><tr><th>${label('Eye')}</th>${head}</tr></thead><tbody>${row('RE', re)}${row('LE', le)}</tbody></table>`;
  };
  const all = [['sph', 'SPH'], ['cyl', 'CYL'], ['axis', 'AXIS'], ['add', 'ADD'], ['prism', 'PRISM'], ['base', 'BASE'], ['va', 'VA'], ['pd', 'PD']];
  const grids = thermal ? grid(all.slice(0, 4)) + grid(all.slice(4)) : grid(all);
  const pairs = [
    [label('Distance PD'), p.distancePd || p.pd, label('Near PD'), p.nearPd],
    [label('Doctor / Optometrist'), p.doctor, label('Rx Date'), fmtDay(p.date)],
    [label('Next Review'), fmtDay(p.nextReview), label('Rx Source'), p.source],
  ];
  const span = thermal ? 1 : 2;
  const pairRows = pairs.map(([k1, v1, k2, v2]) => (thermal
    ? `<tr><td class="rx-note-k">${k1}</td><td class="rx-note">${cellOf(v1)}</td></tr><tr><td class="rx-note-k">${k2}</td><td class="rx-note">${cellOf(v2)}</td></tr>`
    : `<tr><td class="rx-note-k" colspan="${span}">${k1}</td><td class="rx-note" colspan="${span}">${cellOf(v1)}</td>`
      + `<td class="rx-note-k" colspan="${span}">${k2}</td><td class="rx-note" colspan="${span + 1}">${cellOf(v2)}</td></tr>`)).join('');
  const wide = (k, v) => (thermal
    ? `<tr><td class="rx-note-k">${k}</td><td class="rx-note">${cellOf(v)}</td></tr>`
    : `<tr><td class="rx-note-k" colspan="2">${k}</td><td class="rx-note" colspan="7">${cellOf(v)}</td></tr>`);
  // Prism is in its own columns here, so the compact box's "RE Prism …" remark is not repeated.
  const remarks = clean(p.remarks).split(', ').filter((r) => r && !/^(RE|LE) Prism /.test(r)).join(', ');
  const notes = [clean(p.notes), remarks].filter(Boolean).join('\n');
  const info = `<table><tbody>${pairRows}${wide(label('Lens Type'), p.lens)}${wide(label('Notes'), notes)}</tbody></table>`;
  return `<div class="rx-box rx-detailed" data-rx-box="1" data-rx-detailed="1">`
    + `<div class="rx-title"><span>${label('Prescription')}</span></div>${grids}${info}</div>`;
}

/** Model → box HTML, or '' when the document doesn't print one. */
export function modelPrescriptionBox(model, opts = {}) {
  if (!model?.prescription) return '';
  const detailed = DETAILED_RX_TYPES.includes(String(model.document?.type || '').toUpperCase());
  return prescriptionBoxHtml(model.prescription, { ...opts, detailed });
}
