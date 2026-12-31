// Reading an uploaded store logo. The picture keeps its resolution (up to 2000 px, enough for a logo
// as wide as an A4 page) and is only made smaller when it would not fit in the settings row.
const MAX_SIDE = 2000;
const STORED_LIMIT = 1500000; // characters of the data URL; the server refuses more

/** Largest version of a loaded image whose data URL fits `limit` characters. */
export function shrinkToLimit(img, type = 'image/png', limit = STORED_LIMIT) {
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  let side = Math.min(MAX_SIDE, Math.max(w, h));
  for (;;) {
    const k = side / Math.max(w, h);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * k));
    canvas.height = Math.max(1, Math.round(h * k));
    const g = canvas.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL(type, 0.92);
    if (url.length <= limit) return url;
    if (side <= 200) throw new Error('This logo is too detailed to store. Use a simpler or smaller picture.');
    side = Math.max(200, Math.floor(side * 0.8));
  }
}

/** Data URL of a PNG / JPG / WebP logo file. */
export async function rasterLogo(file) {
  if (!/^image\/(png|jpe?g|webp)$/.test(file?.type || '')) throw new Error('Use a PNG, JPG or WebP picture.');
  if (file.size > 8 * 1024 * 1024) throw new Error('The logo is larger than 8 MB.');
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('The logo could not be read.'));
      i.src = url;
    });
    return shrinkToLimit(img, file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png');
  } finally { URL.revokeObjectURL(url); }
}
