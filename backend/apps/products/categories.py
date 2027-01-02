"""Which category a product belongs to: the one rule every save, list and count uses.

A product keeps its category as text (Product.category_name); Product.category is set only by some
screens. A name that is one of the client's categories (or a standard one) is kept exactly as
chosen. Anything else (older rows, imported spellings, blank) is read by keyword, infer_category_name.
"""
import re

from django.db import transaction
from django.utils import timezone

STANDARD_CATEGORIES = ('Frames', 'Sunglasses', 'Prescription Lenses', 'Contact Lenses', 'Reading Glasses',
                       'Accessories', 'Lens Solutions', 'Cleaning Kits', 'Cases', 'Eye Drops')
_GENERIC = ('frames', 'general', 'all', 'none', '')


def _has(text, *words):
    return any(w in text for w in words)


def infer_category_name(category_name, product_name):
    """The standard category an unknown or blank name stands for, else the name itself."""
    cat = (category_name or '').strip()
    name = (product_name or '').strip().lower()

    if cat.lower() not in _GENERIC:
        low = cat.lower()
        # The narrower kinds first: "Contact Lens" and "Lens Solution" also say "lens".
        for label, words in (('Sunglasses', ('sunglass',)), ('Contact Lenses', ('contact',)),
                             ('Lens Solutions', ('solution',)), ('Cleaning Kits', ('clean',)),
                             ('Prescription Lenses', ('lens', 'ophthalmic')),
                             ('Reading Glasses', ('reading', 'reader')), ('Accessories', ('accessori',)),
                             ('Cleaning Kits', ('kit',)), ('Cases', ('case',)), ('Eye Drops', ('drop',))):
            if _has(low, *words):
                return label
        return cat

    if 'sunglass' in name:
        return 'Sunglasses'
    if _has(name, 'contact', 'bausch', 'freshlook', 'acuvue', 'air optix') and 'solution' not in name:
        return 'Contact Lenses'
    if (_has(name, 'lens', 'crizal', 'essilor', 'hoya', 'zeiss', 'kodak', 'progressive', 'bifocal',
             'single vision', 'blue cut', 'photochromic') or re.search(r'\barc\b', name)) and 'solution' not in name:
        return 'Prescription Lenses'
    if _has(name, 'reading', 'reader'):
        return 'Reading Glasses'
    if 'solution' in name:
        return 'Lens Solutions'
    if _has(name, 'clean', 'cloth', 'spray', 'kit'):
        return 'Cleaning Kits'
    if _has(name, 'case', 'cover', 'pouch', 'box'):
        return 'Cases'
    if _has(name, 'drop', 'tear', 'lubricant'):
        return 'Eye Drops'
    if _has(name, 'chain', 'cord', 'screw', 'pad'):
        return 'Accessories'
    return cat or 'Frames'


class known_categories:
    """The standard categories and the client's own, by lower-cased name. The client's are read
    once, and only when a name that isn't a standard one is looked up."""
    _standard = {n.lower(): n for n in STANDARD_CATEGORIES}

    def __init__(self):
        self._own = None

    def get(self, key):
        if not key or key in self._standard:
            return self._standard.get(key)
        if self._own is None:
            from apps.masters.models import ProductCategory
            self._own = {n.strip().lower(): n.strip() for n in ProductCategory.objects.values_list('name', flat=True) if n}
        return self._own.get(key)


def resolve_category(category_name, product_name, known=None):
    """The category a product given this name goes in."""
    known = known_categories() if known is None else known
    return known.get((category_name or '').strip().lower()) or infer_category_name(category_name, product_name)


def product_category(category_name, linked_name, product_name, known):
    """The category a saved product is in: its text, else its linked category, else by keyword."""
    return resolve_category(category_name or linked_name, product_name, known)


def product_ids_by_category(known=None):
    """{lower-cased category: [product ids]} over every live product."""
    from .models import Product
    known = known_categories() if known is None else known
    out = {}
    for pk, text, linked, name in Product.objects.order_by().values_list('pk', 'category_name', 'category__name', 'name'):
        out.setdefault(product_category(text, linked, name, known).lower(), []).append(pk)
    return out


@transaction.atomic
def move_products(from_name, target, product_ids, source=None):
    """Put these products, and the variant groups / templates of the same category, in `target`
    (a ProductCategory). `source`: the category being emptied, whose links follow. Returns how many
    products moved. A product linked to no category stays unlinked: its tax rate could change."""
    from .models import Product, ProductVariantGroup, ProductVariantTemplate
    now = timezone.now()
    for i in range(0, len(product_ids), 500):
        chunk = Product.objects.filter(pk__in=product_ids[i:i + 500])
        chunk.exclude(category=None).update(category=target)
        chunk.update(category_name=target.name, updated_at=now)
    ProductVariantGroup.objects.filter(category_name__iexact=from_name).exclude(category=None).update(category=target)
    for model in (ProductVariantGroup, ProductVariantTemplate):
        model.objects.filter(category_name__iexact=from_name).update(category_name=target.name, updated_at=now)
    if source is not None and source.pk != target.pk:
        Product.objects.filter(category=source).update(category=target)
        ProductVariantGroup.objects.filter(category=source).update(category=target)
    return len(product_ids)
