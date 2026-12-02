// A tiny dependency-free PDF writer: A4 pages, Helvetica / Helvetica-Bold, text, lines and boxes.
// Enough for clean one-page records (Eye Test → WhatsApp PDF) without pulling a PDF library into
// the web and Windows builds. Pure (no DOM) so it runs under `node --test`.
//
// Coordinates are top-left based in points (1/72 in) — the writer flips them for PDF.
// Text uses the built-in fonts with WinAnsiEncoding, so characters outside Latin-1 are mapped:
// the rupee sign becomes "Rs.", dashes / quotes / bullets use their WinAnsi codes, anything else
// unprintable becomes "?".

export const A4 = { width: 595.28, height: 841.89 };

// Standard Helvetica advance widths (1/1000 em) for ASCII 32..126.
const WIDTHS_REGULAR = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const WIDTHS_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];
export const FONT_WIDTH_TABLES = { regular: WIDTHS_REGULAR, bold: WIDTHS_BOLD };

// Unicode → WinAnsiEncoding byte for the characters records actually use.
const WIN_ANSI = {
  '€': 128, '…': 133, '‘': 145, '’': 146, '“': 147, '”': 148, '•': 149, '–': 150, '—': 151, '™': 153,
};
const HIGH_WIDTHS = { 128: 556, 133: 1000, 145: 222, 146: 222, 147: 333, 148: 333, 149: 350, 150: 556, 151: 1000, 153: 1000 };

/** Text → a string of single-byte WinAnsi characters the built-in fonts can draw. */
export function toPdfChars(value) {
  const src = String(value ?? '')
    .replace(/₹\s*/g, 'Rs. ')
    .replace(/[−‐‑]/g, '-')
    .replace(/[\r\n\t]+/g, ' ');
  let out = '';
  for (const ch of src) {
    const code = ch.codePointAt(0);
    if (WIN_ANSI[ch]) out += String.fromCharCode(WIN_ANSI[ch]);
    else if (code >= 32 && code <= 126) out += ch;
    else if (code >= 160 && code <= 255) out += ch;
    else out += '?';
  }
  return out;
}

const charWidth = (code, bold) => {
  if (code >= 32 && code <= 126) return (bold ? WIDTHS_BOLD : WIDTHS_REGULAR)[code - 32];
  return HIGH_WIDTHS[code] || 556;
};

/** Width in points of `text` at `size`. */
export function textWidth(text, size = 10, bold = false) {
  const s = toPdfChars(text);
  let w = 0;
  for (let i = 0; i < s.length; i += 1) w += charWidth(s.charCodeAt(i), bold);
  return (w * size) / 1000;
}

/** Shorten `text` with "..." so it fits `maxWidth`. */
export function fitText(text, size, bold, maxWidth) {
  const s = String(text ?? '');
  if (textWidth(s, size, bold) <= maxWidth) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textWidth(`${s.slice(0, mid).trimEnd()}...`, size, bold) <= maxWidth) lo = mid; else hi = mid - 1;
  }
  return `${s.slice(0, lo).trimEnd()}...`;
}

/** Word-wrap `text` into lines no wider than `maxWidth` (long words are broken). At most
 *  `maxLines` lines; the last one is shortened with "..." when text is left over. */
export function wrapText(text, size, bold, maxWidth, maxLines = Infinity) {
  const words = String(text ?? '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lines = [];
  let line = '';
  const push = (l) => { lines.push(l); };
  for (let word of words) {
    while (textWidth(word, size, bold) > maxWidth) {           // a word wider than the line
      let cut = word.length - 1;
      while (cut > 1 && textWidth(word.slice(0, cut), size, bold) > maxWidth) cut -= 1;
      if (line) { push(line); line = ''; }
      push(word.slice(0, cut));
      word = word.slice(cut);
    }
    const next = line ? `${line} ${word}` : word;
    if (textWidth(next, size, bold) <= maxWidth) line = next;
    else { push(line); line = word; }
  }
  if (line) push(line);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    // The next line's text did not fit on this one, so fitText always ends it with "...".
    kept[maxLines - 1] = fitText(`${kept[maxLines - 1]} ${lines[maxLines]}`, size, bold, maxWidth);
    return kept;
  }
  return lines;
}

const escapePdfString = (s) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
const n = (v) => (Math.round(v * 100) / 100).toString();

function rgb(hex) {
  const h = String(hex || '#000000').replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.padEnd(6, '0');
  return [0, 2, 4].map((i) => n(parseInt(full.slice(i, i + 2), 16) / 255)).join(' ');
}

/** A new document. Draw with the returned methods, then call `output()` for the bytes. */
export function createPdf({ title = '', author = '' } = {}) {
  const pages = [[]];
  const { width: PW, height: PH } = A4;
  const ops = () => pages[pages.length - 1];

  const doc = {
    width: PW,
    height: PH,
    get pageCount() { return pages.length; },
    addPage() { pages.push([]); return doc; },

    text(x, y, value, { size = 10, bold = false, color = '#0f172a', align = 'left' } = {}) {
      const s = toPdfChars(value);
      if (!s) return doc;
      const w = textWidth(value, size, bold);
      const left = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x;
      ops().push(`BT /${bold ? 'F2' : 'F1'} ${n(size)} Tf ${rgb(color)} rg ${n(left)} ${n(PH - y)} Td (${escapePdfString(s)}) Tj ET`);
      return doc;
    },

    line(x1, y1, x2, y2, { width = 0.75, color = '#0f172a' } = {}) {
      ops().push(`q ${n(width)} w ${rgb(color)} RG ${n(x1)} ${n(PH - y1)} m ${n(x2)} ${n(PH - y2)} l S Q`);
      return doc;
    },

    /** Box with its top-left corner at (x, y). */
    rect(x, y, w, h, { fill = null, stroke = null, width = 0.75 } = {}) {
      const parts = ['q'];
      if (fill) parts.push(`${rgb(fill)} rg`);
      if (stroke) parts.push(`${n(width)} w ${rgb(stroke)} RG`);
      parts.push(`${n(x)} ${n(PH - y - h)} ${n(w)} ${n(h)} re`);
      parts.push(fill && stroke ? 'B' : fill ? 'f' : 'S', 'Q');
      ops().push(parts.join(' '));
      return doc;
    },

    /** The finished file as bytes. */
    output() {
      const objects = [];
      const add = (body) => { objects.push(body); return objects.length; };
      add('<< /Type /Catalog /Pages 2 0 R >>');
      add('');                                                   // Pages, filled below
      const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
      const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
      const kids = pages.map((pageOps) => {
        const stream = pageOps.join('\n');
        const content = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
        return add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(PW)} ${n(PH)}] `
          + `/Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${content} 0 R >>`);
      });
      objects[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
      const info = add(`<< /Title (${escapePdfString(toPdfChars(title))}) /Author (${escapePdfString(toPdfChars(author))}) /Producer (Eye Test Record) >>`);

      let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
      const offsets = objects.map((body, i) => {
        const at = out.length;
        out += `${i + 1} 0 obj\n${body}\nendobj\n`;
        return at;
      });
      const xref = out.length;
      out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
      out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
      out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

      const bytes = new Uint8Array(out.length);
      for (let i = 0; i < out.length; i += 1) bytes[i] = out.charCodeAt(i) & 0xff;
      return bytes;
    },
  };
  return doc;
}
