"""Opening Stock redesign: the user's Excel structure (Product Name | Stock Quantity | Sale Price |
Model Number | Color | Barcode 1 | Barcode 2) kept as it is, product matching, automatic Barcode 1,
drafts, editing by difference (never re-posting the whole quantity), warehouse-wise stock, export,
and the ledger / valuation / journal / report figures after each step."""
import io
from decimal import Decimal

from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from openpyxl import Workbook, load_workbook
from rest_framework.test import APITestCase

from apps.company.models import BranchStock, Warehouse
from apps.financial.tests.helpers import lines_of, live, make_warehouse
from apps.inventory.models import OpeningStockBatch, OpeningStockLine, StockLedger
from apps.inventory.movement_report import build_movement_report
from apps.inventory.stock_statement import build_stock_statement
from apps.inventory.stock_utils import adjust_branch_stock
from apps.products.models import BarcodeHistory, Product

URL = '/api/inventory/opening-stock/'
D = Decimal
USER_HEADERS = ['Product Name', 'Stock Quantity', 'Sale Price', 'Model Number', 'Color', 'Barcode 1', 'Barcode 2']


def row(name, qty, sale='', model='', color='', b1='', b2='', **kw):
    return {'name': name, 'quantity': qty, 'sale_price': sale, 'model_no': model, 'color': color,
            'barcode': b1, 'secondary_barcode': b2, **kw}


def workbook(headers, rows, *, text_cols=()):
    wb = Workbook()
    ws = wb.active
    ws.append(headers)
    for r in rows:
        ws.append(r)
    for col in text_cols:  # cells typed as text in Excel keep their leading zeros
        for (cell,) in ws.iter_rows(min_row=2, min_col=col, max_col=col):
            cell.number_format = '@'
            if cell.value is not None:
                cell.value = str(cell.value)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


class OpeningStockEntryTests(APITestCase):
    def setUp(self):
        from apps.company.models import Branch
        make_warehouse()
        User = get_user_model()
        self.admin = User.objects.create_user(username='boss', password='x', role='SUPER_ADMIN')
        self.client.force_authenticate(self.admin)
        # The branch the API resolves for this user (the branch middleware, not Branch.get_default).
        self.branch = Branch.objects.get(pk=self.client.get(URL + 'meta/').data['branch']['id'])

    # -- helpers ---------------------------------------------------------------------------
    def post(self, path, body):
        with self.captureOnCommitCallbacks(execute=True):
            return self.client.post(URL + path, body, format='json')

    def put(self, pk, body):
        with self.captureOnCommitCallbacks(execute=True):
            return self.client.put(f'{URL}{pk}/', body, format='json')

    def save(self, rows, path='manual/', **body):
        return self.post(path, {'rows': rows, **body})

    def detail(self, pk):
        return self.client.get(f'{URL}{pk}/').data

    def edit_rows(self, pk):
        return [{k: v for k, v in r.items() if k not in ('history', 'on_hand', 'product_sku', 'created_product',
                                                       'product_id')} for r in self.detail(pk)['rows']]

    def parse(self, content, name='stock.xlsx'):
        res = self.client.post(URL + 'parse/', {'file': SimpleUploadedFile(name, content)}, format='multipart')
        self.assertEqual(res.status_code, 200, res.content)
        return res.data['sheets'][0]

    # -- Excel structure ---------------------------------------------------------------------
    def test_user_sheet_keeps_its_columns_order_and_blank_barcode_columns(self):
        sheet = self.parse(workbook(USER_HEADERS, [
            ['Frame A', 10, 1500, 'MOD-001', 'Black', None, None],
            ['Frame B', 5, 2000, 'MOD-002', 'Brown', 'BC1001', None],
            ['Frame C', 8, 1200, 'MOD-003', 'Blue', None, 'BC2002'],
        ]))
        self.assertEqual(sheet['headers'], USER_HEADERS)  # order and headings as in the file
        self.assertEqual(sheet['suggested_mapping'], {'name': 0, 'quantity': 1, 'sale_price': 2, 'model_no': 3,
                                                      'color': 4, 'barcode': 5, 'secondary_barcode': 6})
        self.assertEqual(len(sheet['rows']), 3)
        self.assertTrue(all(len(r['cells']) == 7 for r in sheet['rows']))  # blank trailing cells kept
        self.assertEqual(sheet['filled_counts'], [3, 3, 3, 3, 3, 1, 1])
        # A sheet whose barcode columns are entirely empty still has them.
        empty = self.parse(workbook(USER_HEADERS, [['Frame A', 10, 1500, 'MOD-001', 'Black', None, None]]))
        self.assertEqual(empty['headers'][5:], ['Barcode 1', 'Barcode 2'])
        self.assertEqual(empty['suggested_mapping']['barcode'], 5)
        self.assertEqual(empty['suggested_mapping']['secondary_barcode'], 6)
        self.assertEqual(empty['filled_counts'][5:], [0, 0])

    def test_leading_zeros_survive_parse_save_and_export(self):
        sheet = self.parse(workbook(USER_HEADERS, [['Frame Z', 2, 100, 'M-9', 'Red', '000123', '0099']],
                                    text_cols=(6, 7)))
        cells = sheet['rows'][0]['cells']
        self.assertEqual((cells[5], cells[6]), ('000123', '0099'))
        res = self.save([row('Frame Z', 2, '100', 'M-9', 'Red', cells[5], cells[6])], path='import/')
        self.assertEqual(res.status_code, 201, res.content)
        p = Product.objects.get(name='Frame Z')
        self.assertEqual((p.barcode, p.secondary_barcode), ('000123', '0099'))
        out = self.client.post(URL + 'export/', {'columns': [{'key': 'name', 'label': 'Product Name'},
                                                             {'key': 'quantity', 'label': 'Stock Quantity'},
                                                             {'key': 'barcode', 'label': 'Barcode 1'},
                                                             {'key': 'secondary_barcode', 'label': 'Barcode 2'}],
                                                 'rows': [{'name': 'Frame Z', 'quantity': '2', 'barcode': '000123',
                                                           'secondary_barcode': ''}]}, format='json')
        self.assertEqual(out.status_code, 200)
        ws = load_workbook(io.BytesIO(out.content)).active
        self.assertEqual([c.value for c in ws[1]], ['Product Name', 'Stock Quantity', 'Barcode 1', 'Barcode 2'])
        self.assertEqual(ws['C2'].value, '000123')
        self.assertEqual(ws['C2'].number_format, '@')
        self.assertEqual(ws['B2'].value, 2)

    def test_different_headings_are_mapped(self):
        sheet = self.parse(workbook(['Product Description', 'Qty', 'Selling Price', 'Model No', 'Colour', 'Barcode',
                                     'Shape'], [['Frame A', 3, 900, 'X1', 'Gold', '', 'Round']]))
        m = sheet['suggested_mapping']
        self.assertEqual((m['name'], m['quantity'], m['sale_price'], m['model_no'], m['color'], m['barcode']),
                         (0, 1, 2, 3, 4, 5))
        self.assertNotIn(6, m.values())  # "Shape" has no field: the user keeps it as extra info or maps it

    def test_sheets_with_the_old_quantity_heading_still_map(self):
        for heading in ('Purchase Quantity', 'Purchase Qty', 'Stock Quantity', 'Stock Qty'):
            sheet = self.parse(workbook(['Barcode 1', heading, 'Purchase Price'], [['X1', 3, 10]]))
            self.assertEqual(sheet['suggested_mapping'], {'barcode': 0, 'quantity': 1, 'cost_price': 2}, heading)
        labels = {f['key']: f['label'] for f in self.client.get(URL + 'meta/').data['fields']}
        self.assertEqual((labels['quantity'], labels['cost_price']), ('Stock Quantity', 'Purchase Price'))

    # -- optional columns -------------------------------------------------------------------
    def test_product_is_found_by_barcode_or_sku_without_a_name(self):
        a = Product.objects.create(name='Coded', sku='C-1', barcode='EAN-1', stock=0)
        b = Product.objects.create(name='Skued', sku='S-1', stock=0)
        res = self.save([{'barcode': 'EAN-1', 'quantity': 4}, {'sku': 'S-1', 'quantity': 2}])
        self.assertEqual(res.status_code, 201, res.content)
        for p, qty in ((a, 4), (b, 2)):
            p.refresh_from_db()
            self.assertEqual((p.stock, BranchStock.objects.get(product=p, branch=self.branch).quantity), (qty, qty))
        self.assertEqual(Product.objects.count(), 2)

    def test_unknown_code_without_a_name_posts_nothing(self):
        Product.objects.create(name='Coded', sku='C-1', barcode='EAN-1', stock=0)
        res = self.save([{'barcode': 'EAN-1', 'quantity': 4}, {'barcode': 'EAN-X', 'quantity': 2},
                         {'sku': 'NOPE', 'quantity': 1}, {'quantity': 5}])
        self.assertEqual(res.status_code, 400)
        errs = [r['errors'] for r in res.data['results']]
        self.assertEqual([set(e) for e in errs], [set(), {'barcode'}, {'sku'}, {'name'}])
        self.assertIn('No product has Barcode 1 EAN-X', errs[1]['barcode'])
        self.assertEqual((Product.objects.count(), Product.objects.get().stock), (1, 0))
        self.assertFalse(StockLedger.objects.exists() or OpeningStockBatch.objects.exists())

    def test_blank_quantity_keeps_the_item_and_moves_no_stock(self):
        old = Product.objects.create(name='Coded', sku='C-1', barcode='EAN-1', stock=0)
        adjust_branch_stock(old, self.branch, 6)
        res = self.save([{'barcode': 'EAN-1'}, {'name': 'Frame N', 'quantity': '', 'cost_price': '90'},
                         {'name': 'Frame Q', 'quantity': 3, 'cost_price': '10'}])
        self.assertEqual(res.status_code, 201, res.content)
        batch = OpeningStockBatch.objects.get()
        self.assertEqual((batch.product_count, batch.total_quantity, batch.total_value), (3, 3, D('30.00')))
        old.refresh_from_db()
        new = Product.objects.get(name='Frame N')
        self.assertEqual((old.stock, new.stock, new.opening_stock), (6, 0, 0))
        self.assertFalse(StockLedger.objects.filter(reference_id=batch.pk, product__in=[old, new]).exists())
        self.assertEqual(self.detail(batch.pk)['review_required'], '')
        # The quantity can be filled in later: the entry then moves the difference.
        rows = self.edit_rows(batch.pk)
        rows[1]['quantity'] = '5'
        self.assertEqual(self.put(batch.pk, {'rows': rows, 'revision': 0}).status_code, 200)
        new.refresh_from_db()
        self.assertEqual(new.stock, 5)

    def test_blank_quantity_on_a_saved_row_is_refused(self):
        self.save([row('Frame A', 10)])
        batch = OpeningStockBatch.objects.get()
        rows = self.edit_rows(batch.pk)
        rows[0]['quantity'] = ''
        res = self.put(batch.pk, {'rows': rows, 'revision': 0})
        self.assertEqual(res.status_code, 400)
        self.assertIn('Enter 0', res.data['results'][0]['errors']['quantity'])
        self.assertEqual(Product.objects.get().stock, 10)
        rows[0]['quantity'] = '0'  # typed: taken back out on purpose
        self.assertEqual(self.put(batch.pk, {'rows': rows, 'revision': 0}).status_code, 200)
        self.assertEqual(Product.objects.get().stock, 0)

    def test_user_can_still_require_name_and_quantity(self):
        Product.objects.create(name='Coded', sku='C-1', barcode='EAN-1', stock=0)
        res = self.client.post(URL + 'validate/', {'rows': [{'barcode': 'EAN-1'}],
                                                   'required': ['name', 'quantity']}, format='json')
        self.assertEqual(set(res.data['results'][0]['errors']), {'name', 'quantity'})

    # -- import rows ------------------------------------------------------------------------
    def test_imported_rows_store_every_value(self):
        res = self.save([
            row('Frame A', 10, '1500', 'MOD-001', 'Black'),
            row('Frame B', 5, '2000', 'MOD-002', 'Brown', 'BC1001'),
            row('Frame C', 8, '1200', 'MOD-003', 'Blue', '', 'BC2002', **{'extra:Shape': 'Round'}),
        ], path='import/', file_name='stock.xlsx', source_columns=[{'header': h} for h in USER_HEADERS])
        self.assertEqual(res.status_code, 201, res.content)
        batch = OpeningStockBatch.objects.get()
        self.assertEqual((batch.method, batch.status, batch.product_count, batch.total_quantity),
                         ('IMPORT', 'POSTED', 3, 23))
        self.assertEqual(len(batch.source_columns), 7)
        a, b, c = (Product.objects.get(name=n) for n in ('Frame A', 'Frame B', 'Frame C'))
        self.assertEqual((a.stock, a.retail_price, a.extra_data['model_no'], a.color, a.barcode),
                         (10, D('1500'), 'MOD-001', 'Black', None))
        self.assertEqual((b.barcode, b.secondary_barcode), ('BC1001', None))
        self.assertEqual((c.barcode, c.secondary_barcode, c.extra_data['Shape']), (None, 'BC2002', 'Round'))
        self.assertEqual(OpeningStockLine.objects.filter(batch=batch).count(), 3)
        line = OpeningStockLine.objects.get(product=c)
        self.assertEqual((line.quantity, line.data['extra:Shape'], line.data['secondary_barcode']), (8, 'Round', 'BC2002'))

    def test_missing_values_and_invalid_rows(self):
        res = self.client.post(URL + 'validate/', {'rows': [
            row('Frame A', '', '1500'), row('', 3), row('Frame C', 'ten'), row('Frame D', 2, 'abc'),
            row('Frame E', 1),
        ], 'required': ['sale_price']}, format='json')
        r = res.data['results']
        self.assertEqual(r[0]['errors'], {})  # a blank quantity is 0, with a note
        self.assertIn('No Stock Quantity: saved with 0, no stock is added.', r[0]['warnings'])
        self.assertIn('name', r[1]['errors'])
        self.assertIn('quantity', r[2]['errors'])
        self.assertIn('sale_price', r[3]['errors'])
        self.assertIn('required', r[4]['errors']['sale_price'])  # user-required column left blank
        self.assertEqual(res.data['summary']['invalid'], 4)
        self.assertEqual(res.data['summary']['missing_required'], 3)  # rows 2, 3, 5
        self.assertEqual(res.data['summary']['no_quantity'], 1)

    def test_duplicate_products_and_barcodes_inside_the_sheet(self):
        res = self.client.post(URL + 'validate/', {'rows': [
            row('Frame A', 1, model='M1', color='Black'), row('Frame A', 2, model='M1', color='Black'),
            row('Frame B', 1, b1='X1'), row('Frame C', 1, b2='X1'), row('Frame D', 1, b1='Y1', b2='Y1'),
        ]}, format='json')
        r = res.data['results']
        # (no purchase price → a 'warning', not an error)
        self.assertEqual([x['status'] for x in r], ['warning', 'error', 'warning', 'error', 'error'])
        self.assertIn('row 1', r[1]['errors']['name'])
        self.assertIn('row 3', r[3]['errors']['secondary_barcode'])
        self.assertIn('same as Barcode 1', r[4]['errors']['secondary_barcode'])

    # -- matching existing products -------------------------------------------------------------
    def test_existing_products_are_matched_not_duplicated(self):
        by_code = Product.objects.create(name='Coded', sku='C-1', barcode='EAN-1', retail_price=D('500'), stock=0)
        by_sku = Product.objects.create(name='Skued', sku='S-1', stock=0)
        by_sig = Product.objects.create(name='Aviator', sku='AV-1', color='Gold', size='54', stock=0,
                                        extra_data={'model_no': 'RB3025'})
        Product.objects.create(name='Aviator', sku='AV-2', color='Black', size='54', extra_data={'model_no': 'RB3025'})
        res = self.save([
            row('Anything', 4, '999', b1='EAN-1'), row('Skued', 2, sku='S-1'),
            row('aviator', 3, model='rb3025', color='gold', size='54'),
            row('Aviator', 1),  # name alone: never matched
        ])
        self.assertEqual(res.status_code, 201, res.content)
        for p, qty in ((by_code, 4), (by_sku, 2), (by_sig, 3)):
            p.refresh_from_db()
            self.assertEqual(p.stock, qty)
        by_code.refresh_from_db()
        self.assertEqual((by_code.name, by_code.retail_price, by_code.stock_source), ('Coded', D('500'), ''))
        self.assertEqual(Product.objects.filter(name__iexact='Aviator').count(), 3)  # the name-only row is new
        lines = OpeningStockLine.objects.order_by('position')
        self.assertEqual([l.created_product for l in lines], [False, False, False, True])

    def test_reimporting_the_same_sheet_never_posts_twice(self):
        rows = [row('Frame A', 10, '1500', 'MOD-001', 'Black', 'BC-A'), row('Frame B', 5, '900', 'MOD-002', 'Brown')]
        self.assertEqual(self.save(rows, path='import/').status_code, 201)
        again = self.save(rows, path='import/')
        self.assertEqual(again.status_code, 400)
        msgs = [r['errors'].get('name', '') for r in again.data['results']]
        self.assertTrue(all('already has opening stock in OS-000001' in m for m in msgs), msgs)
        self.assertEqual(Product.objects.get(name='Frame A').stock, 10)
        self.assertEqual(OpeningStockBatch.objects.count(), 1)

    # -- barcodes -----------------------------------------------------------------------------
    def test_auto_barcode_on_fills_barcode_1_only_and_matches_the_preview(self):
        Product.objects.create(name='Taken', sku='T-1', barcode='X')
        rows = [row('Frame A', 1), row('Frame B', 1, b1='KEEP-1'), row('Frame C', 1, b2='SEC-9')]
        preview = self.client.post(URL + 'validate/', {'rows': rows, 'auto_barcode': True}, format='json').data
        shown = [r['generated_barcode'] for r in preview['results']]
        self.assertTrue(shown[0] and shown[2] and not shown[1])
        self.assertNotEqual(shown[0], shown[2])
        again = self.client.post(URL + 'validate/', {'rows': rows, 'auto_barcode': True}, format='json').data
        self.assertEqual([r['generated_barcode'] for r in again['results']], shown)  # previews reserve nothing
        res = self.save(rows, auto_barcode=True, client_token='bc-1')
        self.assertEqual(res.status_code, 201, res.content)
        a, b, c = (Product.objects.get(name=n) for n in ('Frame A', 'Frame B', 'Frame C'))
        self.assertEqual((a.barcode, b.barcode, c.barcode), (shown[0], 'KEEP-1', shown[2]))
        self.assertEqual((a.secondary_barcode, c.secondary_barcode), (None, 'SEC-9'))  # Barcode 2 never minted
        self.assertEqual(len({a.barcode, b.barcode, c.barcode, 'X'}), 4)
        # A repeated save (same token) mints nothing new.
        replay = self.save(rows, auto_barcode=True, client_token='bc-1')
        self.assertTrue(replay.data['replayed'])
        self.assertEqual(Product.objects.filter(name='Frame A').count(), 1)

    def test_auto_barcode_off_leaves_blank_codes_blank(self):
        res = self.save([row('Frame A', 1), row('Frame B', 1, b1='OWN')], auto_barcode=False)
        self.assertEqual(res.status_code, 201)
        self.assertIsNone(Product.objects.get(name='Frame A').barcode)
        self.assertEqual(Product.objects.get(name='Frame B').barcode, 'OWN')

    # -- drafts ---------------------------------------------------------------------------------
    def test_draft_posts_nothing_until_saved(self):
        res = self.post('draft/', {'rows': [row('Frame A', 3, '100')], 'header': {'remarks': 'shop 1'},
                                   'column_layout': {'order': ['name', 'quantity']}})
        self.assertEqual(res.status_code, 201, res.content)
        draft = OpeningStockBatch.objects.get()
        self.assertEqual((draft.status, draft.batch_number, draft.remarks), ('DRAFT', '', 'shop 1'))
        self.assertFalse(Product.objects.exists())
        self.assertFalse(live('inventory', 'opening_stock', draft.pk).exists())
        self.assertEqual(self.detail(draft.pk)['rows'][0]['name'], 'Frame A')
        # Update the draft, then post it: same record, now numbered.
        self.post('draft/', {'draft_id': str(draft.pk), 'rows': [row('Frame A', 4, '100', cost_price='50')]})
        posted = self.save([row('Frame A', 4, '100', cost_price='50')], draft_id=str(draft.pk))
        self.assertEqual(posted.status_code, 201, posted.content)
        draft.refresh_from_db()
        self.assertEqual((draft.status, draft.batch_number, draft.draft_rows), ('POSTED', 'OS-000001', []))
        self.assertEqual(Product.objects.get(name='Frame A').stock, 4)
        self.assertEqual(OpeningStockBatch.objects.count(), 1)

    def test_drafts_can_be_discarded_posted_entries_cannot(self):
        d = self.post('draft/', {'rows': []}).data
        self.assertEqual(self.client.delete(f"{URL}{d['id']}/").status_code, 204)
        posted = self.save([row('Frame A', 1)]).data['batch']
        res = self.client.delete(f"{URL}{posted['id']}/")
        self.assertEqual(res.status_code, 400)
        self.assertTrue(OpeningStockBatch.objects.filter(pk=posted['id'], is_deleted=False).exists())

    # -- editing --------------------------------------------------------------------------------
    def _posted(self):
        res = self.save([row('Frame A', 10, '1500', 'MOD-001', 'Black', cost_price='400'),
                         row('Frame B', 4, '900', cost_price='300')], client_token='e-1')
        self.assertEqual(res.status_code, 201, res.content)
        return res.data['batch']['id']

    def test_edit_moves_stock_by_the_difference_only(self):
        pk = self._posted()
        a = Product.objects.get(name='Frame A')
        rows = self.edit_rows(pk)
        rows[0]['quantity'] = '15'
        res = self.put(pk, {'rows': rows, 'revision': 0})
        self.assertEqual(res.status_code, 200, res.content)
        a.refresh_from_db()
        self.assertEqual(a.stock, 15)  # 10 + 5, not 10 + 15
        rows = self.edit_rows(pk)
        rows[0]['quantity'] = '7'
        res = self.put(pk, {'rows': rows, 'revision': 1})
        self.assertEqual(res.status_code, 200, res.content)
        a.refresh_from_db()
        self.assertEqual((a.stock, a.opening_stock), (7, 7))
        moves = list(StockLedger.objects.filter(product=a).order_by('created_at').values_list(
            'transaction_type', 'quantity', 'source_type', 'reference_number', 'balance_after', 'unit_cost'))
        self.assertEqual(moves, [('IN', 10, 'OPENING_STOCK', 'OS-000001', 10, D('400.00')),
                                 ('IN', 5, 'OPENING_STOCK', 'OS-000001/E1', 15, D('400.00')),
                                 ('ADJ_SUB', -8, 'OPENING_STOCK', 'OS-000001/E2', 7, D('400.00'))])
        self.assertEqual(BranchStock.objects.get(product=a, branch=self.branch).quantity, 7)
        line = OpeningStockLine.objects.get(product=a)
        self.assertEqual([h.get('changes', {}).get('quantity') for h in line.history], [None, [10, 15], [15, 7]])
        batch = OpeningStockBatch.objects.get(pk=pk)
        self.assertEqual((batch.revision, batch.total_quantity, batch.total_value), (2, 11, D('4000.00')))
        # The journal follows the entry: one live entry at the new value.
        entries = live('inventory', 'opening_stock', batch.pk)
        self.assertEqual(entries.count(), 1)
        self.assertEqual(lines_of(entries.get()), {'1003': D('4000'), '3001': D('-4000')})

    def test_edit_refuses_to_reduce_below_what_is_on_hand(self):
        pk = self._posted()
        a = Product.objects.get(name='Frame A')
        adjust_branch_stock(a, self.branch, -8)  # 8 sold since
        rows = self.edit_rows(pk)
        rows[0]['quantity'] = '1'
        res = self.put(pk, {'rows': rows, 'revision': 0})
        self.assertEqual(res.status_code, 400)
        self.assertIn('Only 2 on hand', res.data['results'][0]['errors']['quantity'])
        a.refresh_from_db()
        self.assertEqual(a.stock, 2)
        # Removing that row is refused for the same reason.
        res = self.put(pk, {'rows': rows[1:], 'revision': 0})
        self.assertEqual(res.status_code, 400)
        self.assertTrue(any('cannot be removed' in e for e in res.data['errors']))

    def test_edit_adds_removes_rows_and_updates_details(self):
        pk = self._posted()
        b = Product.objects.get(name='Frame B')
        rows = self.edit_rows(pk)
        rows[0]['barcode'] = 'NEW-A'
        rows[0]['color'] = 'Matte Black'
        rows = [rows[0], row('Frame C', 6, '700', cost_price='200')]  # B removed, C added
        res = self.put(pk, {'rows': rows, 'revision': 0, 'header': {'remarks': 'counted again'}})
        self.assertEqual(res.status_code, 200, res.content)
        a = Product.objects.get(name='Frame A')
        self.assertEqual((a.barcode, a.color), ('NEW-A', 'Matte Black'))
        self.assertTrue(BarcodeHistory.objects.filter(product=a, new_barcode='NEW-A').exists())
        b.refresh_from_db()
        self.assertEqual((b.stock, b.is_active), (0, False))  # removed, nothing else moved it: archived
        self.assertTrue(OpeningStockLine.all_objects.filter(product=b, is_deleted=True).exists())  # kept as history
        self.assertEqual(Product.objects.get(name='Frame C').stock, 6)
        batch = OpeningStockBatch.objects.get(pk=pk)
        self.assertEqual((batch.product_count, batch.total_quantity, batch.remarks), (2, 16, 'counted again'))

    def test_stale_edit_is_refused(self):
        pk = self._posted()
        rows = self.edit_rows(pk)
        self.assertEqual(self.put(pk, {'rows': rows, 'revision': 0}).status_code, 200)
        self.assertEqual(self.put(pk, {'rows': rows, 'revision': 0}).status_code, 409)

    def test_cost_correction_revalues_the_entry(self):
        pk = self._posted()
        rows = self.edit_rows(pk)
        rows[1]['cost_price'] = '350'
        self.assertEqual(self.put(pk, {'rows': rows, 'revision': 0}).status_code, 200)
        b = Product.objects.get(name='Frame B')
        self.assertEqual(b.stock, 4)
        self.assertEqual(set(StockLedger.objects.filter(product=b).values_list('unit_cost', flat=True)), {D('350.00')})
        entry = live('inventory', 'opening_stock', pk).get()
        self.assertEqual(lines_of(entry)['1003'], D('5400'))  # 10×400 + 4×350

    # -- warehouse, reports ------------------------------------------------------------------------
    def test_chosen_warehouse_and_reports_reconcile(self):
        second = Warehouse.objects.create(branch=self.branch, name='Back store', code='WH2')
        res = self.save([row('Frame A', 10, cost_price='100')], header={'warehouse_id': str(second.pk),
                                                                      'entry_date': '2026-04-01'})
        self.assertEqual(res.status_code, 201, res.content)
        pk = res.data['batch']['id']
        batch = OpeningStockBatch.objects.get(pk=pk)
        self.assertEqual((batch.warehouse_id, str(batch.entry_date)), (second.pk, '2026-04-01'))
        self.assertEqual(live('inventory', 'opening_stock', pk).get().date.isoformat(), '2026-04-01')
        rows = self.edit_rows(pk)
        rows[0]['quantity'] = '12'
        self.assertEqual(self.put(pk, {'rows': rows, 'revision': 0}).status_code, 200)
        self.assertEqual(set(StockLedger.objects.filter(reference_id=batch.pk).values_list('warehouse_id', flat=True)),
                         {second.pk})
        a = Product.objects.get(name='Frame A')
        st = build_stock_statement(StockLedger.objects.all(), {}, show_cost=True)
        item = next(i for i in st['items'] if i['product_id'] == str(a.pk))
        self.assertEqual((item['opening'], item['closing'], item['available'], item['unreconciled']), (12, 12, 12, None))
        self.assertEqual(item['opening_value'], '1200.00')
        rows[0]['quantity'] = '9'
        self.assertEqual(self.put(pk, {'rows': rows, 'revision': 1}).status_code, 200)
        from apps.inventory.models import StockAdjustment
        mv = build_movement_report(StockLedger.objects.all(), StockAdjustment.objects.all(), {})
        self.assertEqual(next(i for i in mv['items'] if i['product_id'] == str(a.pk))['opening'], 9)
        listed = self.client.get(URL).data[0]
        self.assertEqual((listed['revision'], listed['total_quantity'], listed['warehouse_name']), (2, 9, 'Back store'))
