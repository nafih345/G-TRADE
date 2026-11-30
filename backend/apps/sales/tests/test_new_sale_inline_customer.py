"""New Sale inline customer Save: GSTIN / diagnosis / ICD code / outside Rx land on Customer,
and re-saving a registered name + mobile updates that row instead of adding a second one."""
from django.test import TestCase

from apps.sales.models import Customer
from apps.sales.patient_utils import find_duplicate_customer
from apps.sales.views import CustomerSerializer, CustomerViewSet


def _create(data):
    s = CustomerSerializer(data=data)
    s.is_valid(raise_exception=True)
    CustomerViewSet().perform_create(s)
    return s.instance


class NewSaleInlineCustomerTests(TestCase):
    def test_walk_in_details_are_saved(self):
        c = _create({
            'name': 'Walk In', 'phone': '9876543210', 'age': '42', 'gender': 'FEMALE',
            'address': 'MG Road', 'gstin': '32ABCDE1234F1Z5',
            'diagnosis': 'Blurred near vision', 'icd_code': 'H52.4',
            'prescription': {'sphRight': '+1.00', 'sphLeft': '+1.25'},
        })
        c.refresh_from_db()
        self.assertTrue(c.patient_code.startswith('P-'))
        self.assertEqual(c.gstin, '32ABCDE1234F1Z5')
        self.assertEqual(c.diagnosis, 'Blurred near vision')
        self.assertEqual(c.icd_code, 'H52.4')
        self.assertEqual(c.prescription, {'sphRight': '+1.00', 'sphLeft': '+1.25'})
        out = CustomerSerializer(c).data
        for key in ('gstin', 'diagnosis', 'icd_code'):
            self.assertIn(key, out)

    def test_fields_are_optional(self):
        c = _create({'name': 'Minimal', 'phone': '9000000001'})
        self.assertIsNone(c.gstin)
        self.assertIsNone(c.icd_code)

    def test_resave_updates_existing_row(self):
        first = _create({'name': 'Repeat Person', 'phone': '9000000002'})
        # The POST duplicate guard finds the same person...
        self.assertEqual(find_duplicate_customer('repeat  person', '+91 90000 00002'), first)
        # ...and the follow-up PATCH fills in what was typed.
        s = CustomerSerializer(first, data={'diagnosis': 'Headache', 'icd_code': 'R51'}, partial=True)
        s.is_valid(raise_exception=True)
        s.save()
        self.assertEqual(Customer.objects.filter(name='Repeat Person').count(), 1)
        first.refresh_from_db()
        self.assertEqual((first.diagnosis, first.icd_code), ('Headache', 'R51'))
