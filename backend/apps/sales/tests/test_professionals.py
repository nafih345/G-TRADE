"""Doctor & Optometrist Master (apps/sales/professionals.py).

  * Doctors get DOC-0001.., Optometrists OPT-0001.. — separate, server-assigned series; a client
    supplied id is ignored, and ids are never reused (deactivate keeps them);
  * the title is generated (Dr. / Opt.), never doubled when typed into the name;
  * mandatory fields + the configurable Registration No / Email rules;
  * duplicates (same type + registration no, or same name + phone) are refused;
  * list filters (type / status / branch) and search (name, id, registration no, phone);
  * carried-over browser records become DOCTORs keeping their ids and names (idempotent);
  * re-classifying issues the new type's id and remembers the old one;
  * parallel registrations never share an id.
"""
from django.db import connection
from django.test import TransactionTestCase
from rest_framework.test import APITestCase

from apps.company.models import Branch, Company
from apps.sales.models import HealthcareProfessional, ProfessionalIdSequence
from apps.sales.professionals import (
    HealthcareProfessionalSerializer, ProfessionalViewSet, display_name_for, strip_title,
)

URL = '/api/sales/professionals/'
TODAY = '2026-04-01'


def _branch(name='Main', code='MAIN', default=True):
    if default:
        existing = Branch.objects.filter(is_default=True).first()
        if existing:
            existing.name = name  # tests refer to the working branch by this name
            existing.save(update_fields=['name'])
            return existing
    company = Company.objects.first() or Company.objects.create(
        name='Greensol', fiscal_year_start=TODAY, fiscal_year_end=TODAY)
    return Branch.objects.create(company=company, name=name, code=code, is_default=default)


class ProfessionalRegistrationTests(APITestCase):
    def setUp(self):
        self.branch = _branch()

    def _payload(self, **kw):
        data = {'professional_type': 'DOCTOR', 'full_name': 'Muhammed Nafih', 'qualification': 'MBBS, MS (Ophth)',
                'registration_number': 'TCMC-1001', 'phone': '9847000001', 'email': 'nafih@example.com',
                'branch': str(self.branch.pk), 'is_active': True}
        data.update(kw)
        return data

    def _post(self, expect=201, **kw):
        res = self.client.post(URL, self._payload(**kw), format='json')
        self.assertEqual(res.status_code, expect, res.content)
        return res.data

    # ---- ids + titles ----------------------------------------------------------------------

    def test_doctor_gets_doc_id_and_dr_title(self):
        row = self._post()
        self.assertEqual(row['professional_id'], 'DOC-0001')
        self.assertEqual(row['professional_type'], 'DOCTOR')
        self.assertEqual(row['display_name'], 'Dr. Muhammed Nafih')
        self.assertEqual(row['full_name'], 'Muhammed Nafih')
        self.assertEqual(row['branch_label'], 'Main')
        self.assertEqual(row['status'], 'Active')

    def test_optometrist_gets_opt_id_and_opt_title(self):
        row = self._post(professional_type='OPTOMETRIST', qualification='B.Optom', registration_number='OPT-REG-9')
        self.assertEqual(row['professional_id'], 'OPT-0001')
        self.assertEqual(row['display_name'], 'Opt. Muhammed Nafih')
        self.assertNotIn('Dr.', row['display_name'])

    def test_series_are_independent_and_sequential(self):
        ids = [self._post(professional_type=t, full_name=f'Person {i}', registration_number=f'R{i}',
                          phone=f'98470000{i:02d}')['professional_id']
               for i, t in enumerate(['DOCTOR', 'OPTOMETRIST', 'DOCTOR', 'OPTOMETRIST', 'OPTOMETRIST'])]
        self.assertEqual(ids, ['DOC-0001', 'OPT-0001', 'DOC-0002', 'OPT-0002', 'OPT-0003'])

    def test_client_supplied_id_is_ignored(self):
        row = self._post(professional_id='DOC-9999')
        self.assertEqual(row['professional_id'], 'DOC-0001')

    def test_typed_title_is_not_doubled(self):
        row = self._post(full_name='Dr. Anil Kumar')
        self.assertEqual(row['full_name'], 'Anil Kumar')
        self.assertEqual(row['display_name'], 'Dr. Anil Kumar')
        row = self._post(professional_type='OPTOMETRIST', full_name='Dr. Anu Joseph', registration_number='X2',
                         phone='9847000002')
        self.assertEqual(row['display_name'], 'Opt. Anu Joseph')
        self.assertEqual(strip_title('Opt. Opt Riya'), 'Riya')
        self.assertEqual(display_name_for('OPTOMETRIST', 'Dr Sam'), 'Opt. Sam')

    def test_next_id_preview_does_not_consume(self):
        for _ in range(3):
            res = self.client.get(URL + 'next-id/?type=OPTOMETRIST')
            self.assertEqual(res.data['professional_id'], 'OPT-0001')
        self.assertEqual(self._post(professional_type='OPTOMETRIST')['professional_id'], 'OPT-0001')
        self.assertEqual(self.client.get(URL + 'next-id/?type=OPTOMETRIST').data['professional_id'], 'OPT-0002')
        self.assertEqual(self.client.get(URL + 'next-id/?type=DOCTOR').data['professional_id'], 'DOC-0001')
        self.assertEqual(self.client.get(URL + 'next-id/?type=NURSE').status_code, 400)

    def test_ids_are_not_reused_after_deactivate_or_delete(self):
        first = self._post()
        self.client.post(f"{URL}{first['id']}/deactivate/")
        HealthcareProfessional.objects.filter(pk=first['id']).delete()  # soft delete
        row = self._post(full_name='Someone Else', registration_number='R-2', phone='9847000099')
        self.assertEqual(row['professional_id'], 'DOC-0002')
        self.assertEqual(self.client.delete(f"{URL}{row['id']}/").status_code, 405)

    # ---- validation ------------------------------------------------------------------------

    def test_required_fields(self):
        res = self.client.post(URL, {'branch': str(self.branch.pk)}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertIn('professional_type', res.data)
        res = self.client.post(URL, self._payload(full_name='  ', qualification='', phone='', registration_number=''),
                               format='json')
        self.assertEqual(res.status_code, 400)
        for key in ('full_name', 'qualification', 'phone', 'registration_number'):
            self.assertIn(key, res.data)
        self.assertEqual(self._post(expect=400, professional_type='NURSE').get('professional_type') is not None, True)
        self.assertIn('email', self._post(expect=400, email='not-an-email'))

    def test_registration_number_and_email_rules_are_configurable(self):
        res = self.client.post(URL + 'set-rules/', {'registration_number_required': False, 'email_required': True},
                               format='json')
        self.assertEqual(res.data, {'registration_number_required': False, 'email_required': True})
        self.assertIn('email', self._post(expect=400, email='', registration_number=''))
        row = self._post(registration_number='')
        self.assertEqual(row['registration_number'], '')
        self.assertEqual(self.client.get(URL + 'rules/').data['email_required'], True)

    def test_branch_defaults_to_working_branch(self):
        data = self._payload()
        data.pop('branch')
        res = self.client.post(URL, data, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        self.assertEqual(res.data['branch'], self.branch.pk)

    # ---- duplicates ------------------------------------------------------------------------

    def test_duplicate_registration_number_refused_per_type(self):
        self._post()
        res = self._post(expect=400, full_name='Other Name', phone='9000000000')
        self.assertIn('DOC-0001', str(res['duplicate']))
        # The same number under the other type is a different register.
        self._post(professional_type='OPTOMETRIST', full_name='Other Name', phone='9000000000')

    def test_duplicate_name_and_phone_refused(self):
        self._post()
        res = self._post(expect=400, full_name='dr. muhammed  nafih', registration_number='NEW-1',
                         phone='98470-00001')
        self.assertIn('duplicate', res)

    def test_edit_keeps_id_and_cannot_switch_type(self):
        row = self._post()
        res = self.client.patch(f"{URL}{row['id']}/", {'qualification': 'MD', 'phone': '9847000555'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(res.data['professional_id'], 'DOC-0001')
        self.assertEqual(res.data['qualification'], 'MD')
        res = self.client.patch(f"{URL}{row['id']}/", {'professional_type': 'OPTOMETRIST'}, format='json')
        self.assertEqual(res.status_code, 400)

    def test_reclassify_issues_new_series_id(self):
        row = self._post()
        res = self.client.post(f"{URL}{row['id']}/reclassify/", {'professional_type': 'OPTOMETRIST'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(res.data['professional_id'], 'OPT-0001')
        self.assertEqual(res.data['former_professional_id'], 'DOC-0001')
        self.assertEqual(res.data['display_name'], 'Opt. Muhammed Nafih')
        # DOC-0001 is never handed out again.
        self.assertEqual(self._post(full_name='New Doc', registration_number='Z1', phone='9000000777')['professional_id'],
                         'DOC-0002')

    def test_activate_deactivate(self):
        row = self._post()
        self.assertEqual(self.client.post(f"{URL}{row['id']}/deactivate/").data['status'], 'Inactive')
        self.assertEqual(self.client.post(f"{URL}{row['id']}/activate/").data['is_active'], True)

    # ---- listing / search / dropdown classification ---------------------------------------

    def _seed(self):
        north = _branch('North', 'NTH', default=False)
        self._post(full_name='Ravi Menon', registration_number='D-1', phone='9811111111')
        self._post(professional_type='OPTOMETRIST', full_name='Anu Joseph', registration_number='O-1',
                   phone='9822222222', branch=str(north.pk))
        o2 = self._post(professional_type='OPTOMETRIST', full_name='Sam Paul', registration_number='O-2',
                        phone='9833333333')
        self.client.post(f"{URL}{o2['id']}/deactivate/")
        return north

    def _names(self, query=''):
        res = self.client.get(URL + query)
        self.assertEqual(res.status_code, 200, res.content)
        return sorted(r['display_name'] for r in res.data['results'])

    def test_filters_and_search(self):
        north = self._seed()
        self.assertEqual(self._names(), ['Dr. Ravi Menon', 'Opt. Anu Joseph', 'Opt. Sam Paul'])
        self.assertEqual(self._names('?type=DOCTOR'), ['Dr. Ravi Menon'])
        self.assertEqual(self._names('?type=OPTOMETRIST&status=active'), ['Opt. Anu Joseph'])
        self.assertEqual(self._names('?status=inactive'), ['Opt. Sam Paul'])
        self.assertEqual(self._names('?search=anu'), ['Opt. Anu Joseph'])
        self.assertEqual(self._names('?search=OPT-0002'), ['Opt. Sam Paul'])
        self.assertEqual(self._names('?search=D-1'), ['Dr. Ravi Menon'])
        self.assertEqual(self._names('?search=98222'), ['Opt. Anu Joseph'])
        self.assertEqual(self._names('?search=Dr. Ravi'), ['Dr. Ravi Menon'])
        self.assertEqual(self._names(f'?branch={north.pk}'), ['Opt. Anu Joseph'])
        # Every row tells pickers which group it belongs to.
        rows = self.client.get(URL + '?status=active').data['results']
        self.assertEqual({r['display_name']: r['professional_type_label'] for r in rows},
                         {'Dr. Ravi Menon': 'Doctor', 'Opt. Anu Joseph': 'Optometrist'})

    def test_branch_filter_when_multi_branch_on(self):
        north = self._seed()
        from django.contrib.auth import get_user_model
        from apps.company.models import BusinessSettings
        get_user_model().objects.create_user(username='profadmin', password='Pass@12345', role='SUPER_ADMIN')
        res = self.client.post('/api/auth/login/', {'username': 'profadmin', 'password': 'Pass@12345'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.client.credentials(HTTP_AUTHORIZATION=f"Bearer {res.data['access']}")
        bs = BusinessSettings.load()
        bs.multi_branch_enabled = True
        bs.save()
        self.assertEqual(self._names('?branches=all'), ['Dr. Ravi Menon', 'Opt. Anu Joseph', 'Opt. Sam Paul'])
        res = self.client.get(URL, HTTP_X_BRANCH_ID=str(north.pk))
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual([r['display_name'] for r in res.data['results']], ['Opt. Anu Joseph'])

    # ---- carried-over records (migration of the browser-only master) -----------------------

    LEGACY = [
        {'id': 'DOC-347', 'name': 'Dr. Rajesh Kumar', 'qualification': 'B.Optom, M.Optom', 'licenseNo': 'N/A',
         'phone': '9847012345', 'email': 'N/A', 'branch': 'Main', 'consultationFee': '500', 'status': 'Active'},
        {'id': 'DOC-512', 'name': 'Dr. Leena', 'qualification': 'MBBS', 'licenseNo': 'KMC-77',
         'phone': 'N/A', 'email': 'leena@x.com', 'branch': 'Old Branch', 'consultationFee': '300',
         'status': 'Inactive'},
    ]

    def test_legacy_records_become_doctors_keeping_id_and_name(self):
        res = self.client.post(URL + 'import-legacy/', {'records': self.LEGACY}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(sorted(res.data['created']), ['DOC-347', 'DOC-512'])
        raj = HealthcareProfessional.objects.get(professional_id='DOC-347')
        self.assertEqual((raj.professional_type, raj.full_name, raj.display_name, raj.branch_id, raj.is_active),
                         ('DOCTOR', 'Rajesh Kumar', 'Dr. Rajesh Kumar', self.branch.pk, True))
        self.assertEqual((raj.registration_number, raj.email), ('', ''))
        leena = HealthcareProfessional.objects.get(professional_id='DOC-512')
        self.assertEqual((leena.branch_id, leena.branch_name, leena.is_active), (None, 'Old Branch', False))
        # Idempotent: a second device sending the same copy adds nothing.
        res = self.client.post(URL + 'import-legacy/', {'records': self.LEGACY}, format='json')
        self.assertEqual(res.data['created'], [])
        self.assertEqual(HealthcareProfessional.objects.count(), 2)
        # New registrations continue the new 4-digit series without clashing.
        self.assertEqual(self._post()['professional_id'], 'DOC-0001')
        # Carried-over records show in the list (incl. the one with no matching branch).
        self.assertIn('Dr. Leena', self._names())

    def test_legacy_id_collision_between_people_gets_fresh_id(self):
        self.client.post(URL + 'import-legacy/', {'records': self.LEGACY[:1]}, format='json')
        res = self.client.post(URL + 'import-legacy/', {'records': [{**self.LEGACY[0], 'name': 'Dr. Someone Else'}]},
                               format='json')
        self.assertEqual(res.data['renumbered'], [{'old': 'DOC-347', 'name': 'Someone Else'}])
        self.assertEqual(res.data['created'], ['DOC-0001'])


class ProfessionalMigrationPreservationTests(APITestCase):
    """Adding the master touches no appointment / eye-test row: they keep their stored names."""

    def test_existing_history_untouched(self):
        from apps.sales.models import Appointment, EyeExamination
        apt = Appointment.objects.create(patient_name='P', doctor='Dr. Rajesh Kumar', appointment_code='APT-1',
                                         appointment_date='2026-01-05')
        exam = EyeExamination.objects.create(patient_name='P', optometrist='Dr. Rajesh Kumar')
        _branch()
        self.client.post(URL + 'import-legacy/', {'records': ProfessionalRegistrationTests.LEGACY}, format='json')
        apt.refresh_from_db()
        exam.refresh_from_db()
        self.assertEqual((apt.doctor, exam.optometrist), ('Dr. Rajesh Kumar', 'Dr. Rajesh Kumar'))
        # ...and the name they stored is exactly the carried-over record's display name.
        self.assertTrue(HealthcareProfessional.objects.filter(professional_id='DOC-347').exists())
        self.assertEqual(HealthcareProfessional.objects.get(professional_id='DOC-347').display_name, apt.doctor)


class ProfessionalConcurrencyTests(TransactionTestCase):
    def test_parallel_registrations_never_share_an_id(self):
        import threading
        branch = _branch()
        results, errors = [], []
        barrier = threading.Barrier(8)

        def worker(i):
            try:
                barrier.wait()
                s = HealthcareProfessionalSerializer(data={
                    'professional_type': 'OPTOMETRIST' if i % 2 else 'DOCTOR', 'full_name': f'Person {i}',
                    'qualification': 'B.Optom', 'registration_number': f'REG-{i}', 'phone': f'90000000{i:02d}',
                    'branch': str(branch.pk)})
                s.is_valid(raise_exception=True)
                view = ProfessionalViewSet()
                view.request = type('R', (), {'data': {}, 'query_params': {}, 'multi_branch_enabled': False,
                                              'branch_denied': False, 'active_branch': branch,
                                              'allowed_branch_ids': None})()
                view.perform_create(s)
                results.append(s.instance.professional_id)
            except Exception as exc:  # pragma: no cover - surfaced via assert below
                errors.append(repr(exc))
            finally:
                connection.close()

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        self.assertEqual(len(set(results)), 8, results)
        self.assertEqual(sorted(r for r in results if r.startswith('DOC')), [f'DOC-000{i}' for i in range(1, 5)])
        self.assertEqual(sorted(r for r in results if r.startswith('OPT')), [f'OPT-000{i}' for i in range(1, 5)])
        self.assertEqual(ProfessionalIdSequence.objects.get(prefix='OPT').last_number, 4)


class ProfessionalSignInRequiredTests(APITestCase):
    """Outside the test runner an anonymous request has no client: refused up front, never answered
    from an empty scope (not even the next-id preview)."""

    def test_anonymous_request_is_refused(self):
        from django.test import override_settings
        with override_settings(TENANCY_ANONYMOUS_TENANT_ID=None):
            for res in (self.client.get(URL), self.client.get(URL + 'next-id/?type=DOCTOR'),
                        self.client.post(URL + 'import-legacy/', {'records': []}, format='json'),
                        self.client.post(URL + 'set-rules/', {'email_required': True}, format='json')):
                self.assertEqual(res.status_code, 403, res.content)
                self.assertIn('Sign in', str(res.data))
