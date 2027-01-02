"""Category Management: products stay in the category they were given; rename, move, delete, re-add."""
from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from apps.masters.models import ProductCategory
from apps.products.categories import infer_category_name
from apps.products.models import Product

CATS = '/api/masters/categories/'
ITEMS = '/api/products/items/'


class CategoryTests(TestCase):
    def setUp(self):
        self.client = APIClient()
        self.cat = {n: ProductCategory.objects.create(name=n, code=c) for n, c in (
            ('Frames', 'T-FRA'), ('Prescription Lenses', 'T-LNS'), ('Contact Lenses', 'T-CLN'),
            ('Lens Solutions', 'T-SOL'), ('Blue Cut Lenses', 'T-BCL'))}

    def add(self, name, category, sku=None, status=201):
        res = self.client.post(ITEMS, {'name': name, 'sku': sku or f'S-{name}'[:50], 'price': '10', 'category': category,
                                       'category_name': category}, format='json')
        self.assertEqual(res.status_code, status, res.data)
        return res.data

    def counts(self):
        res = self.client.get(f'{CATS}?page_size=500')
        rows = res.data['results'] if isinstance(res.data, dict) else res.data
        return {r['name']: r['products_count'] for r in rows if r['products_count']}

    def test_products_stay_in_the_category_they_were_given(self):
        ProductCategory.objects.create(name='Kids Sunglasses', code='T-KID')
        for name, category in (('Daily 30', 'Contact Lenses'), ('Renu 120ml', 'Lens Solutions'), ('BC 1.56', 'Blue Cut Lenses'),
                               ('Marc Jacobs 1', 'Frames'), ('Zeiss Frame', 'Frames'), ('Tiny', 'Kids Sunglasses')):
            got = self.add(name, category)
            self.assertEqual((got['category'], got['category_name']), (category, category))
        self.assertEqual(self.counts(), {'Contact Lenses': 1, 'Lens Solutions': 1, 'Blue Cut Lenses': 1, 'Frames': 2,
                                         'Kids Sunglasses': 1})
        listed = {r['name']: r['category'] for r in self.client.get(ITEMS).data}
        self.assertEqual(listed['Marc Jacobs 1'], 'Frames')

    def test_unknown_names_are_still_read_by_keyword(self):
        for given, product, want in (('CONTACT LENS', 'x', 'Contact Lenses'), ('SV LENS', 'x', 'Prescription Lenses'),
                                     ('Lens Cleaner', 'x', 'Cleaning Kits'), ('', 'Crizal Prevencia', 'Prescription Lenses'),
                                     ('', 'Marc Jacobs', 'Frames'), ('', 'Bausch Lens solution', 'Lens Solutions'),
                                     ('Watches', 'x', 'Watches')):
            self.assertEqual(infer_category_name(given, product), want, given or product)

    def test_edit_moves_the_category_and_other_edits_leave_it(self):
        row = self.add('Daily 30', 'Prescription Lenses')
        url = f"{ITEMS}{row['id']}/"
        Product.objects.filter(pk=row['id']).update(category=self.cat['Prescription Lenses'])
        self.assertEqual(self.client.patch(url, {'category': 'Contact Lenses'}, format='json').data['category'], 'Contact Lenses')
        self.assertEqual(Product.objects.get(pk=row['id']).category, self.cat['Contact Lenses'])
        for body in ({'price': '12'}, {'category': '', 'price': '13'}):
            self.assertEqual(self.client.patch(url, body, format='json').data['category'], 'Contact Lenses')
        other = self.add('Plain', 'Frames')
        self.assertIsNone(Product.objects.get(pk=other['id']).category)  # never linked: no new tax rate

    def test_rename_takes_the_products_along(self):
        self.add('BC 1.56', 'Blue Cut Lenses')
        self.add('SV 1.50', 'Prescription Lenses')
        url = f"{CATS}{self.cat['Blue Cut Lenses'].pk}/"
        self.assertEqual(self.client.patch(url, {'name': 'BlueCut'}, format='json').status_code, 200)
        self.assertEqual(self.counts(), {'BlueCut': 1, 'Prescription Lenses': 1})
        self.assertEqual(self.client.patch(url, {'gst_percentage': '5%'}, format='json').status_code, 200)
        self.assertEqual(self.client.patch(url, {'name': 'frames'}, format='json').status_code, 400)

    def test_move_and_delete_takes_only_that_category(self):
        for n, c in (('SV', 'Prescription Lenses'), ('CL', 'Contact Lenses'), ('BC', 'Blue Cut Lenses')):
            self.add(n, c)
        lens = self.cat['Prescription Lenses']
        res = self.client.delete(f'{CATS}{lens.pk}/')
        self.assertEqual(res.status_code, 400)
        self.assertIn('1 product', str(res.data))
        body = {'from_name': lens.name, 'to': str(self.cat['Blue Cut Lenses'].pk), 'delete_source': True}
        self.assertEqual(self.client.post(f'{CATS}move-products/', body, format='json').data['moved'], 1)
        self.assertEqual(self.counts(), {'Blue Cut Lenses': 2, 'Contact Lenses': 1})
        self.assertFalse(ProductCategory.objects.filter(pk=lens.pk).exists())
        for bad in ({'from_name': 'Frames', 'to': 'nope'}, {'from_name': 'Frames', 'to': str(self.cat['Frames'].pk)}, {}):
            self.assertEqual(self.client.post(f'{CATS}move-products/', bad, format='json').status_code, 400, bad)

    def test_deleted_category_can_be_added_again_and_names_are_unique(self):
        url = f"{CATS}{self.cat['Blue Cut Lenses'].pk}/"
        for _ in range(2):
            self.assertEqual(self.client.delete(url).status_code, 204)
            res = self.client.post(CATS, {'name': 'Blue Cut Lenses', 'code': 'T-BCL'}, format='json')
            self.assertEqual(res.status_code, 201, res.data)
            url = f"{CATS}{res.data['id']}/"
        self.assertEqual(self.client.post(CATS, {'name': ' contact lenses ', 'code': 'NEW'}, format='json').status_code, 400)
        self.assertEqual(self.client.post(CATS, {'name': 'Other', 'code': 'T-CLN'}, format='json').status_code, 400)

    def test_lists_do_not_query_per_row(self):
        def queries(url):
            with CaptureQueriesContext(connection) as seen:
                self.client.get(url)
            return len(seen)
        self.add('F', 'Frames')
        before = [queries(u) for u in (f'{CATS}?page_size=500', ITEMS)]
        for i in range(8):
            self.add(f'F{i}', 'Frames')
            ProductCategory.objects.create(name=f'C{i}', code=f'C{i}')
        self.assertEqual([queries(u) for u in (f'{CATS}?page_size=500', ITEMS)], before)
