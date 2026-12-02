"""Sales → Send to WhatsApp: POST /api/sales/invoices/<id>/send-whatsapp/ delivers the client-built
Order / Invoice / Quotation receipt PDF + caption through the same gateway as the Eye Test send
(whatsapp_gateway.py: the shop's own WhatsApp Integration, else the .env fallback). Covers the
New Sale saved panel, Orders → Convert to Invoice and Mark as Delivered (all post this endpoint)."""
import datetime
from unittest import mock

from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase
from rest_framework.test import APIClient, APIRequestFactory, force_authenticate

from apps.sales import whatsapp_gateway as gw
from apps.sales.models import Customer, Invoice
from apps.sales.views import InvoiceViewSet

PDF = b'%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n'
ULTRAMSG_ENV = {'WHATSAPP_API_PROVIDER': 'ultramsg', 'WHATSAPP_API_INSTANCE_ID': 'instance123', 'WHATSAPP_API_TOKEN': 'tok'}
CLEAR = {k: '' for k in ('WHATSAPP_API_PROVIDER', 'WHATSAPP_API_URL', 'WHATSAPP_API_INSTANCE_ID', 'WHATSAPP_API_TOKEN',
                         'WHATSAPP_CLOUD_API_TOKEN', 'WHATSAPP_PHONE_ID')}
SENT = {'provider': 'ultramsg', 'message_id': '77'}


class InvoiceSendWhatsAppTests(TestCase):
    def setUp(self):
        patcher = mock.patch.object(gw, '_file_values', {})   # never read the developer's backend/.env
        patcher.start()
        self.addCleanup(patcher.stop)
        self.user = get_user_model().objects.create_user(username='sales_staff', password='x' * 12)
        self.customer = Customer.objects.create(name='Nuhman', phone='98470 22222')
        self.order = self._doc('ORDER', 'ORD-2026-0005')

    def _doc(self, doc_type, number, customer=True):
        return Invoice.objects.create(
            invoice_number=number, document_type=doc_type, customer=self.customer if customer else None,
            customer_name='Nuhman', invoice_date=datetime.date(2026, 12, 2),
            total_amount=600, net_amount=600, paid_amount=0, status='UNPAID')

    def post(self, doc, data=None, user=True, env=ULTRAMSG_ENV, name='Order_Receipt_ORD-2026-0005.pdf'):
        payload = {'message': 'Hello Nuhman', 'pdf': SimpleUploadedFile(name, PDF, 'application/pdf')}
        payload.update(data or {})
        request = APIRequestFactory().post('/x/', payload, format='multipart')
        if user:
            force_authenticate(request, user=self.user)
        view = InvoiceViewSet.as_view({'post': 'send_whatsapp'}, **InvoiceViewSet.send_whatsapp.kwargs)
        with mock.patch.dict('os.environ', {**CLEAR, **env}), \
                mock.patch.object(gw.requests, 'post', side_effect=AssertionError('network call in a test')):
            return view(request, pk=doc.pk)

    def test_order_receipt_goes_to_the_customer_phone_on_file(self):
        with mock.patch('apps.sales.whatsapp_gateway.send_document', return_value=SENT) as send:
            res = self.post(self.order, {'phone': '911111111111'})   # a phone in the request is ignored
        self.assertEqual(res.status_code, 200, res.data)
        self.assertEqual(res.data['phone'], '919847022222')
        phone, pdf, name, caption = send.call_args.args
        self.assertEqual((phone, pdf, name, caption),
                         ('919847022222', PDF, 'Order_Receipt_ORD-2026-0005.pdf', 'Hello Nuhman'))

    def test_converted_invoice_and_delivered_sends_use_the_same_endpoint(self):
        # Orders → Convert to Invoice, then Mark as Delivered: the converted row sends its
        # INVOICE RECEIPT PDF with the delivered caption.
        self.order.document_type = 'INVOICE'
        self.order.fulfillment_status = 'Delivered'
        self.order.save()
        caption = 'Hello Nuhman,\nYour order (ORD-2026-0005) from Main Company has been *DELIVERED*!'
        with mock.patch('apps.sales.whatsapp_gateway.send_document', return_value=SENT) as send:
            res = self.post(self.order, {'message': caption}, name='Invoice_Receipt_ORD-2026-0005.pdf')
        self.assertEqual(res.status_code, 200, res.data)
        _, _, name, sent_caption = send.call_args.args
        self.assertEqual((name, sent_caption), ('Invoice_Receipt_ORD-2026-0005.pdf', caption))

    def test_quotation_can_be_sent(self):
        quote = self._doc('QUOTATION', 'QTN-2026-0001')
        with mock.patch('apps.sales.whatsapp_gateway.send_document', return_value=SENT):
            self.assertEqual(self.post(quote, name='Quotation_Receipt.pdf').status_code, 200)

    def test_not_configured_is_503_for_the_fallback(self):
        res = self.post(self.order, env={})
        self.assertEqual((res.status_code, res.data['code']), (503, 'not_configured'))

    def test_no_customer_phone_is_refused(self):
        walk_in = self._doc('INVOICE', 'INV-2026-0009', customer=False)
        res = self.post(walk_in)
        self.assertEqual((res.status_code, res.data['code']), (400, 'no_phone'))

    def test_rejects_non_pdf(self):
        res = self.post(self.order, {'pdf': SimpleUploadedFile('x.pdf', b'<html>', 'application/pdf')})
        self.assertEqual((res.status_code, res.data['code']), (400, 'not_pdf'))

    def test_provider_failure_is_502(self):
        with mock.patch('apps.sales.whatsapp_gateway.send_document', side_effect=gw.WhatsAppSendError('outside 24h window')):
            res = self.post(self.order)
        self.assertEqual((res.status_code, res.data['code']), (502, 'send_failed'))

    def test_requires_sign_in(self):
        self.assertIn(self.post(self.order, user=False).status_code, (401, 403))
        with mock.patch.dict('os.environ', {**CLEAR, **ULTRAMSG_ENV}), \
                mock.patch.object(gw.requests, 'post', side_effect=AssertionError('network call in a test')):
            res = APIClient().post(f'/api/sales/invoices/{self.order.pk}/send-whatsapp/',
                                   {'message': 'x', 'pdf': SimpleUploadedFile('a.pdf', PDF, 'application/pdf')},
                                   format='multipart')
        self.assertIn(res.status_code, (401, 403))
