"""Fallback product name for when the user leaves Product Name blank.

Product Name is optional on Add New Product and Add Multiple Items, but `Product.name` stays a
required column (every list, bill and label shows it). A blank name is filled from the fields
the user did enter: "Ray-Ban RB3025 Black / M", else "Frames Black / M", else the SKU, else "Item".

Mirrored by frontend/src/utils/productFallbackName.js — keep the two in step.
"""


def _s(value):
    return str(value or '').strip()


def fallback_product_name(brand='', model_no='', category='', sub_category='', attributes=None, sku=''):
    head = [p for p in (_s(brand), _s(model_no)) if p]
    if not head:
        kind = _s(sub_category) or _s(category)
        if kind:
            head = [kind]
    values = [_s(v) for v in (attributes or []) if _s(v)]
    tail = ' / '.join(values)
    name = ' '.join(p for p in (' '.join(head), tail) if p)
    if not head and tail:
        name = f'Item {tail}'
    return (name or _s(sku) or 'Item')[:255]


def fallback_name_from_payload(data):
    """Same name from a raw product payload (Add New Product / ProductSerializer input)."""
    data = data or {}
    extra = data.get('extra_data') if isinstance(data.get('extra_data'), dict) else {}
    return fallback_product_name(
        brand=data.get('brand_name') or data.get('brand') or '',
        model_no=extra.get('model_no') or data.get('model_no') or '',
        category=data.get('category_name') or data.get('category') or '',
        sub_category=extra.get('sub_category') or '',
        attributes=[data.get('color') or data.get('colour') or extra.get('color'), data.get('size') or extra.get('size')],
        sku=data.get('sku') or '',
    )
