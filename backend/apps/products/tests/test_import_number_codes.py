"""Excel import: codes kept in number cells are the number, not the text its format shows."""
import os
from unittest import mock

from openpyxl import Workbook

from apps.products import import_engine
from apps.products.import_engine import iter_sheet_streams, run_import_job
from apps.products.models import ImportBatch, ImportPreviewRow, Product
from apps.products.tests.test_import_engine import HEADERS, ImportCase, row

SHOWN = lambda text: text    # noqa: E731  a code cell as imports before 2027-01-01 read it


class NumberCodeTests(ImportCase):
    def sheet(self, rows, headers=HEADERS, **formats):
        """An .xlsx whose columns carry the given number formats."""
        self.seq += 1
        wb = Workbook()
        ws = wb.active
        ws.append(headers)
        for r in rows:
            ws.append([r.get(h) for h in headers])
        for header, fmt in formats.items():
            for cells in ws.iter_rows(min_row=2, min_col=headers.index(header) + 1, max_col=headers.index(header) + 1):
                cells[0].number_format = fmt
        path = os.path.join(self.tmp, f'n{self.seq}.xlsx')
        wb.save(path)
        return path

    def as_before(self, path, strategy='UPDATE'):
        """Imports the file the way it was read before the fix."""
        with mock.patch.object(import_engine, '_code_cell', SHOWN):
            return self.run_file(path, strategy)

    def barcodes(self):
        return sorted(Product.objects.values_list('barcode', flat=True), key=str)

    def test_formats_do_not_change_the_barcode(self):
        for n, fmt in enumerate(('#,##0.00', '#,##0', '0.00', '0', 'General', '0.00E+00', '$#,##0.00', '@')):
            with self.subTest(fmt):
                code = 11128 + n
                b = self.run_file(self.sheet([row(n, Barcode=code)], Barcode=fmt))
                self.assertEqual((b.imported_rows, b.failed_rows), (1, 0), b.remarks)
                self.assertEqual(Product.objects.get(sku=f'SKU{n:05d}').barcode, str(code))

    def test_zeros_the_format_adds_and_text_codes_are_kept(self):
        self.run_file(self.sheet([row(1, Barcode=1028)], Barcode='000000'))
        self.run_file(self.sheet([row(2, Barcode='001992'), row(3, Barcode='A-1,631'), row(4, Barcode=None)]))
        self.assertEqual(self.barcodes(), ['001028', '001992', 'A-1,631', None])

    def test_code_and_model_number_too_but_amounts_stay_amounts(self):
        headers = HEADERS + ['Model No']
        path = self.sheet([row(1, Code=1028, Cost=1250.5, MRP=2000, Stock=1200, Model_No=72053)], headers,
                          **{'Code': '#,##0', 'Model No': '#,##0.00', 'Cost': '#,##0.00', 'MRP': '#,##0.00', 'Stock': '#,##0'})
        self.run_file(path)
        p = Product.objects.get()
        self.assertEqual((p.sku, p.extra_data['Model No'], float(p.cost_price), float(p.retail_price), p.stock),
                         ('1028', '72053', 1250.5, 2000.0, 1200))
        self.assertEqual(p.extra_data['Cost'], '1,250.50')

    def test_second_barcode_column_keeps_its_number(self):
        headers = HEADERS + ['Barcode 2']
        self.run_file(self.sheet([row(1, Barcode=1028, Barcode_2=2028)], headers, **{'Barcode': '#,##0', 'Barcode 2': '#,##0'}))
        p = Product.objects.get()
        self.assertEqual((p.barcode, p.extra_data['Barcode 2']), ('1028', '2028'))

    def test_preview_shows_the_barcode_that_is_stored(self):
        path = self.sheet([row(1, Barcode=1028)], Barcode='#,##0.00')
        with open(path, 'rb') as f:
            batch = ImportBatch.objects.create(batch_number='P-1', file_name='p.xlsx', file_data=f.read(),
                                               status='ANALYZING', duplicate_strategy='UPDATE')
        run_import_job(batch.id)
        self.assertEqual(ImportPreviewRow.objects.get(batch=batch).cells['Barcode'], '1028')

    def test_reimport_corrects_misread_barcodes_without_new_products(self):
        # Three colours of one Code: two of them sit under SKUs hashed from the misread barcode.
        rows = [row(1, Code='M1', Color=c, Barcode=1028 + i, Stock=5) for i, c in enumerate(('Black', 'Red', 'Blue'))]
        path = self.sheet(rows, Barcode='#,##0.00')
        self.as_before(path)
        self.assertEqual(self.barcodes(), ['1,028', '1,029', '1,030'])
        before = set(Product.objects.values_list('pk', 'sku', 'color', 'stock'))

        b = self.run_file(path)
        self.assertEqual((b.imported_rows, b.updated_rows, b.failed_rows), (0, 3, 0), b.remarks)
        self.assertEqual(set(Product.objects.values_list('pk', 'sku', 'color', 'stock')), before)
        self.assertEqual(dict(Product.objects.values_list('color', 'barcode')),
                         {'Black': '1028', 'Red': '1029', 'Blue': '1030'})
        b = self.run_file(path)
        self.assertEqual((b.imported_rows, b.updated_rows), (0, 3), b.remarks)

    def test_reimport_finds_products_whose_code_was_misread(self):
        rows = [row(1, Code=1500, Color=c, Barcode=None) for c in ('Black', 'Red')]
        path = self.sheet(rows + [rows[0]], Code='#,##0')
        self.as_before(path)
        before = set(Product.objects.values_list('pk', flat=True))
        self.assertEqual(len(before), 2)
        b = self.run_file(path)
        self.assertEqual((b.imported_rows, b.updated_rows, b.merged_rows), (0, 2, 1), b.remarks)
        self.assertEqual(set(Product.objects.values_list('pk', flat=True)), before)

    def test_reimport_finds_products_known_only_by_a_misread_barcode(self):
        path = self.sheet([row(1, Code=None, Barcode=1631)], Barcode='#,##0.00')
        self.as_before(path)
        pk = Product.objects.get().pk
        b = self.run_file(path)
        self.assertEqual((b.imported_rows, b.updated_rows), (0, 1), b.remarks)
        self.assertEqual((Product.objects.get().pk, Product.objects.get().barcode), (pk, '1631'))

    def test_skip_leaves_the_existing_product_alone(self):
        path = self.sheet([row(1, Code=1500, Barcode=1028)], Code='#,##0', Barcode='#,##0')
        self.as_before(path)
        b = self.run_file(path, 'SKIP')
        self.assertEqual((b.imported_rows, b.duplicate_rows), (0, 1), b.remarks)
        self.assertEqual(self.barcodes(), ['1,028'])

    def test_a_corrected_barcode_another_product_holds_is_refused(self):
        path = self.sheet([row(1, Barcode=1028)], Barcode='#,##0')
        self.as_before(path)
        Product.objects.create(name='Other', sku='OTHER', barcode='1028')
        b = self.run_file(path)
        self.assertEqual((b.updated_rows, b.failed_rows), (0, 1), b.remarks)
        self.assertEqual(self.barcodes(), ['1,028', '1028'])

    def test_variant_sheet_reads_the_same_codes(self):
        from apps.products.variant_views import IMPORT_ALIASES
        from apps.products.import_engine import field_getter, open_row_stream, resolve_field_headers
        path = self.sheet([{'Product Name': 'A', 'Barcode': 1028}], ['Product Name', 'Barcode'], Barcode='#,##0.00')
        headers, stream = open_row_stream(path, 'xlsx', IMPORT_ALIASES)
        get = field_getter(resolve_field_headers(headers, IMPORT_ALIASES), next(stream))
        self.assertEqual(get('barcode'), '1028')
        stream.close()

    def test_more_than_15_digits_is_pointed_out(self):
        path = self.sheet([row(1, Barcode=12345678901234567)], Barcode='0')
        with open(path, 'rb') as f:
            batch = ImportBatch.objects.create(batch_number='P-2', file_name='p.xlsx', file_data=f.read(),
                                               status='ANALYZING', duplicate_strategy='UPDATE')
        run_import_job(batch.id)
        self.assertIn('first 15 digits', ImportPreviewRow.objects.get(batch=batch).message)
