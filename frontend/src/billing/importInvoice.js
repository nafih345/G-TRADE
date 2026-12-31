// Import existing invoice: reads a PDF, PNG or JPG in the browser. Nothing is sent anywhere while
// reading; pdf.js is part of the build (its worker too), so this also works without internet on the
// Windows edition. Loaded only when the import dialog opens.
import { fontFor, joinRuns, pictureSize, recordedDensity } from './importLayout.js';

const MB = 1024 * 1024;
export const IMPORT_ACCEPT = 'application/pdf,image/png,image/jpeg,.pdf,.png,.jpg,.jpeg';
export const MAX_IMPORT_BYTES = { pdf: 15 * MB, picture: 12 * MB };
const PRINT_DPI = 250;
const MAX_CANVAS_PIXELS = 24e6;

const readBytes = async (file) => new Uint8Array(await file.arrayBuffer());

/** 'pdf' | 'png' | 'jpg' from the first bytes of the file (its name and stated type can be wrong). */
export function sniff(bytes) {
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return 'pdf';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  return '';
}

let pdfjs = null;
async function loadPdfJs() {
  if (!pdfjs) {
    const [lib, worker] = await Promise.all([
      import('pdfjs-dist/legacy/build/pdf.min.mjs'),
      import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker'),
    ]);
    lib.GlobalWorkerOptions.workerPort = new worker.default();
    pdfjs = lib;
  }
  return pdfjs;
}

// While `on`, canvases that pdf.js draws to ignore text, so a page can be drawn without its words.
const textOff = { on: false };
function muteText(ctx) {
  const skip = () => {};
  ctx.fillText = skip;
  ctx.strokeText = skip;
  return ctx;
}
class InvoiceCanvasFactory {
  create(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, width);
    canvas.height = Math.max(1, height);
    const context = canvas.getContext('2d');
    if (textOff.on) muteText(context);
    return { canvas, context };
  }

  reset(entry, width, height) { entry.canvas.width = Math.max(1, width); entry.canvas.height = Math.max(1, height); }

  destroy(entry) { entry.canvas.width = 0; entry.canvas.height = 0; entry.canvas = null; entry.context = null; }
}

/** Open a file: {type, name, file, pages, ...}. Throws an Error in plain words. */
export async function openInvoiceFile(file) {
  if (!file?.size) throw new Error('The file is empty.');
  const head = new Uint8Array(await file.slice(0, 1024).arrayBuffer());
  const type = sniff(head);
  if (!type) throw new Error('Use a PDF, PNG, JPG or JPEG file.');
  const limit = type === 'pdf' ? MAX_IMPORT_BYTES.pdf : MAX_IMPORT_BYTES.picture;
  if (file.size > limit) throw new Error(`The file is larger than ${limit / MB} MB.`);
  if (type !== 'pdf') {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error('The picture could not be read. It may be damaged.'));
        i.src = url;
      });
      const size = pictureSize(img.naturalWidth, img.naturalHeight, recordedDensity(await readBytes(file)));
      return { type, name: file.name, file, pages: 1, url, px: { w: img.naturalWidth, h: img.naturalHeight }, size };
    } catch (e) { URL.revokeObjectURL(url); throw e; }
  }
  const lib = await loadPdfJs();
  let doc;
  try {
    doc = await lib.getDocument({
      data: await readBytes(file), isEvalSupported: false, CanvasFactory: InvoiceCanvasFactory, enableXfa: false, stopAtErrors: false,
    }).promise;
  } catch (e) {
    if (e?.name === 'PasswordException') throw new Error('This PDF is protected with a password. Save a copy without the password and import that.');
    throw new Error('This PDF could not be read. It may be damaged.');
  }
  return { type, name: file.name, file, pages: doc.numPages, doc };
}

export function closeInvoiceFile(opened) {
  if (opened?.url) URL.revokeObjectURL(opened.url);
  opened?.doc?.destroy?.();
}

const toHex = (r, g, b) => `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;

async function drawPage(page, scale, withText) {
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  textOff.on = !withText;
  if (!withText) muteText(ctx);
  try {
    await page.render({ canvasContext: ctx, viewport, background: '#ffffff', annotationMode: 1 }).promise;
  } finally { textOff.on = false; }
  return canvas;
}

/**
 * Read one page of an opened PDF:
 *   size {w, h} mm · full / plain  canvases with and without the text · runs  the page's texts
 * A run the plain drawing still shows (letters drawn as shapes) is marked `baked`: it is part of the
 * picture and cannot become an editable text.
 */
export async function readPdfPage(opened, number) {
  const page = await opened.doc.getPage(number);
  const base = page.getViewport({ scale: 1 });
  const unit = (page.userUnit || 1) * (25.4 / 72);
  const size = { w: Math.round(base.width * unit * 100) / 100, h: Math.round(base.height * unit * 100) / 100 };
  if (size.w < 40 || size.h < 40 || size.w > 1000 || size.h > 1500) throw new Error(`The page is ${Math.round(size.w)} × ${Math.round(size.h)} mm, which is not a bill size.`);
  let scale = (PRINT_DPI / 25.4) * unit;
  scale = Math.min(scale, Math.sqrt(MAX_CANVAS_PIXELS / (base.width * base.height)));
  const full = await drawPage(page, scale, true); // also loads the fonts' real names
  const plain = await drawPage(page, scale, false);
  const content = await page.getTextContent();
  const pieces = [];
  let rotated = 0;
  content.items.forEach((it) => {
    if (!it.str || !it.str.trim()) return;
    const [a, b, c, d, e, f] = page.getViewport({ scale: 1 }).transform;
    const [ta, tb, tc, td, tx, ty] = it.transform;
    const x = a * tx + c * ty + e;
    const y = b * tx + d * ty + f;
    const dirX = a * ta + c * tb;
    const dirY = b * ta + d * tb;
    if (Math.abs(dirY) > Math.abs(dirX) * 0.05 || dirX < 0) { rotated += 1; return; }
    const sizePt = Math.hypot(a * tc + c * td, b * tc + d * td) * (page.userUnit || 1);
    let font = {};
    try { font = page.commonObjs.has(it.fontName) ? page.commonObjs.get(it.fontName) : {}; } catch { font = {}; }
    const fontName = font?.name || '';
    pieces.push({
      str: it.str, x: x * unit, base: y * unit, w: it.width * unit, size: sizePt,
      bold: !!(font?.bold || font?.black) || /bold|black|heavy|semibold/i.test(fontName), italic: !!font?.italic || /italic|oblique/i.test(fontName),
      family: fontFor(fontName, content.styles?.[it.fontName]?.fontFamily),
    });
  });
  const runs = joinRuns(pieces);
  const k = full.width / size.w;
  const fctx = full.getContext('2d');
  const pctx = plain.getContext('2d');
  runs.forEach((r) => {
    const x = Math.max(0, Math.floor(r.x * k));
    const y = Math.max(0, Math.floor(r.y * k));
    const w = Math.min(full.width - x, Math.max(1, Math.ceil(r.w * k)));
    const h = Math.min(full.height - y, Math.max(1, Math.ceil(r.h * k)));
    if (w < 1 || h < 1) { r.baked = true; return; }
    const A = fctx.getImageData(x, y, w, h).data;
    const B = pctx.getImageData(x, y, w, h).data;
    let best = 0;
    let at = 0;
    for (let i = 0; i < A.length; i += 4) {
      const diff = Math.abs(A[i] - B[i]) + Math.abs(A[i + 1] - B[i + 1]) + Math.abs(A[i + 2] - B[i + 2]);
      if (diff > best) { best = diff; at = i; }
    }
    // Hidden text (an OCR layer under a scan) or letters drawn as shapes: nothing disappeared.
    if (best < 40) r.baked = true;
    else r.color = toHex(A[at], A[at + 1], A[at + 2]);
  });
  page.cleanup();
  return { size, full, plain, runs, rotated, scanned: !runs.some((r) => !r.baked) };
}

/** A canvas as an upload file: PNG while it is small enough (sharp lines), else JPEG. */
export async function canvasFile(canvas, name) {
  const blob = (type, q) => new Promise((resolve) => { canvas.toBlob(resolve, type, q); });
  const png = await blob('image/png');
  const stem = String(name || 'page').replace(/\.[^.]+$/, '');
  if (png && png.size <= 3 * MB) return new File([png], `${stem}.png`, { type: 'image/png' });
  const jpg = await blob('image/jpeg', 0.92);
  return new File([jpg], `${stem}.jpg`, { type: 'image/jpeg' });
}

/** The paper colour around an area (its corners), for a cover patch that does not show. */
export function colorAround(canvas, size, area) {
  try {
    const k = canvas.width / size.w;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const pts = [[area.x, area.y], [area.x + area.w, area.y], [area.x, area.y + area.h], [area.x + area.w, area.y + area.h]];
    const px = pts.map(([x, y]) => [...ctx.getImageData(Math.max(0, Math.min(canvas.width - 1, Math.round(x * k))), Math.max(0, Math.min(canvas.height - 1, Math.round(y * k * (canvas.height / canvas.width) * (size.w / size.h)))), 1, 1).data]);
    px.sort((p, q) => (q[0] + q[1] + q[2]) - (p[0] + p[1] + p[2]));
    return toHex(px[0][0], px[0][1], px[0][2]);
  } catch { return '#ffffff'; }
}
