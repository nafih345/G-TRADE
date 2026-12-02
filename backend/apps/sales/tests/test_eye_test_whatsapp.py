"""Eye Test → Send to WhatsApp: POST /api/sales/eye-examinations/<id>/send-whatsapp/ delivers the
client-built PDF + caption through the configured WhatsApp API (whatsapp_gateway.py)."""
from unittest import mock

from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase
from rest_framework.test import APIRequestFactory, force_authenticate

from apps.sales import whatsapp_gateway as gw
from apps.sales.models import EyeExamination
from apps.sales.views import EyeExaminationViewSet

PDF = b'%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n'
ULTRAMSG_ENV = {'WHATSAPP_API_PROVIDER': 'ultramsg', 'WHATSAPP_API_INSTANCE_ID': 'instance123', 'WHATSAPP_API_TOKEN': 'tok'}
CLEAR = {k: '' for k in ('WHATSAPP_API_PROVIDER', 'WHATSAPP_API_URL', 'WHATSAPP_API_INSTANCE_ID', 'WHATSAPP_API_TOKEN',
                         'WHATSAPP_CLOUD_API_TOKEN', 'WHATSAPP_PHONE_ID')}


def _resp(status=200, payload=None):
    r = mock.Mock(status_code=status, text=str(payload))
    r.json.return_value = payload if payload is not None else {}
    return r


class _NoDotenv(TestCase):
    """Tests never read the developer's real backend/.env."""
    def setUp(self):
        patcher = mock.patch.object(gw, '_file_values', {})
        patcher.start()
        self.addCleanup(patcher.stop)
        super().setUp()


class GatewayConfigTests(_NoDotenv):
    def cfg(self, **env):
        with mock.patch.dict('os.environ', {**CLEAR, **env}):
            return gw.get_config()

    def test_nothing_configured(self):
        self.assertIsNone(self.cfg())
        self.assertIsNone(self.cfg(WHATSAPP_API_PROVIDER='ultramsg', WHATSAPP_API_TOKEN='t'))  # no instance

    def test_provider_from_url_and_defaults(self):
        c = self.cfg(WHATSAPP_API_URL='https://api.ultramsg.com/', WHATSAPP_API_INSTANCE_ID='instance1', WHATSAPP_API_TOKEN='t')
        self.assertEqual((c['provider'], c['url']), ('ultramsg', 'https://api.ultramsg.com'))
        c = self.cfg(WHATSAPP_API_PROVIDER='meta', WHATSAPP_API_INSTANCE_ID='1055', WHATSAPP_API_TOKEN='t')
        self.assertEqual(c['url'], 'https://graph.facebook.com/v20.0')
        self.assertIsNone(self.cfg(WHATSAPP_API_PROVIDER='wati', WHATSAPP_API_TOKEN='t'))  # wati needs its URL

    def test_legacy_meta_variables(self):
        c = self.cfg(WHATSAPP_CLOUD_API_TOKEN='old', WHATSAPP_PHONE_ID='99')
        self.assertEqual((c['provider'], c['instance'], c['token']), ('meta', '99', 'old'))

    def test_backend_env_file_supplies_only_whatsapp_keys(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / '.env'
            f.write_text('DB_NAME=other\n# c\nWHATSAPP_API_PROVIDER=ultramsg\nWHATSAPP_API_INSTANCE_ID="instance9"\n'
                         'WHATSAPP_API_TOKEN=abc\n', encoding='utf-8')
            with mock.patch.object(gw, '_ENV_FILE', f), mock.patch.object(gw, '_file_values', None):
                with mock.patch.dict('os.environ', CLEAR):
                    c = gw.get_config()
                    self.assertEqual((c['provider'], c['instance'], c['token']), ('ultramsg', 'instance9', 'abc'))
                    self.assertNotIn('DB_NAME', gw._file_values)
                with mock.patch.dict('os.environ', {**CLEAR, 'WHATSAPP_API_TOKEN': 'from-env'}):
                    self.assertEqual(gw.get_config()['token'], 'from-env')   # the real environment wins

    def test_twilio_is_not_a_document_provider(self):
        self.assertIsNone(self.cfg(WHATSAPP_API_PROVIDER='twilio', WHATSAPP_API_INSTANCE_ID='AC1', WHATSAPP_API_TOKEN='t'))


class GatewaySendTests(TestCase):
    def test_ultramsg_sends_base64_document_with_caption(self):
        cfg = {'provider': 'ultramsg', 'url': 'https://api.ultramsg.com', 'instance': 'instance1', 'token': 't'}
        with mock.patch.object(gw.requests, 'post', return_value=_resp(200, {'sent': 'true', 'id': 42})) as post:
            out = gw.send_document('919847011111', PDF, 'a.pdf', 'Hello', config=cfg)
        self.assertEqual(out, {'provider': 'ultramsg', 'source': '', 'message_id': '42'})
        url, data = post.call_args.args[0], post.call_args.kwargs['data']
        self.assertEqual(url, 'https://api.ultramsg.com/instance1/messages/document')
        self.assertEqual((data['to'], data['caption'], data['filename']), ('+919847011111', 'Hello', 'a.pdf'))

    def test_meta_uploads_then_sends(self):
        cfg = {'provider': 'meta', 'url': 'https://graph.facebook.com/v20.0', 'instance': '1055', 'token': 't'}
        replies = [_resp(200, {'id': 'MEDIA1'}), _resp(200, {'messages': [{'id': 'wamid.1'}]})]
        with mock.patch.object(gw.requests, 'post', side_effect=replies) as post:
            out = gw.send_document('919847011111', PDF, 'a.pdf', 'Hi', config=cfg)
        self.assertEqual(out['message_id'], 'wamid.1')
        body = post.call_args_list[1].kwargs['json']
        self.assertEqual(body['document'], {'id': 'MEDIA1', 'filename': 'a.pdf', 'caption': 'Hi'})

    def test_provider_refusal_and_network_errors_raise_send_error(self):
        cfg = {'provider': 'meta', 'url': 'https://g', 'instance': '1', 'token': 't'}
        with mock.patch.object(gw.requests, 'post', return_value=_resp(400, {'error': {'message': 'outside 24h window'}})):
            with self.assertRaisesRegex(gw.WhatsAppSendError, '24h'):
                gw.send_document('91', PDF, 'a.pdf', '', config=cfg)
        with mock.patch.object(gw.requests, 'post', side_effect=gw.requests.ConnectionError()):
            with self.assertRaises(gw.WhatsAppSendError):
                gw.send_document('91', PDF, 'a.pdf', '', config=cfg)


class SendWhatsAppEndpointTests(_NoDotenv):
    def setUp(self):
        super().setUp()
        self.user = get_user_model().objects.create_user(username='eye_staff', password='x' * 12)
        self.exam = EyeExamination.objects.create(patient_id='P-7', patient_name='Rahul', phone='98470 11111', test_no='1042')

    def post(self, data=None, user=True, env=ULTRAMSG_ENV, exam=None):
        payload = {'message': 'Hello Rahul', 'pdf': SimpleUploadedFile('Eye_Test_1042.pdf', PDF, 'application/pdf')}
        payload.update(data or {})
        request = APIRequestFactory().post('/x/', payload, format='multipart')
        if user:
            force_authenticate(request, user=self.user)
        # The action's own kwargs (permission_classes) — what the router passes to as_view.
        view = EyeExaminationViewSet.as_view({'post': 'send_whatsapp'}, **EyeExaminationViewSet.send_whatsapp.kwargs)
        with mock.patch.dict('os.environ', {**CLEAR, **env}), \
                mock.patch.object(gw.requests, 'post', side_effect=AssertionError('network call in a test')):
            return view(request, pk=(exam or self.exam).pk)

    def test_sends_to_the_visit_phone(self):
        with mock.patch('apps.sales.whatsapp_gateway.send_document', return_value={'provider': 'ultramsg', 'message_id': '9'}) as send:
            res = self.post({'phone': '911111111111'})  # a phone in the request is ignored
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(res.data['phone'], '919847011111')
        phone, pdf, name, caption = send.call_args.args
        self.assertEqual((phone, pdf, name, caption), ('919847011111', PDF, 'Eye_Test_1042.pdf', 'Hello Rahul'))

    def test_not_configured_is_503_for_the_fallback(self):
        res = self.post(env={})
        self.assertEqual((res.status_code, res.data['code']), (503, 'not_configured'))

    def test_requires_sign_in(self):
        self.assertIn(self.post(user=False).status_code, (401, 403))

    def test_routed_url_requires_sign_in(self):
        from rest_framework.test import APIClient
        with mock.patch.dict('os.environ', {**CLEAR, **ULTRAMSG_ENV}), \
                mock.patch.object(gw.requests, 'post', side_effect=AssertionError('network call in a test')):
            res = APIClient().post(f'/api/sales/eye-examinations/{self.exam.pk}/send-whatsapp/',
                                   {'message': 'x', 'pdf': SimpleUploadedFile('a.pdf', PDF, 'application/pdf')},
                                   format='multipart')
        self.assertIn(res.status_code, (401, 403))

    def test_rejects_missing_phone_and_non_pdf(self):
        no_phone = EyeExamination.objects.create(patient_id='P-8', patient_name='X', phone='', test_no='1043')
        self.assertEqual(self.post(exam=no_phone).data['code'], 'no_phone')
        bad = self.post({'pdf': SimpleUploadedFile('x.pdf', b'<html>', 'application/pdf')})
        self.assertEqual((bad.status_code, bad.data['code']), (400, 'not_pdf'))

    def test_provider_failure_is_502(self):
        with mock.patch('apps.sales.whatsapp_gateway.send_document', side_effect=gw.WhatsAppSendError('outside 24h window')):
            res = self.post()
        self.assertEqual((res.status_code, res.data['code']), (502, 'send_failed'))
        self.assertIn('24h', res.data['detail'])
