// Bill designer: pure geometry for resizing, rotating and measuring elements (millimetres).
// No DOM; used by the canvas, the properties panel and the tests.

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const rad = (deg) => ((Number(deg) || 0) * Math.PI) / 180;

/** Element types that hold a picture: they keep their proportions unless the user unlocks them. */
export const PICTURE_TYPES = ['logo', 'image'];
const LOCKED_BY_DEFAULT = [...PICTURE_TYPES, 'qr'];

export const isAspectLocked = (el) => (typeof el?.lockAspect === 'boolean' ? el.lockAspect : LOCKED_BY_DEFAULT.includes(el?.type));

/** Any angle → -180 < a <= 180, 2 decimals. */
export function normalizeAngle(deg) {
  let a = (Number(deg) || 0) % 360;
  if (a > 180) a -= 360;
  if (a <= -180) a += 360;
  return r2(a) || 0;
}

/**
 * New box after dragging a handle by (dx, dy) page millimetres. The opposite corner / side stays
 * where it is on the page, also when the element is rotated. There is no maximum size.
 *   handle  'nw' 'n' 'ne' 'e' 'se' 's' 'sw' 'w'
 *   lock    keep width : height (corner and side handles alike)
 *   snap    (mm) => mm, applied to the moved edges of an unrotated box only
 */
export function resizeBox(o, handle, dx, dy, { lock = false, min = 1, minH = min, snap = null } = {}) {
  const t = rad(o.rotation);
  const cos = Math.cos(t);
  const sin = Math.sin(t);
  // Pointer movement in the element's own (unrotated) axes.
  const lx = dx * cos + dy * sin;
  const ly = -dx * sin + dy * cos;
  const sx = handle.includes('e') ? 1 : handle.includes('w') ? -1 : 0;
  const sy = handle.includes('s') ? 1 : handle.includes('n') ? -1 : 0;
  let w = o.w + sx * lx;
  let h = o.h + sy * ly;
  if (snap && !o.rotation) {
    if (sx > 0) w = snap(o.x + w) - o.x;
    if (sx < 0) w = o.x + o.w - snap(o.x + o.w - w);
    if (sy > 0) h = snap(o.y + h) - o.y;
    if (sy < 0) h = o.y + o.h - snap(o.y + o.h - h);
  }
  if (lock && o.w > 0 && o.h > 0) {
    let k;
    if (sx && sy) k = Math.abs(w / o.w - 1) >= Math.abs(h / o.h - 1) ? w / o.w : h / o.h;
    else k = sx ? w / o.w : h / o.h;
    k = Math.max(k, min / o.w, minH / o.h);
    w = o.w * k;
    h = o.h * k;
  } else {
    w = Math.max(min, w);
    h = Math.max(minH, h);
  }
  // Keep the anchor (opposite corner, or opposite side's middle) fixed on the page.
  const ax = -sx;
  const ay = -sy;
  const cx = o.x + o.w / 2;
  const cy = o.y + o.h / 2;
  const anchorX = cx + (ax * o.w / 2) * cos - (ay * o.h / 2) * sin;
  const anchorY = cy + (ax * o.w / 2) * sin + (ay * o.h / 2) * cos;
  const ncx = anchorX - ((ax * w / 2) * cos - (ay * h / 2) * sin);
  const ncy = anchorY - ((ax * w / 2) * sin + (ay * h / 2) * cos);
  return { x: r2(ncx - w / 2), y: r2(ncy - h / 2), w: r2(w), h: r2(h) };
}

/** Typing a width or height: the other side follows when proportions are kept. */
export function sizePatch(el, key, value) {
  const v = Math.max(key === 'w' ? 0.5 : 0.2, Number(value) || 0);
  if (!isAspectLocked(el) || !(el.w > 0) || !(el.h > 0)) return { [key]: r2(v) };
  return key === 'w' ? { w: r2(v), h: r2((v * el.h) / el.w) } : { h: r2(v), w: r2((v * el.w) / el.h) };
}

/** Box with the picture's own proportions: same centre, as large as fits in the present box. */
export function fitBoxToPicture(el, naturalW, naturalH) {
  if (!(naturalW > 0) || !(naturalH > 0)) return {};
  const k = Math.min(el.w / naturalW, el.h / naturalH);
  const w = naturalW * k;
  const h = naturalH * k;
  return { x: r2(el.x + (el.w - w) / 2), y: r2(el.y + (el.h - h) / 2), w: r2(w), h: r2(h) };
}

/** Outer (axis-aligned) box a rotated element covers on the page. */
export function rotatedBounds(el) {
  const t = rad(el.rotation);
  if (!t) return { x: el.x, y: el.y, w: el.w, h: el.h };
  const c = Math.abs(Math.cos(t));
  const s = Math.abs(Math.sin(t));
  const w = el.w * c + el.h * s;
  const h = el.w * s + el.h * c;
  return { x: r2(el.x + el.w / 2 - w / 2), y: r2(el.y + el.h / 2 - h / 2), w: r2(w), h: r2(h) };
}

/** Angle (deg) for the rotation handle: pointer relative to the centre, 0 = straight up. */
export function pointerAngle(cx, cy, px, py, step = 0) {
  const a = (Math.atan2(py - cy, px - cx) * 180) / Math.PI + 90;
  return normalizeAngle(step ? Math.round(a / step) * step : a);
}

export const PRINT_DPI_GOOD = 150;

/** Printed resolution (dots per inch) of a picture drawn in a w × h mm box. */
export function effectiveDpi(pxW, pxH, w, h, fit = 'contain') {
  if (!(pxW > 0) || !(pxH > 0) || !(w > 0) || !(h > 0)) return null;
  const dx = pxW / (w / 25.4);
  const dy = pxH / (h / 25.4);
  // contain: the tighter side sets the scale (higher dpi); cover / fill: the looser one.
  return Math.round(fit === 'contain' ? Math.max(dx, dy) : Math.min(dx, dy));
}
