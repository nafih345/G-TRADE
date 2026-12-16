// The clinical block of a visual (schema 2) template: the examination / prescription printed on
// Eye Test Reports, Clinical Examination Reports, Prescription / Rx Reports and the combined
// Eye Test + Rx (bands.clinical in the template).
//
// The template chooses which sections print, in what order and under what heading, and the same
// for the Rx columns and the clinical-detail rows. The values always come from the saved visit
// (model.exam / model.prescription, built by documentAdapters) — the template never holds any.
//
// Each section becomes one or more blocks; the engine measures every block and flows them across
// pages (renderBillLayout.paginate), so a long examination continues on the next page instead of
// being squeezed or clipped.
//
// Data rules: a section with nothing recorded is left out, except the prescription grid, which
// always prints (blank cells, never "0.00" / "6/6" / a guessed PD) so it can be filled in by hand.
//
// Pure module (no DOM / React): the engine, the designer and `node --test` import it.

export const CLINICAL_SECTIONS = [
  { key: 'rx', label: 'Final Prescription (Rx)' },
  { key: 'va', label: 'Visual Acuity' },
  { key: 'autoRef', label: 'Auto Refraction' },
  { key: 'retinoscopy', label: 'Retinoscopy' },
  { key: 'keratometry', label: 'Keratometry' },
  { key: 'previousGlasses', label: 'Previous Glasses' },
  { key: 'history', label: 'History & Complaints' },
  { key: 'findings', label: 'Clinical Findings' },
  { key: 'clinical', label: 'Diagnosis, Advice & Review' },
];
export const RX_COLUMNS = [
  { key: 'sph', label: 'SPH' }, { key: 'cyl', label: 'CYL' }, { key: 'axis', label: 'AXIS' },
  { key: 'add', label: 'ADD' }, { key: 'prism', label: 'PRISM' }, { key: 'base', label: 'BASE' },
  { key: 'va', label: 'VA' }, { key: 'nva', label: 'N.VA' }, { key: 'pd', label: 'PD' },
];
export const CLINICAL_ITEMS = [
  { key: 'diagnosis', label: 'Diagnosis' }, { key: 'icd', label: 'ICD Code' },
  { key: 'assessment', label: 'Ocular Assessment' }, { key: 'observations', label: 'Clinical Observations' },
  { key: 'procedure', label: 'Procedure' }, { key: 'medicine', label: 'Medicine' },
  { key: 'advice', label: "Doctor's Advice" }, { key: 'ergonomics', label: 'Ergonomics Advice' },
  { key: 'lensRec', label: 'Lens Recommendation' }, { key: 'frameRec', label: 'Frame Recommendation' },
  { key: 'clAdvice', label: 'Contact Lens Advice' }, { key: 'dispensing', label: 'Dispensing Remarks' },
  { key: 'notes', label: 'Examination Notes' }, { key: 'nextReview', label: 'Next Review Date' },
  { key: 'followUp', label: 'Follow-up Interval' },
];
const SECTION_LABEL = Object.fromEntries(CLINICAL_SECTIONS.map((x) => [x.key, x.label]));
const RX_LABEL = Object.fromEntries(RX_COLUMNS.map((x) => [x.key, x.label]));
const ITEM_LABEL = Object.fromEntries(CLINICAL_ITEMS.map((x) => [x.key, x.label]));

// Same defaults as backend apps/billing/bill_presets.py (CLINICAL_DEFAULT_SECTIONS).
export const CLINICAL_DEFAULT_SECTIONS = {
  EYE_TEST_REPORT: ['rx', 'va', 'autoRef', 'keratometry', 'findings', 'clinical'],
  CLINICAL_EXAM: ['history', 'previousGlasses', 'va', 'autoRef', 'retinoscopy', 'keratometry', 'rx', 'findings', 'clinical'],
  EYE_TEST_RX: ['rx', 'va', 'findings', 'clinical'],
  PRESCRIPTION: ['rx', 'clinical'],
};
const SECTION_ORDER = ['history', 'previousGlasses', 'rx', 'va', 'autoRef', 'retinoscopy', 'keratometry', 'findings', 'clinical'];
export const RX_ONLY_ITEMS = ['notes', 'lensRec', 'advice', 'nextReview'];

export const DEFAULT_CLINICAL_STYLE = {
  fontSize: 8.5, valueSize: 10, titleSize: 8.5, titleColor: '', headerBg: '#e2e8f0', headerColor: '#0f172a',
  borderColor: '#94a3b8', borders: 'grid', rowPadding: 0.9, gap: 2.5, eyeLabels: 'both', boldValues: true, showPdRow: true,
};

/** A complete clinical block config for a document type (the designer's "add clinical block"). */
export function defaultClinicalConfig(docType = 'EYE_TEST_REPORT') {
  const shown = CLINICAL_DEFAULT_SECTIONS[docType] || CLINICAL_DEFAULT_SECTIONS.EYE_TEST_REPORT;
  const items = docType === 'PRESCRIPTION' ? RX_ONLY_ITEMS : CLINICAL_ITEMS.map((x) => x.key);
  return {
    visible: true, marginTop: 2, marginBottom: 2,
    sections: [...shown, ...SECTION_ORDER.filter((k) => !shown.includes(k))]
      .map((key) => ({ key, label: SECTION_LABEL[key], visible: shown.includes(key) })),
    rxColumns: RX_COLUMNS.map((c) => ({ key: c.key, label: c.label, visible: c.key !== 'nva' })),
    clinicalItems: [...items, ...CLINICAL_ITEMS.map((x) => x.key).filter((k) => !items.includes(k))]
      .map((key) => ({ key, label: ITEM_LABEL[key], visible: items.includes(key) })),
    style: { ...DEFAULT_CLINICAL_STYLE },
  };
}

/** Fill in anything a stored clinical config lacks; null when the template has none. */
export function normalizeClinical(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const keyed = (list, defs) => {
    const seen = new Set();
    const out = [];
    (Array.isArray(list) ? list : []).forEach((r) => {
      if (!r || !defs.some((d) => d.key === r.key) || seen.has(r.key)) return;
      seen.add(r.key);
      out.push({ key: r.key, label: r.label ?? '', visible: r.visible !== false });
    });
    // Keys a stored config never listed stay available (hidden), so the designer can turn them on.
    defs.forEach((d) => { if (!seen.has(d.key)) out.push({ key: d.key, label: '', visible: false }); });
    return out;
  };
  return {
    visible: raw.visible !== false,
    marginTop: Number.isFinite(+raw.marginTop) ? +raw.marginTop : 2,
    marginBottom: Number.isFinite(+raw.marginBottom) ? +raw.marginBottom : 2,
    sections: keyed(raw.sections, CLINICAL_SECTIONS),
    rxColumns: keyed(raw.rxColumns, RX_COLUMNS),
    clinicalItems: keyed(raw.clinicalItems, CLINICAL_ITEMS),
    style: { ...DEFAULT_CLINICAL_STYLE, ...(raw.style || {}) },
  };
}

export const sectionLabel = (s) => (s?.label || SECTION_LABEL[s?.key] || '');
export const rxColumnLabel = (c) => (c?.label || RX_LABEL[c?.key] || '');
export const clinicalItemLabel = (c) => (c?.label || ITEM_LABEL[c?.key] || '');

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nl2br = (v) => esc(v).replace(/\r?\n/g, '<br/>');
const clean = (v) => {
  if (v === undefined || v === null) return '';
  const s = String(v).trim();
  return /^(?:[-–—]+|null|undefined|n\/?a)$/i.test(s) ? '' : s;
};
const has = (o, keys) => keys.some((k) => clean(o?.[k]));
const cell = (v) => (clean(v) ? esc(clean(v)) : '&nbsp;');

function eyeNames(style, thermal) {
  const mode = thermal && style.eyeLabels === 'both' ? 'odos' : style.eyeLabels;
  if (mode === 'odos') return ['OD', 'OS'];
  if (mode === 'relr') return ['RE', 'LE'];
  return ['Right Eye (OD)', 'Left Eye (OS)'];
}

const title = (text, L) => (text ? `<div class="cl-title">${L(text)}</div>` : '');

// OD / OS rows under the given columns. `always`: print the grid even with no values.
function eyeTable(cls, cols, od, os, L, style, thermal, { always = false } = {}) {
  if (!cols.length) return '';
  if (!always && !has(od, cols.map((c) => c.key)) && !has(os, cols.map((c) => c.key))) return '';
  const [r, l] = eyeNames(style, thermal);
  const head = `<tr><th class="cl-eye">${L('Eye')}</th>${cols.map((c) => `<th>${L(c.label)}</th>`).join('')}</tr>`;
  const row = (name, e) => `<tr><td class="cl-eye">${L(name)}</td>${cols.map((c) => `<td class="cl-v">${cell(e?.[c.key])}</td>`).join('')}</tr>`;
  return `<table class="cl-t ${cls}"><thead>${head}</thead><tbody>${row(r, od)}${row(l, os)}</tbody></table>`;
}

// Label / value rows; on wide paper two pairs share a row. Returns one table per `chunk` rows.
function kvTables(rows, L, { wide, chunk = 6 }) {
  const out = [];
  const per = wide ? 2 : 1;
  for (let i = 0; i < rows.length; i += chunk * per) {
    const part = rows.slice(i, i + chunk * per);
    const trs = [];
    for (let j = 0; j < part.length; j += per) {
      const cells = part.slice(j, j + per).map(([k, v]) => `<td class="cl-k">${L(k)}</td><td class="cl-kv">${nl2br(v)}</td>`);
      while (cells.length < per) cells.push('<td class="cl-k"></td><td class="cl-kv"></td>');
      trs.push(`<tr>${cells.join('')}</tr>`);
    }
    out.push(`<table class="cl-t cl-kvt cl-kv${per}">${trs.join('')}</table>`);
  }
  return out;
}

const block = (key, inner, first = true, sectionTitle = '', L = (t) => esc(t)) => ({
  key, html: `<div class="cl-sec" data-cl="${key}">${first ? title(sectionTitle, L) : ''}${inner}</div>`,
});

/**
 * The printable blocks for a model: [{key, html}], in template order. `label` translates fixed
 * wording (bill language); `wide` = the content box is wide enough for two label/value pairs.
 */
export function clinicalBlocks(model, rawCfg, { label = (t) => esc(t), thermal = false, wide = false, editor = false } = {}) {
  const cfg = normalizeClinical(rawCfg);
  if (!cfg || !cfg.visible) return [];
  const L = (t) => label(t);
  const style = cfg.style;
  const exam = model?.exam || {};
  const rx = model?.prescription || null;
  const out = [];
  cfg.sections.filter((s) => s.visible).forEach((s) => {
    const name = sectionLabel(s);
    const push = (inner) => { if (inner) out.push(block(s.key, inner, true, name, L)); };
    switch (s.key) {
      case 'rx': {
        const cols = cfg.rxColumns.filter((c) => c.visible).map((c) => ({ key: c.key, label: rxColumnLabel(c) }));
        const od = rx?.re || {};
        const os = rx?.le || {};
        let pd = '';
        if (style.showPdRow) {
          const dpd = clean(rx?.pd) || clean(rx?.distancePd);
          const bits = [
            dpd && `${L('Distance PD')}: <b>${esc(dpd)}</b>`,
            clean(rx?.nearPd) && `${L('Near PD')}: <b>${esc(clean(rx.nearPd))}</b>`,
            clean(rx?.lens) && `${L('Lens')}: <b>${esc(clean(rx.lens))}</b>`,
            clean(rx?.remarks) && `${esc(clean(rx.remarks))}`,
          ].filter(Boolean);
          if (bits.length) pd = `<div class="cl-pd">${bits.join(' &nbsp;·&nbsp; ')}</div>`;
        }
        push(eyeTable('cl-rx', cols, od, os, L, style, thermal, { always: true }) + pd);
        break;
      }
      case 'va': {
        const va = exam.va || {};
        const cols = [['ucva', 'Unaided (UCVA)'], ['ph', 'Pinhole'], ['bcva', 'Best Corrected (BCVA)'], ['near', 'Near']]
          .filter(([k]) => clean(va.od?.[k]) || clean(va.os?.[k])).map(([key, l]) => ({ key, label: thermal ? l.replace(/ \(.+\)$/, '') : l }));
        let inner = eyeTable('cl-va', cols, va.od, va.os, L, style, thermal);
        const extra = [['Colour Vision', va.colorVision], ['Contrast Sensitivity', va.contrast]].filter(([, v]) => clean(v));
        if (extra.length) inner += kvTables(extra.map(([k, v]) => [k, clean(v)]), L, { wide })[0];
        push(inner);
        break;
      }
      case 'autoRef':
      case 'retinoscopy': {
        const src = exam[s.key] || {};
        const cols = [['sph', 'SPH'], ['cyl', 'CYL'], ['axis', 'AXIS'], ['va', 'VA']]
          .filter(([k]) => k !== 'va' || clean(src.od?.va) || clean(src.os?.va)).map(([key, l]) => ({ key, label: l }));
        push(eyeTable('cl-ref', cols, src.od, src.os, L, style, thermal));
        break;
      }
      case 'keratometry': {
        const k = exam.keratometry || {};
        push(eyeTable('cl-k', [{ key: 'k', label: 'K1 / K2' }], { k: k.od }, { k: k.os }, L, style, thermal));
        break;
      }
      case 'previousGlasses': {
        const pg = exam.previousGlasses || {};
        const cols = [['sph', 'SPH'], ['cyl', 'CYL'], ['axis', 'AXIS'], ['add', 'ADD'], ['va', 'VA']].map(([key, l]) => ({ key, label: l }));
        let inner = eyeTable('cl-pg', cols, pg.od, pg.os, L, style, thermal);
        if (inner && clean(pg.date)) inner += `<div class="cl-pd">${L('Prescribed on')}: ${esc(clean(pg.date))}</div>`;
        push(inner);
        break;
      }
      case 'history':
      case 'findings': {
        const rows = (exam[s.key] || []).map(([k, v]) => [k, clean(v)]).filter(([, v]) => v);
        kvTables(rows, L, { wide: wide && !thermal }).forEach((t, i) => out.push(block(s.key, t, i === 0, name, L)));
        break;
      }
      case 'clinical': {
        const vals = exam.clinical || {};
        const rows = cfg.clinicalItems.filter((c) => c.visible && clean(vals[c.key]))
          .map((c) => [clinicalItemLabel(c), clean(vals[c.key])]);
        kvTables(rows, L, { wide: false, chunk: 5 }).forEach((t, i) => out.push(block(s.key, t, i === 0, name, L)));
        break;
      }
      default:
        break;
    }
  });
  if (!out.length && editor) {
    out.push(block('empty', '<div class="cl-empty">[Examination sections — turn some on in the Clinical sections panel]</div>'));
  }
  return out;
}

/** CSS for the blocks, scoped under `scope` (the bill root). Sizes in pt / mm. */
export function clinicalCss(scope, rawCfg, theme = {}, { thermal = false } = {}) {
  const cfg = normalizeClinical(rawCfg);
  if (!cfg) return '';
  const s = cfg.style;
  const bc = s.borderColor || '#94a3b8';
  const pad = `${Math.max(0, +s.rowPadding || 0)}mm ${thermal ? 0.6 : 1.2}mm`;
  const grid = s.borders === 'grid';
  const rows = s.borders === 'rows';
  const titleColor = s.titleColor || theme.primary || '#0f172a';
  const S = scope;
  return `
${S} .cl-sec{box-sizing:border-box;width:100%;padding-bottom:${+s.gap || 0}mm;font-size:${s.fontSize}pt;line-height:1.3;break-inside:avoid}
${S} .cl-title{font-size:${s.titleSize}pt;font-weight:800;color:${titleColor};text-transform:uppercase;letter-spacing:.3px;margin:0 0 1mm;padding-bottom:.6mm;border-bottom:${thermal ? '0.3mm dashed #000' : `0.35mm solid ${titleColor}`}}
${S} .cl-t{width:100%;border-collapse:collapse;table-layout:${thermal ? 'auto' : 'fixed'}}
${S} .cl-t th,${S} .cl-t td{padding:${pad};vertical-align:middle;${grid ? `border:0.25mm solid ${bc};` : ''}${rows ? `border-bottom:0.25mm solid ${bc};` : ''}overflow-wrap:break-word}
${S} .cl-t thead th{background:${s.headerBg || 'transparent'};color:${s.headerColor || 'inherit'};font-weight:700;text-align:center;font-size:${s.fontSize}pt;-webkit-print-color-adjust:exact;print-color-adjust:exact}
${S} .cl-t .cl-eye{text-align:left;font-weight:700;white-space:nowrap;width:${thermal ? 'auto' : '24%'}}
${S} .cl-t td.cl-v{text-align:center;font-size:${s.valueSize}pt;${s.boldValues ? 'font-weight:700;' : ''}white-space:nowrap}
${S} .cl-rx td.cl-v{height:${thermal ? 4 : 6}mm}
${S} .cl-kvt td.cl-k{width:${thermal ? '34%' : '26%'};font-weight:600;color:${theme.muted || '#475569'};vertical-align:top}
${S} .cl-kv2 td.cl-k{width:15%}
${S} .cl-kvt td.cl-kv{vertical-align:top;white-space:normal}
${S} .cl-pd{margin-top:1mm;font-size:${s.fontSize}pt}
${S} .cl-empty{border:1px dashed #a78bfa;color:#7c3aed;padding:3mm;text-align:center}
`;
}
