"""Share offers on WhatsApp: GET /api/sales/whatsapp/contacts/ merges the Sales customer register
and Eye Test visits into one list of WhatsApp-ready numbers."""
from django.contrib.auth import get_user_model
from django.test import TestCase
from rest_framework.test import APIRequestFactory, force_authenticate

from apps.sales.models import Customer, EyeExamination
from apps.sales.offer_contacts import OfferContactsViewSet, normalise_phone


class NormalisePhoneTests(TestCase):
    def test_local_numbers_get_the_store_calling_code(self):
        self.assertEqual(normalise_phone('98470 12345', '91'), '919847012345')
        self.assertEqual(normalise_phone('098470-12345', '91'), '919847012345')   # trunk 0 dropped
        self.assertEqual(normalise_phone('9123456789', '91'), '919123456789')     # starts with 91, still local
        self.assertEqual(normalise_phone('0501234567', '971'), '971501234567')

    def test_international_numbers_are_kept(self):
        self.assertEqual(normalise_phone('+91 98470 12345', '91'), '919847012345')
        self.assertEqual(normalise_phone('919847012345', '91'), '919847012345')
        self.assertEqual(normalise_phone('+971 50 123 4567', '91'), '971501234567')
        self.assertEqual(normalise_phone('0044 20 7946 0958', '91'), '442079460958')

    def test_junk_is_dropped(self):
        for raw in ('', None, 'N/A', '12345', '---'):
            self.assertEqual(normalise_phone(raw, '91'), '')


class OfferContactsViewTests(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_user(username='offers_staff', password='x' * 12)

    def _get(self):
        request = APIRequestFactory().get('/api/sales/whatsapp/contacts/')
        force_authenticate(request, user=self.user)
        return OfferContactsViewSet.as_view({'get': 'list'})(request).data

    def test_sales_and_eye_test_numbers_are_merged(self):
        anil = Customer.objects.create(name='Anil Kumar', phone='9847012345')
        Customer.objects.create(name='No Phone')
        Customer.objects.create(name='Bad Phone', phone='123')
        EyeExamination.objects.create(customer=anil, patient_id=anil.patient_code or 'P-1',
                                      patient_name='Anil Kumar', phone='+91 98470 12345')
        EyeExamination.objects.create(patient_id='P-9', patient_name='Walk-in Riya', phone='9000011111')

        data = self._get()
        by_phone = {r['phone']: r for r in data['results']}
        self.assertEqual(set(by_phone), {'919847012345', '919000011111'})
        self.assertEqual(by_phone['919847012345']['sources'], ['Sales', 'Eye Test'])
        self.assertEqual(by_phone['919847012345']['name'], 'Anil Kumar')
        self.assertEqual(by_phone['919000011111']['sources'], ['Eye Test'])
        self.assertEqual(data['calling_code'], '91')
        self.assertEqual(data['skipped'], 1)  # 'Bad Phone'; blank phones are not counted
