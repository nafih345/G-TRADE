// "Download PDF" of a bill, made in this browser without any server or internet.
//
// The bill is laid out by the same document that prints (same HTML, same fit pass), then each page
// is drawn as a picture and put in a PDF of the exact paper size. Text in that file cannot be
// selected; Print → "Save as PDF" gives a PDF with real text.
import { jpegPagesToPdf } from './jpegPdf.js';

const MM_PX = 96 / 25.4;
const DPI = 250;
const MAX_PIXELS = 24e6;

function openFrame(html, width) {
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    Object.assign(frame.style, { position: 'fixed', left: '-10000px', top: '0', width: `${Math.max(940, width)}px`, height: '1200px', border: '0', opacity: '0', pointerEvents: 'none' });
    const started = Date.now();
    frame.onload = () => {
      const wait = () => {
        if (frame.contentWindow?.__gtradePrintReport?.ready || Date.now() - started > 8000) resolve(frame);
        else setTimeout(wait, 40);
      };
      wait();
    };
    frame.onerror = () => { frame.remove(); reject(new Error('The bill could not be prepared.')); };
    frame.srcdoc = html;
    document.body.appendChild(frame);
  });
}

async function drawPage(pageEl, css) {
  const wPx = pageEl.offsetWidth;
  const hPx = pageEl.offsetHeight;
  const k = Math.min(DPI / 96, Math.sqrt(MAX_PIXELS / (wPx * hPx)));
  const copy = pageEl.cloneNode(true);
  copy.style.margin = '0';
  copy.style.boxShadow = 'none';
  const root = document.implementation.createHTMLDocument('').createElement('div');
  root.className = 'bd-root';
  root.appendChild(copy);
  const style = root.ownerDocument.createElement('style');
  style.textContent = css;
  root.insertBefore(style, copy);
  const xml = new XMLSerializer().serializeToString(root);
  const W = Math.round(wPx * k);
  const H = Math.round(hPx * k);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${wPx} ${hPx}"><foreignObject x="0" y="0" width="${wPx}" height="${hPx}">${xml}</foreignObject></svg>`;
  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error('This browser could not draw the bill. Use Print and choose “Save as PDF”.'));
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml ? svg : '')}`;
  });
  await img.decode?.().catch(() => {});
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);
  ctx.drawImage(img, 0, 0, W, H);
  const blob = await new Promise((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.93); });
  if (!blob) throw new Error('This browser could not draw the bill. Use Print and choose “Save as PDF”.');
  return { jpeg: new Uint8Array(await blob.arrayBuffer()), width: W, height: H, widthMm: wPx / MM_PX, heightMm: hPx / MM_PX };
}

/** A File with every page of a rendered bill (renderTemplateHtml(...).html). */
export async function billHtmlToPdf(html, { fileName = 'bill.pdf', title = '', geometry } = {}) {
  const frame = await openFrame(html, (geometry?.pageW || 210) * MM_PX + 80);
  try {
    const doc = frame.contentDocument;
    const els = [...doc.querySelectorAll('.bd-page')];
    if (!els.length) throw new Error('There is no page to save.');
    const css = [...doc.querySelectorAll('head style')].map((s) => s.textContent).join('\n').replace(/@media screen\{[\s\S]*$/, '').replace(/@page\{[^}]*\}/g, '');
    const pages = [];
    for (const el of els) {
      const p = await drawPage(el, css); // one page at a time: each needs a large canvas
      const exactH = geometry?.pageH && Math.abs(p.heightMm - geometry.pageH) < 1 ? geometry.pageH : p.heightMm;
      const exactW = geometry?.pageW && Math.abs(p.widthMm - geometry.pageW) < 1 ? geometry.pageW : p.widthMm;
      pages.push({ ...p, widthMm: exactW, heightMm: exactH });
    }
    return new File([jpegPagesToPdf(pages, { title })], fileName, { type: 'application/pdf' });
  } finally { frame.remove(); }
}

export const pdfName = (s) => `${String(s || 'bill').replace(/[^\w\-. ()]+/g, '_').slice(0, 100) || 'bill'}.pdf`;
