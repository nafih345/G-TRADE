"""Brand → HSN pattern mapping: HSN master, brand mappings, lookup + quick-map endpoints."""
from django.contrib.auth import get_user_model
from django.test import TestCase
from rest_framework.test import APIClient, APITestCase

from apps.common import tenancy
from apps.common.models import Tenant
from apps.masters.models import Brand, BrandHSNMapping, HSNMaster

PASSWORD = 'Str0ng-pass-123'


def rows(res):
    return res.data['results'] if isinstance(res.data, dict) and 'results' in res.data else res.data


class HSNMasterApiTests(APITestCase):
    def test_code_is_normalised_and_unique(self):
        res = self.client.post('/api/masters/hsn/', {'hsn_code': '9004.10.00', 'description': 'Sunglasses',
                                                     'tax_percentage': '5'}, format='json')
        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual(res.data['hsn_code'], '90041000')
        dup = self.client.post('/api/masters/hsn/', {'hsn_code': '9004 1000', 'tax_percentage': '5'}, format='json')
        self.assertEqual(dup.status_code, 400)
        self.assertIn('hsn_code', dup.data)

    def test_rejects_bad_code_and_rate(self):
        for body in ({'hsn_code': 'ABCD', 'tax_percentage': 5}, {'hsn_code': '900', 'tax_percentage': 5},
                     {'hsn_code': '9004100012345', 'tax_percentage': 5}, {'hsn_code': '9004', 'tax_percentage': 101}):
            self.assertEqual(self.client.post('/api/masters/hsn/', body, format='json').status_code, 400, body)

    def test_deleted_code_can_be_added_again_and_drops_its_mappings(self):
        brand = Brand.objects.create(name='Ray-Ban', code='RB')
        hsn = HSNMaster.objects.create(hsn_code='90041000', tax_percentage=5)
        BrandHSNMapping.objects.create(brand=brand, hsn=hsn, pattern_label='Sunglasses')
        self.assertEqual(self.client.delete(f'/api/masters/hsn/{hsn.pk}/').status_code, 204)
        self.assertFalse(BrandHSNMapping.objects.filter(brand=brand).exists())
        res = self.client.post('/api/masters/hsn/', {'hsn_code': '90041000', 'tax_percentage': 5}, format='json')
        self.assertEqual(res.status_code, 201, res.data)


class BrandHSNMappingTests(APITestCase):
    def setUp(self):
        self.brand = Brand.objects.create(name='Ray-Ban', code='RB')
        self.sun = HSNMaster.objects.create(hsn_code='90041000', description='Sunglasses', tax_percentage=5)
        self.frame = HSNMaster.objects.create(hsn_code='90031100', description='Plastic frames', tax_percentage=18)

    def _map(self, hsn, label, is_default=False):
        return self.client.post('/api/masters/brand-hsn-mappings/', {
            'brand': str(self.brand.pk), 'hsn': str(hsn.pk), 'pattern_label': label, 'is_default': is_default,
        }, format='json')

    def test_only_one_default_per_brand(self):
        a = self._map(self.sun, 'Sunglasses Pattern', True)
        self.assertEqual(a.status_code, 201, a.data)
        b = self._map(self.frame, 'Optical Frames', True)
        self.assertEqual(b.status_code, 201, b.data)
        defaults = list(BrandHSNMapping.objects.filter(brand=self.brand, is_default=True).values_list('pk', flat=True))
        self.assertEqual([str(x) for x in defaults], [b.data['id']])
        # Switching back via PATCH also clears the other one.
        res = self.client.patch(f"/api/masters/brand-hsn-mappings/{a.data['id']}/", {'is_default': True}, format='json')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(BrandHSNMapping.objects.get(pk=b.data['id']).is_default, False)

    def test_duplicate_brand_hsn_is_400(self):
        self.assertEqual(self._map(self.sun, 'A').status_code, 201)
        dup = self._map(self.sun, 'B')
        self.assertEqual(dup.status_code, 400)

    def test_lookup_returns_codes_labels_rates_default_first(self):
        self._map(self.frame, 'Optical Frames')
        self._map(self.sun, 'Sunglasses Pattern', True)
        for url in (f'/api/masters/brands/{self.brand.pk}/hsn-mappings/', f'/api/brands/{self.brand.pk}/hsn-mappings/'):
            res = self.client.get(url)
            self.assertEqual(res.status_code, 200, url)
            self.assertEqual([(r['hsn_code'], r['pattern_label'], r['tax_percentage'], r['is_default']) for r in res.data],
                             [('90041000', 'Sunglasses Pattern', 5.0, True), ('90031100', 'Optical Frames', 18.0, False)])
        by_name = self.client.get('/api/masters/brands/hsn-mappings-by-name/', {'name': 'ray-ban'})
        self.assertEqual(len(by_name.data), 2)
        self.assertEqual(self.client.get('/api/masters/brands/hsn-mappings-by-name/', {'name': 'Nope'}).data, [])

    def test_inactive_code_is_left_out_of_lookup(self):
        self._map(self.sun, 'Sunglasses')
        self.sun.is_active = False
        self.sun.save()
        self.assertEqual(self.client.get(f'/api/masters/brands/{self.brand.pk}/hsn-mappings/').data, [])


class QuickMapTests(APITestCase):
    def setUp(self):
        self.brand = Brand.objects.create(name='Oakley', code='OAK')

    def post(self, body, url='/api/masters/brands/quick-map-hsn/'):
        return self.client.post(url, body, format='json')

    def test_creates_code_and_mapping_in_one_call(self):
        res = self.post({'brand': str(self.brand.pk), 'hsn_code': '9004.10.00', 'pattern_label': 'Sunglasses Pattern',
                         'tax_percentage': '5%', 'is_default': True})
        self.assertEqual(res.status_code, 201, res.data)
        self.assertTrue(res.data['hsn_created'])
        m = res.data['mapping']
        self.assertEqual((m['hsn_code'], m['pattern_label'], m['tax_percentage'], m['is_default']),
                         ('90041000', 'Sunglasses Pattern', 5.0, True))

    def test_existing_code_is_reused_and_keeps_its_rate(self):
        HSNMaster.objects.create(hsn_code='90041000', tax_percentage=5)
        res = self.post({'brand': str(self.brand.pk), 'hsn_code': '90041000', 'pattern_label': 'Sun', 'tax_percentage': 12},
                        url='/api/brands/quick-map-hsn/')
        self.assertEqual(res.status_code, 201, res.data)
        self.assertFalse(res.data['hsn_created'])
        self.assertTrue(res.data['tax_mismatch'])
        self.assertEqual(res.data['mapping']['tax_percentage'], 5.0)
        self.assertEqual(HSNMaster.objects.count(), 1)
        # Mapping it again just updates the label → 200, still one mapping.
        again = self.post({'brand': str(self.brand.pk), 'hsn_code': '90041000', 'pattern_label': 'Sunglass Pattern'})
        self.assertEqual(again.status_code, 200, again.data)
        self.assertEqual(BrandHSNMapping.objects.get().pattern_label, 'Sunglass Pattern')

    def test_new_code_needs_a_rate_and_nothing_is_left_behind(self):
        res = self.post({'brand_name': 'Brand New Co', 'hsn_code': '90013000'})
        self.assertEqual(res.status_code, 400)
        self.assertFalse(HSNMaster.objects.exists())
        self.assertFalse(Brand.objects.filter(name='Brand New Co').exists())  # rolled back

    def test_typed_brand_name_is_created_once(self):
        res = self.post({'brand_name': 'Vincent Chase', 'hsn_code': '90031100', 'tax_percentage': 18})
        self.assertEqual(res.status_code, 201, res.data)
        res2 = self.post({'brand_name': 'vincent chase', 'hsn_code': '90039000', 'tax_percentage': 18})
        self.assertEqual(res2.status_code, 201, res2.data)
        self.assertEqual(Brand.objects.filter(name__iexact='vincent chase').count(), 1)
        self.assertEqual(BrandHSNMapping.objects.filter(brand__name='Vincent Chase').count(), 2)


class HSNTenantIsolationTests(TestCase):
    def setUp(self):
        self.t1 = Tenant.objects.get(pk=tenancy.DEFAULT_TENANT_ID)
        self.t2 = Tenant.objects.create(name='Gulf Client', code='gulf-client')
        User = get_user_model()
        User.objects.create_user('hsn_owner1', password=PASSWORD, role='SUPER_ADMIN', tenant=self.t1)
        User.objects.create_user('hsn_owner2', password=PASSWORD, role='SUPER_ADMIN', tenant=self.t2)
        self.api1, self.api2 = self._login('hsn_owner1'), self._login('hsn_owner2')
        with tenancy.use_tenant(self.t1.pk):
            self.brand1 = Brand.objects.create(name='Ray-Ban', code='RB')

    def _login(self, username):
        client = APIClient()
        res = client.post('/api/auth/login/', {'username': username, 'password': PASSWORD}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {res.data['access']}")
        return client

    def test_same_code_per_tenant_and_no_cross_tenant_reads(self):
        body = {'hsn_code': '90041000', 'tax_percentage': 5}
        self.assertEqual(self.api1.post('/api/masters/hsn/', body, format='json').status_code, 201)
        self.assertEqual(self.api2.post('/api/masters/hsn/', {**body, 'tax_percentage': 5}, format='json').status_code, 201)
        self.assertEqual(len(rows(self.api1.get('/api/masters/hsn/'))), 1)
        self.assertEqual(len(rows(self.api2.get('/api/masters/hsn/'))), 1)

    def test_other_tenant_cannot_read_or_map_a_brand(self):
        res = self.api1.post('/api/masters/brands/quick-map-hsn/', {
            'brand': str(self.brand1.pk), 'hsn_code': '90041000', 'tax_percentage': 5}, format='json')
        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual(self.api2.get(f'/api/masters/brands/{self.brand1.pk}/hsn-mappings/').status_code, 404)
        self.assertEqual(rows(self.api2.get('/api/masters/brand-hsn-mappings/')), [])
        cross = self.api2.post('/api/masters/brands/quick-map-hsn/', {
            'brand': str(self.brand1.pk), 'hsn_code': '90031100', 'tax_percentage': 18}, format='json')
        self.assertEqual(cross.status_code, 400)
        with tenancy.use_tenant(self.t2.pk):
            self.assertFalse(HSNMaster.objects.exists())  # the refused call created nothing


class HSNMasterManagementTests(APITestCase):
    """Summary columns, reverse lookup, delete guard, brand-link sync, aliases."""

    def setUp(self):
        from apps.products.models import Product
        self.rb = Brand.objects.create(name='Ray-Ban', code='RB')
        self.oak = Brand.objects.create(name='Oakley', code='OAK')
        self.sun = HSNMaster.objects.create(hsn_code='90041000', description='Sunglasses', tax_percentage=5)
        self.frame = HSNMaster.objects.create(hsn_code='90031100', description='Frames', tax_percentage=18)
        BrandHSNMapping.objects.create(brand=self.rb, hsn=self.sun, pattern_label='Sunglasses Pattern', is_default=True)
        BrandHSNMapping.objects.create(brand=self.oak, hsn=self.sun, pattern_label='Sport Sun')
        Product.objects.create(name='RB Aviator', sku='P1', brand=self.rb, hsn_code='9004.10.00')
        Product.objects.create(name='Oakley Holbrook', sku='P2', brand_name='Oakley', hsn_code='90041000')
        Product.objects.create(name='Loose Sunglass', sku='P3', hsn_code=' 9004 1000')
        Product.objects.create(name='Some Frame', sku='P4', hsn_code='90031100')

    def test_list_has_brands_and_linked_product_counts(self):
        res = self.client.get('/api/hsn-master/')
        self.assertEqual(res.status_code, 200, res.data)
        by_code = {r['hsn_code']: r for r in res.data}
        self.assertEqual(by_code['90041000']['linked_products'], 3)
        self.assertEqual(by_code['90031100']['linked_products'], 1)
        self.assertEqual([b['brand_name'] for b in by_code['90041000']['brands']], ['Ray-Ban', 'Oakley'])
        self.assertEqual(by_code['90031100']['brands'], [])
        # Brand filter
        res = self.client.get('/api/hsn-master/', {'brand': str(self.oak.pk)})
        self.assertEqual([r['hsn_code'] for r in res.data], ['90041000'])
        res = self.client.get('/api/hsn-master/', {'search': 'oakley'})
        self.assertEqual([r['hsn_code'] for r in res.data], ['90041000'])

    def test_details_groups_products_by_brand(self):
        res = self.client.get(f'/api/hsn-master/{self.sun.pk}/details/')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(res.data['products_count'], 3)
        groups = {g['brand_name']: [p['name'] for p in g['products']] for g in res.data['products_by_brand']}
        self.assertEqual(groups, {'Oakley': ['Oakley Holbrook'], 'Ray-Ban': ['RB Aviator'], 'No brand': ['Loose Sunglass']})
        self.assertEqual(res.data['products_by_brand'][-1]['brand_name'], 'No brand')
        self.assertEqual({b['pattern_label'] for b in res.data['brands']}, {'Sunglasses Pattern', 'Sport Sun'})

    def test_delete_in_use_is_409_then_deactivate_or_force(self):
        res = self.client.delete(f'/api/hsn-master/{self.sun.pk}/')
        self.assertEqual(res.status_code, 409, res.data)
        self.assertEqual(res.data['usage']['products'], 3)
        self.assertTrue(HSNMaster.objects.filter(pk=self.sun.pk).exists())
        res = self.client.patch(f'/api/hsn-master/{self.sun.pk}/', {'is_active': False}, format='json')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(self.client.get(f'/api/masters/brands/{self.rb.pk}/hsn-mappings/').data, [])
        res = self.client.delete(f'/api/hsn-master/{self.sun.pk}/?force=1')
        self.assertEqual(res.status_code, 204)
        self.assertFalse(BrandHSNMapping.objects.filter(hsn_id=self.sun.pk).exists())

    def test_create_and_edit_with_brand_links(self):
        res = self.client.post('/api/hsn-master/', {
            'hsn_code': '9001.30.00', 'description': 'Contact lenses', 'tax_percentage': 12,
            'brand_links': [{'brand': str(self.rb.pk), 'pattern_label': 'Contacts'},
                            {'brand_name': 'Bausch', 'pattern_label': 'Monthly', 'is_default': True}],
        }, format='json')
        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual(res.data['hsn_code'], '90013000')
        self.assertEqual({b['brand_name'] for b in res.data['brands']}, {'Ray-Ban', 'Bausch'})
        bausch = Brand.objects.get(name='Bausch')
        self.assertTrue(BrandHSNMapping.objects.get(brand=bausch).is_default)
        # Ray-Ban's existing default (sunglasses) is untouched: the link didn't ask for default.
        self.assertTrue(BrandHSNMapping.objects.get(brand=self.rb, hsn=self.sun).is_default)
        # Edit: rename the label, drop Bausch, change the rate.
        res = self.client.patch(f"/api/hsn-master/{res.data['id']}/", {
            'tax_percentage': 5, 'brand_links': [{'brand': str(self.rb.pk), 'pattern_label': 'Contact Lens'}],
        }, format='json')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual([(b['brand_name'], b['pattern_label']) for b in res.data['brands']], [('Ray-Ban', 'Contact Lens')])
        self.assertEqual(float(res.data['tax_percentage']), 5.0)
        self.assertFalse(BrandHSNMapping.objects.filter(brand=bausch).exists())

    def test_mapping_alias_crud(self):
        m = BrandHSNMapping.objects.get(brand=self.oak)
        res = self.client.patch(f'/api/brand-hsn-mappings/{m.pk}/', {'pattern_label': 'Oakley Sun', 'is_default': True},
                                format='json')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(res.data['pattern_label'], 'Oakley Sun')
        self.assertEqual(self.client.delete(f'/api/brand-hsn-mappings/{m.pk}/').status_code, 204)
        self.assertFalse(BrandHSNMapping.objects.filter(pk=m.pk).exists())


class HSNBulkImportTests(APITestCase):
    URL = '/api/hsn-master/bulk-import/'

    def test_creates_updates_maps_and_reports_bad_rows(self):
        HSNMaster.objects.create(hsn_code='90031100', description='Frames', tax_percentage=12)
        rows = [
            {'hsn_code': '9004.10.00', 'brand_name': 'Ray-Ban', 'pattern_label': 'Sunglasses', 'tax_percentage': '5%'},
            {'hsn_code': '90041000', 'brand_name': 'Oakley', 'pattern_label': 'Sport', 'tax_percentage': '5'},
            {'hsn_code': '90031100', 'brand_name': 'ray-ban', 'pattern_label': 'Optical Frames', 'tax_percentage': '18',
             'is_default': 'yes'},
            {'hsn_code': 'ABC', 'tax_percentage': '5'},
            {'hsn_code': '90013000', 'brand_name': 'Ghost Brand'},  # new code without a rate
            {'hsn_code': '', 'brand_name': ''},
        ]
        res = self.client.post(self.URL, {'rows': rows}, format='json')
        self.assertEqual(res.status_code, 200, res.data)
        d = res.data
        self.assertEqual((d['created_count'], d['updated_count'], d['unchanged_count']), (1, 1, 1))
        self.assertEqual(d['mappings_created'], 3)
        self.assertEqual([e['row'] for e in d['errors']], [4, 5])
        self.assertEqual([s['row'] for s in d['skipped']], [6])
        self.assertEqual(HSNMaster.objects.get(hsn_code='90031100').tax_percentage, 18)
        self.assertEqual(Brand.objects.filter(name__iexact='ray-ban').count(), 1)
        self.assertFalse(Brand.objects.filter(name='Ghost Brand').exists())  # its row was rolled back
        self.assertTrue(BrandHSNMapping.objects.get(brand__name='Ray-Ban', hsn__hsn_code='90031100').is_default)

    def test_dry_run_commits_nothing(self):
        res = self.client.post(self.URL, {'rows': [{'hsn_code': '90041000', 'brand_name': 'X', 'tax_percentage': 5}],
                                          'dry_run': True}, format='json')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(res.data['created_count'], 1)
        self.assertFalse(HSNMaster.objects.exists())
        self.assertFalse(Brand.objects.filter(name='X').exists())

    def test_parse_csv_and_xlsx(self):
        import io
        from django.core.files.uploadedfile import SimpleUploadedFile
        from openpyxl import Workbook
        csv_file = SimpleUploadedFile('hsn.csv', b'HSN Code,Brand Name,Pattern Label,Tax %\n90041000,Ray-Ban,Sun,5\n')
        res = self.client.post('/api/hsn-master/bulk-import/parse-file/', {'file': csv_file}, format='multipart')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(res.data['rows'][0]['brand_name'], 'Ray-Ban')
        wb = Workbook()
        wb.active.append(['HSN', 'Brand', 'Pattern', 'GST'])
        wb.active.append([90031100, 'Oakley', 'Frames', 18])
        buf = io.BytesIO()
        wb.save(buf)
        xlsx = SimpleUploadedFile('hsn.xlsx', buf.getvalue())
        res = self.client.post('/api/hsn-master/bulk-import/parse-file/', {'file': xlsx}, format='multipart')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(res.data['rows'][0]['hsn_code'], '90031100')
        self.assertEqual(res.data['rows'][0]['tax_percentage'], '18')
