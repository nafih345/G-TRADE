// Uploaded design files already loaded in this browser: id -> {dataUrl, width, height}. The bytes
// behind an id never change, so an entry stays valid. No network here (see billAssets.js), so the
// renderer and the tests can import it.
const store = new Map();

export const isAssetRef = (v) => typeof v === 'string' && v.startsWith('asset:');
export const getStoredAsset = (ref) => store.get(ref) || null;
export const storeAsset = (ref, entry) => { store.set(ref, entry); };

// Pixel size of pictures that are kept inside the template or store settings (data URLs).
const sizes = new Map();
export const storePictureSize = (src, size) => { sizes.set(src, size); };
/** {width, height} in pixels of a picture that has been loaded, or null. */
export const pictureSize = (src) => {
  const s = isAssetRef(src) ? store.get(src) : sizes.get(src);
  return s?.width > 0 && s?.height > 0 ? { width: s.width, height: s.height } : null;
};

/** Every picture a visual template draws: [{src, look}] (page picture, logos, images, signature). */
export function templatePictures(config, companyLogo = '') {
  const out = [];
  if (config?.schema !== 2) return out;
  const bg = config.page?.bgImage;
  if (bg?.src) out.push({ src: bg.src, look: null });
  ['header', 'summary', 'footer'].forEach((b) => (config.bands?.[b]?.elements || []).forEach((el) => {
    if (el.hidden) return;
    if (el.type === 'logo') { const src = el.src || companyLogo; if (src) out.push({ src, look: el.look || null }); }
    else if (el.src) out.push({ src: el.src, look: el.look || null });
  }));
  return out;
}
