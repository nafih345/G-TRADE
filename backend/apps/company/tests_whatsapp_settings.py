"""Settings → WhatsApp Integration: per-tenant sender credentials (company.WhatsAppSettings),
used by Eye Test → Send to WhatsApp before the server-wide WHATSAPP_* fallback."""
from unittest import mock

from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase, override_settings
from rest_framework.test import APIClient

from apps.common import tenancy
from apps.common.tenant_onboarding import onboard_tenant
from apps.company.models import WhatsAppSettings
from apps.sales import whatsapp_gateway as gw
from apps.sales.models import EyeExamination

PW = 'Str0ng-pass-123'
PDF = b'%PDF-1.4\n%%EOF\n'
CLEAR_ENV = {k: '' for k in ('WHATSAPP_API_PROVIDER', 'WHATSAPP_API_URL', 'WHATSAPP_API_INSTANCE_ID', 'WHATSAPP_API_TOKEN',
                             'WHATSAPP_CLOUD_API_TOKEN', 'WHATSAPP_PHONE_ID')}
SERVER_ENV = {**CLEAR_ENV, 'WHATSAPP_API_PROVIDER': 'ultramsg', 'WHATSAPP_API_INSTANCE_ID': 'instanceSERVER',
              'WHATSAPP_API_TOKEN': 'server-token'}
SENT = {'sent': 'true', 'id': 7}


def _resp(status=200, payload=None):
    r = mock.Mock(status_code=status, text=str(payload))
    r.json.return_value = payload if payload is not None else {}
    return r


@override_settings(TENANCY_ANONYMOUS_TENANT_ID=None)   # tenant from the signed-in user, as in production
class WhatsAppSettingsBase(TestCase):
    def setUp(self):
        self.ta, self.admin_a = onboard_tenant(name='Client A', admin_username='wa_admin_a', password=PW)
        self.tb, self.admin_b = onboard_tenant(name='Client B', admin_username='wa_admin_b', password=PW)
        self.staff_a = get_user_model().objects.create_user('wa_staff_a', password=PW, role='MANAGER', tenant=self.ta)
        for patcher in (mock.patch.object(gw, '_file_values', {}),          # never the developer's .env
                        mock.patch.dict('os.environ', CLEAR_ENV)):
            patcher.start()
            self.addCleanup(patcher.stop)

    def client_for(self, user):
        c = APIClient()
        c.force_authenticate(user)
        return c

    def configure(self, tenant, **values):
        with tenancy.use_tenant(tenant.pk):
            row = WhatsAppSettings.load()
            for k, v in {'enabled': True, 'provider': 'ultramsg', 'api_url': 'https://api.ultramsg.com',
                         'instance_id': f'instance{tenant.pk}', 'api_token': f'token-{tenant.pk}-abcd', **values}.items():
                setattr(row, k, v)
            row.save()
            return row


class GatewayResolutionTests(WhatsAppSettingsBase):
    def test_shop_settings_win_over_the_server_fallback(self):
        self.configure(self.ta)
        with mock.patch.dict('os.environ', SERVER_ENV), tenancy.use_tenant(self.ta.pk):
            cfg = gw.get_config()
        self.assertEqual((cfg['source'], cfg['instance']), ('tenant', f'instance{self.ta.pk}'))

    def test_a_shop_without_its_own_uses_the_server_fallback(self):
        self.configure(self.ta)
        with mock.patch.dict('os.environ', SERVER_ENV), tenancy.use_tenant(self.tb.pk):
            cfg = gw.get_config()
            st = gw.status()
        self.assertEqual((cfg['source'], cfg['instance']), ('server', 'instanceSERVER'))
        self.assertEqual((st['configured'], st['source']), (True, 'server'))

    def test_switched_off_shop_never_falls_through_to_another_number(self):
        self.configure(self.ta, enabled=False)
        with mock.patch.dict('os.environ', SERVER_ENV), tenancy.use_tenant(self.ta.pk):
            self.assertIsNone(gw.get_config())
            self.assertEqual(gw.status()['reason'], 'disabled')

    def test_nothing_anywhere(self):
        with tenancy.use_tenant(self.tb.pk):
            self.assertIsNone(gw.get_config())
            self.assertEqual(gw.status(), {'configured': False, 'provider': '', 'source': '', 'reason': 'not_configured'})

    def test_eye_test_send_uses_the_shops_own_instance(self):
        self.configure(self.ta)
        with tenancy.use_tenant(self.ta.pk):
            exam = EyeExamination.objects.create(patient_id='P-1', patient_name='Rahul', phone='98470 11111', test_no='5001')
        with mock.patch.dict('os.environ', SERVER_ENV), \
                mock.patch.object(gw.requests, 'post', return_value=_resp(200, SENT)) as post:
            res = self.client_for(self.admin_a).post(
                f'/api/sales/eye-examinations/{exam.pk}/send-whatsapp/',
                {'message': 'Hello', 'pdf': SimpleUploadedFile('EyeTest.pdf', PDF, 'application/pdf')}, format='multipart')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(res.data['source'], 'tenant')
        self.assertIn(f'/instance{self.ta.pk}/messages/document', post.call_args.args[0])
        self.assertEqual(post.call_args.kwargs['data']['token'], f'token-{self.ta.pk}-abcd')


class SettingsApiTests(WhatsAppSettingsBase):
    URL = '/api/company/whatsapp-settings/'

    def test_get_never_returns_the_token(self):
        self.configure(self.ta, api_token='super-secret-token-9876')
        res = self.client_for(self.admin_a).get(self.URL)
        self.assertEqual(res.status_code, 200)
        self.assertNotIn('api_token', res.data)
        self.assertNotIn('super-secret', str(res.data))
        self.assertEqual((res.data['token_set'], res.data['token_hint']), (True, '••••9876'))
        self.assertEqual(res.data['status']['source'], 'tenant')

    def test_unconfigured_get_shows_defaults_without_creating_a_row(self):
        res = self.client_for(self.admin_b).get(self.URL)
        self.assertEqual((res.data['provider'], res.data['api_url'], res.data['enabled']), ('none', 'https://api.ultramsg.com', False))
        with tenancy.use_tenant(self.tb.pk):
            self.assertFalse(WhatsAppSettings.objects.exists())

    def test_admin_saves_token_is_write_only_and_kept_when_blank(self):
        c = self.client_for(self.admin_a)
        res = c.patch(self.URL, {'provider': 'ultramsg', 'instance_id': 'instance77', 'api_token': 'tok-12345678',
                                 'enabled': True}, format='json')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertTrue(res.data['enabled'])
        c.patch(self.URL, {'instance_id': 'instance78', 'api_token': ''}, format='json')   # blank = keep
        with tenancy.use_tenant(self.ta.pk):
            row = WhatsAppSettings.objects.get()
        self.assertEqual((row.instance_id, row.api_token), ('instance78', 'tok-12345678'))
        res = c.patch(self.URL, {'clear_token': True, 'enabled': False}, format='json')
        self.assertFalse(res.data['token_set'])

    def test_cannot_switch_on_an_incomplete_setup(self):
        res = self.client_for(self.admin_a).patch(self.URL, {'provider': 'ultramsg', 'enabled': True}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('enabled', res.data['errors'])
        bad = self.client_for(self.admin_a).patch(self.URL, {'provider': 'twilio'}, format='json')
        self.assertEqual(bad.status_code, 400)

    def test_only_store_admins_change_it(self):
        res = self.client_for(self.staff_a).patch(self.URL, {'enabled': False}, format='json')
        self.assertEqual(res.status_code, 403)
        self.assertEqual(self.client_for(self.staff_a).get(self.URL).status_code, 200)
        self.assertIn(APIClient().get(self.URL).status_code, (401, 403))

    def test_each_tenant_sees_only_its_own(self):
        self.configure(self.ta, instance_id='instanceAAA')
        res = self.client_for(self.admin_b).get(self.URL)
        self.assertEqual(res.data['instance_id'], '')
        self.client_for(self.admin_b).patch(self.URL, {'instance_id': 'instanceBBB'}, format='json')
        with tenancy.use_tenant(self.ta.pk):
            self.assertEqual(WhatsAppSettings.objects.get().instance_id, 'instanceAAA')


class TestConnectionTests(WhatsAppSettingsBase):
    URL = '/api/company/whatsapp-settings/test/'

    def test_sends_a_text_with_unsaved_form_values_and_records_the_result(self):
        self.configure(self.ta, enabled=False, api_token='saved-token-0000')
        with mock.patch.object(gw.requests, 'post', return_value=_resp(200, SENT)) as post:
            res = self.client_for(self.admin_a).post(self.URL, {'phone': '98470 22222', 'instance_id': 'instanceNEW'}, format='json')
        self.assertEqual(res.status_code, 200, res.data)
        self.assertTrue(res.data['ok'])
        self.assertEqual(res.data['phone'], '919847022222')
        self.assertEqual(post.call_args.args[0], 'https://api.ultramsg.com/instanceNEW/messages/chat')
        self.assertEqual(post.call_args.kwargs['data']['token'], 'saved-token-0000')   # blank token = saved one
        self.assertIn('connected', post.call_args.kwargs['data']['body'])
        with tenancy.use_tenant(self.ta.pk):
            row = WhatsAppSettings.objects.get()
        self.assertTrue(row.last_test_ok)
        self.assertEqual(row.instance_id, f'instance{self.ta.pk}')   # testing does not save the form

    def test_provider_refusal_is_reported_and_recorded(self):
        self.configure(self.ta)
        with mock.patch.object(gw.requests, 'post', return_value=_resp(200, {'error': 'Wrong token'})):
            res = self.client_for(self.admin_a).post(self.URL, {'phone': '9847022222'}, format='json')
        self.assertEqual((res.status_code, res.data['ok']), (502, False))
        self.assertIn('Wrong token', res.data['detail'])
        with tenancy.use_tenant(self.ta.pk):
            self.assertFalse(WhatsAppSettings.objects.get().last_test_ok)

    def test_incomplete_or_no_phone_is_400_without_sending(self):
        with mock.patch.object(gw.requests, 'post', side_effect=AssertionError('no network')):
            c = self.client_for(self.admin_a)
            self.assertEqual(c.post(self.URL, {'phone': '9847022222', 'provider': 'ultramsg'}, format='json').data['code'], 'incomplete')
            self.configure(self.ta)
            self.assertEqual(c.post(self.URL, {'phone': '12'}, format='json').data['code'], 'no_phone')

    def test_staff_cannot_send_tests(self):
        self.configure(self.ta)
        with mock.patch.object(gw.requests, 'post', side_effect=AssertionError('no network')):
            res = self.client_for(self.staff_a).post(self.URL, {'phone': '9847022222'}, format='json')
        self.assertEqual(res.status_code, 403)
