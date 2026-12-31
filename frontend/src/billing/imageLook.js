// Logo / picture colours for the bill designer. Non-destructive: the uploaded picture is never
// changed. A template stores only the settings (`look`); this module derives the coloured copy
// from the original, pixel by pixel, at the original's resolution, so nothing depends on browser
// filters (Chrome rasterises filtered content at screen resolution when it prints).
//
// The colour follows the visible shape: every mode leaves the alpha channel alone, so a gradient
// shows inside the logo and transparent areas stay transparent.
import { getStoredAsset, isAssetRef } from './assetStore.js';

export const DEFAULT_STOPS = [{ at: 0, color: '#1d4ed8' }, { at: 100, color: '#7c3aed' }];
export const LOOK_MODES = [
  { value: 'original', label: 'Original' }, { value: 'solid', label: 'One colour' }, { value: 'tint', label: 'Tint' },
  { value: 'linear', label: 'Linear gradient' }, { value: 'radial', label: 'Radial gradient' },
];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const n = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== null && v !== undefined ? Number(v) : d);

export function parseHex(hex, fallback = [0, 0, 0]) {
  const s = String(hex || '').replace('#', '');
  const f = s.length === 3 ? s.split('').map((c) => c + c).join('') : s.slice(0, 6);
  return /^[0-9a-fA-F]{6}$/.test(f) ? [0, 2, 4].map((i) => parseInt(f.slice(i, i + 2), 16)) : fallback;
}

/** The settings with nothing but meaningful values, or null when the picture prints as uploaded. */
export function cleanLook(look) {
  if (!look || typeof look !== 'object') return null;
  const out = {};
  const mode = LOOK_MODES.some((m) => m.value === look.mode) ? look.mode : 'original';
  if (mode !== 'original') { out.mode = mode; out.strength = clamp(n(look.strength, 1), 0, 1); }
  if (mode === 'solid' || mode === 'tint') out.color = look.color || '#1d4ed8';
  if (mode === 'linear' || mode === 'radial') {
    const stops = (Array.isArray(look.stops) && look.stops.length >= 2 ? look.stops : DEFAULT_STOPS)
      .map((s) => ({ at: clamp(n(s.at, 0), 0, 100), color: s.color || '#000000' })).sort((a, b) => a.at - b.at);
    out.stops = stops;
    out.angle = n(look.angle, 90);
  }
  ['brightness', 'contrast', 'saturation'].forEach((k) => { const v = clamp(n(look[k], 1), 0, 3); if (v !== 1) out[k] = v; });
  const g = clamp(n(look.grayscale, 0), 0, 1);
  if (g) out.grayscale = g;
  if (look.removeBg) { out.removeBg = true; out.tolerance = clamp(n(look.tolerance, 12), 0, 100); }
  return Object.keys(out).length ? out : null;
}

function stopTable(stops) {
  const table = new Uint8ClampedArray(256 * 3);
  const list = stops.map((s) => ({ at: s.at / 100, rgb: parseHex(s.color) }));
  for (let i = 0; i < 256; i += 1) {
    const p = i / 255;
    let a = list[0];
    let b = list[list.length - 1];
    for (let k = 0; k < list.length - 1; k += 1) if (p >= list[k].at && p <= list[k + 1].at) { a = list[k]; b = list[k + 1]; break; }
    if (p <= list[0].at) b = a; else if (p >= list[list.length - 1].at) a = b;
    const f = b.at > a.at ? (p - a.at) / (b.at - a.at) : 0;
    for (let c = 0; c < 3; c += 1) table[i * 3 + c] = a.rgb[c] + (b.rgb[c] - a.rgb[c]) * f;
  }
  return table;
}

/** Box of the visible pixels (alpha > 8): gradients run across the logo itself, not its padding. */
export function visibleBounds(data, w, h) {
  let x0 = w; let y0 = h; let x1 = -1; let y1 = -1;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (data[(y * w + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
  }
  return x1 < 0 ? { x: 0, y: 0, w, h } : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

export function hasTransparency(data) {
  for (let i = 3; i < data.length; i += 4) if (data[i] < 250) return true;
  return false;
}

/** Make the plain background around the logo transparent: flood fill from the edges of the picture
 *  over pixels close to the corner colour. The same colour inside the logo is kept. */
export function removeEdgeBackground(data, w, h, tolerance = 12) {
  const corner = [0, (w - 1) * 4, (h - 1) * w * 4, (h * w - 1) * 4].map((i) => [data[i], data[i + 1], data[i + 2], data[i + 3]]);
  const bg = corner.filter((c) => c[3] > 8).sort((a, b) => (b[0] + b[1] + b[2]) - (a[0] + a[1] + a[2]))[0];
  if (!bg) return data;
  const limit = (tolerance / 100) * 441.7;
  const soft = limit + 30;
  const dist = (i) => Math.hypot(data[i] - bg[0], data[i + 1] - bg[1], data[i + 2] - bg[2]);
  const seen = new Uint8Array(w * h);
  const stack = [];
  const push = (p) => { if (!seen[p]) { seen[p] = 1; stack.push(p); } };
  for (let x = 0; x < w; x += 1) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y += 1) { push(y * w); push(y * w + w - 1); }
  while (stack.length) {
    const p = stack.pop();
    const i = p * 4;
    const d = data[i + 3] < 8 ? 0 : dist(i);
    if (d > soft) continue;
    if (d > limit) { data[i + 3] = Math.round(data[i + 3] * ((d - limit) / (soft - limit))); continue; } // smooth edge
    data[i + 3] = 0;
    const x = p % w;
    if (x > 0) push(p - 1);
    if (x < w - 1) push(p + 1);
    if (p >= w) push(p - w);
    if (p < w * (h - 1)) push(p + w);
  }
  return data;
}

/** Apply a look to RGBA pixels in place. Alpha changes only through removeBg. */
export function applyLook(data, w, h, rawLook) {
  const look = cleanLook(rawLook);
  if (!look) return data;
  if (look.removeBg) removeEdgeBackground(data, w, h, look.tolerance);
  const { brightness = 1, contrast = 1, saturation = 1, grayscale = 0, mode, strength = 1 } = look;
  const adjust = brightness !== 1 || contrast !== 1 || saturation !== 1 || grayscale > 0;
  const colour = mode === 'solid' || mode === 'tint' ? parseHex(look.color) : null;
  const table = look.stops ? stopTable(look.stops) : null;
  const box = table ? visibleBounds(data, w, h) : null;
  const ang = ((look.angle ?? 90) * Math.PI) / 180;
  // CSS convention: 0° = towards the top, 90° = towards the right.
  const gx = Math.sin(ang);
  const gy = -Math.cos(ang);
  const len = box ? Math.max(1, Math.abs(box.w * gx) + Math.abs(box.h * gy)) : 1;
  const cx = box ? box.x + (box.w - 1) / 2 : 0;
  const cy = box ? box.y + (box.h - 1) / 2 : 0;
  const radius = box ? Math.max(1, Math.hypot(box.w, box.h) / 2) : 1;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      if (!data[i + 3]) continue;
      let r = data[i]; let g = data[i + 1]; let b = data[i + 2];
      if (adjust) {
        const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const sat = saturation * (1 - grayscale);
        r = (l + (r - l) * sat) * brightness; g = (l + (g - l) * sat) * brightness; b = (l + (b - l) * sat) * brightness;
        if (contrast !== 1) { r = (r - 128) * contrast + 128; g = (g - 128) * contrast + 128; b = (b - 128) * contrast + 128; }
        r = clamp(r, 0, 255); g = clamp(g, 0, 255); b = clamp(b, 0, 255);
      }
      if (mode) {
        let tr; let tg; let tb;
        if (table) {
          const p = mode === 'radial' ? Math.hypot(x - cx, y - cy) / radius : ((x - cx) * gx + (y - cy) * gy) / len + 0.5;
          const k = Math.round(clamp(p, 0, 1) * 255) * 3;
          tr = table[k]; tg = table[k + 1]; tb = table[k + 2];
        } else if (mode === 'tint') {
          // Tint keeps the light and dark parts: black → the colour, white stays white.
          const l = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
          tr = colour[0] + (255 - colour[0]) * l; tg = colour[1] + (255 - colour[1]) * l; tb = colour[2] + (255 - colour[2]) * l;
        } else { [tr, tg, tb] = colour; }
        r += (tr - r) * strength; g += (tg - g) * strength; b += (tb - b) * strength;
      }
      data[i] = r; data[i + 1] = g; data[i + 2] = b;
    }
  }
  return data;
}

// ---- prepared copies ----------------------------------------------------------------------------
// Rendering a bill is synchronous, reading a picture is not: prepareImages() (billAssets.js) fills
// this cache first and the renderer then asks preparedImage().

const PREVIEW_PX = 700;   // enough for the designer canvas while a slider is dragged
const FULL_PX = 2400;
const MAX_CACHE = 40;
const baked = new Map();  // key -> data URL
const latest = new Map(); // source -> last baked copy, shown while a new one is being made

const keyOf = (src, look, preview) => `${preview ? 'p' : 'f'}|${JSON.stringify(look)}|${src.length}|${src.slice(0, 64)}|${src.slice(-64)}|${src.slice(src.length >> 1, (src.length >> 1) + 64)}`;

/** Data URL of an uploaded picture or `asset:` reference; '' while an asset is not loaded. */
export const sourceData = (src) => (isAssetRef(src) ? getStoredAsset(src)?.dataUrl || '' : src || '');

export function preparedImage(src, look, { preview = false } = {}) {
  const data = sourceData(src);
  const clean = cleanLook(look);
  if (!data || !clean) return data;
  return baked.get(keyOf(data, clean, preview)) || (preview ? latest.get(src) : baked.get(keyOf(data, clean, true))) || data;
}

export const isPrepared = (src, look, { preview = false } = {}) => {
  const data = sourceData(src);
  const clean = cleanLook(look);
  return !!data && (!clean || baked.has(keyOf(data, clean, preview)));
};

export function loadPicture(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('The picture could not be read.'));
    img.src = src;
  });
}

export async function bakeLook(src, look, { preview = false } = {}) {
  const data = sourceData(src);
  const clean = cleanLook(look);
  if (!data || !clean) return data;
  const key = keyOf(data, clean, preview);
  if (baked.has(key)) return baked.get(key);
  const img = await loadPicture(data);
  // An SVG has no pixels of its own: draw it large enough to print sharply.
  const vector = data.startsWith('data:image/svg');
  const nw = img.naturalWidth || 300;
  const nh = img.naturalHeight || 300;
  const target = preview ? PREVIEW_PX : FULL_PX;
  const k = vector ? target / Math.max(nw, nh) : Math.min(1, target / Math.max(nw, nh));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(nw * k));
  canvas.height = Math.max(1, Math.round(nh * k));
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, 0, 0, canvas.width, canvas.height);
  const px = g.getImageData(0, 0, canvas.width, canvas.height);
  applyLook(px.data, canvas.width, canvas.height, clean);
  g.putImageData(px, 0, 0);
  const out = canvas.toDataURL('image/png');
  baked.set(key, out);
  latest.set(src, out);
  while (baked.size > MAX_CACHE) baked.delete(baked.keys().next().value);
  return out;
}
