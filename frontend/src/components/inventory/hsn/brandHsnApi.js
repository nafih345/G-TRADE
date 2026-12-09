// Brand → HSN pattern API calls (backend: apps/masters/hsn_mapping.py). Every call is scoped to
// the signed-in tenant by the server.
import axios from 'axios';

const BRANDS = '/api/masters/brands/';

/** The brand's mappings, default first. Uses the brand id when the master has one, otherwise
 *  the typed name (an unknown name is simply []). */
export async function fetchBrandHsnMappings({ brandId, brandName }) {
  if (brandId) {
    const res = await axios.get(`${BRANDS}${brandId}/hsn-mappings/`);
    return Array.isArray(res.data) ? res.data : [];
  }
  const name = String(brandName || '').trim();
  if (!name) return [];
  const res = await axios.get(`${BRANDS}hsn-mappings-by-name/`, { params: { name } });
  return Array.isArray(res.data) ? res.data : [];
}

/** Every active HSN code of the tenant (the modal's "Show All HSN Codes"). */
export async function fetchAllHsnCodes() {
  const res = await axios.get('/api/masters/hsn/', { params: { active: 1 } });
  const data = res.data;
  return Array.isArray(data) ? data : (data?.results || []);
}

/** Create the code if new and map it to the brand, in one server transaction.
 *  → { mapping, hsn_created, mapping_created, tax_mismatch } */
export async function quickMapBrandHsn({ brandId, brandName, hsnCode, patternLabel, description, taxPercentage, isDefault }) {
  const res = await axios.post(`${BRANDS}quick-map-hsn/`, {
    ...(brandId ? { brand: brandId } : { brand_name: brandName }),
    hsn_code: hsnCode,
    pattern_label: patternLabel || '',
    description: description || '',
    tax_percentage: taxPercentage,
    is_default: Boolean(isDefault),
  });
  return res.data;
}

/** A code with no brand to map it to (no brand picked yet). */
export async function createHsnCode({ hsnCode, description, taxPercentage }) {
  const res = await axios.post('/api/masters/hsn/', {
    hsn_code: hsnCode, description: description || '', tax_percentage: taxPercentage,
  });
  return res.data;
}

// ── HSN master management (/api/hsn-master/ = /api/masters/hsn/) ────────────────────────────
const HSN = '/api/hsn-master/';

/** Master rows with `brands` [{mapping_id, brand, brand_name, pattern_label, is_default}] and
 *  `linked_products` (count). Filters: search, brand (id), brandName, active. */
export async function fetchHsnMaster({ search, brand, brandName, active } = {}) {
  const params = {};
  if (search) params.search = search;
  if (brand) params.brand = brand;
  else if (brandName) params.brand_name = brandName;
  if (active) params.active = 1;
  const res = await axios.get(HSN, { params });
  const data = res.data;
  return Array.isArray(data) ? data : (data?.results || []);
}

/** {brands, products_count, products_by_brand: [{brand_name, count, products: [{id, name, sku}]}]} */
export async function fetchHsnDetails(id) {
  return (await axios.get(`${HSN}${id}/details/`)).data;
}

/** Create (no id) or update an HSN code. `brandLinks` given → its brand mappings become exactly
 *  that list ([{brand | brand_name, pattern_label, is_default}]). */
export async function saveHsnMaster(id, { hsnCode, description, taxPercentage, isActive, brandLinks }) {
  const body = {};
  if (hsnCode !== undefined) body.hsn_code = hsnCode;
  if (description !== undefined) body.description = description;
  if (taxPercentage !== undefined) body.tax_percentage = taxPercentage;
  if (isActive !== undefined) body.is_active = isActive;
  if (brandLinks !== undefined) body.brand_links = brandLinks;
  const res = id ? await axios.patch(`${HSN}${id}/`, body) : await axios.post(HSN, body);
  return res.data;
}

/** Delete; a code still used by products answers 409 {code:'hsn_in_use', usage, can_deactivate}. */
export async function deleteHsnMaster(id, { force = false } = {}) {
  await axios.delete(`${HSN}${id}/`, { params: force ? { force: 1 } : undefined });
}

/** → {created_count, updated_count, unchanged_count, mappings_created, mappings_updated,
 *     skipped: [{row, reason}], errors: [{row, hsn_code, error}], dry_run} */
export async function bulkImportHsn(rows, { dryRun = false } = {}) {
  return (await axios.post(`${HSN}bulk-import/`, { rows, dry_run: dryRun }, { timeout: 120000 })).data;
}

/** .xlsx / .csv → {rows} parsed by the server (nothing saved). */
export async function parseHsnImportFile(file) {
  const form = new FormData();
  form.append('file', file);
  return (await axios.post(`${HSN}bulk-import/parse-file/`, form, { timeout: 60000 })).data;
}

export async function deleteBrandHsnMapping(id) {
  await axios.delete(`/api/brand-hsn-mappings/${id}/`);
}

/** Pattern label / default of one brand ↔ HSN mapping. */
export async function updateBrandHsnMapping(id, { patternLabel, isDefault }) {
  const body = {};
  if (patternLabel !== undefined) body.pattern_label = patternLabel;
  if (isDefault !== undefined) body.is_default = isDefault;
  return (await axios.patch(`/api/brand-hsn-mappings/${id}/`, body)).data;
}
