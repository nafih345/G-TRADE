"""The Prescription box on a printed Order / Invoice reads `prescription` from the bill's API row.

New Sale saves its Rx grid with the bill; a bill without one gets the best prescription on record
(linked eye test → lens-line Rx → latest eye test on or before the bill date → the customer's own
Rx), and a bill with nothing on record returns {} so the box prints blank.
"""
from datetime import timedelta

from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APITestCase

from apps.sales.models import Customer, EyeExamination, Invoice

URL = '/api/sales/invoices/'


class InvoicePrescriptionTests(APITestCase):
    def setUp(self):
        self.customer = Customer.objects.create(name='Rx Patient', phone='9800022233', patient_code='P-7101')

    def _post(self, **extra):
        body = {
            'document_type': 'ORDER', 'invoice_date': timezone.localdate().isoformat(), 'status': 'UNPAID',
            'total_amount': 100, 'net_amount': 100, 'paid_amount': 0,
            'customer': str(self.customer.id), 'customer_name': self.customer.name, 'items': [],
        }
        body.update(extra)
        res = self.client.post(URL, body, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        return res.data

    def _exam(self, test_no, days_ago=0, **rx):
        exam = EyeExamination.objects.create(customer=self.customer, patient_id='P-7101',
                                             patient_name=self.customer.name, test_no=test_no, **rx)
        EyeExamination.objects.filter(pk=exam.pk).update(examination_date=timezone.now() - timedelta(days=days_ago))
        return exam

    def test_saved_grid_is_stored_and_returned(self):
        rx = {'re': {'sph': '-1.25', 'cyl': '-0.50', 'axis': '180', 'va': '6/6', 'add': '', 'pd': '31'},
              'le': {'sph': '-1.00', 'cyl': '', 'axis': '', 'va': '', 'add': '', 'pd': '32'},
              'source': 'Prescription grid'}
        data = self._post(prescription=rx)
        self.assertEqual(data['prescription'], rx)
        self.assertEqual(Invoice.objects.get(pk=data['id']).prescription, rx)
        # A status-only PATCH keeps it.
        res = self.client.patch(f"{URL}{data['id']}/", {'fulfillment_status': 'In Lab Processing'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(res.data['prescription'], rx)

    def test_falls_back_to_the_linked_eye_test(self):
        self._exam('8801', days_ago=30, sub_sph_od='-3.00')
        self._exam('8802', days_ago=1, sub_sph_od='-2.25', sub_axis_od='90', sub_sph_os='-1.75', distance_pd='62')
        data = self._post(test_no='8801')
        self.assertEqual(data['prescription']['re']['sph'], '-3.00')
        self.assertEqual(data['prescription']['source'], 'Test No 8801')

    def test_falls_back_to_the_latest_eye_test_then_the_customer_record(self):
        self._exam('8811', days_ago=40, sub_sph_od='-3.00')
        self._exam('8812', days_ago=2, sub_sph_od='-2.25', sub_axis_od='90', distance_pd='62')
        rx = self._post()['prescription']
        self.assertEqual((rx['re']['sph'], rx['re']['axis'], rx['pd']), ('-2.25', '90', '62'))

        other = Customer.objects.create(name='No Exam', phone='9800044455',
                                        prescription={'sphRight': '+1.00', 'sphLeft': '+1.25', 'distancePD': '64'})
        rx = self._post(customer=str(other.id), customer_name=other.name)['prescription']
        self.assertEqual((rx['re']['sph'], rx['le']['sph'], rx['pd'], rx['source']), ('+1.00', '+1.25', '64', 'Customer record'))

    def test_nothing_on_record_is_blank(self):
        data = self._post(customer=None, customer_name='Walk In Buyer')
        self.assertEqual(data['prescription'], {})

    def test_list_resolves_in_a_fixed_number_of_queries(self):
        self._exam('8821', days_ago=3, sub_sph_od='-1.50')
        for _ in range(3):
            self._post(test_no='8821')
        with CaptureQueriesContext(connection) as few:
            res = self.client.get(URL)
        self.assertEqual(res.status_code, 200)
        rows = res.data['results'] if isinstance(res.data, dict) else res.data
        self.assertTrue(all(r['prescription']['re']['sph'] == '-1.50' for r in rows))
        for _ in range(4):
            self._post(test_no='8821')
        with CaptureQueriesContext(connection) as more:
            self.client.get(URL)
        self.assertEqual(len(more), len(few), 'prescription lookup must not add queries per row')
