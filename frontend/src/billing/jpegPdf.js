// A PDF made of full-page pictures. Pure: bytes in, bytes out.
const PT_PER_MM = 72 / 25.4;
const latin = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
const num = (v) => String(Math.round(v * 100) / 100);

/** pages = [{jpeg: Uint8Array, width, height (px), widthMm, heightMm}] → Uint8Array */
export function jpegPagesToPdf(pages, { title = '' } = {}) {
  const parts = [];
  const offsets = [];
  let length = 0;
  const push = (chunk) => { const b = typeof chunk === 'string' ? latin(chunk) : chunk; parts.push(b); length += b.length; };
  const obj = (id, body) => { offsets[id] = length; push(`${id} 0 obj\n`); body(); push('\nendobj\n'); };
  // UTF-16 with a byte-order mark, so names in any script survive.
  const hex = `<FEFF${[...String(title)].flatMap((ch) => ch.split('')).map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')}>`;
  push('%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n');
  obj(1, () => push('<</Type/Catalog/Pages 2 0 R>>'));
  obj(2, () => push(`<</Type/Pages/Count ${pages.length}/Kids[${pages.map((_, i) => `${4 + i * 3} 0 R`).join(' ')}]>>`));
  obj(3, () => push(`<</Title ${hex}/Producer(G-OPTICALS ERP)>>`));
  pages.forEach((p, i) => {
    const id = 4 + i * 3;
    const w = num(p.widthMm * PT_PER_MM);
    const h = num(p.heightMm * PT_PER_MM);
    const draw = `q ${w} 0 0 ${h} 0 0 cm /P Do Q`;
    obj(id, () => push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${w} ${h}]/Resources<</XObject<</P ${id + 2} 0 R>>>>/Contents ${id + 1} 0 R>>`));
    obj(id + 1, () => push(`<</Length ${draw.length}>>stream\n${draw}\nendstream`));
    obj(id + 2, () => {
      push(`<</Type/XObject/Subtype/Image/Width ${p.width}/Height ${p.height}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${p.jpeg.length}>>stream\n`);
      push(p.jpeg);
      push('\nendstream');
    });
  });
  const start = length;
  const count = 4 + pages.length * 3;
  push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let i = 1; i < count; i += 1) push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<</Size ${count}/Root 1 0 R/Info 3 0 R>>\nstartxref\n${start}\n%%EOF`);
  const out = new Uint8Array(length);
  let at = 0;
  parts.forEach((b) => { out.set(b, at); at += b.length; });
  return out;
}
