// Name a product gets when Product Name is left blank (Add New Product / Add Multiple Items):
// "Ray-Ban RB3025 Black / M", else "Frames Black / M", else the SKU, else "Item".
// The server applies the same rule (backend/apps/products/naming.py) — keep the two in step.
const s = (v) => String(v ?? '').trim();

export function fallbackProductName({ brand = '', modelNo = '', category = '', subCategory = '', attributes = [], sku = '' } = {}) {
  let head = [s(brand), s(modelNo)].filter(Boolean);
  if (!head.length) {
    const kind = s(subCategory) || s(category);
    if (kind) head = [kind];
  }
  const tail = (attributes || []).map(s).filter(Boolean).join(' / ');
  let name = [head.join(' '), tail].filter(Boolean).join(' ');
  if (!head.length && tail) name = `Item ${tail}`;
  return (name || s(sku) || 'Item').slice(0, 255);
}
