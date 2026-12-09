"""Brand → HSN pattern mapping (HSNMaster + BrandHSNMapping).

A brand's products usually fall under a handful of HSN / HS codes (frames, sunglasses, contact
lenses …). The product screens read a brand's mappings to fill the HSN code and tax rate in:
one mapping (or a default) fills them straight away, several open a pick list.

Everything here runs inside the caller's tenant scope (apps/common/tenancy.py), so lookups and
writes only ever touch the current tenant's rows.
"""
import re
from decimal import Decimal, InvalidOperation

from django.db import transaction
from django.utils.text import slugify
from rest_framework.exceptions import ValidationError

from .models import Brand, BrandHSNMapping, HSNMaster

# India uses 4/6/8-digit HSN (6-digit SAC for services); GCC customs tariffs use 8–12 digits.
HSN_MIN_DIGITS = 4
HSN_MAX_DIGITS = 12


def normalize_hsn_code(raw):
    """'9004.10.00' / '9004 10 00' → '90041000'. Raises ValidationError when it isn't 4–12 digits."""
    code = re.sub(r'[\s.\-]', '', str(raw or ''))
    if not code:
        raise ValidationError({'hsn_code': 'HSN / HS code is required.'})
    if not code.isdigit():
        raise ValidationError({'hsn_code': 'HSN / HS code may contain digits only.'})
    if not HSN_MIN_DIGITS <= len(code) <= HSN_MAX_DIGITS:
        raise ValidationError({'hsn_code': f'HSN / HS code must be {HSN_MIN_DIGITS}–{HSN_MAX_DIGITS} digits.'})
    return code


def parse_tax_percentage(raw, field='tax_percentage'):
    """'5', '5%', 5 → Decimal('5.00'); blank → None. 0–100 only."""
    if raw is None or str(raw).strip() == '':
        return None
    try:
        value = Decimal(str(raw).replace('%', '').strip())
    except (InvalidOperation, ValueError):
        raise ValidationError({field: 'Tax % must be a number.'})
    if value < 0 or value > 100:
        raise ValidationError({field: 'Tax % must be between 0 and 100.'})
    return value.quantize(Decimal('0.01'))


def make_default(mapping):
    """Make `mapping` its brand's only default (the others are cleared first, so the partial
    unique constraint never sees two)."""
    with transaction.atomic():
        (BrandHSNMapping.objects
         .filter(brand_id=mapping.brand_id, is_default=True)
         .exclude(pk=mapping.pk)
         .update(is_default=False))
        if not mapping.is_default:
            mapping.is_default = True
            mapping.save(update_fields=['is_default', 'updated_at'])
    return mapping


def resolve_brand(brand_id=None, brand_name=None, create=False):
    """The brand by id, else by name (case-insensitive). With `create`, a name the master
    doesn't have yet is added — the product screens accept typed brand names."""
    if brand_id:
        brand = Brand.objects.filter(pk=brand_id).first()
        if brand is None:
            raise ValidationError({'brand': 'Brand not found.'})
        return brand
    name = (brand_name or '').strip()
    if not name:
        raise ValidationError({'brand': 'Pick a brand first.'})
    brand = Brand.objects.filter(name__iexact=name).order_by('created_at').first()
    if brand is None and create:
        base = (slugify(name).upper().replace('-', '_') or 'BRAND')[:44]
        code, n = base, 1
        while Brand.all_objects.filter(code=code).exists():
            n += 1
            code = f'{base}_{n}'
        brand = Brand.objects.create(name=name[:100], code=code)
    return brand


def mapping_rows(brand):
    """What the product screens need for each of the brand's active mappings, default first."""
    qs = (BrandHSNMapping.objects
          .filter(brand=brand, hsn__is_deleted=False, hsn__is_active=True)
          .select_related('hsn', 'brand'))
    return [mapping_row(m) for m in qs]


def mapping_row(m):
    return {
        'id': str(m.pk),
        'brand': str(m.brand_id),
        'brand_name': m.brand.name if m.brand_id else '',
        'hsn': str(m.hsn_id),
        'hsn_code': m.hsn.hsn_code,
        'description': m.hsn.description,
        'tax_percentage': float(m.hsn.tax_percentage),
        'pattern_label': m.pattern_label,
        'is_default': m.is_default,
    }


@transaction.atomic
def quick_map(*, brand_id=None, brand_name=None, hsn_code, pattern_label='', description='',
              tax_percentage=None, is_default=False):
    """Create the HSN code if the tenant doesn't have it, and link it to the brand — one
    transaction. Mapping a code the brand already has updates its label / default instead.
    An existing code keeps its own tax rate: the rate belongs to the code, and silently
    changing it here would re-rate every other brand mapped to it. `tax_mismatch` tells the
    caller when the rate it sent differs from the one kept."""
    code = normalize_hsn_code(hsn_code)
    rate = parse_tax_percentage(tax_percentage)
    brand = resolve_brand(brand_id, brand_name, create=True)
    label = (pattern_label or '').strip()[:100]

    hsn = HSNMaster.objects.select_for_update().filter(hsn_code=code).first()
    hsn_created = hsn is None
    if hsn_created:
        if rate is None:
            raise ValidationError({'tax_percentage': 'Tax % is required for a new HSN code.'})
        hsn = HSNMaster.objects.create(hsn_code=code, description=(description or '').strip()[:255],
                                       tax_percentage=rate)
    else:
        changed = []
        if not hsn.is_active:
            hsn.is_active = True
            changed.append('is_active')
        if not hsn.description and (description or '').strip():
            hsn.description = description.strip()[:255]
            changed.append('description')
        if changed:
            hsn.save(update_fields=[*changed, 'updated_at'])

    mapping = BrandHSNMapping.objects.select_for_update().filter(brand=brand, hsn=hsn).first()
    mapping_created = mapping is None
    if mapping_created:
        mapping = BrandHSNMapping.objects.create(brand=brand, hsn=hsn, pattern_label=label)
    elif label and label != mapping.pattern_label:
        mapping.pattern_label = label
        mapping.save(update_fields=['pattern_label', 'updated_at'])
    if is_default:
        make_default(mapping)

    mapping.refresh_from_db()
    return {
        'mapping': mapping_row(mapping),
        'hsn_created': hsn_created,
        'mapping_created': mapping_created,
        'tax_mismatch': bool(not hsn_created and rate is not None and rate != hsn.tax_percentage),
    }


# ── HSN master management: linked products, details, brand links, bulk import ──────────────

PRODUCT_NAME_LIMIT = 500  # names returned per details call; the count is always exact


def code_key(raw):
    """Product.hsn_code is free text ('9004.10.00', ' 90041000'): the digits-only form, for
    matching against HSNMaster.hsn_code. '' when nothing usable."""
    return re.sub(r'[\s.\-]', '', str(raw or ''))


def linked_product_counts():
    """{digits-only code: product count} over every live product of the tenant — one query,
    because product codes are free text and can't be matched in SQL."""
    from collections import Counter
    from apps.products.models import Product
    counts = Counter()
    for raw in Product.objects.exclude(hsn_code__isnull=True).exclude(hsn_code='').values_list('hsn_code', flat=True):
        key = code_key(raw)
        if key:
            counts[key] += 1
    return counts


def linked_usage(hsn):
    """How much still points at this code: products (by hsn_code text) and purchase lines."""
    from apps.purchasing.models import PurchaseInvoiceItem
    products = linked_product_counts().get(hsn.hsn_code, 0)
    purchase_lines = sum(1 for raw in PurchaseInvoiceItem.objects.exclude(hsn_code__isnull=True)
                         .exclude(hsn_code='').values_list('hsn_code', flat=True)
                         if code_key(raw) == hsn.hsn_code)
    return {'products': products, 'purchase_lines': purchase_lines}


def brand_links(hsn):
    """The brands mapped to this code, default ones first."""
    qs = (BrandHSNMapping.objects.filter(hsn=hsn, brand__is_deleted=False)
          .select_related('brand').order_by('-is_default', 'brand__name'))
    return [{
        'mapping_id': str(m.pk), 'brand': str(m.brand_id), 'brand_name': m.brand.name,
        'pattern_label': m.pattern_label, 'is_default': m.is_default,
    } for m in qs]


def hsn_details(hsn):
    """Reverse lookup for one code: its brands (with labels) and the products that carry it,
    grouped by brand."""
    from apps.products.models import Product
    products = []
    for pid, name, sku, brand_id, brand_name, fk_brand_name, raw in (
            Product.objects.exclude(hsn_code__isnull=True).exclude(hsn_code='')
            .values_list('id', 'name', 'sku', 'brand_id', 'brand_name', 'brand__name', 'hsn_code')
            .order_by('name')):
        if code_key(raw) == hsn.hsn_code:
            products.append({'id': str(pid), 'name': name, 'sku': sku or '',
                             'brand': str(brand_id) if brand_id else None,
                             'brand_name': (fk_brand_name or brand_name or '').strip()})
    groups = {}
    for p in products:
        label = p['brand_name'] or 'No brand'
        groups.setdefault(label, []).append(p)
    by_brand = [{'brand_name': label, 'count': len(items), 'products': items[:PRODUCT_NAME_LIMIT]}
                for label, items in sorted(groups.items(), key=lambda kv: (kv[0] == 'No brand', kv[0].lower()))]
    return {
        'id': str(hsn.pk), 'hsn_code': hsn.hsn_code, 'description': hsn.description,
        'tax_percentage': float(hsn.tax_percentage), 'is_active': hsn.is_active,
        'brands': brand_links(hsn),
        'products_count': len(products),
        'products_by_brand': by_brand,
        'truncated': any(g['count'] > PRODUCT_NAME_LIMIT for g in by_brand),
    }


@transaction.atomic
def sync_brand_links(hsn, links):
    """Make the code's brand mappings exactly `links` ([{brand | brand_name, pattern_label,
    is_default}]): new brands are mapped (a typed name is created), kept ones get the new
    label / default, brands left out are unlinked."""
    keep = set()
    for i, link in enumerate(links or []):
        if not isinstance(link, dict):
            raise ValidationError({'brand_links': f'Row {i + 1}: not a brand link.'})
        brand = resolve_brand(link.get('brand') or None, link.get('brand_name'), create=True)
        if brand.pk in keep:
            continue
        keep.add(brand.pk)
        label = (link.get('pattern_label') or '').strip()[:100]
        mapping = BrandHSNMapping.objects.select_for_update().filter(brand=brand, hsn=hsn).first()
        if mapping is None:
            mapping = BrandHSNMapping.objects.create(brand=brand, hsn=hsn, pattern_label=label)
        elif mapping.pattern_label != label:
            mapping.pattern_label = label
            mapping.save(update_fields=['pattern_label', 'updated_at'])
        wants_default = str(link.get('is_default', '')).lower() in ('1', 'true', 'yes', 'on')
        if wants_default:
            make_default(mapping)
        elif mapping.is_default:
            mapping.is_default = False
            mapping.save(update_fields=['is_default', 'updated_at'])
    BrandHSNMapping.objects.filter(hsn=hsn).exclude(brand_id__in=keep).delete()


# Header spellings accepted by the bulk import (file or pasted grid), lower-cased, no spaces/_/%.
IMPORT_HEADERS = {
    'hsn_code': ('hsncode', 'hsn', 'hscode', 'hsnhscode', 'code', 'sac', 'saccode'),
    'brand_name': ('brandname', 'brand'),
    'pattern_label': ('patternlabel', 'pattern', 'label', 'category', 'categorylabel', 'patterncategorylabel'),
    'description': ('description', 'desc', 'details'),
    'tax_percentage': ('taxpercentage', 'tax', 'taxrate', 'rate', 'gst', 'vat', 'gstrate', 'vatrate', 'taxpercent'),
    'is_default': ('isdefault', 'default'),
}
IMPORT_COLUMNS = ['hsn_code', 'brand_name', 'pattern_label', 'tax_percentage', 'description', 'is_default']
IMPORT_MAX_ROWS = 5000


def _header_key(text):
    return re.sub(r'[\s_/%().\-]', '', str(text or '').lower())


def header_map(cells):
    """{column index: field} when `cells` is a header row, else None."""
    lookup = {alias: field for field, aliases in IMPORT_HEADERS.items() for alias in aliases}
    found = {}
    for i, cell in enumerate(cells):
        field = lookup.get(_header_key(cell))
        if field and field not in found.values():
            found[i] = field
    return found if 'hsn_code' in found.values() else None


def rows_from_table(table):
    """2-D cell list (a sheet or CSV) → import rows. A header row is optional; without one the
    columns are HSN | Brand | Pattern | Tax % | Description (the template order)."""
    table = [[('' if c is None else str(c)).strip() for c in r] for r in table]
    table = [r for r in table if any(r)]
    if not table:
        return []
    mapping = header_map(table[0])
    if mapping:
        body = table[1:]
    else:
        mapping = {i: f for i, f in enumerate(IMPORT_COLUMNS)}
        body = table
    out = []
    for r in body:
        row = {f: (r[i] if i < len(r) else '') for i, f in mapping.items()}
        # Excel stores 90041000 as a number → '90041000.0'
        code = row.get('hsn_code', '')
        if re.fullmatch(r'\d+\.0+', code):
            row['hsn_code'] = code.split('.')[0]
        out.append(row)
    return out


def parse_import_file(upload):
    """An uploaded .xlsx / .csv (/.txt) → import rows."""
    name = (getattr(upload, 'name', '') or '').lower()
    if name.endswith(('.xlsx', '.xlsm')):
        from openpyxl import load_workbook
        try:
            wb = load_workbook(upload, read_only=True, data_only=True)
        except Exception:
            raise ValidationError({'file': 'Could not read that Excel file.'})
        ws = wb.worksheets[0]
        table = [list(r) for r in ws.iter_rows(values_only=True)]
        wb.close()
        return rows_from_table(table)
    if name.endswith(('.csv', '.txt', '.tsv')):
        import csv
        import io
        raw = upload.read()
        for enc in ('utf-8-sig', 'cp1252'):
            try:
                text = raw.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        else:
            raise ValidationError({'file': 'Could not read that file\'s text encoding.'})
        sample = text[:2048]
        delimiter = '\t' if '\t' in sample else (';' if sample.count(';') > sample.count(',') else ',')
        return rows_from_table(list(csv.reader(io.StringIO(text), delimiter=delimiter)))
    raise ValidationError({'file': 'Upload an .xlsx or .csv file.'})


def _import_one(row, brands_cache):
    code = normalize_hsn_code(row.get('hsn_code'))
    rate = parse_tax_percentage(row.get('tax_percentage'))
    description = str(row.get('description') or '').strip()[:255]
    label = str(row.get('pattern_label') or '').strip()[:100]
    brand_name = str(row.get('brand_name') or '').strip()
    wants_default = str(row.get('is_default') or '').strip().lower() in ('1', 'true', 'yes', 'y', 'on', 'default')

    hsn = HSNMaster.objects.select_for_update().filter(hsn_code=code).first()
    hsn_action = 'unchanged'
    if hsn is None:
        if rate is None:
            raise ValidationError({'tax_percentage': 'Tax % is required for a new HSN code.'})
        hsn = HSNMaster.objects.create(hsn_code=code, description=description, tax_percentage=rate)
        hsn_action = 'created'
    else:
        changed = []
        if rate is not None and rate != hsn.tax_percentage:
            hsn.tax_percentage = rate
            changed.append('tax_percentage')
        if description and description != hsn.description:
            hsn.description = description
            changed.append('description')
        if not hsn.is_active:
            hsn.is_active = True
            changed.append('is_active')
        if changed:
            hsn.save(update_fields=[*changed, 'updated_at'])
            hsn_action = 'updated'

    mapping_action = None
    if brand_name:
        key = brand_name.lower()
        brand = brands_cache.get(key)
        if brand is None:
            brand = resolve_brand(brand_name=brand_name, create=True)
            brands_cache[key] = brand
        mapping = BrandHSNMapping.objects.select_for_update().filter(brand=brand, hsn=hsn).first()
        if mapping is None:
            mapping = BrandHSNMapping.objects.create(brand=brand, hsn=hsn, pattern_label=label)
            mapping_action = 'created'
        elif label and label != mapping.pattern_label:
            mapping.pattern_label = label
            mapping.save(update_fields=['pattern_label', 'updated_at'])
            mapping_action = 'updated'
        if wants_default and not mapping.is_default:
            make_default(mapping)
            mapping_action = mapping_action or 'updated'
    return code, hsn_action, mapping_action


def bulk_import(rows, *, dry_run=False):
    """Create / update HSN codes and brand mappings from parsed rows, in one transaction.
    A bad row is skipped (its own savepoint is rolled back) and reported with its row number;
    the good rows still go in. `dry_run` validates everything and commits nothing.
    A code that already exists takes the imported tax % and description — importing is how a
    master list is corrected in bulk."""
    if not isinstance(rows, list):
        raise ValidationError({'rows': 'Send a list of rows.'})
    if len(rows) > IMPORT_MAX_ROWS:
        raise ValidationError({'rows': f'At most {IMPORT_MAX_ROWS} rows per import.'})
    summary = {'created_count': 0, 'updated_count': 0, 'unchanged_count': 0,
               'mappings_created': 0, 'mappings_updated': 0, 'skipped': [], 'errors': [],
               'dry_run': bool(dry_run), 'total': len(rows)}
    brands_cache = {}
    with transaction.atomic():
        for i, row in enumerate(rows, start=1):
            row_no = (row.get('row') if isinstance(row, dict) else None) or i
            if not isinstance(row, dict) or not any(str(v or '').strip() for k, v in row.items() if k != 'row'):
                summary['skipped'].append({'row': row_no, 'reason': 'Empty row'})
                continue
            try:
                with transaction.atomic():
                    _, hsn_action, mapping_action = _import_one(row, brands_cache)
            except ValidationError as exc:
                detail = exc.detail
                if isinstance(detail, dict):
                    msg = '; '.join(str(v[0] if isinstance(v, list) else v) for v in detail.values())
                else:
                    msg = str(detail[0] if isinstance(detail, list) else detail)
                summary['errors'].append({'row': row_no, 'hsn_code': str(row.get('hsn_code') or ''), 'error': msg})
                brands_cache.clear()  # a rolled-back savepoint may have held a just-created brand
                continue
            summary[f'{hsn_action}_count'] += 1
            if mapping_action:
                summary[f'mappings_{mapping_action}'] += 1
        if dry_run:
            transaction.set_rollback(True)
    return summary
