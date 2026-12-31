"""Invoice designer upgrade: picture settings, uploads (BillAsset) and "Apply template to invoices".
Uploads must stay private to one client, and applying a template must never change a document type
that was not chosen."""
import copy
import io
import uuid

from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import SimpleTestCase
from PIL import Image
from rest_framework.test import APIClient, APITestCase

from apps.billing import assets as billing_assets
from apps.billing import views as billing_views
from apps.billing.bill_fields import asset_ids, compatible_document_types, validate_config
from apps.billing.bill_presets import visual_preset
from apps.billing.models import (
    BillAsset, BillingSettings, BillTemplate, BranchTemplateAssignment, DocumentTemplateAssignment,
)
from apps.common import tenancy
from apps.common.models import Tenant

T = '/api/billing/templates/'
A = '/api/billing/assignments/'
S = '/api/billing/assets/'


def make_user(role, name, **extra):
    return get_user_model().objects.create_user(username=name, password='x', role=role, **extra)


def png(w=60, h=30, color=(200, 10, 10, 255)):
    buf = io.BytesIO()
    Image.new('RGBA', (w, h), color).save(buf, 'PNG')
    return buf.getvalue()


def config_with(el, band='header'):
    cfg = copy.deepcopy(visual_preset('classic-a4')['config'])
    cfg['bands'][band]['elements'].append({'id': 'zz', 'x': 0, 'y': 0, 'w': 40, 'h': 20, **el})
    return cfg


def last(cfg, band='header'):
    return cfg['bands'][band]['elements'][-1]


class PictureSettingsTests(SimpleTestCase):
    def test_logo_look_rotation_and_free_resize_survive_a_save(self):
        el = {'type': 'logo', 'rotation': 33.5, 'lockAspect': False, 'fit': 'fill', 'w': 180, 'h': 90, 'opacity': 0.4,
              'look': {'mode': 'linear', 'angle': 45, 'strength': 0.8, 'brightness': 1.2, 'grayscale': 0.5,
                       'stops': [{'at': 0, 'color': '#ff0000'}, {'at': 50, 'color': '#00ff00'}, {'at': 100, 'color': '#0000ff'}],
                       'removeBg': True, 'tolerance': 20},
              'style': {'shadow': {'x': 1, 'y': 1, 'blur': 2, 'color': '#112233', 'opacity': 0.5}, 'opacity': 0.9}}
        out = last(validate_config(config_with(el)))
        for k in ('rotation', 'lockAspect', 'fit', 'w', 'h', 'opacity', 'look'):
            self.assertEqual(out[k], el[k], k)
        self.assertEqual(out['style']['shadow'], el['style']['shadow'])
        self.assertEqual(last(validate_config(config_with(out))), out)

    def test_original_look_is_not_stored_and_bad_values_are_cleaned(self):
        self.assertNotIn('look', last(validate_config(config_with({'type': 'logo', 'look': {'mode': 'original'}}))))
        out = last(validate_config(config_with({'type': 'image', 'src': '', 'rotation': 9999, 'look': {
            'mode': 'evil', 'brightness': 'x', 'contrast': 99, 'color': 'url(http://x)'}})))
        self.assertEqual(out['rotation'], 180)
        self.assertEqual(out['look'], {'mode': 'original', 'contrast': 3})
        self.assertNotIn('rotation', last(validate_config(config_with({'type': 'text', 'text': 'x', 'rotation': 0}))))

    def test_page_picture_and_asset_references(self):
        a, b, c = (f'asset:{uuid.uuid4()}' for _ in range(3))
        cfg = config_with({'type': 'image', 'src': a})
        cfg['page'].update(bgImage={'src': b, 'pages': 'first', 'opacity': 1}, showRxBox=False,
                           source={'asset': c, 'name': 'old.pdf', 'page': 2, 'mode': 'text'})
        cfg['bands']['items'].update(left=12, width=150)
        out = validate_config(cfg)
        self.assertEqual(asset_ids(out), {x[6:] for x in (a, b, c)})
        self.assertEqual((out['page']['bgImage']['pages'], out['page']['showRxBox']), ('first', False))
        self.assertEqual((out['bands']['items']['left'], out['bands']['items']['width']), (12, 150))
        cfg['page']['bgImage'] = {'src': 'https://evil.example/x.png'}
        with self.assertRaises(ValueError):
            validate_config(cfg)

    def test_rx_fields_limit_a_template_to_documents_with_a_prescription(self):
        types = compatible_document_types(validate_config(config_with({'type': 'field', 'field': 'rx.reSph'})))
        self.assertEqual(types, ['LENS_ORDER', 'ORDER_BILL', 'ORDER_RX', 'SALES_INVOICE'])


class AssetTests(APITestCase):
    def setUp(self):
        billing_views.reset_seed_flag()
        self.client.force_authenticate(make_user('ADMINISTRATOR', 'boss'))

    def up(self, data, name='logo.png', kind='logo', client=None):
        return (client or self.client).post(S, {'file': SimpleUploadedFile(name, data), 'kind': kind})

    def test_upload_keeps_the_original_bytes_and_reuses_the_same_file(self):
        data = png(1200, 700)
        res = self.up(data, '../../e vil<x>.exe')
        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual((res.data['width'], res.data['height'], res.data['content_type']), (1200, 700, 'image/png'))
        self.assertEqual(res.data['name'], 'e vil_x.png')
        body = self.client.get(f"{S}{res.data['id']}/content/")
        self.assertEqual(body.content, data)
        self.assertEqual(body['X-Content-Type-Options'], 'nosniff')
        self.assertIn('sandbox', body['Content-Security-Policy'])
        again = self.up(data)
        self.assertEqual((again.status_code, again.data['id']), (200, res.data['id']))
        self.assertNotIn('data', self.client.get(S).data[0])

    def test_unsafe_or_oversized_files_are_refused(self):
        svg = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
        for data, name in ((svg, 'a.svg'), (b'<html>', 'a.png'), (b'%PDF-1.4 x', 'a.pdf'), (b'', 'a.png'), (png()[:40], 'cut.png')):
            self.assertEqual(self.up(data, name).status_code, 400, name)
        self.assertEqual(self.up(png(), kind='exe').status_code, 400)
        self.assertEqual(self.client.post(S, {'kind': 'logo'}).status_code, 400)
        self.assertEqual(BillAsset.objects.count(), 0)
        with self.settings():
            old = dict(billing_assets.MAX_BYTES)
            billing_assets.MAX_BYTES['logo'] = 50
            try:
                self.assertIn('larger', self.up(png()).data['detail'])
            finally:
                billing_assets.MAX_BYTES.update(old)
        old_px, billing_assets.MAX_PIXELS = billing_assets.MAX_PIXELS, 100
        try:
            self.assertIn('too large', self.up(png()).data['detail'])
        finally:
            billing_assets.MAX_PIXELS = old_px
        old_total, billing_assets.MAX_TENANT_BYTES = billing_assets.MAX_TENANT_BYTES, 10
        try:
            self.assertIn('full', self.up(png()).data['detail'])
        finally:
            billing_assets.MAX_TENANT_BYTES = old_total

    def test_original_file_is_kept_unchanged_and_only_for_designers(self):
        pdf = b'%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF'
        res = self.up(pdf, 'Old Shop invoice.pdf', 'original')
        self.assertEqual(res.status_code, 201, res.data)
        url = f"{S}{res.data['id']}/content/"
        got = self.client.get(url)
        self.assertEqual(got.content, pdf)
        self.assertTrue(got['Content-Disposition'].startswith('attachment'))
        clerk = APIClient()
        clerk.force_authenticate(make_user('SALES_EXECUTIVE', 'clerk'))
        self.assertEqual(clerk.get(url).status_code, 404)
        logo = self.up(png()).data
        self.assertEqual(clerk.get(f"{S}{logo['id']}/content/").status_code, 200)  # their bills print it
        self.assertEqual(clerk.get(S).status_code, 403)
        self.assertEqual(self.up(png(5, 5), client=clerk).status_code, 403)
        self.assertIn(APIClient().get(f"{S}{logo['id']}/content/").status_code, (401, 403))

    def test_another_client_can_neither_read_nor_use_an_upload(self):
        mine = self.up(png()).data
        other = Tenant.objects.create(name='Other Optics', code='other-optics')
        with tenancy.use_tenant(other.pk):
            theirs = BillAsset.objects.create(kind='logo', name='x.png', content_type='image/png', size=3, sha256='0' * 64, data=b'abc')
            self.assertFalse(BillAsset.objects.filter(pk=mine['id']).exists())
        self.assertEqual(self.client.get(f'{S}{theirs.pk}/content/').status_code, 404)
        self.assertEqual(self.client.delete(f'{S}{theirs.pk}/').status_code, 404)
        self.assertEqual([a['id'] for a in self.client.get(S).data], [mine['id']])
        self.client.get(T)
        t = BillTemplate.objects.get(preset_key='classic-a4')
        res = self.client.patch(f'{T}{t.pk}/', {'config': config_with({'type': 'logo', 'src': f'asset:{theirs.pk}'})}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('Uploads', str(res.data))

    def test_an_upload_in_use_cannot_be_deleted(self):
        a = self.up(png()).data
        self.client.get(T)
        t = BillTemplate.objects.get(preset_key='classic-a4')
        original = copy.deepcopy(t.config)
        res = self.client.patch(f'{T}{t.pk}/', {'config': config_with({'type': 'logo', 'src': a['ref']})}, format='json')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(self.client.delete(f"{S}{a['id']}/").status_code, 400)
        # Removed from the design, but the earlier version can still be restored: kept.
        self.client.patch(f'{T}{t.pk}/', {'config': original}, format='json')
        res = self.client.delete(f"{S}{a['id']}/")
        self.assertEqual(res.status_code, 400)
        self.assertIn('version', res.data['detail'])
        unused = self.up(png(9, 9)).data
        self.assertEqual(self.client.delete(f"{S}{unused['id']}/").status_code, 204)
        self.assertFalse(BillAsset.all_objects.filter(pk=unused['id']).exists())


class ApplyTests(APITestCase):
    def setUp(self):
        from django.core.cache import cache
        from apps.company.models import Branch, Company
        # These tests sign in for real: do not use up the sign-in limit of other tests.
        cache.clear()
        self.addCleanup(cache.clear)
        billing_views.reset_seed_flag()
        self.client.force_authenticate(make_user('ADMINISTRATOR', 'boss'))
        self.client.get(T)
        self.tpl = BillTemplate.objects.get(preset_key='modern-a4')
        company = Company.objects.first() or Company.objects.create(name='Shop')
        self.b1 = Branch.objects.create(company=company, name='North', code='N1')
        self.b2 = Branch.objects.create(company=company, name='South', code='S1')

    def rows(self):
        return {a.document_type: a.template_id for a in DocumentTemplateAssignment.objects.all()}

    def multi(self, on=True):
        from apps.common import hot_cache
        from apps.company.models import BusinessSettings
        obj = BusinessSettings.load()
        obj.multi_branch_enabled = on
        obj.default_branch = self.b1
        obj.save()
        hot_cache.clear()
        if on:
            self.client = self.login('boss')

    def login(self, username):
        """A real sign-in: branch rights are read from the signed token, not from the test client."""
        client = APIClient()
        res = client.post('/api/auth/login/', {'username': username, 'password': 'x'}, format='json')
        self.assertEqual(res.status_code, 200, res.data)
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {res.data['access']}")
        return client

    def apply(self, **body):
        return self.client.post(f'{T}{self.tpl.pk}/apply/', body, format='json')

    def test_all_invoices_changes_invoices_only(self):
        before = self.rows()
        dry = self.apply(all_invoices=True, dry_run=True)
        self.assertEqual((dry.status_code, dry.data['applied']), (200, False), dry.data)
        self.assertEqual(self.rows(), before)
        res = self.apply(all_invoices=True)
        self.assertEqual({d['key'] for d in res.data['document_types']}, {'SALES_INVOICE', 'WHOLESALE_BILL'})
        after = self.rows()
        changed = {d for d in after if after[d] != before.get(d)}
        self.assertLessEqual(changed, {'SALES_INVOICE', 'WHOLESALE_BILL'})
        self.assertEqual((after['SALES_INVOICE'], after['WHOLESALE_BILL']), (self.tpl.pk, self.tpl.pk))

    def test_one_type_and_incompatible_type(self):
        before = self.rows()
        self.assertEqual(self.apply(document_types=['QUOTATION']).status_code, 200)
        after = self.rows()
        self.assertEqual({d for d in after if after[d] != before[d]} | {'QUOTATION'}, {'QUOTATION'})
        self.assertEqual(self.apply(document_types=['PAYMENT_RECEIPT']).status_code, 400)
        self.assertEqual(self.apply(document_types=[]).status_code, 400)
        self.assertEqual(self.apply(document_types=['NOPE']).status_code, 400)

    def test_single_template_mode_keeps_the_other_documents_as_they_print_now(self):
        single = BillTemplate.objects.get(preset_key='classic-a4')
        s = BillingSettings.load()
        s.use_single_template, s.single_template = True, single
        s.save()
        self.apply(document_types=['SALES_INVOICE'])
        rows = self.rows()
        self.assertFalse(BillingSettings.load().use_single_template)
        self.assertEqual(rows['SALES_INVOICE'], self.tpl.pk)
        self.assertEqual(rows['QUOTATION'], single.pk)
        self.assertEqual(rows['PURCHASE_BILL'], single.pk)

    def test_selected_branch_only(self):
        self.multi()
        before = self.rows()
        res = self.apply(document_types=['SALES_INVOICE'], branches=[str(self.b2.pk)])
        self.assertEqual((res.status_code, res.data.get('branches')), (200, ['South']), res.data)
        self.assertEqual(self.rows(), before)

        def branch_template(branch):
            data = self.client.get(A, HTTP_X_BRANCH_ID=str(branch.pk)).data
            return next(a for a in data if a['document_type'] == 'SALES_INVOICE')['branch_template']
        self.assertEqual(branch_template(self.b2), str(self.tpl.pk))
        self.assertIsNone(branch_template(self.b1))
        listed = self.client.get(f'{A}branches/').data
        self.assertEqual([(r['branch_name'], r['document_type']) for r in listed], [('South', 'SALES_INVOICE')])
        self.assertEqual(self.client.delete(f"{A}branches/{listed[0]['id']}/").status_code, 204)
        self.assertIsNone(branch_template(self.b2))

    def test_all_branches_replaces_the_branch_choices_of_those_documents_only(self):
        self.multi()
        other = BillTemplate.objects.get(preset_key='classic-a4')
        for dt in ('SALES_INVOICE', 'QUOTATION'):
            BranchTemplateAssignment.objects.create(branch=self.b2, document_type=dt, template=other)
        dry = self.apply(document_types=['SALES_INVOICE'], branches='all', dry_run=True)
        self.assertEqual(dry.status_code, 200, dry.data)
        self.assertEqual(dry.data['branch_choices_replaced'], 1)
        self.apply(document_types=['SALES_INVOICE'], branches='all')
        self.assertEqual(list(BranchTemplateAssignment.objects.values_list('document_type', flat=True)), ['QUOTATION'])
        self.assertEqual(self.rows()['SALES_INVOICE'], self.tpl.pk)

    def test_restricted_manager_changes_their_own_branches_only(self):
        from apps.common import hot_cache
        from apps.company.models import UserBranchAccess
        self.multi()
        UserBranchAccess.objects.create(username='mgr', default_branch=self.b1).branches.set([self.b1])
        mgr = make_user('MANAGER', 'mgr')
        UserBranchAccess.objects.filter(username='mgr').update(user=mgr)
        tenant = Tenant.objects.get(pk=mgr.tenant_id)
        tenant.role_permissions = {'MANAGER': {'settings': 'full'}}
        tenant.save()
        hot_cache.clear()
        client = self.login('mgr')
        before = self.rows()
        url = f'{T}{self.tpl.pk}/apply/'
        denied = client.post(url, {'document_types': ['SALES_INVOICE'], 'branches': [str(self.b2.pk)]}, format='json')
        self.assertEqual(denied.status_code, 403, denied.data)
        res = client.post(url, {'document_types': ['SALES_INVOICE'], 'branches': 'all'}, format='json')
        self.assertEqual((res.status_code, res.data.get('branches')), (200, ['North']), res.data)
        self.assertEqual(self.rows(), before)

    def test_clerk_cannot_apply_and_no_invoice_is_touched(self):
        from apps.sales.models import Invoice
        count = Invoice.all_objects.count()
        self.assertEqual(self.apply(all_invoices=True).status_code, 200)
        self.assertEqual(Invoice.all_objects.count(), count)
        self.client.force_authenticate(make_user('SALES_EXECUTIVE', 'clerk'))
        self.assertEqual(self.apply(all_invoices=True).status_code, 403)
        self.assertEqual(self.client.get(f'{A}branches/').status_code, 403)

    def test_deleting_a_template_releases_its_branches(self):
        self.multi()
        BranchTemplateAssignment.objects.create(branch=self.b2, document_type='SALES_INVOICE', template=self.tpl)
        cfg = copy.deepcopy(self.tpl.config)
        cfg['bands']['summary']['elements'].append({'id': 'r', 'type': 'field', 'field': 'return.reason', 'x': 0, 'y': 0, 'w': 5, 'h': 5})
        DocumentTemplateAssignment.objects.filter(template=self.tpl).update(template=None)
        self.assertEqual(self.client.patch(f'{T}{self.tpl.pk}/', {'config': cfg}, format='json').status_code, 400)
        self.assertEqual(self.client.delete(f'{T}{self.tpl.pk}/').status_code, 204)
        self.assertFalse(BranchTemplateAssignment.all_objects.exists())
