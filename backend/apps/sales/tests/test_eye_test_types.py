"""Eye Test Master (apps/sales/eye_test_types.py).

- CRUD + activate/deactivate at /api/sales/eye-test-types/, defaults seeded once per company,
  no delete; names and codes unique per company (case-insensitive); price >= 0 (0 = free).
- A visit picks ONE test by id; the server snapshots name + price into EyeExamination.test_types,
  uses it as the procedure charge, and a later master price change never touches it.
- Inactive tests can't be newly picked but stay on visits that already carry them.
- The picked total flows through the existing fee pipeline: paid receipt, pending → New Sale bill.
"""
from decimal import Decimal

from rest_framework.test import APITestCase

from apps.common import tenancy
from apps.common.models import Tenant
from apps.sales.eye_test_fees import EYE_TEST_FEE_KIND
from apps.sales.eye_test_types import DEFAULT_EYE_TEST_TYPES
from apps.sales.models import Customer, EyeExamination, EyeTestType

URL = '/api/sales/eye-test-types/'
EXAMS = '/api/sales/eye-examinations/'


class EyeTestTypeMixin:
    def setUp(self):
        self.customer = Customer.objects.create(name='Rahul Nair', phone='9800000042', patient_code='P-7001')

    def _add(self, expect=201, **body):
        res = self.client.post(URL, body, format='json')
        self.assertEqual(res.status_code, expect, res.content)
        return res.data

    def _exam(self, expect=201, **extra):
        body = {'customer': str(self.customer.id), 'patient_id': 'P-7001', 'patient_name': 'Rahul Nair',
                'primary_diagnosis': 'Myopia', 'sub_sph_od': '-1.00'}
        body.update(extra)
        res = self.client.post(EXAMS, body, format='json')
        self.assertEqual(res.status_code, expect, res.content)
        return res.data


class EyeTestMasterTests(EyeTestTypeMixin, APITestCase):

    def test_defaults_seeded_once_with_free_tests_at_zero(self):
        rows = self.client.get(URL).data
        self.assertEqual([r['name'] for r in rows], [d[1] for d in DEFAULT_EYE_TEST_TYPES])
        prices = {r['name']: Decimal(r['price']) for r in rows}
        self.assertEqual(prices['Free Eye Test'], Decimal('0'))
        self.assertEqual(prices['Eye Test'], Decimal('0'))
        # Listing again doesn't seed again, and a retired default doesn't come back.
        EyeTestType.objects.filter(name='Eye Test').update(is_active=False)
        self.assertEqual(len(self.client.get(URL).data), len(DEFAULT_EYE_TEST_TYPES))
        self.assertNotIn('Eye Test', [r['name'] for r in self.client.get(URL, {'active': 1}).data])

    def test_add_test_with_price_gets_auto_code(self):
        self.client.get(URL)
        row = self._add(name='  Low  Vision   Assessment ', price='100', description='LVA')
        self.assertEqual(row['name'], 'Low Vision Assessment')
        self.assertEqual(Decimal(row['price']), Decimal('100.00'))
        self.assertEqual(row['code'], 'ET006')
        self.assertTrue(row['is_active'])
        self.assertIn(row['id'], [r['id'] for r in self.client.get(URL, {'active': 1}).data])

    def test_zero_price_allowed_negative_rejected(self):
        self.assertEqual(Decimal(self._add(name='Camp Screening', price=0)['price']), Decimal('0'))
        res = self.client.post(URL, {'name': 'Bad', 'price': '-5'}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('price', res.data)

    def test_name_required_and_duplicates_rejected(self):
        self.assertEqual(self.client.post(URL, {'name': '   ', 'price': 10}, format='json').status_code, 400)
        self.assertEqual(self.client.post(URL, {'price': 10}, format='json').status_code, 400)
        self._add(name='Dry Eye Evaluation', price=150)
        res = self.client.post(URL, {'name': 'dry eye  EVALUATION', 'price': 10}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('name', res.data)

    def test_duplicate_code_rejected(self):
        self._add(name='Orthoptic Check', code='orth1', price=50)
        res = self.client.post(URL, {'name': 'Something Else', 'code': 'ORTH1', 'price': 10}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('code', res.data)

    def test_edit_name_price_description_and_toggle(self):
        row = self._add(name='Pediatric Exam', price=120)
        res = self.client.patch(f"{URL}{row['id']}/", {'name': 'Paediatric Exam', 'price': '150', 'description': 'Kids'},
                                format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual((res.data['name'], Decimal(res.data['price']), res.data['description']),
                         ('Paediatric Exam', Decimal('150.00'), 'Kids'))
        # Renaming to itself is not a duplicate.
        self.assertEqual(self.client.patch(f"{URL}{row['id']}/", {'name': 'PAEDIATRIC exam'}, format='json').status_code, 200)
        self.assertFalse(self.client.post(f"{URL}{row['id']}/deactivate/").data['is_active'])
        self.assertTrue(self.client.post(f"{URL}{row['id']}/activate/").data['is_active'])

    def test_no_delete(self):
        row = self._add(name='Temp Test', price=10)
        self.assertEqual(self.client.delete(f"{URL}{row['id']}/").status_code, 405)
        self.assertTrue(EyeTestType.objects.filter(pk=row['id']).exists())

    def test_company_isolation(self):
        mine = self._add(name='Only Here', price=75)
        other = Tenant.objects.create(name='Other Clinic', code='other-clinic')
        with tenancy.use_tenant(other.pk):
            self.assertFalse(EyeTestType.objects.filter(pk=mine['id']).exists())
            EyeTestType.objects.create(name='Only Here', code='ET001', price=1)  # same name, other company: fine


class ExamTestTypeTests(EyeTestTypeMixin, APITestCase):

    def setUp(self):
        super().setUp()
        self.client.get(URL)  # seed
        self.comp = EyeTestType.objects.get(name='Comprehensive Eye Test')
        self.cle = EyeTestType.objects.get(name='Contact Lens Evaluation')
        self.free = EyeTestType.objects.get(name='Free Eye Test')

    def test_selected_test_sets_price_and_payment(self):
        exam = self._exam(test_type_ids=[str(self.comp.id)], fee_paid_amount=100, fee_payment_mode='CASH')
        self.assertEqual(exam['test_type'], 'Comprehensive Eye Test')
        self.assertEqual(Decimal(exam['test_types_total']), Decimal('100.00'))
        self.assertEqual(Decimal(exam['procedure_charge']), Decimal('100.00'))
        self.assertEqual(Decimal(exam['fee_amount']), Decimal('100.00'))
        self.assertEqual(exam['fee_status'], 'PAID')
        self.assertEqual(exam['test_types'][0]['name'], 'Comprehensive Eye Test')
        self.assertEqual(Decimal(exam['test_types'][0]['price']), Decimal('100.00'))

    def test_new_test_added_then_used(self):
        new = self._add(name='Binocular Vision Assessment', price=100)
        exam = self._exam(test_type_ids=[new['id']], fee_paid_amount=100)
        self.assertEqual(Decimal(exam['fee_amount']), Decimal('100.00'))
        self.assertEqual(exam['test_types'][0]['id'], new['id'])

    def test_only_one_test_per_visit(self):
        res = self.client.post(EXAMS, {'patient_id': 'P-7001', 'patient_name': 'Rahul Nair', 'primary_diagnosis': 'X',
                                       'test_type_ids': [str(self.comp.id), str(self.cle.id)]}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('only one', str(res.data['test_type_ids']).lower())
        # The same id sent twice is still one test.
        exam = self._exam(test_type_ids=[str(self.cle.id), str(self.cle.id)], fee_paid_amount=200, fee_payment_mode='UPI')
        self.assertEqual([t['name'] for t in exam['test_types']], ['Contact Lens Evaluation'])
        self.assertEqual(Decimal(exam['fee_amount']), Decimal('200.00'))

    def test_each_default_test_charges_its_price(self):
        eye = EyeTestType.objects.get(name='Eye Test')
        for n, (test, price) in enumerate(((eye, '0'), (self.free, '0'), (self.comp, '100'), (self.cle, '200'))):
            exam = self._exam(test_type_ids=[str(test.id)], primary_diagnosis=f'Visit {n}',
                              **({'is_free_test': True} if price == '0' else {'fee_paid_amount': price}))
            self.assertEqual(exam['test_type'], test.name)
            self.assertEqual(Decimal(exam['fee_amount']), Decimal(price))
            self.assertEqual(exam['fee_status'], 'FREE' if price == '0' else 'PAID')

    def test_changing_the_test_recalculates_and_never_duplicates(self):
        exam = self._exam(test_type_ids=[str(self.comp.id)], fee_paid_amount=100)
        res = self.client.patch(f"{EXAMS}{exam['id']}/", {'test_type_ids': [str(self.cle.id)], 'procedure_charge': 200,
                                                           'fee_paid_amount': 200, 'fee_payment_mode': 'CASH'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual([t['name'] for t in res.data['test_types']], ['Contact Lens Evaluation'])
        self.assertEqual(Decimal(res.data['fee_amount']), Decimal('200.00'))
        # Saving the same visit again is still one visit with one charge.
        self.client.patch(f"{EXAMS}{exam['id']}/", {'test_type_ids': [str(self.cle.id)], 'procedure_charge': 200,
                                                     'fee_paid_amount': 200, 'fee_payment_mode': 'CASH'}, format='json')
        self.assertEqual(EyeExamination.objects.filter(patient_id='P-7001').count(), 1)
        self.assertEqual(EyeExamination.objects.get(pk=exam['id']).fee_amount, Decimal('200.00'))

    def test_free_test_is_zero(self):
        exam = self._exam(test_type_ids=[str(self.free.id)], is_free_test=True)
        self.assertEqual(exam['fee_status'], 'FREE')
        self.assertEqual(Decimal(exam['fee_amount']), Decimal('0'))
        self.assertEqual(Decimal(exam['test_types_total']), Decimal('0'))

    def test_explicit_charge_and_existing_discounts_still_apply(self):
        # The screen sends the charge it shows (the total, adjusted) + medical aid cover.
        exam = self._exam(test_type_ids=[str(self.cle.id)], procedure_charge=180,
                          medical_aid_charge=80, fee_paid_amount=100)
        self.assertEqual(Decimal(exam['test_types_total']), Decimal('200.00'))
        self.assertEqual(Decimal(exam['fee_amount']), Decimal('100.00'))

    def test_price_edit_never_changes_saved_visits(self):
        exam = self._exam(test_type_ids=[str(self.comp.id)], fee_paid_amount=100)
        self.client.patch(f'{URL}{self.comp.id}/', {'price': '175'}, format='json')
        row = EyeExamination.objects.get(pk=exam['id'])
        self.assertEqual(Decimal(row.test_types[0]['price']), Decimal('100.00'))
        self.assertEqual(row.fee_amount, Decimal('100.00'))
        # Re-saving the same visit with the same pick keeps its own price...
        res = self.client.patch(f"{EXAMS}{exam['id']}/", {'test_type_ids': [str(self.comp.id)]}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(Decimal(res.data['test_types'][0]['price']), Decimal('100.00'))
        # ...while a new visit takes the new price.
        later = self._exam(test_type_ids=[str(self.comp.id)], fee_paid_amount=175, primary_diagnosis='Follow-up')
        self.assertEqual(Decimal(later['fee_amount']), Decimal('175.00'))

    def test_inactive_test_not_selectable_but_history_kept(self):
        exam = self._exam(test_type_ids=[str(self.cle.id)], fee_paid_amount=200)
        self.client.post(f'{URL}{self.cle.id}/deactivate/')
        self.assertNotIn(str(self.cle.id), [r['id'] for r in self.client.get(URL, {'active': 1}).data])
        res = self.client.post(EXAMS, {'customer': str(self.customer.id), 'patient_id': 'P-7001',
                                       'patient_name': 'Rahul Nair', 'primary_diagnosis': 'X',
                                       'test_type_ids': [str(self.cle.id)]}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('test_type_ids', res.data)
        # The old visit still shows it and can still be re-saved with it.
        res = self.client.patch(f"{EXAMS}{exam['id']}/", {'test_type_ids': [str(self.cle.id)], 'advice': 'Review'},
                                format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(res.data['test_types'][0]['name'], 'Contact Lens Evaluation')

    def test_unknown_id_rejected(self):
        res = self.client.post(EXAMS, {'patient_id': 'P-7001', 'patient_name': 'Rahul Nair',
                                       'test_type_ids': ['not-a-uuid']}, format='json')
        self.assertEqual(res.status_code, 400)

    def test_patch_without_ids_keeps_tests(self):
        exam = self._exam(test_type_ids=[str(self.comp.id)], fee_paid_amount=100)
        res = self.client.patch(f"{EXAMS}{exam['id']}/", {'advice': 'Use drops'}, format='json')
        self.assertEqual(res.data['test_type'], 'Comprehensive Eye Test')
        self.assertEqual(len(res.data['test_types']), 1)

    def test_patient_history_lists_the_visit_tests(self):
        self._exam(test_type_ids=[str(self.comp.id)], fee_paid_amount=100)
        rows = self.client.get(EXAMS, {'customer': str(self.customer.id)}).data
        rows = rows.get('results', rows) if isinstance(rows, dict) else rows
        self.assertEqual(rows[0]['test_types'][0]['name'], 'Comprehensive Eye Test')

    def test_pending_fee_billed_once_on_new_sale(self):
        exam = self._exam(test_type_ids=[str(self.cle.id)], procedure_charge=300, fee_deferred=True)
        self.assertEqual(exam['fee_status'], 'PENDING')
        self.assertEqual(Decimal(exam['fee_amount']), Decimal('300.00'))
        line = {'item_type': 'SERVICE', 'description': f"Eye Test Fee (Test No {exam['test_no']})",
                'quantity': 1, 'unit_price': 300, 'subtotal': 300,
                'service_details': {'kind': EYE_TEST_FEE_KIND, 'eye_examination_id': exam['id'],
                                    'test_no': exam['test_no']}}
        bill = {'document_type': 'INVOICE', 'invoice_date': '2026-12-15', 'status': 'UNPAID',
                'total_amount': 300, 'net_amount': 300, 'paid_amount': 0, 'customer': str(self.customer.id),
                'customer_name': 'Rahul Nair', 'items': [line]}
        res = self.client.post('/api/sales/invoices/', bill, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        row = EyeExamination.objects.get(pk=exam['id'])
        self.assertEqual(row.fee_status, 'BILLED')
        # Frozen with the fee: the test of a billed visit can't change; re-saving it as it is can.
        res = self.client.patch(f"{EXAMS}{exam['id']}/", {'test_type_ids': [str(self.free.id)]}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('already billed', str(res.data['test_type_ids']))
        res = self.client.patch(f"{EXAMS}{exam['id']}/", {'test_type_ids': [str(self.cle.id)], 'advice': 'x'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(Decimal(res.data['fee_amount']), Decimal('300.00'))
        self.assertEqual(self.client.post('/api/sales/invoices/', bill, format='json').status_code, 400)

    def test_paid_fee_posts_receipt_to_ledger(self):
        from apps.financial.tests.helpers import D, lines_of, live
        with self.captureOnCommitCallbacks(execute=True):
            exam = self._exam(test_type_ids=[str(self.cle.id)], fee_paid_amount=200, fee_payment_mode='CASH')
        entry = live('sales', 'eye_test_fee', exam['id']).get()
        self.assertEqual(lines_of(entry), {'1001': D('200'), '4003': D('-200')})
