"""Inventory → Opening Stock API: the stock a newly onboarded shop already holds.

  GET    /api/inventory/opening-stock/              entries (posted + drafts), newest first
  GET    /api/inventory/opening-stock/meta/         warehouses, defaults, next barcode preview
  GET    /api/inventory/opening-stock/<id>/         one entry: header + rows (drafts: their saved rows)
  PUT    /api/inventory/opening-stock/<id>/         edit a posted entry (stock moves by the difference)
  DELETE /api/inventory/opening-stock/<id>/         discard a DRAFT (posted entries are never deleted)
  POST   /api/inventory/opening-stock/parse/        multipart `file` → sheets, headers, rows, mapping
  POST   /api/inventory/opening-stock/validate/     {rows, auto_barcode, required, batch_id} → per-row check
  POST   /api/inventory/opening-stock/draft/        {rows, header…, draft_id?} → saved draft (nothing posted)
  POST   /api/inventory/opening-stock/manual/       {rows, auto_barcode, client_token, draft_id?, header…}
  POST   /api/inventory/opening-stock/import/       same, method IMPORT (+ file_name, source_columns)
  POST   /api/inventory/opening-stock/export/       {columns, rows, file_name} → .xlsx (codes kept as text)

A row is a dict of FIELDS keys (name, quantity, sale_price, model_no, color, barcode,
secondary_barcode, …) plus `extra:<Excel heading>` keys for sheet columns kept as extra
information, `row_number` for messages, and on an edit `line_id`.

Each row is matched to the product master first — by Barcode 1 / Barcode 2, then SKU, then
name + model number + colour + size (never by name alone). A matched row adds its quantity to
that product and changes none of its details; any other row creates a new product tagged
stock_source=OPENING_STOCK. A product can be in only one live Opening Stock entry, so importing
the same sheet again cannot post its stock twice — the second time every row says which entry
already holds it.

No column is compulsory on screen; a row is checked by what it can be resolved to. It needs a Product
Name (a new product) or a Barcode / SKU a product already has: an unknown code without a name is
refused, never guessed. A blank Stock Quantity on a new row is 0: the item is kept in the entry and no
stock moves. On a row already saved it is refused, because 0 there would take its stock back out.

Posting is one transaction: OpeningStockBatch (OS-000001) + new products + OpeningStockLine per
row + one StockLedger 'IN' per product (source_type OPENING_STOCK, reference = the entry). An edit
moves stock only by each row's difference (10 → 15 = +5, 10 → 7 = −3, removed row = −10) as
appended ledger rows, refuses a reduction below what is still on hand, and records the before /
after on the line. The entry's cost total is booked as one journal by the accounting engine
(inventory.opening_stock: Dr Inventory / Cr Opening balance equity); an edit that changes the
total makes the engine reverse and re-post it. Opening stock is never a purchase: no supplier
bill, payable or input tax is created.
"""
import io
import os
import tempfile
from decimal import Decimal

from django.db import IntegrityError, transaction
from django.db.models import Count, DecimalField, F, OuterRef, Q, Subquery, Sum
from django.db.models.functions import Lower
from django.http import HttpResponse
from django.utils import timezone
from django.utils.dateparse import parse_date
from rest_framework import status, viewsets
from rest_framework.decorators import action
from rest_framework.parsers import FormParser, JSONParser, MultiPartParser
from rest_framework.response import Response

from apps.common.request_actor import actor_from_request, get_actor
from apps.common.sequences import bump_sequence
from apps.products.barcode_utils import peek_product_barcodes, reserve_product_barcodes, taken_barcodes
from apps.products.models import BarcodeHistory, Product

from .models import OpeningStockBatch, OpeningStockLine, StockAdjustmentSequence, StockLedger
from .stock_overview import (
    RequestActorMixin, StockOverviewPermission, _money, _parse_int, _parse_money, _resolve_branch_and_warehouse,
    capabilities,
)
from .stock_utils import adjust_branch_stock_many

MAX_ROWS = 5000            # one save
MAX_PARSE_ROWS = MAX_ROWS   # one uploaded file, across its sheets
MAX_FILE_BYTES = 15 * 1024 * 1024
EXTRA_PREFIX = 'extra:'
EXTRA_MAX_KEY, EXTRA_MAX_VALUE, EXTRA_MAX_COLUMNS = 120, 500, 60
METHOD_NOTES = {'MANUAL': 'Opening stock (manual entry)', 'IMPORT': 'Opening stock (Excel import)'}

# Every field a row may carry: (key, label, kind, max length). Text is kept exactly as typed —
# codes stay text, so "00123" keeps its zeros.
FIELD_SPECS = [
    ('name', 'Product Name', 'text', 255),
    ('category', 'Product Category', 'text', 150),
    ('brand', 'Brand', 'text', 150),
    ('product_type', 'Product Type', 'text', 150),
    ('model_no', 'Model Number', 'text', 150),
    ('sku', 'SKU', 'text', 150),
    ('quantity', 'Stock Quantity', 'int', None),
    ('cost_price', 'Purchase Price', 'money', None),
    ('sale_price', 'Sale Price', 'money', None),
    ('mrp', 'MRP', 'money', None),
    ('color', 'Color', 'text', 100),
    ('size', 'Size', 'text', 100),
    ('material', 'Material', 'text', 100),
    ('barcode', 'Barcode 1', 'text', 150),
    ('secondary_barcode', 'Barcode 2', 'text', 150),
    ('batch_no', 'Batch Number', 'text', 100),
    ('rack', 'Rack / Shelf', 'text', 150),
    ('supplier', 'Supplier', 'text', 150),
    ('remarks', 'Remarks', 'text', 500),
]
FIELDS = tuple(k for k, *_ in FIELD_SPECS)
FIELD_LABELS = {k: label for k, label, *_ in FIELD_SPECS}
TEXT_FIELDS = {k: n for k, _, kind, n in FIELD_SPECS if kind == 'text'}
MONEY_FIELDS = ('cost_price', 'sale_price', 'mrp')
CODE_FIELDS = ('barcode', 'secondary_barcode')
# Fields the user may mark "required" in Customize Columns (on top of the system's own rules).
REQUIRABLE = set(FIELDS)

# Header → field suggestions for the column mapper; the user confirms or changes every one.
# Order matters only inside a field; exact matches are claimed before looser ones.
HEADER_ALIASES = {
    'name': ['product name', 'item name', 'item', 'product', 'name', 'description', 'particulars',
             'item description', 'product description'],
    'secondary_barcode': ['barcode 2', 'barcode2', 'second barcode', 'secondary barcode', 'alternate barcode',
                          'manufacturer barcode', 'ean'],
    'barcode': ['barcode 1', 'barcode1', 'barcode', 'bar code', 'upc', 'item code', 'product code', 'code'],
    'sku': ['sku', 'sku code', 'item sku', 'stock code'],
    'model_no': ['model number', 'model no', 'model', 'model code', 'style', 'style no', 'article', 'article no'],
    'category': ['product category', 'category', 'group', 'item group'],
    'product_type': ['product type', 'type', 'sub category', 'subcategory', 'frame type', 'lens type'],
    'brand': ['brand', 'make', 'company', 'manufacturer'],
    # 'purchase quantity' is what this column was called in sheets exported before it was renamed.
    'quantity': ['stock quantity', 'stock qty', 'purchase quantity', 'purchase qty', 'qty', 'quantity',
                 'opening stock', 'opening qty', 'stock', 'closing stock', 'balance', 'qty on hand'],
    'cost_price': ['purchase price', 'cost price', 'cost', 'purchase rate', 'cp', 'landing cost', 'buying price', 'rate'],
    'sale_price': ['sale price', 'sales price', 'selling price', 'sp', 'retail price', 'price', 'sale rate',
                   'selling rate'],
    'mrp': ['mrp', 'm r p', 'max retail price', 'maximum retail price'],
    'color': ['color', 'colour', 'shade', 'color code', 'colour code'],
    'size': ['size', 'frame size', 'eye size'],
    'material': ['material', 'frame material'],
    'batch_no': ['batch number', 'batch no', 'batch', 'lot', 'lot no'],
    'rack': ['rack', 'shelf', 'rack shelf', 'location', 'bin', 'rack location'],
    'supplier': ['supplier', 'supplier name', 'vendor', 'party'],
    'remarks': ['remarks', 'remark', 'notes', 'note', 'comment', 'comments'],
}


class RowsInvalid(Exception):
    def __init__(self, results, extra_errors=None):
        super().__init__('rows invalid')
        self.results = results
        self.extra_errors = extra_errors or []


class ReviewRequired(Exception):
    """The entry's rows cannot be trusted (see entries_needing_review): it must not be saved."""


def _chunks(items, size):
    items = list(items)
    for i in range(0, len(items), size):
        yield items[i:i + size]


def _number_text(value):
    """'1,250' / '₹ 1,250.00' as typed or exported → '1250.00'."""
    return str(value if value is not None else '').replace(',', '').replace('₹', '').strip()


def _clean_text(value):
    return str(value if value is not None else '').replace('\x00', '').strip()


def _extra_items(raw):
    """`extra:<heading>` cells of a row, cleaned; at most EXTRA_MAX_COLUMNS of them."""
    out = {}
    for key, value in raw.items():
        if not (isinstance(key, str) and key.startswith(EXTRA_PREFIX)):
            continue
        name = key[len(EXTRA_PREFIX):].strip()[:EXTRA_MAX_KEY]
        if name and len(out) < EXTRA_MAX_COLUMNS:
            out[name] = _clean_text(value)[:EXTRA_MAX_VALUE]
    return out


def _model_no(product):
    data = product.extra_data or {}
    return str(data.get('model_no') or data.get('Model No') or data.get('model_number') or '').strip()


def _signature(name, model, color, size):
    return tuple(str(v or '').strip().lower() for v in (name, model, color, size))


# ---------------------------------------------------------------------------------------------
# Checking rows
# ---------------------------------------------------------------------------------------------
def _code_owners(codes):
    """code → {pk, name, sku, archived} for every code a product already scans as."""
    from apps.products.models import ProductBarcode
    owners = {}
    for chunk in _chunks(set(codes), 500):
        for p in Product.all_objects.filter(Q(barcode__in=chunk) | Q(secondary_barcode__in=chunk)).only(
                'name', 'sku', 'barcode', 'secondary_barcode', 'is_deleted', 'is_active'):
            info = {'pk': p.pk, 'name': p.name, 'sku': p.sku, 'archived': p.is_deleted or not p.is_active}
            for code in (p.barcode, p.secondary_barcode):
                if code in chunk:
                    owners.setdefault(code, info)
        for pb in ProductBarcode.objects.filter(code__in=chunk).select_related('product'):
            owners.setdefault(pb.code, {'pk': pb.product_id, 'name': pb.product.name, 'sku': pb.product.sku,
                                        'archived': pb.product.is_deleted or not pb.product.is_active})
        # Offer barcodes (Pricing Rules) are codes too, owned by no product.
        for code in taken_barcodes(chunk) - set(owners):
            owners[code] = {'pk': None, 'name': 'a pricing offer', 'sku': '', 'archived': False}
    return owners


def _sku_owners(skus):
    owners = {}
    for chunk in _chunks({s.lower() for s in skus}, 500):
        for p in Product.all_objects.annotate(l=Lower('sku')).filter(l__in=chunk).only(
                'name', 'sku', 'is_deleted', 'is_active'):
            owners[p.sku.lower()] = p
    return owners


def _held_by_other_entries(product_ids, batch=None):
    """product pk → entry number for products already in a live posted Opening Stock entry."""
    if not product_ids:
        return {}
    qs = OpeningStockLine.objects.filter(product_id__in=product_ids, batch__status='POSTED', batch__is_deleted=False)
    if batch is not None:
        qs = qs.exclude(batch=batch)
    return dict(qs.values_list('product_id', 'batch__batch_number'))


def _opening_entry_products(product_ids):
    """product pk → Opening Entry number for products valued by Accounts → Opening Entries."""
    try:
        from apps.financial.models import OpeningEntryLine
        qs = OpeningEntryLine.objects.filter(product_id__in=product_ids, category='INVENTORY',
                                             entry__status='POSTED', entry__is_deleted=False)
        return dict(qs.values_list('product_id', 'entry__number'))
    except Exception:  # noqa: BLE001 — the Accounts app may not have opening entries here
        return {}


def check_rows(raw_rows, *, auto_barcode=False, required=(), batch=None):
    """Cleans and checks every row against the product master. Returns (clean, results).

    results[i] = {index, row_number, status: ok|warning|duplicate|error, duplicate, errors{field: msg},
    warnings[...], match{kind: new|existing, product_id, sku, name, stock}, generated_barcode}.
    Only 'error' rows block a save. `batch` (an edit) lets rows keep the products and codes that
    entry already holds."""
    required = [f for f in (required or ()) if f in REQUIRABLE]
    lines = {}
    if batch is not None:
        lines = {str(l.pk): l for l in batch.lines.filter(is_deleted=False).select_related('product')}
    clean, results = [], []
    for i, raw in enumerate(raw_rows):
        raw = raw if isinstance(raw, dict) else {}
        errors, warnings = {}, []
        row = {}
        for key, limit in TEXT_FIELDS.items():
            row[key] = _clean_text(raw.get(key))
            if len(row[key]) > limit:
                errors[key] = f'At most {limit} characters.'
        quantity = _number_text(raw.get('quantity'))
        if quantity:
            row['quantity'] = _parse_int(quantity, 'quantity', errors)
        else:
            row['quantity'] = 0
            if raw.get('line_id'):
                errors['quantity'] = "Stock Quantity is blank. Enter 0 to take this item's opening stock back out."
            elif 'quantity' in required:
                errors['quantity'] = 'Stock Quantity is required (set in Customize Columns).'
        for key in MONEY_FIELDS:
            text = _number_text(raw.get(key))
            row[key] = _parse_money(text, key, errors) if text else None
        row['cost_given'] = 'cost_price' in raw
        row['extra'] = _extra_items(raw)
        row['line'] = lines.get(str(raw.get('line_id') or '')) if raw.get('line_id') else None
        row['product'] = None
        row['created'] = True
        for f in required:
            if f == 'name' and row['line'] is not None:
                continue  # a saved row keeps its product
            if f not in errors and not row[f] and row[f] != 0:
                errors[f] = f'{FIELD_LABELS[f]} is required (set in Customize Columns).'
        if raw.get('line_id') and row['line'] is None:
            errors['name'] = 'This row is no longer part of the entry — reload it.'
        if row['barcode'] and row['barcode'] == row['secondary_barcode']:
            errors['secondary_barcode'] = 'Barcode 2 is the same as Barcode 1.'
        clean.append(row)
        results.append({'index': i, 'row_number': raw.get('row_number') or i + 1, 'errors': errors,
                        'warnings': warnings, 'duplicate': False, 'match': None, 'generated_barcode': ''})

    # Rows reopened from this entry keep their product.
    for row, res in zip(clean, results):
        line = row['line']
        if line is not None and line.product_id:
            row['product'] = line.product
            row['created'] = line.created_product

    # Explicit matches: a code a product already scans as, then its SKU.
    codes = {r[f] for r in clean for f in CODE_FIELDS if r[f]}
    owners = _code_owners(codes) if codes else {}
    skus = {r['sku'] for r in clean if r['sku']}
    sku_owner = _sku_owners(skus) if skus else {}
    matched_ids = set()
    for row, res in zip(clean, results):
        errs = res['errors']
        own = row['product']
        found = {}
        for f in CODE_FIELDS:
            info = owners.get(row[f])
            if not row[f] or info is None or f in errs:
                continue
            if own is not None and info['pk'] == own.pk:
                continue
            if info['archived']:
                errs[f] = (f"{FIELD_LABELS[f]} {row[f]} belongs to {info['name']} ({info['sku']}), an archived "
                           f"product. Restore it in Product Master or use another code.")
            elif info['pk'] is None:
                errs[f] = f"{FIELD_LABELS[f]} {row[f]} is already used by {info['name']}."
            elif own is not None:
                errs[f] = f"{FIELD_LABELS[f]} {row[f]} already belongs to {info['name']} ({info['sku']})."
            else:
                found[f] = info['pk']
        if len(set(found.values())) > 1:
            errs['secondary_barcode'] = 'Barcode 1 and Barcode 2 belong to two different products.'
            continue
        if own is None and found:
            row['product_pk'] = next(iter(found.values()))
        sku_hit = sku_owner.get(row['sku'].lower()) if row['sku'] else None
        if sku_hit is not None and (own is None or sku_hit.pk != own.pk) and 'sku' not in errs:
            if sku_hit.is_deleted or not sku_hit.is_active:
                errs['sku'] = f'SKU {row["sku"]} belongs to an archived product ({sku_hit.name}).'
            elif own is not None:
                errs['sku'] = f'SKU {row["sku"]} already belongs to {sku_hit.name}.'
            elif row.get('product_pk') and row['product_pk'] != sku_hit.pk:
                errs['sku'] = f'The barcode and the SKU point to two different products.'
            else:
                row['product_pk'] = sku_hit.pk
        if row.get('product_pk'):
            matched_ids.add(row['product_pk'])

    # Name + model number + colour + size (never name alone) for rows still unmatched.
    pending = [(r, s) for r, s in zip(clean, results) if r['product'] is None and not r.get('product_pk') and r['name']]
    names = {r['name'].lower() for r, _ in pending}
    by_name = {}
    for chunk in _chunks(names, 500):
        for p in Product.objects.annotate(l=Lower('name')).filter(l__in=chunk, is_active=True).only(
                'name', 'sku', 'color', 'size', 'extra_data', 'variant_attributes'):
            by_name.setdefault(p.l, []).append(p)
    for row, res in pending:
        cands = by_name.get(row['name'].lower(), [])
        if not cands:
            continue
        if row['model_no']:
            sig = _signature(row['name'], row['model_no'], row['color'], row['size'])
            hits = [p for p in cands if _signature(p.name, _model_no(p), p.color, p.size) == sig]
            if len(hits) == 1:
                row['product_pk'] = hits[0].pk
                matched_ids.add(hits[0].pk)
                continue
            if len(hits) > 1:
                res['errors']['name'] = (f'Matches {len(hits)} products ({", ".join(p.sku for p in hits[:3])}). '
                                         f'Enter the barcode or SKU to say which one.')
                continue
        res['warnings'].append(f'Possible duplicate: a product named "{cands[0].name}" already exists '
                               f'({cands[0].sku}). This row adds a new product — enter its barcode or SKU '
                               f'to add the stock to that one instead.')
        res['possible_duplicate'] = True

    products = {p.pk: p for p in Product.objects.filter(pk__in=matched_ids)} if matched_ids else {}
    for row in clean:
        if row['product'] is None and row.get('product_pk'):
            row['product'] = products.get(row['product_pk'])
            row['created'] = False
    product_ids = {r['product'].pk for r in clean if r['product'] is not None}
    held = _held_by_other_entries(product_ids, batch)
    valued = _opening_entry_products(product_ids)

    seen_product, seen_code, seen_sig, seen_sku = {}, {}, {}, {}
    for row, res in zip(clean, results):
        errs, p = res['errors'], row['product']
        if p is not None:
            res['match'] = {'kind': 'new' if row['created'] else 'existing', 'product_id': str(p.pk), 'sku': p.sku,
                            'name': p.name, 'stock': int(p.stock or 0), 'barcode': p.barcode or ''}
            if p.pk in held:
                errs.setdefault('name', f'{p.name} ({p.sku}) already has opening stock in {held[p.pk]}. '
                                        f'Open that entry to change its quantity.')
                res['duplicate'] = True
            if p.pk in seen_product:
                errs.setdefault('name', f'Same product as row {seen_product[p.pk]["row_number"]} — '
                                        f'combine the quantities in one row.')
                res['duplicate'] = True
            else:
                seen_product[p.pk] = res
            if not row['created']:
                res['warnings'].append(f'Existing product {p.sku}: the quantity is added to its stock '
                                       f'({int(p.stock or 0)} now); its details are not changed.')
                for f in CODE_FIELDS:
                    if row[f] and row[f] not in (p.barcode, p.secondary_barcode) and f not in errs:
                        res['warnings'].append(f'{FIELD_LABELS[f]} {row[f]} is not saved — the product keeps '
                                               f'its own codes.')
                if p.pk in valued:
                    res['warnings'].append(f'Also valued in opening entry {valued[p.pk]} (Accounts).')
                if (p.stock_source or '') == 'EXCEL_IMPORT':
                    res['warnings'].append('Its stock came from an Excel import; this adds more units.')
        else:
            res['match'] = {'kind': 'new'}
            if not row['name']:
                code = next((f for f in (*CODE_FIELDS, 'sku') if row[f]), None)
                if code is None:
                    errs.setdefault('name', 'A Product Name, Barcode or SKU is required to identify the product.')
                elif not errs:
                    errs[code] = (f'No product has {FIELD_LABELS[code]} {row[code]}. Correct it, or enter a Product '
                                  f'Name to add it as a new product.')
        # Codes repeated inside the sheet (Barcode 1 and Barcode 2 share one space).
        for f in CODE_FIELDS:
            code = row[f]
            if not code or f in errs:
                continue
            key = code.lower()
            if key in seen_code and seen_code[key] is not res:
                errs[f] = f"Same code as row {seen_code[key]['row_number']}."
                res['duplicate'] = True
            else:
                seen_code[key] = res
        if row['sku'] and p is None and 'sku' not in errs:
            key = row['sku'].lower()
            if key in seen_sku:
                errs['sku'] = f"Same SKU as row {seen_sku[key]['row_number']}."
                res['duplicate'] = True
            else:
                seen_sku[key] = res
        # A new item listed twice with nothing to tell the rows apart.
        if (p is None or row['created']) and row['name'] and not row['barcode'] and not row['sku']:
            sig = _signature(row['name'], row['model_no'], row['color'], row['size']) + (
                row['brand'].lower(), row['category'].lower())
            if sig in seen_sig:
                errs.setdefault('name', f"Same item as row {seen_sig[sig]['row_number']} — combine the quantities "
                                        f"or tell them apart (model, colour, size or barcode).")
                res['duplicate'] = True
            else:
                seen_sig[sig] = res
        if not row['quantity'] and 'quantity' not in errs:
            res['warnings'].append('No Stock Quantity: saved with 0, no stock is added.')
        if row['cost_price'] is None and not (row['line'] is not None and not row['cost_given']):
            res['warnings'].append('No purchase price: valued at 0 in opening stock.')
        if row['mrp'] is not None and row['sale_price'] is not None and row['mrp'] and row['sale_price'] > row['mrp']:
            res['warnings'].append('Sale price is above the MRP.')

    # Missing Barcode 1 on a new product: the next free codes of the barcode series, shown now
    # (nothing reserved) and minted for real at save time.
    if auto_barcode:
        need = [(row, res) for row, res in zip(clean, results)
                if not row['barcode'] and not res['errors'] and (row['product'] is None or row['created'])]
        if need:
            preview = peek_product_barcodes(count=len(need), avoid={c for c in codes})
            for (row, res), code in zip(need, preview):
                res['generated_barcode'] = code

    for res in results:
        res['status'] = ('error' if res['errors'] else 'duplicate' if res['duplicate'] or res.get('possible_duplicate')
                         else 'warning' if res['warnings'] else 'ok')
    return clean, results


def summarize(clean, results):
    counts = {'total': len(results), 'ok': 0, 'warning': 0, 'duplicate': 0, 'error': 0}
    for r in results:
        counts[r['status']] += 1
    counts['valid'] = counts['total'] - counts['error']
    counts['invalid'] = counts['error']
    counts['existing'] = sum(1 for r in results if (r.get('match') or {}).get('kind') == 'existing')
    counts['new'] = counts['total'] - counts['existing']
    counts['duplicates'] = sum(1 for r in results if r['duplicate'] or r.get('possible_duplicate'))
    counts['barcode_1'] = sum(1 for c in clean if c['barcode'])
    counts['barcode_2'] = sum(1 for c in clean if c['secondary_barcode'])
    counts['generated_barcodes'] = sum(1 for r in results if r.get('generated_barcode'))
    counts['missing_required'] = sum(1 for r in results if any('required' in m.lower() for m in r['errors'].values()))
    counts['no_quantity'] = sum(1 for c, r in zip(clean, results) if not c['quantity'] and 'quantity' not in r['errors'])
    counts['no_cost'] = sum(1 for c in clean if c['cost_price'] is None)
    ok = [(c, r) for c, r in zip(clean, results) if r['status'] != 'error']
    counts['total_quantity'] = sum(c['quantity'] or 0 for c, _ in ok)
    counts['total_value'] = _money(sum(((c['cost_price'] or 0) * (c['quantity'] or 0) for c, _ in ok), Decimal('0')))
    return counts


# ---------------------------------------------------------------------------------------------
# Writing
# ---------------------------------------------------------------------------------------------
def _masters(model, names):
    names = {n.lower() for n in names if n}
    if not names:
        return {}
    return {m.l: m for m in model.objects.annotate(l=Lower('name')).filter(l__in=names)}


def _line_data(row):
    data = {f: ('' if row[f] is None else str(row[f])) for f in FIELDS}
    data.update({f'{EXTRA_PREFIX}{k}': v for k, v in row['extra'].items()})
    return data


def _apply_product_details(product, row, masters, *, is_new):
    """A product this entry created takes the row's details. (Matched products never do.)"""
    category = masters['category'].get(row['category'].lower()) if row['category'] else None
    brand = masters['brand'].get(row['brand'].lower()) if row['brand'] else None
    product.name = row['name'] or product.name
    if row['sku']:
        product.sku = row['sku']
    product.barcode = row['barcode'] or None
    product.secondary_barcode = row['secondary_barcode'] or None
    product.category = category
    product.category_name = (category.name if category else row['category']) or None
    product.brand = brand
    product.brand_name = (brand.name if brand else row['brand']) or None
    product.color = row['color'] or None
    product.size = row['size'] or None
    product.rack_location = row['rack'] or None
    product.supplier_name = row['supplier'] or None
    if row['cost_price'] is not None:
        product.cost_price = row['cost_price']
    elif is_new:
        product.cost_price = Decimal('0')
    sale, mrp = row['sale_price'], row['mrp']
    product.retail_price = sale if sale is not None else (mrp if mrp is not None else Decimal('0'))
    product.wholesale_price = mrp if mrp is not None else (sale if sale is not None else Decimal('0'))
    data = {} if is_new else dict(product.extra_data or {})
    for key in ('mrp', 'sale_price'):
        value = row[key]
        if value is not None:
            data[key] = float(value)
        else:
            data.pop(key, None)
    for key, field in (('model_no', 'model_no'), ('sub_category', 'product_type'), ('material', 'material'),
                       ('batch_no', 'batch_no'), ('remarks', 'remarks')):
        if row[field]:
            data[key] = row[field]
        else:
            data.pop(key, None)
    data.update(row['extra'])
    product.extra_data = data


def _line_cost(row, line=None):
    if row['cost_price'] is not None:
        return row['cost_price']
    if line is not None and not row['cost_given']:
        return line.unit_cost  # a user who can't see cost sent none: keep what the line had
    product = row['product']
    if product is not None and not row['created']:
        return product.cost_price or Decimal('0')
    return Decimal('0')


def _create_products(rows, *, user, masters, auto_barcode):
    """New Product rows for `rows` (bulk). Fills generated barcodes and SKUs on the rows."""
    from apps.products.variant_service import _assign_skus
    if not rows:
        return []
    if auto_barcode:
        missing = [r for r in rows if not r['barcode']]
        if missing:
            avoid = {r[f] for r in rows for f in CODE_FIELDS if r[f]}
            for row, code in zip(missing, reserve_product_barcodes(count=len(missing), avoid=avoid)):
                row['barcode'] = code
                row['barcode_generated'] = True
    for row in rows:
        row['attributes'] = {}
    _assign_skus({'base_sku': '', 'name': ''}, rows, grouped=False)
    products = []
    for row in rows:
        p = Product(stock=0, opening_stock=row['quantity'], stock_source='OPENING_STOCK', created_by=user)
        _apply_product_details(p, row, masters, is_new=True)
        p.sku = row['sku']
        products.append(p)
        row['product'] = p
    Product.objects.bulk_create(products, batch_size=500)
    return products


def _resolve_warehouse(request, header):
    from apps.company.models import Warehouse
    branch, warehouse = _resolve_branch_and_warehouse(request)
    if warehouse is None:
        raise ValueError('Set up a branch first (Settings → Company): opening stock is recorded '
                         'against a branch warehouse.')
    wanted = str((header or {}).get('warehouse_id') or '').strip()
    if wanted:
        try:
            chosen = Warehouse.objects.filter(pk=wanted).first()
        except Exception:  # noqa: BLE001 — not a UUID
            chosen = None
        if chosen is None or (branch is not None and chosen.branch_id != branch.pk):
            raise ValueError('Choose a warehouse of the current branch.')
        warehouse = chosen
    return branch, warehouse


def _header_values(header):
    header = header or {}
    entry_date = parse_date(str(header.get('entry_date') or '')[:10]) if header.get('entry_date') else None
    return {'entry_date': entry_date or timezone.localdate(), 'remarks': _clean_text(header.get('remarks'))[:2000]}


def _actor(request):
    return (actor_from_request(request) or get_actor() or '')[:150]


def _write_ledger(deltas, batch, branch, warehouse, *, reference_number, notes, append=False):
    """Ledger rows for {product: delta}: increases as IN, reductions as ADJ_SUB, both tagged
    OPENING_STOCK; each row then gets its line's unit cost."""
    plus = {p: d for p, d in deltas.items() if d > 0}
    minus = {p: d for p, d in deltas.items() if d < 0}
    base = {'warehouse': warehouse, 'reference_id': batch.id, 'reference_number': reference_number,
            'notes': notes, 'performed_by': batch.performed_by if not batch.edited_by else batch.edited_by,
            'source_type': 'OPENING_STOCK'}
    if plus:
        adjust_branch_stock_many(plus, branch, ledger={**base, 'transaction_type': 'IN'}, append=append)
    if minus:
        adjust_branch_stock_many(minus, branch, ledger={**base, 'transaction_type': 'ADJ_SUB'}, append=append)
    StockLedger.objects.filter(reference_id=batch.id, reference_number=reference_number,
                               product_id__in=[p.pk for p in deltas]).update(unit_cost=Subquery(
        OpeningStockLine.all_objects.filter(batch_id=batch.id, product_id=OuterRef('product_id'))
        .order_by('is_deleted', '-updated_at').values('unit_cost')[:1]))


def _totals(batch):
    live = list(batch.lines.filter(is_deleted=False).values_list('quantity', 'unit_cost'))
    batch.product_count = len(live)
    batch.total_quantity = sum(q for q, _ in live)
    batch.total_value = sum((Decimal(q) * (c or 0) for q, c in live), Decimal('0')).quantize(Decimal('0.01'))


def _layout(value):
    return value if isinstance(value, dict) else {}


def _columns(value):
    return value[:200] if isinstance(value, list) else []


def entries_needing_review(batches):
    """{batch id: message} for the posted entries that must not be edited. Saving an edit rewrites
    the entry's totals, and so its journal, from its rows. That is only safe when the rows are the
    complete entry: every save leaves them equal to the entry's totals, so a difference means an
    entry from before rows were kept that migration inventory 0008 rebuilt wrongly or not at all.
    So does an entry without a single row, not even a removed one. 0009 corrects and completes the
    rows it can prove, and flags those of every other entry (`_backfill_review`)."""
    batches = [b for b in batches if b.status == 'POSTED']
    lines = OpeningStockLine.objects.filter(batch_id__in=[b.pk for b in batches]).order_by()
    saved = {r['batch_id']: r for r in lines.values('batch_id').annotate(
        items=Count('id'), units=Sum('quantity'),
        value=Sum(F('quantity') * F('unit_cost'), output_field=DecimalField(max_digits=20, decimal_places=2)))}
    with_rows = set(OpeningStockLine.all_objects.filter(batch_id__in=[b.pk for b in batches])
                    .values_list('batch_id', flat=True))
    flagged = set(lines.filter(data__has_key='_backfill_review').values_list('batch_id', flat=True))
    out = {}
    for b in batches:
        r = saved.get(b.pk) or {'items': 0, 'units': 0, 'value': 0}
        matches = (r['items'] == b.product_count and r['units'] == b.total_quantity
                   and Decimal(r['value'] or 0).quantize(Decimal('0.01')) == Decimal(b.total_value or 0))
        if b.pk in flagged or b.pk not in with_rows or not matches:
            out[b.pk] = (
                f'{b.batch_number} is locked for review. It was saved by an older version, and its item details could '
                f'not be fully confirmed from the stock and accounts records. Saving it now could put wrong figures in '
                f'your accounts, so it can be viewed but not changed. The posted stock and accounts have not been '
                f'touched. Ask your administrator or support to check this entry.')
    return out


def post_opening_stock(raw_rows, *, method, request, auto_barcode=False, file_name='', token=None, header=None,
                       column_layout=None, source_columns=None, required=(), draft_id=None):
    """Posts the rows as one entry (or posts the draft `draft_id`). Raises RowsInvalid."""
    from apps.masters.models import Brand, ProductCategory

    if token:
        done = OpeningStockBatch.objects.filter(client_token=token, status='POSTED').first()
        if done is not None:
            return done, True

    clean, results = check_rows(raw_rows, auto_barcode=auto_barcode, required=required)
    if any(r['status'] == 'error' for r in results):
        raise RowsInvalid(results)
    branch, warehouse = _resolve_warehouse(request, header)
    user = request.user if getattr(request.user, 'is_authenticated', False) else None
    actor = _actor(request)
    head = _header_values(header)
    masters = {'category': _masters(ProductCategory, {r['category'] for r in clean}),
               'brand': _masters(Brand, {r['brand'] for r in clean})}

    with transaction.atomic():
        batch = None
        if draft_id:
            batch = OpeningStockBatch.objects.select_for_update().filter(pk=draft_id).first()
            if batch is None or batch.status != 'DRAFT':
                raise ValueError('This draft was already posted or discarded. Reload the entries list.')
        # Lock the matched products' rows in a fixed order before reading their stock.
        existing = sorted({r['product'].pk for r in clean if r['product'] is not None}, key=str)
        if existing:
            list(Product.objects.select_for_update().filter(pk__in=existing).values_list('pk', flat=True))
        number = bump_sequence(StockAdjustmentSequence, {'prefix': 'OS'})
        values = dict(batch_number=f'OS-{number:06d}', method=method, status='POSTED', file_name=(file_name or '')[:255],
                      branch=branch, warehouse=warehouse, performed_by=actor, client_token=token,
                      column_layout=_layout(column_layout), source_columns=_columns(source_columns), draft_rows=[],
                      auto_barcode=bool(auto_barcode), **head)
        if batch is None:
            batch = OpeningStockBatch(created_by=user, **values)
        else:
            for k, v in values.items():
                setattr(batch, k, v)
        batch.save()  # totals 0 for now: the journal is booked after commit, from the final save
        new_rows = [r for r in clean if r['product'] is None]
        new_products = _create_products(new_rows, user=user, masters=masters, auto_barcode=auto_barcode)
        lines = []
        for pos, row in enumerate(clean, start=1):
            lines.append(OpeningStockLine(
                batch=batch, product=row['product'], position=pos, row_number=results[pos - 1]['row_number'],
                created_product=row['product'] in new_products, quantity=row['quantity'], unit_cost=_line_cost(row),
                sale_price=row['sale_price'], mrp=row['mrp'], data=_line_data(row), created_by=user,
                history=[{'at': timezone.now().isoformat(), 'by': actor, 'action': 'created',
                          'quantity': row['quantity']}],
            ))
        OpeningStockLine.objects.bulk_create(lines, batch_size=500)
        _write_ledger({r['product']: r['quantity'] for r in clean}, batch, branch, warehouse,
                      reference_number=batch.batch_number, notes=METHOD_NOTES[method])
        BarcodeHistory.objects.bulk_create([
            BarcodeHistory(product=p, old_barcode=None, new_barcode=p.barcode, changed_by=actor or 'Administrator',
                           reason=f'Created with opening stock {batch.batch_number}')
            for p in new_products if p.barcode
        ])
        _totals(batch)
        batch.save(update_fields=['product_count', 'total_quantity', 'total_value', 'updated_at'])
    return batch, False


def save_draft(raw_rows, *, method, request, draft_id=None, header=None, column_layout=None, source_columns=None,
               file_name='', auto_barcode=False):
    """Keeps the grid as a DRAFT entry: rows as typed, nothing checked or posted."""
    rows = [r for r in raw_rows if isinstance(r, dict)]
    head = _header_values(header)
    user = request.user if getattr(request.user, 'is_authenticated', False) else None
    wh = str((header or {}).get('warehouse_id') or '') or None
    from apps.company.models import Warehouse
    warehouse = Warehouse.objects.filter(pk=wh).first() if wh else None
    with transaction.atomic():
        batch = OpeningStockBatch.objects.select_for_update().filter(pk=draft_id).first() if draft_id else None
        if draft_id and (batch is None or batch.status != 'DRAFT'):
            raise ValueError('This draft was already posted or discarded.')
        if batch is None:
            batch = OpeningStockBatch(batch_number='', status='DRAFT', created_by=user)
        batch.method = method
        batch.draft_rows = rows
        batch.file_name = (file_name or '')[:255]
        batch.column_layout = _layout(column_layout)
        batch.source_columns = _columns(source_columns)
        batch.auto_barcode = bool(auto_barcode)
        batch.warehouse = warehouse
        batch.entry_date, batch.remarks = head['entry_date'], head['remarks']
        batch.product_count = len(rows)
        qty = 0
        for r in rows:
            try:
                qty += int(Decimal(_number_text(r.get('quantity')) or '0'))
            except Exception:  # noqa: BLE001 — a draft may hold anything
                pass
        batch.total_quantity = qty
        batch.performed_by = _actor(request)
        batch.save()
    return batch


def update_opening_stock(batch_id, raw_rows, *, request, auto_barcode=False, header=None, column_layout=None,
                         required=(), revision=None):
    """Edits a posted entry. Stock moves by each row's difference only. Raises RowsInvalid."""
    from apps.company.models import BranchStock
    from apps.masters.models import Brand, ProductCategory

    actor = _actor(request)
    user = request.user if getattr(request.user, 'is_authenticated', False) else None
    head = _header_values(header)
    with transaction.atomic():
        batch = OpeningStockBatch.objects.select_for_update().filter(pk=batch_id).first()
        if batch is None or batch.status != 'POSTED':
            raise LookupError('Opening stock entry not found.')
        locked = entries_needing_review([batch]).get(batch.pk)
        if locked:
            raise ReviewRequired(locked)
        if revision is not None and str(revision) != str(batch.revision):
            raise PermissionError('Someone else changed this entry since you opened it. Reload it and edit again.')
        clean, results = check_rows(raw_rows, auto_barcode=auto_barcode, required=required, batch=batch)
        if any(r['status'] == 'error' for r in results):
            raise RowsInvalid(results)
        live = {l.pk: l for l in batch.lines.filter(is_deleted=False).select_related('product')}
        kept = {row['line'].pk for row in clean if row['line'] is not None}
        removed = [l for pk, l in live.items() if pk not in kept]
        # Differences per product, then the on-hand check under lock.
        deltas = {}
        for row in clean:
            if row['line'] is not None:
                deltas[row['line'].product_id] = row['quantity'] - row['line'].quantity
        for l in removed:
            if l.product_id:
                deltas[l.product_id] = deltas.get(l.product_id, 0) - l.quantity
        cutting = sorted([pk for pk, d in deltas.items() if d < 0], key=str)
        if cutting:
            list(Product.objects.select_for_update().filter(pk__in=cutting).values_list('pk', flat=True))
            rows = {r.product_id: r.quantity for r in BranchStock.objects.select_for_update()
                    .filter(product_id__in=cutting, branch=batch.branch)} if batch.branch_id else {}
            stock = dict(Product.objects.filter(pk__in=cutting).values_list('pk', 'stock'))
            short = {}
            for pk in cutting:
                on_hand = rows.get(pk, stock.get(pk) or 0) if batch.branch_id else (stock.get(pk) or 0)
                if on_hand + deltas[pk] < 0:
                    short[pk] = on_hand
            if short:
                extra = []
                for row, res in zip(clean, results):
                    line = row['line']
                    if line is not None and line.product_id in short:
                        res['errors']['quantity'] = (
                            f'Only {short[line.product_id]} on hand now (the rest was sold or moved): the opening '
                            f'quantity can go down by at most {short[line.product_id]}, to '
                            f'{max(line.quantity - short[line.product_id], 0)}.')
                        res['status'] = 'error'
                for l in removed:
                    if l.product_id in short:
                        extra.append(f'{l.product.name} ({l.product.sku}) cannot be removed: only '
                                     f'{short[l.product_id]} of its {l.quantity} opening units are still on hand.')
                raise RowsInvalid(results, extra)

        masters = {'category': _masters(ProductCategory, {r['category'] for r in clean}),
                   'brand': _masters(Brand, {r['brand'] for r in clean})}
        now = timezone.now()
        batch.revision += 1
        batch.edited_at, batch.edited_by = now, actor
        reference = f'{batch.batch_number}/E{batch.revision}'
        changed_lines, history_rows, recost = [], [], {}
        changed_products = []
        for row in clean:
            line = row['line']
            if line is None:
                continue
            before = dict(line.data or {})
            after = _line_data(row)
            changes = {k: [before.get(k, ''), v] for k, v in after.items() if str(before.get(k, '')) != str(v)}
            cost = _line_cost(row, line)
            if line.quantity != row['quantity']:
                changes['quantity'] = [line.quantity, row['quantity']]
            if cost != line.unit_cost:
                changes['unit_cost'] = [str(line.unit_cost), str(cost)]
                if line.product_id:
                    recost[line.product_id] = cost
            if line.created_product and line.product is not None:
                p = line.product
                old_code = p.barcode
                if auto_barcode and not row['barcode'] and not p.barcode:
                    row['barcode'] = reserve_product_barcodes(count=1, avoid={r['barcode'] for r in clean})[0]
                if not row['sku']:
                    row['sku'] = p.sku
                _apply_product_details(p, row, masters, is_new=False)
                p.opening_stock = row['quantity']
                changed_products.append(p)
                if (p.barcode or None) != (old_code or None):
                    history_rows.append(BarcodeHistory(product=p, old_barcode=old_code, new_barcode=p.barcode,
                                                       changed_by=actor or 'Administrator',
                                                       reason=f'Opening stock {batch.batch_number} edited'))
                after = _line_data(row)
            if not changes:
                continue
            line.quantity, line.unit_cost = row['quantity'], cost
            line.sale_price, line.mrp, line.data = row['sale_price'], row['mrp'], after
            line.history = list(line.history or []) + [
                {'at': now.isoformat(), 'by': actor, 'action': 'edited', 'revision': batch.revision,
                 'changes': changes}]
            line.updated_by = user
            changed_lines.append(line)
        if changed_products:
            Product.objects.bulk_update(changed_products, [
                'name', 'sku', 'barcode', 'secondary_barcode', 'category', 'category_name', 'brand', 'brand_name',
                'color', 'size', 'rack_location', 'supplier_name', 'cost_price', 'retail_price', 'wholesale_price',
                'extra_data', 'opening_stock'], batch_size=500)
        for l in removed:
            l.is_deleted = True
            l.history = list(l.history or []) + [
                {'at': now.isoformat(), 'by': actor, 'action': 'removed', 'revision': batch.revision,
                 'quantity': l.quantity}]
            changed_lines.append(l)
        if changed_lines:
            OpeningStockLine.all_objects.bulk_update(changed_lines, ['quantity', 'unit_cost', 'sale_price', 'mrp',
                                                                     'data', 'history', 'is_deleted', 'updated_by',
                                                                     'updated_at'])
        # New rows added while editing.
        new_rows = [r for r in clean if r['line'] is None and r['product'] is None]
        new_products = _create_products(new_rows, user=user, masters=masters, auto_barcode=auto_barcode)
        start = (max([l.position for l in live.values()] or [0]))
        added = []
        for row, res in zip(clean, results):
            if row['line'] is not None:
                continue
            start += 1
            added.append(OpeningStockLine(
                batch=batch, product=row['product'], position=start, row_number=res['row_number'],
                created_product=row['product'] in new_products, quantity=row['quantity'], unit_cost=_line_cost(row),
                sale_price=row['sale_price'], mrp=row['mrp'], data=_line_data(row), created_by=user,
                history=[{'at': now.isoformat(), 'by': actor, 'action': 'added', 'revision': batch.revision,
                          'quantity': row['quantity']}]))
            deltas[row['product'].pk] = deltas.get(row['product'].pk, 0) + row['quantity']
        OpeningStockLine.objects.bulk_create(added, batch_size=500)
        history_rows += [BarcodeHistory(product=p, old_barcode=None, new_barcode=p.barcode,
                                        changed_by=actor or 'Administrator',
                                        reason=f'Added to opening stock {batch.batch_number}')
                         for p in new_products if p.barcode]
        BarcodeHistory.objects.bulk_create(history_rows)

        moving = {pk: d for pk, d in deltas.items() if d}
        if moving:
            prods = {p.pk: p for p in Product.all_objects.filter(pk__in=moving)}
            _write_ledger({prods[pk]: d for pk, d in moving.items() if pk in prods}, batch, batch.branch,
                          batch.warehouse, reference_number=reference, append=True,
                          notes=f'Opening stock {batch.batch_number} edited (revision {batch.revision})')
        # A corrected purchase price re-values this entry's units: its ledger rows carry the
        # cost the entry now states (quantities untouched; the old cost stays in the line history).
        for pk, cost in recost.items():
            StockLedger.objects.filter(reference_id=batch.id, product_id=pk).update(unit_cost=cost)
        # A product this entry created and then removed, with no other movement: archived.
        gone = [l.product_id for l in removed if l.created_product and l.product_id]
        if gone:
            other = set(StockLedger.objects.filter(product_id__in=gone).exclude(reference_id=batch.id)
                        .values_list('product_id', flat=True))
            Product.objects.filter(pk__in=[pk for pk in gone if pk not in other], stock=0).update(
                is_active=False, updated_at=now)
        batch.entry_date, batch.remarks = head['entry_date'], head['remarks']
        if column_layout is not None:
            batch.column_layout = _layout(column_layout)
        batch.updated_by = user
        _totals(batch)
        batch.save()
    return batch


# ---------------------------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------------------------
def batch_json(batch, caps):
    return {
        'id': str(batch.pk), 'batch_number': batch.batch_number, 'status': batch.status,
        'method': batch.method, 'method_label': batch.get_method_display(), 'file_name': batch.file_name,
        'product_count': batch.product_count, 'total_quantity': batch.total_quantity,
        **({'total_value': _money(batch.total_value)} if caps['view_cost'] else {'total_value': None}),
        'entry_date': batch.entry_date.isoformat() if batch.entry_date else None,
        'remarks': batch.remarks or '', 'revision': batch.revision,
        'warehouse_id': str(batch.warehouse_id) if batch.warehouse_id else None,
        'warehouse_name': batch.warehouse.name if batch.warehouse_id and batch.warehouse else '',
        'edited_at': batch.edited_at.isoformat() if batch.edited_at else None, 'edited_by': batch.edited_by or '',
        'performed_by': batch.performed_by, 'created_at': batch.created_at.isoformat(),
    }


def _product_row(p):
    data = p.extra_data or {}
    money = lambda v: '' if v in (None, '') else _money(v)  # noqa: E731
    mrp = data.get('mrp')
    return {
        'name': p.name or '', 'sku': p.sku or '', 'barcode': p.barcode or '',
        'secondary_barcode': p.secondary_barcode or '', 'category': p.category_name or '', 'brand': p.brand_name or '',
        'product_type': str(data.get('sub_category') or ''), 'model_no': _model_no(p), 'color': p.color or '',
        'size': p.size or '', 'material': str(data.get('material') or ''), 'batch_no': str(data.get('batch_no') or ''),
        'rack': p.rack_location or '', 'supplier': p.supplier_name or '',
        'sale_price': money(p.retail_price), 'mrp': money(mrp) if mrp not in (None, '') else '',
    }


def batch_detail(batch, caps):
    out = batch_json(batch, caps)
    out.update({'column_layout': batch.column_layout or {}, 'source_columns': batch.source_columns or [],
                'auto_barcode': batch.auto_barcode,
                'review_required': entries_needing_review([batch]).get(batch.pk, '')})
    if batch.status == 'DRAFT':
        rows = batch.draft_rows or []
        if not caps['view_cost']:
            rows = [{k: v for k, v in r.items() if k != 'cost_price'} for r in rows]
        out['rows'] = rows
        return out
    rows = []
    for l in batch.lines.filter(is_deleted=False).select_related('product').order_by('position'):
        row = {k: v for k, v in (l.data or {}).items() if not k.startswith('_backfill')}
        p = l.product
        if l.created_product and p is not None:
            row.update(_product_row(p))  # the product as it is now, so an edit starts from the truth
        row.update({'line_id': str(l.pk), 'product_id': str(l.product_id) if l.product_id else None,
                    'created_product': l.created_product, 'quantity': str(l.quantity),
                    'on_hand': int(p.stock or 0) if p is not None else None,
                    'product_sku': p.sku if p is not None else '', 'history': l.history or []})
        if caps['view_cost']:
            row['cost_price'] = _money(l.unit_cost)
        else:
            row.pop('cost_price', None)
        rows.append(row)
    out['rows'] = rows
    out['removed'] = batch.lines.model.all_objects.filter(batch=batch, is_deleted=True).count()
    return out


# ---------------------------------------------------------------------------------------------
# Excel parsing: the sheet as it is — every column, its heading and its order, blank columns
# included. Nothing is interpreted beyond finding the header row and suggesting a mapping.
# ---------------------------------------------------------------------------------------------
def parse_sheet_file(path, ext):
    import itertools
    from apps.products.import_engine import (
        HEADER_SCAN_ROWS, _find_header_row, _iter_raw_sheets, _unique_headers, resolve_field_headers,
    )
    sheets, budget = [], MAX_PARSE_ROWS
    for name, raw in _iter_raw_sheets(path, ext):
        head = list(itertools.islice(raw, HEADER_SCAN_ROWS))
        header_idx = _find_header_row(head, HEADER_ALIASES)
        if header_idx is None:
            header_idx = next((i for i, cells in enumerate(head) if any(cells)), None)
        if header_idx is None:
            continue  # an empty sheet
        headers = _unique_headers(head[header_idx])
        if not headers:
            continue
        found = resolve_field_headers(headers, HEADER_ALIASES)
        rows, truncated = [], False
        for row_no, cells in enumerate(itertools.chain(head[header_idx + 1:], raw), start=header_idx + 2):
            cells = [(cells[i] if i < len(cells) else '') for i in range(len(headers))]
            if not any(cells) or cells == head[header_idx][:len(headers)]:
                continue  # blank line, or the header repeated at a page break
            if budget <= 0:
                truncated = True
                break
            rows.append({'row_number': row_no, 'cells': cells})
            budget -= 1
        filled = [sum(1 for r in rows if r['cells'][i]) for i in range(len(headers))]
        sheets.append({
            'name': name, 'header_row': header_idx + 1, 'headers': headers, 'rows': rows, 'truncated': truncated,
            'suggested_mapping': {field: headers.index(h) for field, h in found.items()},
            'filled_counts': filled,
        })
    return sheets


def export_workbook(columns, rows, title='Opening Stock'):
    """xlsx of the grid as shown: one column per {key, label}, codes and text written as text
    (format '@') so leading zeros survive a round trip; quantities and money as numbers."""
    from openpyxl import Workbook
    from openpyxl.styles import Font
    numeric = {'quantity', *MONEY_FIELDS}
    wb = Workbook()
    ws = wb.active
    ws.title = (title or 'Opening Stock')[:31]
    cols = [c for c in columns if isinstance(c, dict) and c.get('key')][:200]
    ws.append([str(c.get('label') or c['key'])[:255] for c in cols])
    for cell in ws[1]:
        cell.font = Font(bold=True)
    for r in rows[:MAX_ROWS]:
        if not isinstance(r, dict):
            continue
        out = []
        for c in cols:
            v = r.get(c['key'], '')
            v = '' if v is None else v
            if c['key'] in numeric and str(v).strip() != '':
                try:
                    num = Decimal(_number_text(v))
                    v = int(num) if c['key'] == 'quantity' and num == num.to_integral_value() else float(num)
                except Exception:  # noqa: BLE001 — keep what was typed
                    v = str(v)
            else:
                v = str(v)
            out.append(v)
        ws.append(out)
    for idx, c in enumerate(cols, start=1):
        if c['key'] not in numeric:
            for (cell,) in ws.iter_rows(min_row=2, min_col=idx, max_col=idx):
                cell.number_format = '@'
        letter = ws.cell(row=1, column=idx).column_letter
        ws.column_dimensions[letter].width = max(10, min(40, len(str(c.get('label') or '')) + 4))
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


# ---------------------------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------------------------
class OpeningStockViewSet(RequestActorMixin, viewsets.GenericViewSet):
    permission_classes = [StockOverviewPermission]
    parser_classes = [JSONParser, MultiPartParser, FormParser]

    def _caps(self):
        return capabilities(self.request.user)

    def _forbidden(self):
        if not self._caps()['adjust_stock']:
            return Response({'detail': 'Your role cannot add or change opening stock.'},
                            status=status.HTTP_403_FORBIDDEN)
        return None

    def _rows(self, allow_empty=False):
        rows = self.request.data.get('rows')
        if not isinstance(rows, list) or (not rows and not allow_empty):
            return None, Response({'detail': 'Add at least one item.'}, status=status.HTTP_400_BAD_REQUEST)
        if len(rows) > MAX_ROWS:
            return None, Response({'detail': f'At most {MAX_ROWS} items per save — split the sheet.'},
                                  status=status.HTTP_400_BAD_REQUEST)
        return rows, None

    def _required(self):
        req = self.request.data.get('required')
        return [str(f) for f in req] if isinstance(req, list) else []

    def _batch(self, pk):
        try:
            return OpeningStockBatch.objects.select_related('warehouse').filter(pk=pk).first()
        except Exception:  # noqa: BLE001 — not a UUID
            return None

    def _review_required(self, message):
        return Response({'detail': message, 'code': 'review_required'}, status=status.HTTP_409_CONFLICT)

    def _invalid(self, exc):
        bad = [r for r in exc.results if r['status'] == 'error']
        n = len(bad) + len(exc.extra_errors)
        return Response({'detail': f'{n} item(s) need attention before saving.' + (
                            ' ' + ' '.join(exc.extra_errors) if exc.extra_errors else ''),
                         'results': exc.results, 'errors': exc.extra_errors,
                         'summary': _summary(exc.results)}, status=status.HTTP_400_BAD_REQUEST)

    def list(self, request):
        caps = self._caps()
        qs = OpeningStockBatch.objects.select_related('warehouse').order_by('-created_at')
        wanted = (request.query_params.get('status') or '').upper()
        if wanted in ('DRAFT', 'POSTED'):
            qs = qs.filter(status=wanted)
        batches = list(qs[:200])
        review = entries_needing_review(batches)
        return Response([{**batch_json(b, caps), 'review_required': review.get(b.pk, '')} for b in batches])

    def retrieve(self, request, pk=None):
        batch = self._batch(pk)
        if batch is None:
            return Response({'detail': 'Opening stock entry not found.'}, status=status.HTTP_404_NOT_FOUND)
        return Response(batch_detail(batch, self._caps()))

    def update(self, request, pk=None):
        from apps.authentication.edit_permissions import complete, require_clearance
        denied = self._forbidden()
        if denied:
            return denied
        rows, err = self._rows()
        if err:
            return err
        batch = self._batch(pk)
        if batch is None:
            return Response({'detail': 'Opening stock entry not found.'}, status=status.HTTP_404_NOT_FOUND)
        if batch.status != 'POSTED':
            return Response({'detail': 'A draft is posted with Save Opening Stock, not edited.'},
                            status=status.HTTP_400_BAD_REQUEST)
        locked = entries_needing_review([batch]).get(batch.pk)
        if locked:  # before any edit approval is asked for or used up
            return self._review_required(locked)
        approval = require_clearance(request, 'inventory', batch.pk, batch.batch_number,
                                     batch.created_by_id, batch.created_at)
        data = request.data
        try:
            batch = update_opening_stock(
                pk, rows, request=request, auto_barcode=bool(data.get('auto_barcode')), header=data.get('header'),
                column_layout=data.get('column_layout'), required=self._required(), revision=data.get('revision'))
        except RowsInvalid as exc:
            return self._invalid(exc)
        except ReviewRequired as exc:
            return self._review_required(str(exc))
        except LookupError as exc:
            return Response({'detail': str(exc)}, status=status.HTTP_404_NOT_FOUND)
        except PermissionError as exc:
            return Response({'detail': str(exc), 'code': 'stale_revision'}, status=status.HTTP_409_CONFLICT)
        except IntegrityError:
            return Response({'detail': 'Another save took one of these codes at the same time. '
                                       'Check the items and save again.'}, status=status.HTTP_409_CONFLICT)
        complete(approval)
        return Response(batch_detail(batch, self._caps()))

    def destroy(self, request, pk=None):
        denied = self._forbidden()
        if denied:
            return denied
        batch = self._batch(pk)
        if batch is None:
            return Response({'detail': 'Opening stock entry not found.'}, status=status.HTTP_404_NOT_FOUND)
        if batch.status != 'DRAFT':
            return Response({'detail': 'Posted opening stock is never deleted. Edit the entry to change or remove '
                                       'its rows — every change is kept in its history.'},
                            status=status.HTTP_400_BAD_REQUEST)
        batch.is_deleted = True
        batch.save(update_fields=['is_deleted', 'updated_at'])
        return Response(status=status.HTTP_204_NO_CONTENT)

    @action(detail=False, methods=['get'])
    def meta(self, request):
        from apps.company.models import Warehouse
        branch, default = _resolve_branch_and_warehouse(request)
        qs = Warehouse.objects.filter(branch=branch) if branch is not None else Warehouse.objects.none()
        caps = self._caps()
        try:
            next_code = (peek_product_barcodes(count=1) or [''])[0]
        except Exception:  # noqa: BLE001 — no series configured yet
            next_code = ''
        return Response({
            'branch': {'id': str(branch.pk), 'name': branch.name} if branch is not None else None,
            'warehouses': [{'id': str(w.pk), 'name': w.name, 'code': w.code} for w in qs.order_by('created_at')],
            'default_warehouse_id': str(default.pk) if default is not None else None,
            'next_barcode': next_code, 'max_rows': MAX_ROWS,
            'fields': [{'key': k, 'label': label, 'kind': kind} for k, label, kind, _ in FIELD_SPECS],
            'permissions': caps,
        })

    @action(detail=False, methods=['post'])
    def parse(self, request):
        from apps.products.import_engine import detect_ext
        denied = self._forbidden()
        if denied:
            return denied
        upload = request.FILES.get('file')
        if upload is None:
            return Response({'detail': 'Choose an Excel or CSV file.'}, status=status.HTTP_400_BAD_REQUEST)
        ext = detect_ext(upload.name)
        if ext is None:
            return Response({'detail': 'Only .xlsx, .xls or .csv files can be read.'}, status=status.HTTP_400_BAD_REQUEST)
        if upload.size > MAX_FILE_BYTES:
            return Response({'detail': 'The file is larger than 15 MB.'}, status=status.HTTP_400_BAD_REQUEST)
        fd, path = tempfile.mkstemp(suffix=f'.{ext}')
        try:
            with os.fdopen(fd, 'wb') as out:
                for chunk in upload.chunks():
                    out.write(chunk)
            sheets = parse_sheet_file(path, ext)
        except Exception:  # noqa: BLE001 — any unreadable workbook is the same answer to the user
            return Response({'detail': 'This file could not be read as a spreadsheet.'},
                            status=status.HTTP_400_BAD_REQUEST)
        finally:
            try:
                os.remove(path)
            except OSError:
                pass
        if not sheets:
            return Response({'detail': 'No rows found in this file.'}, status=status.HTTP_400_BAD_REQUEST)
        return Response({'file_name': upload.name, 'sheets': sheets})

    @action(detail=False, methods=['post'])
    def validate(self, request):
        denied = self._forbidden()
        if denied:
            return denied
        rows, err = self._rows()
        if err:
            return err
        batch = None
        if request.data.get('batch_id'):
            batch = self._batch(request.data['batch_id'])
            if batch is None or batch.status != 'POSTED':
                batch = None
        clean, results = check_rows(rows, auto_barcode=bool(request.data.get('auto_barcode')),
                                    required=self._required(), batch=batch)
        return Response({'results': results, 'summary': summarize(clean, results)})

    @action(detail=False, methods=['post'])
    def draft(self, request):
        denied = self._forbidden()
        if denied:
            return denied
        rows, err = self._rows(allow_empty=True)
        if err:
            return err
        data = request.data
        method = 'IMPORT' if str(data.get('method') or '').upper() == 'IMPORT' else 'MANUAL'
        try:
            batch = save_draft(rows, method=method, request=request, draft_id=data.get('draft_id') or None,
                               header=data.get('header'), column_layout=data.get('column_layout'),
                               source_columns=data.get('source_columns'), file_name=str(data.get('file_name') or ''),
                               auto_barcode=bool(data.get('auto_barcode')))
        except ValueError as exc:
            return Response({'detail': str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        return Response(batch_json(batch, self._caps()), status=status.HTTP_200_OK if data.get('draft_id') else 201)

    @action(detail=False, methods=['post'])
    def manual(self, request):
        return self._save('MANUAL')

    @action(detail=False, methods=['post'], url_path='import')
    def import_rows(self, request):
        return self._save('IMPORT')

    @action(detail=False, methods=['post'])
    def export(self, request):
        columns = request.data.get('columns')
        rows = request.data.get('rows') or []
        if not isinstance(columns, list) or not columns or not isinstance(rows, list):
            return Response({'detail': 'Nothing to export.'}, status=status.HTTP_400_BAD_REQUEST)
        caps = self._caps()
        if not caps['view_cost']:
            columns = [c for c in columns if isinstance(c, dict) and c.get('key') != 'cost_price']
        content = export_workbook(columns, rows)
        name = ''.join(ch for ch in str(request.data.get('file_name') or 'opening-stock') if ch.isalnum() or ch in '-_ ')
        res = HttpResponse(content, content_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        res['Content-Disposition'] = f'attachment; filename="{(name or "opening-stock")[:80]}.xlsx"'
        return res

    def _save(self, method):
        denied = self._forbidden()
        if denied:
            return denied
        rows, err = self._rows()
        if err:
            return err
        data = self.request.data
        try:
            batch, replayed = post_opening_stock(
                rows, method=method, request=self.request, auto_barcode=bool(data.get('auto_barcode')),
                file_name=str(data.get('file_name') or ''), token=str(data.get('client_token') or '').strip()[:64] or None,
                header=data.get('header'), column_layout=data.get('column_layout'),
                source_columns=data.get('source_columns'), required=self._required(),
                draft_id=data.get('draft_id') or None)
        except RowsInvalid as exc:
            return self._invalid(exc)
        except ValueError as exc:
            return Response({'detail': str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        except IntegrityError:
            return Response({'detail': 'Another save took one of these codes at the same time. '
                                       'Check the items and save again.'}, status=status.HTTP_409_CONFLICT)
        return Response({'batch': batch_json(batch, self._caps()), 'replayed': replayed},
                        status=status.HTTP_200_OK if replayed else status.HTTP_201_CREATED)


def _summary(results):
    counts = {'total': len(results), 'ok': 0, 'warning': 0, 'duplicate': 0, 'error': 0}
    for r in results:
        counts[r['status']] += 1
    counts['valid'] = counts['total'] - counts['error']
    return counts
