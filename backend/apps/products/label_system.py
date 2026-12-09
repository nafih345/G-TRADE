"""The permanent, locked system label template "Optical Barcode" (owner spec 2026-12-09).

Every tenant always has exactly one live template with `is_system_default=True`:

  * name "Optical Barcode", A4 sheet, 92 × 12 mm, safe margin 0.5 mm, Code 128;
  * Multi-Label Sheet (A4 Grid) 2 columns × 19 rows (38 per sheet), top 7 mm,
    left 6.5 mm, column gap 4 mm, row gap 3 mm;
  * left zone: barcode with its number under the bars; right zone (x = 43 mm):
    shop name / product name / PRICE ₹… / COL … SIZE ….

It is the ★ default and every print workflow (Products, Purchase Entry, Barcode
Settings) is pinned to it. It can't be renamed, edited, deleted, hidden or un-starred
(label_views refuses with LOCKED_MESSAGE): a different size or design is made with
"Save as New" / Duplicate, which creates an ordinary template.

`ensure_system_template()` runs on every template-list / settings read and from
tenant defaults, and heals anything that drifted (a restored backup, a direct DB edit,
an older build). The frontend keeps a mirror of this spec in
frontend/src/labels/labelModel.js (OPTICAL_BARCODE_TEMPLATE) for offline fallback.
"""
import copy

from django.db import transaction

from .label_fields import validate_template
from .label_presets import barcode, field, _layout

SYSTEM_NAME = 'Optical Barcode'
SYSTEM_PRESET_KEY = 'optical_barcode_92x12'
LOCKED_MESSAGE = ('“Optical Barcode” is the locked system template — it can’t be changed, renamed, '
                  'hidden or deleted. Use “Save as New” to make your own copy with a different size or design.')

SYSTEM_SHEET = {'cols': 2, 'rows': 19, 'marginTopMm': 7, 'marginLeftMm': 6.5, 'colGapMm': 4, 'rowGapMm': 3}

# Right zone: x 43 → 91 mm (48 mm), four lines stacked in the 11 mm inside the 0.5 mm margin.
_RX, _RW = 43, 48
SYSTEM_SPEC = {
    'preset_key': SYSTEM_PRESET_KEY,
    'name': SYSTEM_NAME,
    'description': 'Barcode panel + price/details panel + colour & size',
    'printer_type': 'a4', 'width_mm': 92, 'height_mm': 12,
    'label_type': 'optical',
    'is_default': True,
    'layout': {
        **_layout([
            barcode('code', 3, 0.6, 37, 10.8, show_text=True, text_pt=5.5, quiet=1, align='left'),
            field('shop', 'store_name', _RX, 0.5, _RW, 2.4, 5.5, 800, upper=True, max_lines=1),
            field('name', 'product_name', _RX, 2.9, _RW, 2.8, 6.5, 800, max_lines=1),
            field('price', 'selling_price', _RX, 5.7, _RW, 2.9, 7, 800, prefix='PRICE ', max_lines=1),
            field('colour', 'colour', _RX, 8.6, 22, 2.8, 6.5, prefix='COL ', max_lines=1),
            field('size', 'size', _RX + 23, 8.6, _RW - 23, 2.8, 6.5, prefix='SIZE ', max_lines=1),
        ], padding=0.5, sheet=dict(SYSTEM_SHEET)),
        'printMode': 'sheet',
    },
}


def system_spec():
    return copy.deepcopy(SYSTEM_SPEC)


_clean_cache = None


def clean_system_layout():
    """(width, height, layout) exactly as validate_template stores them."""
    global _clean_cache
    if _clean_cache is None:
        s = SYSTEM_SPEC
        _clean_cache = validate_template(s['printer_type'], s['width_mm'], s['height_mm'], s['layout'], True)
    w, h, layout = _clean_cache
    return w, h, copy.deepcopy(layout)


def is_locked(tpl):
    return bool(tpl and (tpl.is_locked or tpl.is_system_default))


def _in_spec(tpl):
    w, h, layout = clean_system_layout()
    return (
        not tpl.is_deleted and tpl.is_system_default and tpl.is_locked and tpl.is_default and not tpl.is_hidden
        and tpl.name == SYSTEM_NAME and tpl.description == SYSTEM_SPEC['description']
        and tpl.printer_type == 'a4' and tpl.label_type == 'optical' and tpl.preset_key == SYSTEM_PRESET_KEY
        and float(tpl.width_mm) == w and float(tpl.height_mm) == h and tpl.layout == layout
    )


def _settings_pinned(settings_obj, tpl):
    return all(getattr(settings_obj, f'{k}_id') == tpl.pk
               for k in ('inventory_template', 'purchase_template', 'barcode_printing_template'))


def _free_name(LabelTemplate, base):
    name, n = base[:120], 2
    while LabelTemplate.all_objects.filter(name__iexact=name, is_deleted=False).exists():
        name = f'{base} {n}'[:120]
        n += 1
    return name


def ensure_system_template():
    """Create / adopt / heal the tenant's "Optical Barcode" system template and pin the
    print workflows to it. Cheap when nothing drifted (two indexed reads). Returns it."""
    from .label_views import _lock_settings_row, _snapshot
    from .models import LabelPrintSettings, LabelTemplate

    tpl = LabelTemplate.all_objects.filter(is_system_default=True).order_by('created_at').first()
    settings_obj = LabelPrintSettings.load()
    if tpl is not None and _in_spec(tpl) and _settings_pinned(settings_obj, tpl) \
            and not LabelTemplate.objects.filter(is_default=True).exclude(pk=tpl.pk).exists():
        return tpl

    with transaction.atomic():
        settings_obj = _lock_settings_row(settings_obj.pk)
        systems = list(LabelTemplate.all_objects.filter(is_system_default=True).order_by('created_at'))
        tpl = systems[0] if systems else None
        for extra in systems[1:]:  # never more than one system template
            LabelTemplate.all_objects.filter(pk=extra.pk).update(is_system_default=False, is_locked=False, is_default=False)

        w, h, layout = clean_system_layout()
        if tpl is None:
            # Adopt the tenant's own "Optical Barcode" (any casing) so print history and
            # workflow assignments keep pointing at it. Its earlier design is kept as an
            # ordinary hidden copy (and in version history) before it is reset to the spec.
            tpl = (LabelTemplate.objects.filter(name__iexact=SYSTEM_NAME).order_by('-is_default', 'created_at').first()
                   or LabelTemplate.objects.filter(preset_key=SYSTEM_PRESET_KEY).order_by('created_at').first())
            if tpl is not None and (float(tpl.width_mm) != w or float(tpl.height_mm) != h or tpl.layout != layout
                                    or tpl.printer_type != 'a4'):
                LabelTemplate.objects.create(
                    name=_free_name(LabelTemplate, f'{tpl.name} (previous design)'), description=tpl.description,
                    printer_type=tpl.printer_type, width_mm=tpl.width_mm, height_mm=tpl.height_mm,
                    layout=copy.deepcopy(tpl.layout), label_type=tpl.label_type, is_hidden=True,
                    updated_by_name='system',
                )

        if tpl is None:
            # A free name first: a soft-deleted template may still be called "Optical Barcode".
            for stale in LabelTemplate.all_objects.filter(name__iexact=SYSTEM_NAME, is_deleted=True):
                LabelTemplate.all_objects.filter(pk=stale.pk).update(name=f'{stale.name} (deleted {str(stale.pk)[:8]})'[:120])
            tpl = LabelTemplate(version=1)
        elif tpl.pk and not _in_spec(tpl) and (float(tpl.width_mm) != w or float(tpl.height_mm) != h
                                              or tpl.layout != layout or tpl.printer_type != 'a4'):
            _snapshot(tpl, 'system')
            tpl.version += 1

        # Another live template holding the exact name would clash with the system one.
        for clash in LabelTemplate.objects.filter(name__iexact=SYSTEM_NAME).exclude(pk=tpl.pk):
            LabelTemplate.objects.filter(pk=clash.pk).update(name=_free_name(LabelTemplate, f'{SYSTEM_NAME} (custom)'))

        tpl.name = SYSTEM_NAME
        tpl.description = SYSTEM_SPEC['description']
        tpl.printer_type = 'a4'
        tpl.width_mm, tpl.height_mm, tpl.layout = w, h, layout
        tpl.label_type = 'optical'
        tpl.preset_key = SYSTEM_PRESET_KEY
        tpl.is_system_default = True
        tpl.is_locked = True
        tpl.is_default = True
        tpl.is_hidden = False
        tpl.is_deleted = False
        tpl.save()  # LabelTemplate.save clears is_default on every other row

        for k in ('inventory_template', 'purchase_template', 'barcode_printing_template'):
            setattr(settings_obj, f'{k}_id', tpl.pk)
        settings_obj.save(update_fields=['inventory_template', 'purchase_template', 'barcode_printing_template', 'updated_at'])
    return tpl
