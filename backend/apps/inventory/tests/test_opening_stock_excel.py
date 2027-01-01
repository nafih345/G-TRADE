"""Opening Stock from the shop's own Excel sheet: every barcode is stored exactly as the cell has it or
the row is refused with its Excel row number, blank cells stay blank, no column takes another's value,
and a posted entry can be deleted (stock, journal and products reversed) and loaded again.

Each test uploads a real .xlsx and follows the page: parse → mapping → rows → validate → import."""
import io
from decimal import Decimal

from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.core.files.uploadedfile import SimpleUploadedFile
from openpyxl import Workbook, load_workbook
from rest_framework.test import APITestCase

from apps.deletions.models import DeletionAuditLog
from apps.financial.tests.helpers import live, make_warehouse
from apps.inventory.models import OpeningStockBatch, OpeningStockLine, StockLedger
from apps.inventory.stock_utils import adjust_branch_stock
from apps.products.models import BarcodeHistory, Product, ProductVariantGroup

URL = '/api/inventory/opening-stock/'
OVERVIEW = '/api/inventory/stock-overview/'
D = Decimal
HEADERS = ['Product Name', 'Stock Quantity', 'Sale Price', 'Model Number', 'Color', 'Barcode 1', 'Barcode 2',
           'Category', 'Subcategory', 'Group', 'Subgroup', 'Brand', 'Product Type', 'Cost / Purchase Price']
KEYS = ['name', 'quantity', 'sale_price', 'model_no', 'color', 'barcode', 'secondary_barcode', 'category',
        'sub_category', 'group', 'sub_group', 'brand', 'product_type', 'cost_price']
CODES = ('barcode', 'secondary_barcode', 'sku', 'model_no')


def workbook(headers, rows, formats=None, *, title_rows=()):
    wb = Workbook()
    ws = wb.active
    for r in (*title_rows, headers, *rows):
        ws.append(list(r))
    for ref, fmt in (formats or {}).items():
        ws[ref].number_format = fmt
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def full(**kw):
    """A complete sheet row, with the given fields changed (None = blank cell)."""
    base = dict(name='Frame', quantity=3, sale_price=1500, model_no='M1', color='Black', barcode='B1',
                secondary_barcode='B2', category='Frames', sub_category='Acetate', group='Adult', sub_group='Unisex',
                brand='Mark Philip', product_type='Full Rim', cost_price=700)
    base.update(kw)
    return [base[k] for k in KEYS]


class ExcelTestBase(APITestCase):
    def setUp(self):
        from apps.company.models import Branch
        cache.clear()
        make_warehouse()
        self.admin = get_user_model().objects.create_user(username='boss', password='x', role='SUPER_ADMIN')
        self.client.force_authenticate(self.admin)
        self.branch = Branch.objects.get(pk=self.client.get(URL + 'meta/').data['branch']['id'])

    def parse(self, content, name='stock.xlsx'):
        res = self.client.post(URL + 'parse/', {'file': SimpleUploadedFile(name, content)}, format='multipart')
        self.assertEqual(res.status_code, 200, res.content)
        return res.data['sheets'][0]

    def rows(self, sheet, mapping=None):
        """The rows the page sends (remapRow / payloadRows in openingStockGrid.js)."""
        mapping = mapping or sheet['suggested_mapping']
        used = set(mapping.values())
        out = []
        for r in sheet['rows']:
            row = {'row_number': r['row_number']}
            for f, i in mapping.items():
                row[f] = (r.get('codes') or {}).get(i, r['cells'][i]) if f in CODES else r['cells'][i]
            row.update({f'extra:{h}': r['cells'][i] for i, h in enumerate(sheet['headers']) if i not in used})
            out.append(row)
        return out

    def save(self, rows, **body):
        with self.captureOnCommitCallbacks(execute=True):
            return self.client.post(URL + 'import/', {'rows': rows, **body}, format='json')

    def load(self, content, **body):
        res = self.save(self.rows(self.parse(content)), **body)
        self.assertEqual(res.status_code, 201, res.content)
        return OpeningStockBatch.objects.get(pk=res.data['batch']['id'])

    def check(self, rows, **body):
        return self.client.post(URL + 'validate/', {'rows': rows, **body}, format='json').data

    def delete_entry(self, batch, action='reverse', **kw):
        with self.captureOnCommitCallbacks(execute=True):
            return self.client.post('/api/deletions/execute/', {
                'doc_type': 'inventory.opening_stock', 'id': str(batch.pk), 'action': action, 'reason_code': 'MISTAKE',
                **kw}, format='json')


class BarcodeTests(ExcelTestBase):
    def test_every_barcode_is_stored_as_the_cell_has_it(self):
        codes = [1028, 11128, 1992, 1631, '001028', '1028A', 8901234567890, '0000000000017', 'BC-77/2']
        content = workbook(HEADERS, [full(name=f'F{i}', model_no=f'M{i}', barcode=c, secondary_barcode=None)
                                     for i, c in enumerate(codes)])
        batch = self.load(content)
        ws = load_workbook(io.BytesIO(content)).active
        lines = list(batch.lines.select_related('product').order_by('position'))
        self.assertEqual(len(lines), len(codes))
        for line in lines:
            cell = ws.cell(row=line.row_number, column=6).value  # the original Excel cell
            self.assertEqual(line.product.barcode, str(cell))
            self.assertEqual(line.data['barcode'], str(cell))
            self.assertIsNone(line.product.secondary_barcode)

    def test_number_formatting_never_gets_into_a_barcode(self):
        sheet = self.parse(workbook(['Barcode 1', 'Barcode 2', 'Qty', 'Sale Price'], [
            [1028, 11128, 1, 1500], [1992, 8901234567890, 1, 1250.5], [28, 7, 1, 10]],
            {'A2': '#,##0.00', 'B2': '#,##0', 'D2': '#,##0.00', 'A3': '0.0', 'B3': '0.00E+00', 'A4': '000000',
             'B4': '"F-"000'}))
        self.assertEqual(sheet['rows'][0]['cells'][0], '1,028.00')  # what Excel shows…
        self.assertEqual(sheet['rows'][0]['codes'], {0: '1028', 1: '11128', 3: '1500'})  # …and the number it is
        rows = self.rows(sheet)
        self.assertEqual([(r['barcode'], r['secondary_barcode']) for r in rows],
                         [('1028', '11128'), ('1992', '8901234567890'), ('000028', 'F-007')])
        self.assertEqual([r['sale_price'] for r in rows], ['1,500.00', '1250.5', '10'])
        self.assertEqual(self.save(rows).status_code, 201)
        self.assertEqual(set(Product.objects.values_list('barcode', flat=True)), {'1028', '1992', '000028'})
        self.assertEqual(Product.objects.get(barcode='1028').retail_price, D('1500'))

    def test_valid_barcodes_without_a_product_name_are_imported(self):
        """The reported fault: a sheet with barcodes but no names had every barcode refused as
        "No product has Barcode 1 1028"."""
        sheet = self.parse(workbook(
            [None, 'BAR CODE', None, 'ITEM_NAME_L', 'Model No.', 'Category', 'Sub Category', 'Group', 'Brand', None,
             'Size', 'Sales Price', 'Cost Price', 'stock qty'],
            [[1, 1028, None, None, 72053, 'FRAME', 'TR', 'KIDS', 'CHARLIE DUKE', 'C03', None, 25, 15, 3],
             [2, 11128, None, None, 72053, 'FRAME', 'TR', None, 'CHARLIE DUKE', 'C06', None, 25, 15, 13],
             [3, None, None, None, 'RN6088', 'SUNGLASSES', None, None, 'BONITA', 'C03', None, 59, 35, 2],
             [4, 1631, None, None, None, None, None, None, None, None, None, None, None, 1]]))
        m = sheet['suggested_mapping']
        self.assertEqual((m['barcode'], m['category'], m['sub_category'], m['group'], m['color']), (1, 5, 6, 7, 9))
        self.assertNotIn(0, m.values())  # the untitled serial number is never a code
        res = self.save(self.rows(sheet))
        self.assertEqual(res.status_code, 201, res.content)
        got = {p.barcode: p for p in Product.objects.all()}
        self.assertEqual(set(got), {'1028', '11128', '1631', None})
        p = got['1028']
        self.assertEqual((p.name, p.stock, p.color, p.extra_data['sub_category'], p.extra_data['group']),
                         ('CHARLIE DUKE 72053 C03', 3, 'C03', 'TR', 'KIDS'))
        self.assertNotIn('group', got['11128'].extra_data)
        self.assertEqual((got[None].name, got[None].stock), ('BONITA RN6088 C03', 2))
        self.assertEqual(got['1631'].name, '1631')
        self.assertEqual(OpeningStockLine.objects.filter(data__name='').count(), 4)  # the entry says it was blank

    def test_serial_number_column_is_never_taken_for_the_barcode(self):
        rows = [[i, 5000 + i * 7, f'M{i}', 1] for i in range(1, 6)]
        sheet = self.parse(workbook(['Code', 'Bar Code No', 'Model', 'Qty'], rows))
        self.assertEqual(sheet['suggested_mapping']['barcode'], 1)
        self.assertNotIn('barcode', self.parse(workbook(['Code', 'Model', 'Qty'], [[r[0], r[2], 1] for r in rows]))
                         ['suggested_mapping'])
        own = self.parse(workbook(['Code', 'Model', 'Qty'], [[r[1], r[2], 1] for r in rows]))
        self.assertEqual(own['suggested_mapping']['barcode'], 0)  # the shop's own item numbers

    def test_blank_barcodes_stay_blank_and_are_generated_only_when_asked(self):
        content = workbook(HEADERS, [full(name='A', barcode=None), full(name='B', barcode='OWN', secondary_barcode=None)])
        rows = self.rows(self.parse(content))
        self.assertTrue(all(not r['generated_barcode'] for r in self.check(rows)['results']))
        batch = self.load(content)
        a, b = Product.objects.get(name='A'), Product.objects.get(name='B')
        self.assertEqual((a.barcode, a.secondary_barcode), (None, 'B2'))
        self.assertEqual((b.barcode, b.secondary_barcode), ('OWN', None))
        self.assertEqual(self.delete_entry(batch).status_code, 200)
        self.load(content, auto_barcode=True)
        a.refresh_from_db(), b.refresh_from_db()
        self.assertTrue(a.barcode)
        self.assertEqual((a.secondary_barcode, b.barcode, b.secondary_barcode), ('B2', 'OWN', None))

    def test_damaged_codes_are_refused_not_stored(self):
        res = self.check([{'name': 'A', 'barcode': '8.90123E+12'}, {'name': 'B', 'barcode': '#N/A'},
                          {'name': 'C', 'barcode': '12E45'}, {'name': 'D', 'barcode': '\u200b1028\ufeff'}])
        self.assertEqual([set(r['errors']) for r in res['results']], [{'barcode'}, {'barcode'}, set(), set()])
        self.save([{'name': 'D', 'barcode': '\u200b1028\ufeff'}])
        self.assertEqual(Product.objects.get().barcode, '1028')

    def test_formula_without_a_saved_result_and_null_cells_are_reported(self):
        sheet = self.parse(workbook(['Barcode', 'Barcode 2', 'Model'], [['=A3', 'NULL', 'M1'], ['77', 'NULL', 'M2']]))
        self.assertEqual([r['cells'] for r in sheet['rows']], [['', '', 'M1'], ['77', '', 'M2']])
        self.assertTrue(any('1 formula cell' in n for n in sheet['notes']), sheet['notes'])
        self.assertTrue(any('2 cell(s) contain the word NULL' in n for n in sheet['notes']))

    def test_barcode_search_finds_both_codes_after_import(self):
        self.load(workbook(HEADERS, [full(barcode='001028', secondary_barcode=11128)]))
        p = Product.objects.get()
        for code in ('001028', '11128'):
            self.assertEqual([r['id'] for r in self.client.get(OVERVIEW + 'lookup/', {'code': code}).data['results']],
                             [str(p.pk)], code)
        self.assertFalse(self.client.get(OVERVIEW + 'lookup/', {'code': '1028'}).data['found'])  # another code


class RowTests(ExcelTestBase):
    def product_values(self, p):
        x = p.extra_data
        return dict(model_no=x.get('model_no'), color=p.color, barcode=p.barcode, secondary_barcode=p.secondary_barcode,
                    category=p.category_name, sub_category=x.get('sub_category'), group=x.get('group'),
                    sub_group=x.get('sub_group'), brand=p.brand_name, product_type=p.frame_type)

    def test_each_blank_cell_stays_blank_and_moves_nothing(self):
        every = dict(zip(KEYS, full()))
        for f in ('barcode', 'secondary_barcode', 'sub_category', 'group', 'sub_group', 'brand', 'model_no', 'color',
                  'category', 'product_type', 'cost_price'):
            with self.subTest(blank=f):
                batch = self.load(workbook(HEADERS, [full(**{f: None})]))
                line = batch.lines.select_related('product').get()
                got = self.product_values(line.product)
                self.assertEqual(got, {k: (None if k == f else every[k]) for k in got})
                self.assertEqual(line.data[f], '')
                self.assertEqual(line.product.cost_price, D('0') if f == 'cost_price' else D('700'))
                self.assertEqual(self.delete_entry(batch).status_code, 200)
                Product.all_objects.all().delete()

    def test_columns_in_any_order_and_missing_columns(self):
        order = [13, 6, 11, 0, 9, 5, 12, 1, 10, 3, 8, 2, 7, 4]
        sheet = self.parse(workbook([HEADERS[i] for i in order], [[full()[i] for i in order]]))
        self.assertEqual(sheet['headers'], [HEADERS[i] for i in order])
        self.assertEqual(sheet['suggested_mapping'], {KEYS[i]: pos for pos, i in enumerate(order)})
        batch = OpeningStockBatch.objects.get(pk=self.save(self.rows(sheet)).data['batch']['id'])
        values = dict(zip(KEYS, full()))
        got = self.product_values(batch.lines.get().product)
        self.assertEqual(got, {k: values[k] for k in got})
        self.load(workbook(['Barcode', 'Qty'], [[1992, 4], [1631, 6]]))
        self.assertEqual(dict(Product.objects.filter(barcode__in=['1992', '1631']).values_list('barcode', 'stock')),
                         {'1992': 4, '1631': 6})

    def test_rows_keep_their_order_and_excel_row_numbers(self):
        sheet = self.parse(workbook(HEADERS, [full(name=f'P{i}', barcode=100 + i, secondary_barcode=None) if i != 2 else []
                                              for i in range(6)], title_rows=[['My shop']]))
        self.assertEqual([r['row_number'] for r in sheet['rows']], [3, 4, 6, 7, 8])  # row 5 is blank
        batch = OpeningStockBatch.objects.get(pk=self.save(self.rows(sheet)).data['batch']['id'])
        self.assertEqual(list(batch.lines.order_by('position').values_list('row_number', 'product__barcode')),
                         [(3, '100'), (4, '101'), (6, '103'), (7, '104'), (8, '105')])
        self.assertEqual([r['row_number'] for r in self.client.get(f'{URL}{batch.pk}/').data['rows']], [3, 4, 6, 7, 8])

    def test_conflicts_name_the_excel_row(self):
        Product.objects.create(name='Shelf', sku='S-1', barcode='OFF', is_active=False)
        rows = self.rows(self.parse(workbook(HEADERS, [
            full(name='A', barcode=1028), full(name='B', barcode=1028, secondary_barcode=None),
            full(name='C', barcode='OFF', secondary_barcode=None), full(name='D', barcode=None, secondary_barcode=None)])))
        data = self.check(rows)
        self.assertEqual([r['row_number'] for r in data['results'] if r['errors']], [3, 4])
        self.assertIn('1028 is already used in row 2', data['results'][1]['errors']['barcode'])
        s = data['summary']
        self.assertEqual((s['total'], s['valid'], s['invalid'], s['barcode_conflicts']), (4, 2, 2, 2))
        self.assertEqual(self.save(rows).status_code, 400)  # nothing is saved while a row is wrong
        self.assertFalse(OpeningStockBatch.objects.exists())

    def test_general_headings_are_not_guessed(self):
        sheet = self.parse(workbook(['Barcode', 'StockReorderAt', 'Stock Value', 'Category Name', 'S. Price'],
                                    [['1', 5, 900, 'Frames', 31]]))
        self.assertEqual(sheet['suggested_mapping'], {'barcode': 0, 'category': 3, 'sale_price': 4})


class ExistingProductTests(ExcelTestBase):
    def test_existing_product_keeps_its_id_details_and_codes(self):
        p = Product.objects.create(name='Aviator', sku='AV', barcode='1028', color='Gold', brand_name='RB', stock=0,
                                   retail_price=D('900'), extra_data={'sub_category': 'Metal', 'group': 'Adult'})
        adjust_branch_stock(p, self.branch, 2)
        self.load(workbook(HEADERS, [full(name=None, barcode=1028, secondary_barcode=11128, color=None, brand=None,
                                          sub_category=None, group=None)]))
        self.assertEqual(Product.objects.count(), 1)
        p.refresh_from_db()
        self.assertEqual((p.name, p.barcode, p.color, p.brand_name, p.retail_price, p.stock),
                         ('Aviator', '1028', 'Gold', 'RB', D('900'), 5))
        self.assertEqual(p.extra_data, {'sub_category': 'Metal', 'group': 'Adult'})
        self.assertEqual(p.secondary_barcode, '11128')  # it had none: the sheet's code is not lost
        self.assertTrue(BarcodeHistory.objects.filter(product=p, new_barcode='11128').exists())

    def test_a_different_code_on_an_existing_product_is_a_conflict(self):
        p = Product.objects.create(name='Aviator', sku='AV', barcode='1028', secondary_barcode='X', stock=0)
        r = self.check([{'barcode': '1028', 'secondary_barcode': 'Y', 'quantity': 1}])['results'][0]
        self.assertTrue(r['barcode_conflict'])
        self.assertIn('already has Barcode 2 X', r['errors']['secondary_barcode'])
        p.refresh_from_db()
        self.assertEqual(p.secondary_barcode, 'X')

    def test_same_model_with_another_barcode_is_another_product(self):
        old = Product.objects.create(name='Aviator', sku='AV', barcode='OLD', color='Gold', stock=0,
                                     extra_data={'model_no': 'RB1'})
        self.load(workbook(HEADERS, [full(name='Aviator', model_no='RB1', color='Gold', barcode='NEW', secondary_barcode=None)]))
        old.refresh_from_db()
        self.assertEqual((old.stock, old.barcode), (0, 'OLD'))
        self.assertEqual(Product.objects.get(barcode='NEW').stock, 3)

    def test_variant_is_matched_by_its_own_barcode(self):
        g = ProductVariantGroup.objects.create(name='Aviator')
        black, gold = (Product.objects.create(name='Aviator', sku=f'AV-{c}', barcode=b, color=c, stock=0, variant_group=g,
                                              variant_attributes={'color': c}, variant_key=f'color={c}')
                       for c, b in (('black', '1992'), ('gold', '1631')))
        self.load(workbook(HEADERS, [full(name='Aviator', barcode=1631, secondary_barcode=None, color='black')]))
        black.refresh_from_db(), gold.refresh_from_db()
        self.assertEqual((black.stock, gold.stock, gold.color, gold.variant_group_id), (0, 3, 'gold', g.pk))
        self.assertEqual(Product.objects.count(), 2)

    def test_master_values_are_linked_not_duplicated(self):
        from apps.masters.models import Brand, ProductCategory
        brand = Brand.objects.create(name='Mark Philip', code='MP')
        brands, cats = Brand.objects.count(), ProductCategory.objects.count()
        self.load(workbook(HEADERS, [full(brand='MARK PHILIP')]))
        self.assertEqual(Product.objects.get().brand_id, brand.pk)
        self.assertEqual((Brand.objects.count(), ProductCategory.objects.count()), (brands, cats))
        options = self.client.get(URL + 'meta/').data['options']
        self.assertIn('Mark Philip', options['brands'])
        self.assertEqual((options['sub_categories'], options['groups'], options['sub_groups'], options['product_types']),
                         (['Acetate'], ['Adult'], ['Unisex'], ['Full Rim']))


class EditDeleteTests(ExcelTestBase):
    def entry(self):
        return self.load(workbook(HEADERS, [full(name='A', barcode=1028, secondary_barcode=None),
                                            full(name='B', barcode='001028', secondary_barcode=None, quantity=5)]))

    def put(self, batch, rows, **kw):
        with self.captureOnCommitCallbacks(execute=True):
            return self.client.put(f'{URL}{batch.pk}/', {'rows': rows, 'revision': batch.revision, **kw}, format='json')

    def test_edit_changes_the_new_fields_and_stock_by_the_difference(self):
        batch = self.entry()
        rows = [dict(r) for r in self.client.get(f'{URL}{batch.pk}/').data['rows']]
        self.assertEqual([rows[0][k] for k in ('sub_category', 'group', 'sub_group', 'product_type')],
                         ['Acetate', 'Adult', 'Unisex', 'Full Rim'])
        rows[0].update(quantity='7', sub_group='', group='Kids', product_type='Rimless')
        self.assertEqual(self.put(batch, rows).status_code, 200)
        a = Product.objects.get(name='A')
        self.assertEqual((a.stock, a.barcode, a.frame_type, a.extra_data['group'], a.extra_data.get('sub_group')),
                         (7, '1028', 'Rimless', 'Kids', None))
        self.assertEqual(list(StockLedger.objects.filter(product=a).order_by('created_at').values_list('quantity', flat=True)),
                         [3, 4])
        batch.refresh_from_db()
        # Only the changed row has a new history record.
        self.assertEqual([len(l.history) for l in batch.lines.order_by('position')], [2, 1])

    def test_an_entry_from_before_subcategory_had_its_column(self):
        batch = self.entry()
        line = batch.lines.order_by('position').first()
        line.data = {**{k: v for k, v in line.data.items() if k not in ('sub_category', 'group', 'sub_group')},
                     'product_type': 'Acetate'}
        line.save()
        OpeningStockBatch.objects.filter(pk=batch.pk).update(
            column_layout={'order': ['name', 'product_type'], 'hidden': [], 'shown': ['product_type']},
            source_columns=[{'index': 0, 'header': 'Sub Category', 'mode': 'field', 'field': 'product_type'}])
        Product.objects.filter(pk=line.product_id).update(frame_type=None)
        data = self.client.get(f'{URL}{batch.pk}/').data
        self.assertEqual((data['rows'][0]['sub_category'], data['rows'][0]['product_type']), ('Acetate', ''))
        self.assertEqual(data['source_columns'][0]['field'], 'sub_category')
        self.assertEqual(data['column_layout']['order'], ['name', 'sub_category'])
        # A page opened before the update still sends the old names: nothing is lost.
        old_page = [{'line_id': r['line_id'], 'name': r['name'], 'quantity': r['quantity'], 'barcode': r['barcode'],
                     'product_type': r['sub_category']} for r in data['rows']]
        self.assertEqual(self.put(batch, old_page).status_code, 200)
        p = Product.objects.get(pk=line.product_id)
        self.assertEqual((p.extra_data['sub_category'], p.extra_data['group'], p.frame_type), ('Acetate', 'Adult', None))

    def test_delete_reverses_stock_journal_and_products_and_can_be_loaded_again(self):
        old = Product.objects.create(name='Kept', sku='K', barcode='KEEP', stock=0)
        adjust_branch_stock(old, self.branch, 10)
        content = workbook(HEADERS, [full(name='A', barcode=1028, secondary_barcode=None),
                                     full(name='Kept', barcode='KEEP', secondary_barcode=None, quantity=5)])
        batch = self.load(content)
        a = Product.objects.get(name='A')
        self.assertTrue(live('inventory', 'opening_stock', batch.pk).exists())
        ledger = StockLedger.objects.count()
        preview = self.client.get('/api/deletions/preview/', {'doc_type': 'inventory.opening_stock', 'id': str(batch.pk)}).data
        self.assertEqual([x['action'] for x in preview['actions']], ['reverse'])
        self.assertEqual(self.client.delete(f'{URL}{batch.pk}/').status_code, 400)  # never without a reason
        res = self.delete_entry(batch)
        self.assertEqual(res.status_code, 200, res.content)
        a.refresh_from_db(), old.refresh_from_db()
        self.assertEqual((a.stock, a.is_active, old.stock, old.is_active), (0, False, 10, True))
        self.assertEqual(StockLedger.objects.count(), ledger + 2)  # reversing rows; the originals stay
        self.assertEqual(sum(StockLedger.objects.filter(reference_id=batch.pk).values_list('quantity', flat=True)), 0)
        self.assertFalse(live('inventory', 'opening_stock', batch.pk).exists())
        self.assertTrue(DeletionAuditLog.objects.filter(record_id=str(batch.pk), result='SUCCESS').exists())
        self.assertEqual(self.client.get(URL).data, [])
        self.assertEqual(OpeningStockLine.all_objects.filter(batch=batch, is_deleted=True).count(), 2)
        self.assertEqual(self.delete_entry(batch).status_code, 404)
        # The corrected sheet loads into the same products.
        self.load(content)
        a.refresh_from_db(), old.refresh_from_db()
        self.assertEqual((a.stock, a.is_active, a.barcode, old.stock), (3, True, '1028', 15))
        self.assertEqual(Product.all_objects.count(), 2)

    def test_delete_is_refused_once_units_were_sold(self):
        batch = self.entry()
        adjust_branch_stock(Product.objects.get(name='A'), self.branch, -2)
        res = self.delete_entry(batch)
        self.assertEqual(res.status_code, 409)
        self.assertIn('only 1 of its 3', res.data['detail'])
        self.assertEqual(Product.objects.get(name='B').stock, 5)

    def test_inventory_manager_has_to_ask(self):
        batch = self.entry()
        user = get_user_model().objects.create_user(username='store', password='x', role='INVENTORY_MANAGER')
        self.client.force_authenticate(user)
        self.assertEqual(self.delete_entry(batch).status_code, 403)
        self.assertTrue(OpeningStockBatch.objects.filter(pk=batch.pk).exists())

    def test_valuation(self):
        batch = self.entry()
        self.assertEqual(batch.total_value, D('5600'))  # (3 + 5) × 700
        self.assertEqual(set(StockLedger.objects.filter(reference_id=batch.pk).values_list('unit_cost', flat=True)), {D('700')})


class TemplateAndExportTests(ExcelTestBase):
    def test_template_matches_the_importer(self):
        res = self.client.get(URL + 'template/')
        self.assertEqual(res.status_code, 200)
        ws = load_workbook(io.BytesIO(res.content)).active
        self.assertEqual([c.value for c in ws[1]], HEADERS)
        self.assertEqual((ws['F3'].value, ws['F3'].number_format, ws['F500'].number_format, ws['G500'].number_format),
                         ('001028', '@', '@', '@'))
        sheet = self.parse(res.content)
        self.assertEqual(sheet['suggested_mapping'], {k: i for i, k in enumerate(KEYS)})
        self.assertEqual(len(sheet['rows']), 3)
        self.assertTrue(any('sample rows' in n for n in sheet['notes']))
        rows = self.rows(sheet)
        self.assertEqual([r['barcode'] for r in rows], ['1028', '001028', ''])
        self.assertEqual(self.check(rows)['summary']['invalid'], 0)

    def test_export_and_import_again(self):
        content = workbook(HEADERS, [full(name='A', barcode='001028', secondary_barcode=11128),
                                     full(name='B', barcode=1992, secondary_barcode=None, group=None, color=None)])
        batch = self.load(content)
        data = self.client.get(f'{URL}{batch.pk}/').data
        labels = {f['key']: f['label'] for f in self.client.get(URL + 'meta/').data['fields']}
        out = self.client.post(URL + 'export/', {'columns': [{'key': k, 'label': labels[k]} for k in KEYS],
                                                 'rows': data['rows']}, format='json')
        again = self.parse(out.content)
        self.assertEqual(again['suggested_mapping'], {k: i for i, k in enumerate(KEYS)})
        before = {p.pk: (p.barcode, p.secondary_barcode, p.extra_data, p.frame_type) for p in Product.objects.all()}
        self.assertEqual(self.delete_entry(batch).status_code, 200)
        self.assertEqual(self.save(self.rows(again)).status_code, 201)
        self.assertEqual({p.pk: (p.barcode, p.secondary_barcode, p.extra_data, p.frame_type)
                          for p in Product.objects.all()}, before)

    def test_old_xls_says_what_to_do(self):
        try:
            import xlrd  # noqa: F401
            self.skipTest('this server reads .xls')
        except ImportError:
            pass
        res = self.client.post(URL + 'parse/', {'file': SimpleUploadedFile('a.xls', b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1' + b'\0' * 600)},
                               format='multipart')
        self.assertEqual(res.status_code, 400)
        self.assertIn('.xlsx', res.data['detail'])
