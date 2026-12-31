// Uploads of the bill designer (/api/billing/assets/) and getting a template's pictures ready
// before the synchronous renderer runs.
import axios from 'axios';
import { getStoredAsset, isAssetRef, pictureSize, storeAsset, storePictureSize, templatePictures } from './assetStore.js';
import { bakeLook, isPrepared, loadPicture } from './imageLook.js';

const BASE = '/api/billing/assets';

const blobToDataUrl = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(new Error('Could not read the file.'));
  r.readAsDataURL(blob);
});

const pending = new Map();
/** {dataUrl, width, height} of an `asset:` reference (loaded once per session). */
export function loadAsset(ref) {
  const have = getStoredAsset(ref);
  if (have) return Promise.resolve(have);
  if (!pending.has(ref)) {
    pending.set(ref, (async () => {
      try {
        const { data } = await axios.get(`${BASE}/${ref.slice(6)}/content/`, { responseType: 'blob', __silentError: true });
        const dataUrl = await blobToDataUrl(data);
        const img = await loadPicture(dataUrl);
        const entry = { dataUrl, width: img.naturalWidth, height: img.naturalHeight };
        storeAsset(ref, entry);
        return entry;
      } finally { pending.delete(ref); }
    })());
  }
  return pending.get(ref);
}

/**
 * Load every picture of the template and make its coloured copy. Resolves the list of references
 * that could not be loaded; a missing picture never stops a bill from printing.
 */
export async function prepareImages(config, companyLogo = '', { preview = false } = {}) {
  const failed = [];
  await Promise.all(templatePictures(config, companyLogo).map(async ({ src, look }) => {
    try {
      if (isAssetRef(src)) await loadAsset(src);
      else if (!pictureSize(src) && !src.startsWith('data:image/svg')) {
        const img = await loadPicture(src);
        storePictureSize(src, { width: img.naturalWidth, height: img.naturalHeight });
      }
      if (look) await bakeLook(src, look, { preview });
    } catch (e) {
      console.error('bill picture not available', src.slice(0, 60), e);
      failed.push(src);
    }
  }));
  return failed;
}

export const imagesReady = (config, companyLogo = '', opts = {}) => templatePictures(config, companyLogo).every(({ src, look }) => isPrepared(src, look, opts));

export const fetchAssets = (kind = '') => axios.get(`${BASE}/`, { params: kind ? { kind } : {} }).then((r) => r.data || []);
export const deleteAsset = (id) => axios.delete(`${BASE}/${id}/`);

/** Upload a File/Blob; its bytes are stored exactly as they are. */
export async function uploadAsset(file, kind, name) {
  const form = new FormData();
  form.append('kind', kind);
  form.append('file', file, name || file.name || 'file');
  const { data } = await axios.post(`${BASE}/`, form, { timeout: 120000 });
  if (kind !== 'original' && !getStoredAsset(data.ref)) {
    const dataUrl = await blobToDataUrl(file);
    storeAsset(data.ref, { dataUrl, width: data.width, height: data.height });
  }
  return data;
}

export const PICTURE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif';
export function checkPicture(file) {
  if (!file) return 'Choose a picture.';
  if (!/^image\/(png|jpe?g|webp|gif)$/.test(file.type)) return 'Use a PNG, JPG, WebP or GIF picture.';
  if (file.size > 8 * 1024 * 1024) return 'The picture is larger than 8 MB.';
  return '';
}
