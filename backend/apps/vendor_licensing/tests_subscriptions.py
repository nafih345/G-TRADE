"""Windows Local Subscriptions on the vendor cloud (apps/vendor_licensing/subscriptions.py): client
selection from Cloud Client Management, plans of every billing type and edition, the wizard
(preview -> generate), payments and the pending-payment gate, overrides with audit, installations
(limits, additional installations with their own keys, customer requests), duplicate installation
prevention, online activation of additional installations, renew / upgrade / change terms /
suspend / revoke with payments, expiry reminders and grace, the dashboard, drafts, settings and
permissions. Runs under config.settings (cloud); the Windows-side activation of these keys is in
apps/licensing/tests_cloud_subscription_keys.py (Windows settings)."""

import base64
import datetime as dt
import json
from decimal import Decimal

from django.core import mail
from django.test import override_settings
from django.utils import timezone
from rest_framework.test import APIClient

from apps.common import tenancy
from apps.common.models import Tenant
from apps.vendor_licensing import subscriptions, tokens
from apps.vendor_licensing.models import (ClientLicense, ExpiryReminder, LicenseAuditEvent, LicensedClient,
                                          LicenseInstallation, SubscriptionDraft, SubscriptionPayment)
from apps.vendor_licensing.tests import (ALL_MODULES, AUTH, BASE, FP, INSTALL_A, INSTALL_B, KEY_SETTINGS, Fixture,
                                         decode)

INSTALL_C = '5b0c1f7e-cccc-4222-8333-444455556666'
INSTALL_D = '5b0c1f7e-dddd-4222-8333-444455556666'
SALES_ONLY = ['sales', 'inventory', 'reports', 'settings']


def request_code(install_id, fp=None):
    body = json.dumps({'install_id': install_id, 'fp': {'v': 1, 'hashes': fp or FP}}).encode()
    return 'GTR1.' + base64.urlsafe_b64encode(body).decode().rstrip('=')


def actions(lic_id):
    return list(LicenseAuditEvent.objects.filter(licence__lic_id=lic_id).values_list('action', flat=True))


@override_settings(**KEY_SETTINGS)
class Base(Fixture):
    def setUp(self):
        super().setUp()
        subscriptions._last_cycle['at'] = 0.0
        self.shop.owner_name, self.shop.contact_email = 'Meera Nair', 'meera@othershop.example'
        self.shop.contact_phone, self.shop.address, self.shop.country = '+91 98470 00000', 'MG Road, Kochi', 'IN'
        self.shop.save()

    def wl_plan(self, **kw):
        body = {'name': 'Win Pro Yearly', 'billing_cycle': 'YEARLY', 'tier': 'PROFESSIONAL', 'price': '12000.00',
                'tax_label': 'GST', 'tax_percent': '18', 'max_installations': 2, 'max_branches_per_company': 2,
                'storage_gb': None, 'features': {'wholesale_order_status': True, 'multi_branch': True}}
        body.update(kw)
        return self.plan(**body)

    def new_client(self, name='Sunrise Opticals'):
        return LicensedClient.objects.create(client_code=f'CL-T{LicensedClient.objects.count():05d}', name=name,
                                             email='owner@sunrise.example', edition=tokens.WINDOWS_LOCAL)

    def generate(self, plan, *, client=None, expect=201, **kw):
        body = {'plan_id': plan['id'], 'starts_on': kw.pop('starts_on', '2026-01-31'),
                'payment': kw.pop('payment', {'status': 'PAID', 'method': 'BANK_TRANSFER', 'reference': 'UTR1',
                                              'paid_on': '2026-01-31'})}
        if client is not None:
            body['client_id'] = str(client.pk)
        elif 'cloud_tenant_id' not in kw:
            body['client_id'] = str(self.new_client().pk)
        body.update(kw)
        res = self.api.post(f'{BASE}subscriptions/', body, format='json')
        self.assertEqual(res.status_code, expect, res.content)
        return res.data


class PlanAndClientTests(Base):
    def test_billing_types_editions_and_explicit_unlimited(self):
        monthly = self.wl_plan(name='Monthly', billing_cycle='MONTHLY', duration=1, tier='STANDARD')
        yearly = self.wl_plan(name='Yearly')
        life = self.wl_plan(name='Lifetime', billing_cycle='LIFETIME', tier='ENTERPRISE', max_users=None,
                            max_installations=None)
        free = self.wl_plan(name='Free forever', billing_cycle='FREE', duration=0, duration_days=0, price='0')
        free14 = self.wl_plan(name='Free 14 days', billing_cycle='FREE', duration=0, duration_days=14, price='0')
        six = self.wl_plan(name='Six months', billing_cycle='CUSTOM', duration=6, duration_days=0)
        days45 = self.wl_plan(name='45 days', billing_cycle='CUSTOM', duration=0, duration_days=45)
        self.assertEqual(life['tier'], 'ENTERPRISE')
        self.assertIsNone(life['max_users'], 'Unlimited is stored as an explicit null')
        self.assertIsNone(life['max_installations'])
        self.assertEqual(yearly['max_installations'], 2)
        self.assertEqual(six['period'], '6 months')
        self.assertEqual(days45['period'], '45 days')
        self.assertEqual(free['period'], 'Free (no expiry)')
        self.assertEqual(life['duration_days'], 0)
        expected = {monthly['id']: '2026-02-28', yearly['id']: '2027-01-31', life['id']: None, free['id']: None,
                    free14['id']: '2026-02-14', six['id']: '2026-07-31', days45['id']: '2026-03-17'}
        for plan_id, expiry in expected.items():
            res = self.api.post(f'{BASE}subscriptions/preview/', {'plan_id': plan_id, 'starts_on': '2026-01-31',
                                                                  'payment': {'status': 'PAID', 'method': 'CASH'}},
                                format='json')
            self.assertEqual(res.status_code, 200, res.content)
            self.assertEqual(res.data['expires_on'], expiry, plan_id)
        # Rules: a Free plan costs nothing, a custom duration needs a period, editions are configured.
        for bad, field in (({'billing_cycle': 'FREE', 'price': '10'}, 'price'),
                           ({'billing_cycle': 'CUSTOM', 'duration': 0, 'duration_days': 0}, 'duration'),
                           ({'tier': 'PLATINUM'}, 'tier'), ({'features': {'made_up': True}}, 'features')):
            res = self.api.post(f'{BASE}plans/', {**{'name': f'Bad {field}', 'edition': 'WINDOWS_LOCAL',
                                                     'billing_cycle': 'YEARLY', 'price': '0', 'currency': 'INR',
                                                     'max_clients': 0, 'max_companies': 1, 'max_branches': 1,
                                                     'max_users': 1, 'modules': ALL_MODULES}, **bad}, format='json')
            self.assertEqual(res.status_code, 400, (bad, res.content))
            self.assertIn(field, res.data)
        # Editing a plan keeps sold subscriptions' snapshots.
        sold = self.generate(yearly)
        self.api.patch(f'{BASE}plans/{yearly["id"]}/', {'max_users': 50, 'price': '15000'}, format='json')
        lic = ClientLicense.objects.get(pk=sold['id'])
        self.assertEqual(lic.limits['users'], 5)
        self.assertEqual(lic.plan_snapshot['price'], '12000.00')

    def test_select_existing_cloud_client_populates_details_without_duplicates(self):
        from apps.company.models import Company
        with tenancy.use_tenant(self.shop.pk):
            Company.objects.create(name='Other Shop', gstin='32ABCDE1234F1Z5', fiscal_year_start=dt.date(2026, 4, 1),
                                   fiscal_year_end=dt.date(2027, 3, 31))
        res = self.api.get(f'{BASE}clients/picker/', {'search': 'other'})
        self.assertEqual(res.status_code, 200)
        entry = next(e for e in res.data if e['kind'] == 'tenant')
        self.assertEqual((entry['name'], entry['owner_name'], entry['email'], entry['phone'], entry['gstin'],
                          entry['country'], entry['address']),
                         ('Other Shop', 'Meera Nair', 'meera@othershop.example', '+91 98470 00000', '32ABCDE1234F1Z5',
                          'IN', 'MG Road, Kochi'))
        self.assertTrue(entry['registered_on'])
        self.assertNotIn(tenancy.DEFAULT_TENANT_ID, [e['tenant_id'] for e in res.data if e['kind'] == 'tenant'])
        plan = self.wl_plan()
        first = self.generate(plan, cloud_tenant_id=self.shop.pk, installation={'code': INSTALL_A})
        second = self.generate(plan, cloud_tenant_id=self.shop.pk)
        self.assertEqual(first['client']['id'], second['client']['id'], 'the same business is never entered twice')
        client = LicensedClient.objects.get(pk=first['client']['id'])
        self.assertEqual((client.source_tenant_id, client.tenant_id, client.edition, client.email, client.gstin),
                         (self.shop.pk, None, 'WINDOWS_LOCAL', 'meera@othershop.example', '32ABCDE1234F1Z5'))
        # The workspace itself is untouched (a Windows client's data lives on its own PC).
        self.shop.refresh_from_db()
        self.assertFalse(hasattr(self.shop, 'licensed_client') and LicensedClient.objects.filter(tenant=self.shop).exists())
        res = self.api.get(f'{BASE}clients/picker/', {'search': 'other'})
        kinds = [(e['kind'], e['name']) for e in res.data]
        self.assertIn(('client', 'Other Shop'), kinds)
        self.assertNotIn(('tenant', 'Other Shop'), kinds)
        # Client profile: subscriptions, installations, payments, history.
        detail = self.api.get(f'{BASE}clients/{client.pk}/').data
        self.assertEqual(len(detail['licences']), 2)
        self.assertEqual(len(detail['payments']), 2)
        self.assertEqual([i['install_id'] for i in detail['installations']], [INSTALL_A])
        self.assertIn('LICENCE_CREATED', [h['action'] for h in detail['history']])
        self.assertEqual(detail['gstin'], '32ABCDE1234F1Z5')
        self.assertEqual(self.api.post(f'{BASE}subscriptions/', {'plan_id': plan['id'],
                                                                 'cloud_tenant_id': tenancy.DEFAULT_TENANT_ID,
                                                                 'payment': {'status': 'PAID', 'method': 'CASH'}},
                                       format='json').status_code, 400)


class WizardTests(Base):
    def test_generate_signed_key_bound_to_installation_with_snapshot(self):
        plan = self.wl_plan(modules=SALES_ONLY + ['wholesale'])
        out = self.generate(plan, installation={'code': request_code(INSTALL_A), 'name': 'Front desk',
                                                'device_name': 'SHOP-PC1', 'installed_on': '2026-01-20'},
                            payment={'status': 'PAID', 'method': 'UPI', 'reference': 'UPI-77', 'discount': '2000',
                                     'paid_on': '2026-01-31'})
        self.assertEqual(out['install_id'], INSTALL_A)
        self.assertEqual(out['installed_on'], '2026-01-20', 'installation date is not the start date')
        self.assertEqual(out['starts_on'], '2026-01-31')
        p = decode(out['key'])
        self.assertEqual((p['edition'], p['install_id'], p['binding'], p['tier'], p['client']['id']),
                         ('WINDOWS_LOCAL', INSTALL_A, 'INSTALLATION', 'PROFESSIONAL', out['client']['client_code']))
        self.assertEqual(p['lic_id'], out['lic_id'])
        self.assertEqual(sorted(p['modules']), sorted(SALES_ONLY + ['wholesale']))
        self.assertEqual(p['limits']['branches_per_company'], 2)
        self.assertEqual(p['features'], {'wholesale_order_status': True, 'multi_branch': True})
        self.assertEqual(p['expires_on'], '2027-01-31')
        self.assertTrue(p['fp']['hashes'])
        pay = out['payment']
        self.assertEqual((pay['plan_price'], pay['discount'], pay['tax_amount'], pay['total'], pay['amount_paid']),
                         ('12000.00', '2000.00', '1800.00', '11800.00', '11800.00'))
        self.assertEqual(ClientLicense.objects.get(pk=out['id']).payment_status, 'PAID')
        self.assertTrue({'LICENCE_CREATED', 'PAYMENT_RECORDED'} <= set(actions(out['lic_id'])))
        # The private key never leaves the server.
        catalog = self.api.get(f'{BASE}catalog/').content
        self.assertNotIn(b'PRIVATE', catalog)
        self.assertNotIn(b'private_key', catalog)

    def test_pending_payment_needs_trial_or_exception(self):
        plan = self.wl_plan(trial_days=14)
        client = self.new_client()
        res = self.api.post(f'{BASE}subscriptions/', {'plan_id': plan['id'], 'client_id': str(client.pk),
                                                      'payment': {'status': 'PENDING'}}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.data['code'], 'payment_pending')
        self.assertFalse(ClientLicense.objects.filter(client=client).exists())
        exc = self.generate(plan, client=client, payment={'status': 'PENDING'},
                            payment_exception={'kind': 'EXCEPTION', 'reason': 'Paying by cheque next week'})
        self.assertIn('PAYMENT_EXCEPTION_APPROVED', actions(exc['lic_id']))
        self.assertEqual(exc['payment_status'], 'PENDING')
        trial = self.generate(plan, payment={'status': 'PENDING'}, trial={'enabled': True})
        self.assertTrue(trial['is_trial'])
        self.assertEqual(trial['expires_on'], '2026-02-14')
        self.assertTrue(decode(trial['key'])['trial'])
        self.assertIn('EXPIRY_OVERRIDDEN', actions(trial['lic_id']))
        free = self.generate(self.wl_plan(name='Free', billing_cycle='FREE', duration=0, duration_days=0, price='0'),
                             payment={})
        self.assertEqual(free['payment']['status'], 'COMPLIMENTARY')
        self.assertTrue(free['lifetime'])
        self.assertIsNone(decode(free['key'])['valid_until'])

    def test_overrides_need_a_reason_and_are_audited(self):
        plan = self.wl_plan()
        body = {'terms': {'limits': {'users': 25, 'installations': None}, 'tier': 'ENTERPRISE',
                          'modules': SALES_ONLY, 'features': {'multi_branch': False},
                          'expires_on': '2027-03-31'}}
        self.generate(plan, expect=400, **body)
        out = self.generate(plan, override_reason='Negotiated enterprise deal', **body)
        p = decode(out['key'])
        self.assertEqual((p['limits']['users'], p['tier'], p['expires_on']), (25, 'ENTERPRISE', '2027-03-31'))
        self.assertIsNone(ClientLicense.objects.get(pk=out['id']).limits['installations'], 'explicitly unlimited')
        self.assertEqual(sorted(p['modules']), sorted(SALES_ONLY))
        self.assertFalse(p['features']['multi_branch'])
        self.assertEqual((p['limits']['branches_total'], p['limits']['branches_per_company']), (1, 1),
                         'Multi-Branch off caps the branch limits at 1')
        self.assertTrue({'EXPIRY_OVERRIDDEN', 'TERMS_OVERRIDDEN'} <= set(actions(out['lic_id'])))
        ev = LicenseAuditEvent.objects.get(licence_id=out['id'], action='EXPIRY_OVERRIDDEN')
        self.assertEqual((ev.reason, ev.details['computed'], ev.details['chosen']),
                         ('Negotiated enterprise deal', '2027-01-31', '2027-03-31'))

    def test_drafts_save_resume_discard_and_convert(self):
        plan = self.wl_plan()
        client = self.new_client()
        res = self.api.post(f'{BASE}drafts/', {'data': {'client_id': str(client.pk), 'plan_id': plan['id'],
                                                        'step': 3}}, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        draft_id = res.data['id']
        self.assertEqual(self.api.patch(f'{BASE}drafts/{draft_id}/', {'data': {'client_id': str(client.pk), 'step': 5}},
                                        format='json').data['data']['step'], 5)
        self.assertEqual(len(self.api.get(f'{BASE}drafts/').data), 1)
        self.assertFalse(ClientLicense.objects.filter(client=client).exists(), 'a draft issues nothing')
        out = self.generate(plan, client=client, draft_id=draft_id)
        d = SubscriptionDraft.objects.get(pk=draft_id)
        self.assertEqual((d.status, str(d.licence_id)), ('CONVERTED', out['id']))
        other = self.api.post(f'{BASE}drafts/', {'data': {'step': 1}}, format='json').data['id']
        self.assertEqual(self.api.delete(f'{BASE}drafts/{other}/').status_code, 204)
        self.assertEqual(SubscriptionDraft.objects.get(pk=other).status, 'DISCARDED', 'kept, not deleted')
        self.assertEqual(self.api.get(f'{BASE}drafts/').data, [])


class PaymentTests(Base):
    def test_amounts_inclusive_exclusive_and_rounding(self):
        a = subscriptions.payment_amounts('1000', '100', '18', False)
        self.assertEqual((a['tax_amount'], a['total']), (Decimal('162.00'), Decimal('1062.00')))
        b = subscriptions.payment_amounts('1180', '0', '18', True)
        self.assertEqual((b['tax_amount'], b['total']), (Decimal('180.00'), Decimal('1180.00')))
        c = subscriptions.payment_amounts('999.99', '0.01', '5', False)
        self.assertEqual(c['tax_amount'], Decimal('49.999').quantize(Decimal('0.01')))
        for args in (('-1',), ('100', '101'), ('100', '0', '101')):
            with self.assertRaises(subscriptions.LicenceError):
                subscriptions.payment_amounts(*args)

    def test_payment_lifecycle_and_history(self):
        plan = self.wl_plan()
        out = self.generate(plan, payment={'status': 'PARTIAL', 'amount_paid': '5000', 'method': 'CASH',
                                           'paid_on': '2026-01-31'})
        pid = out['payment']['id']
        self.assertEqual(self.api.patch(f'{BASE}payments/{pid}/', {'status': 'PAID', 'amount_paid': '9000'},
                                        format='json').status_code, 400, 'Paid means the full amount')
        res = self.api.patch(f'{BASE}payments/{pid}/', {'status': 'PAID', 'reference': 'UTR-9'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(res.data['amount_paid'], '14160.00')
        self.assertEqual(self.api.patch(f'{BASE}payments/{pid}/', {'status': 'REFUNDED'}, format='json').status_code, 400)
        res = self.api.patch(f'{BASE}payments/{pid}/', {'status': 'REFUNDED', 'reason': 'Customer cancelled'},
                             format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(ClientLicense.objects.get(pk=out['id']).payment_status, 'REFUNDED')
        self.assertEqual(self.api.patch(f'{BASE}payments/{pid}/', {'status': 'PAID'}, format='json').status_code, 400)
        extra = self.api.post(f'{BASE}licences/{out["id"]}/payments/', {'kind': 'OTHER', 'plan_price': '500',
                                                                       'tax_percent': '0', 'status': 'PAID',
                                                                       'method': 'CASH'}, format='json')
        self.assertEqual(extra.status_code, 201, extra.content)
        rows = self.api.get(f'{BASE}payments/', {'licence': out['id']}).data
        self.assertEqual(len(rows), 2)
        self.assertEqual([a for a in actions(out['lic_id']) if a.startswith('PAYMENT')].count('PAYMENT_UPDATED'), 2)


class InstallationTests(Base):
    def test_limits_additional_installations_release_and_resign(self):
        plan = self.wl_plan(max_installations=2)
        out = self.generate(plan, installation={'code': INSTALL_A})
        lic_url = f'{BASE}licences/{out["id"]}/installations/'
        res = self.api.post(lic_url, {'installation': request_code(INSTALL_B), 'name': 'Billing counter',
                                      'device_name': 'SHOP-PC2', 'installed_on': '2026-02-01'}, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        self.assertEqual(res.data['installation_kind'], 'ADDITIONAL')
        pb = decode(res.data['installation_key'])
        self.assertEqual((pb['lic_id'], pb['install_id'], pb['rev']), (out['lic_id'], INSTALL_B, out['revision']))
        self.assertEqual(pb['modules'], decode(out['key'])['modules'])
        res = self.api.post(lic_url, {'installation': INSTALL_C}, format='json')
        self.assertEqual((res.status_code, res.data['code']), (409, 'installation_limit'))
        self.assertEqual(self.api.post(lic_url, {'installation': INSTALL_B}, format='json').status_code, 400)
        listing = self.api.get(lic_url).data
        self.assertEqual((listing['limit'], listing['used']), (2, 2))
        b = LicenseInstallation.objects.get(install_id=INSTALL_B)
        self.assertEqual(self.api.post(f'{BASE}installations/{b.pk}/release/', {'reason': 'PC replaced'},
                                       format='json').status_code, 200)
        res = self.api.post(lic_url, {'installation': INSTALL_C}, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        # Renewal re-signs the primary key and every approved additional installation with the new revision.
        renewed = self.api.post(f'{BASE}licences/{out["id"]}/renew/', {'periods': 1, 'confirm': True,
                                                                         'reason': 'Renewal'}, format='json').data
        c = LicenseInstallation.objects.get(install_id=INSTALL_C, status='APPROVED')
        pc = decode(c.key_token)
        self.assertEqual((pc['rev'], pc['expires_on'], pc['install_id']),
                         (renewed['revision'], renewed['expires_on'], INSTALL_C))
        self.assertEqual(LicenseInstallation.objects.get(pk=b.pk).revision, out['revision'], 'released: not re-signed')
        key = self.api.post(f'{BASE}installations/{c.pk}/key/', {}, format='json')
        self.assertEqual(key.data['key'], c.key_token)
        self.assertIn('KEY_COPIED', actions(out['lic_id']))

    def test_one_installation_belongs_to_one_client(self):
        plan = self.wl_plan()
        self.generate(plan, installation={'code': INSTALL_A})
        res = self.api.post(f'{BASE}subscriptions/', {'plan_id': plan['id'], 'client_id': str(self.new_client('B').pk),
                                                      'installation': {'code': INSTALL_A},
                                                      'payment': {'status': 'PAID', 'method': 'CASH'}}, format='json')
        self.assertEqual((res.status_code, res.data['code']), (409, 'installation_in_use'))
        other = self.generate(plan)
        res = self.api.post(f'{BASE}licences/{other["id"]}/bind/', {'installation': INSTALL_A}, format='json')
        self.assertEqual(res.status_code, 409)
        # The same client's next subscription may take over its own installation.
        same = ClientLicense.objects.get(install_id=INSTALL_A).client
        self.generate(plan, client=same, installation={'code': INSTALL_A})

    def test_customer_request_dedupe_approve_and_reject(self):
        plan = self.wl_plan(max_installations=1)
        out = self.generate(plan)   # no installation yet
        anon = APIClient()
        body = {'request_code': request_code(INSTALL_A), 'business_name': 'Sunrise Opticals',
                'email': 'owner@sunrise.example', 'reference': out['lic_id'], 'device_name': 'SHOP-PC1'}
        r1 = anon.post(f'{AUTH}installation-request', body, format='json')
        self.assertEqual(r1.status_code, 201, r1.content)
        r2 = anon.post(f'{AUTH}installation-request', {**body, 'message': 'second try'}, format='json')
        self.assertEqual(r2.json()['request_id'], r1.json()['request_id'], 'one pending request per installation')
        self.assertNotIn('client', r1.json())
        self.assertEqual(anon.post(f'{AUTH}installation-request', {**body, 'email': 'x'}, format='json').status_code, 400)
        pending = self.api.get(f'{BASE}installation-requests/').data
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]['client_id'], out['client']['id'], 'matched by the Subscription ID')
        rid = pending[0]['id']
        res = self.api.post(f'{BASE}installation-requests/{rid}/approve/', {'licence_id': out['id'],
                                                                           'installed_on': '2026-02-02'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(res.data['installation_kind'], 'PRIMARY')
        self.assertEqual((res.data['install_id'], res.data['install_device'], res.data['installed_on']),
                         (INSTALL_A, 'SHOP-PC1', '2026-02-02'))
        self.assertEqual(decode(res.data['key'])['install_id'], INSTALL_A)
        self.assertEqual(anon.post(f'{AUTH}installation-request', body, format='json').status_code, 409)
        # A second PC beyond the limit cannot be approved; it can be rejected (kept, with reason).
        r3 = anon.post(f'{AUTH}installation-request', {**body, 'request_code': request_code(INSTALL_B)}, format='json')
        rid3 = r3.json()['request_id']
        res = self.api.post(f'{BASE}installation-requests/{rid3}/approve/', {'licence_id': out['id']}, format='json')
        self.assertEqual((res.status_code, res.data['code']), (409, 'installation_limit'))
        self.assertEqual(self.api.post(f'{BASE}installation-requests/{rid3}/reject/', {}, format='json').status_code, 400)
        res = self.api.post(f'{BASE}installation-requests/{rid3}/reject/', {'reason': 'Over the plan limit'},
                            format='json')
        self.assertEqual(res.data['status'], 'REJECTED')
        self.assertEqual(self.api.get(f'{BASE}installation-requests/', {'status': 'ALL'}).data[0]['status'], 'REJECTED')

    def test_additional_installation_activates_and_checks_in_online(self):
        plan = self.wl_plan(max_installations=3)
        out = self.generate(plan, installation={'code': INSTALL_A})
        add = self.api.post(f'{BASE}licences/{out["id"]}/installations/', {'installation': INSTALL_B}, format='json').data
        anon = APIClient()
        res = anon.post(f'{AUTH}activate', {'key': add['installation_key'], 'install_id': INSTALL_B}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(decode(res.json()['license'])['install_id'], INSTALL_B)
        res = anon.post(f'{AUTH}activate', {'key': add['installation_key'], 'install_id': INSTALL_C}, format='json')
        self.assertNotEqual(res.status_code, 200, 'a key works only on its own installation')
        self.api.post(f'{BASE}licences/{out["id"]}/suspend/', {'reason': 'Unpaid invoice'}, format='json')
        res = anon.post(f'{AUTH}checkin', {'lic_id': out['lic_id'], 'install_id': INSTALL_B}, format='json')
        self.assertEqual(res.status_code, 200)
        self.assertEqual(decode(res.json()['license'])['status'], 'SUSPENDED', 'suspension reaches every installation')
        self.assertIsNotNone(LicenseInstallation.objects.get(install_id=INSTALL_B).activated_at)


class LifecycleTests(Base):
    def test_renew_upgrade_change_terms_suspend_revoke_with_payments_and_audit(self):
        plan = self.wl_plan(name='Monthly', billing_cycle='MONTHLY')
        bigger = self.wl_plan(name='Enterprise Yearly', tier='ENTERPRISE', max_users=50, price='30000')
        out = self.generate(plan, installation={'code': INSTALL_A})
        url = f'{BASE}licences/{out["id"]}/'
        res = self.api.post(url + 'renew/', {'periods': 1, 'confirm': True, 'reason': 'Renewal',
                                             'payment': {'status': 'PENDING'}}, format='json')
        self.assertEqual((res.status_code, res.data['code']), (400, 'payment_pending'))
        res = self.api.post(url + 'renew/', {'periods': 2, 'confirm': True, 'reason': 'Renewal',
                                             'payment': {'status': 'PAID', 'method': 'CASH', 'plan_price': '24000'}},
                            format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(res.data['payment']['kind'], 'RENEWAL')
        res = self.api.post(url + 'change-plan/', {'plan_id': bigger['id'], 'confirm': True, 'reason': 'Upgrade',
                                                   'payment': {'status': 'PAID', 'method': 'CARD'}}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(res.data['payment']['kind'], 'UPGRADE')
        self.assertEqual(decode(res.data['key'])['tier'], 'ENTERPRISE')
        preview = self.api.post(url + 'change-terms/', {'terms': {'tier': 'ENTERPRISE', 'limits': {'users': 80,
                                                                                                    'branches': 9},
                                                                  'modules': SALES_ONLY}}, format='json')
        self.assertEqual(preview.status_code, 200, preview.content)
        labels = [c['label'] for c in preview.data['preview']['changes']]
        self.assertIn('Named users', labels)
        self.assertIn('Modules removed', labels)
        self.assertEqual(self.api.post(url + 'change-terms/', {'terms': {'limits': {'users': 80}}, 'confirm': True},
                                       format='json').status_code, 400, 'confirmed changes need a reason')
        res = self.api.post(url + 'change-terms/', {'terms': {'tier': 'ENTERPRISE', 'limits': {'users': 80},
                                                              'modules': SALES_ONLY}, 'confirm': True,
                                                    'reason': 'Added seats'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        p = decode(res.data['key'])
        self.assertEqual((p['limits']['users'], sorted(p['modules']), p['tier']), (80, sorted(SALES_ONLY), 'ENTERPRISE'))
        self.assertTrue(p['features'].get('wholesale_order_status') in (False, None),
                        'a feature of a removed module is switched off')
        self.assertEqual(decode(self.api.post(url + 'suspend/', {'reason': 'Unpaid'}, format='json').data['key'])['status'],
                         'SUSPENDED')
        self.assertEqual(decode(self.api.post(url + 'reactivate/', {'reason': 'Paid'}, format='json').data['key'])['status'],
                         'ACTIVE')
        res = self.api.post(url + 'revoke/', {'reason': 'Contract ended', 'confirm_lic_id': out['lic_id']}, format='json')
        self.assertEqual(decode(res.data['key'])['status'], 'REVOKED')
        crl = APIClient().get(f'{AUTH}crl').json()['crl']
        from apps.licensing import licfmt
        body = json.loads(base64.urlsafe_b64decode(crl.split('.')[1] + '=' * (-len(crl.split('.')[1]) % 4)))
        self.assertIn(out['lic_id'], [r['lic_id'] for r in body['revoked']])
        self.assertTrue(licfmt)  # wire format shared with Windows
        self.assertTrue({'RENEWED', 'PLAN_UPGRADED', 'TERMS_CHANGED', 'LICENCE_SUSPENDED', 'LICENCE_REACTIVATED',
                         'LICENCE_REVOKED', 'PAYMENT_RECORDED'} <= set(actions(out['lic_id'])))
        self.assertEqual(SubscriptionPayment.objects.filter(licence_id=out['id']).count(), 3)

    @override_settings(EMAIL_BACKEND='django.core.mail.backends.locmem.EmailBackend')
    def test_expiry_reminders_grace_and_lifetime_exclusion(self):
        today = timezone.localdate()
        plan = self.wl_plan(name='Monthly', billing_cycle='MONTHLY', grace_days=7)
        soon = self.generate(plan, starts_on=(today - dt.timedelta(days=26)).isoformat())     # ends in ~3-5 days
        lapsed = self.generate(plan, starts_on=(today - dt.timedelta(days=33)).isoformat())   # ended a few days ago
        gone = self.generate(plan, starts_on=(today - dt.timedelta(days=60)).isoformat())     # past grace
        life = self.generate(self.wl_plan(name='Life', billing_cycle='LIFETIME'))
        out = subscriptions.run_expiry_cycle(today, force=True, email=False)
        self.assertEqual((out['UPCOMING'], out['EXPIRED'], out['GRACE_ENDED']), (1, 2, 1))
        self.assertEqual(ExpiryReminder.objects.get(licence_id=soon['id']).threshold_days, 7)
        self.assertFalse(ExpiryReminder.objects.filter(licence_id=life['id']).exists())
        again = subscriptions.run_expiry_cycle(today, force=True, email=False)
        self.assertEqual((again['UPCOMING'], again['EXPIRED'], again['GRACE_ENDED']), (0, 0, 0), 'one notice each')
        self.assertIn('LICENCE_EXPIRED', actions(lapsed['lic_id']))
        self.assertIn('GRACE_PERIOD_ENDED', actions(gone['lic_id']))
        self.assertTrue(ClientLicense.objects.filter(pk=gone['id']).exists(), 'expired data is kept')
        lic = ClientLicense.objects.get(pk=lapsed['id'])
        self.assertTrue(self.api.get(f'{BASE}licences/{lic.pk}/').data['in_grace'])
        # Renewal: a new expiry date starts a fresh set of notices; e-mails go out when switched on.
        self.api.post(f'{BASE}licences/{soon["id"]}/renew/', {'periods': 1, 'confirm': True, 'reason': 'r'}, format='json')
        self.api.patch(f'{BASE}settings/', {'reminder_days': [60, 45]}, format='json')
        out = subscriptions.run_expiry_cycle(today, force=True, email=True)
        self.assertEqual(out['UPCOMING'], 1)
        self.assertEqual(len(mail.outbox), out['emails']['SENT'])
        self.assertIn(soon['lic_id'], mail.outbox[0].subject)

    def test_dashboard_counts_revenue_and_pending(self):
        today = timezone.localdate()
        plan = self.wl_plan()
        self.generate(plan, starts_on=today.isoformat(),
                      payment={'status': 'PAID', 'method': 'CASH', 'paid_on': today.isoformat()})
        self.generate(plan, starts_on=today.isoformat(), payment={'status': 'PARTIAL', 'amount_paid': '1000',
                                                                  'method': 'CASH', 'paid_on': today.isoformat()})
        self.generate(plan, starts_on=today.isoformat(), payment={'status': 'PENDING'}, trial={'enabled': True,
                                                                                            'days': 10})
        self.generate(self.wl_plan(name='Free', billing_cycle='FREE', duration=0, price='0'), payment={},
                      starts_on=today.isoformat())
        sus = self.generate(self.wl_plan(name='Life', billing_cycle='LIFETIME'), starts_on=today.isoformat())
        self.api.post(f'{BASE}licences/{sus["id"]}/suspend/', {'reason': 'Dispute'}, format='json')
        APIClient().post(f'{AUTH}installation-request', {'request_code': INSTALL_D, 'business_name': 'X',
                                                         'email': 'x@x.example'}, format='json')
        d = self.api.get(f'{BASE}dashboard/').data
        c = d['counts']
        self.assertEqual((c['active'], c['trial'], c['free'], c['suspended']), (4, 1, 1, 1))
        self.assertEqual(d['pending_installation_requests'], 1)
        self.assertEqual(d['pending_payments']['count'], 2)
        self.assertEqual(d['revenue']['month']['INR'], '15160.00')
        self.assertEqual(d['pending_payments']['due']['INR'], str(Decimal('14160.00') * 2 - Decimal('1000')))
        self.assertGreaterEqual(d['clients_total'], 5)


class SettingsAndPermissionTests(Base):
    def test_settings_editions_and_reminders(self):
        res = self.api.patch(f'{BASE}settings/', {'tiers': [{'key': 'STANDARD', 'label': 'Standard'},
                                                            {'key': 'PREMIUM', 'label': 'Premium'}],
                                                  'reminder_days': [10, 3], 'default_grace_days': 5}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(self.api.get(f'{BASE}catalog/').data['tiers'], ['STANDARD', 'PREMIUM'])
        self.assertEqual(self.wl_plan(name='Premium', tier='PREMIUM')['tier'], 'PREMIUM')
        res = self.api.patch(f'{BASE}settings/', {'tiers': [{'key': 'STANDARD', 'label': 'Standard'}]}, format='json')
        self.assertEqual(res.status_code, 400, 'an edition used by an active plan cannot disappear')
        self.assertEqual(self.api.patch(f'{BASE}settings/', {'reminder_days': [0]}, format='json').status_code, 400)
        self.assertIn('SETTINGS_UPDATED', LicenseAuditEvent.objects.values_list('action', flat=True))

    def test_only_the_platform_owner_and_re_auth(self):
        for name in ('shopowner', 't1admin'):
            api = self.login(name)
            for url in ('dashboard/', 'clients/picker/', 'payments/', 'installation-requests/', 'settings/', 'drafts/'):
                self.assertEqual(api.get(f'{BASE}{url}').status_code, 403, (name, url))
        anon = APIClient()
        self.assertEqual(anon.get(f'{BASE}dashboard/').status_code, 401)
        self.assertEqual(anon.patch(f'{BASE}settings/', {'reminder_days': [5]}, format='json').status_code, 401)
