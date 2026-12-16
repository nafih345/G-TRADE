"""Windows Local Subscriptions console API (cloud vendor console): /api/superadmin/licensing/...

    GET   dashboard/                                 counts, revenue, pending, expiring soon, reminders
    GET   settings/            PATCH settings/       customer editions, reminder days, grace, e-mail
    GET   clients/picker/?search=                    existing clients (Windows Local + Cloud workspaces)
    POST  subscriptions/preview/                     wizard review: final terms, expiry, payment amounts
    POST  subscriptions/                             wizard "Generate License" (licence + payment + audit)
    GET   drafts/              POST drafts/          saved wizards
    GET   drafts/<id>/  PATCH drafts/<id>/  DELETE drafts/<id>/ (discarded, kept)
    GET   payments/?status=&client=&licence=&search=
    POST  licences/<id>/payments/                    record a payment
    PATCH payments/<id>/                             paid / part paid / refunded / reference (reason)
    POST  licences/<id>/change-terms/                {terms, confirm, reason}  edition / modules / limits
    GET   licences/<id>/installations/   POST …      register an installation (pre-registration)
    POST  installations/<id>/release/                {reason}
    GET   installation-requests/?status=PENDING
    POST  installation-requests/<id>/approve/        {licence_id, name?, device_name?, installed_on?}
    POST  installation-requests/<id>/reject/         {reason}
    GET   reminders/           POST expiry/run/      expiry notices; run the expiry check now
Platform owner only (IsPlatformAdmin); writes are SENSITIVE_WRITES (password re-check) and audited.
"""
from django.db import transaction
from django.db.models import Q
from django.shortcuts import get_object_or_404
from rest_framework import status
from rest_framework.response import Response

from . import service, subscriptions, tokens
from .models import (ClientLicense, ExpiryReminder, LicenseInstallation, SubscriptionDraft, SubscriptionPayment)
from .serializers import LicenceSerializer, key_available
from .views import _Console, _LicenceAction, _ip, _licence, _terms


class DashboardView(_Console):
    def get(self, request):
        return Response(subscriptions.dashboard())


class SettingsView(_Console):
    def get(self, request):
        return Response(subscriptions.settings_data())

    def patch(self, request):
        return self.run(lambda: Response(subscriptions.update_settings(
            request.data, actor=request.user.username, ip=_ip(request))))


class ClientPickerView(_Console):
    def get(self, request):
        return Response(service._jsonable(subscriptions.client_picker(request.query_params.get('search') or '')))


def _licence_reply(lic, extra=None):
    lic = _licence(lic.pk)
    data = LicenceSerializer(lic).data
    if key_available(lic):
        data['key'] = lic.key_token
    return {**data, **(extra or {})}


class SubscriptionPreviewView(_Console):
    def post(self, request):
        return self.run(lambda: Response(subscriptions.proposal_json(subscriptions.proposal(request.data))))


class SubscriptionCreateView(_Console):
    def post(self, request):
        def go():
            out = subscriptions.create_subscription(request.data, actor=request.user.username, ip=_ip(request))
            return Response(_licence_reply(out['licence'], {'payment': service._jsonable(subscriptions.payment_dict(out['payment']))}),
                            status=status.HTTP_201_CREATED)
        return self.run(go)


class DraftListView(_Console):
    def get(self, request):
        qs = SubscriptionDraft.objects.all()
        st = (request.query_params.get('status') or SubscriptionDraft.DRAFT).upper()
        if st != 'ALL':
            qs = qs.filter(status=st)
        return Response(service._jsonable([subscriptions.draft_dict(d) for d in qs[:200]]))

    def post(self, request):
        return self.run(lambda: Response(service._jsonable(subscriptions.draft_dict(subscriptions.save_draft(
            request.data.get('data'), actor=request.user.username, ip=_ip(request)), with_data=True)),
            status=status.HTTP_201_CREATED))


class DraftDetailView(_Console):
    def get(self, request, pk):
        return Response(service._jsonable(subscriptions.draft_dict(get_object_or_404(SubscriptionDraft, pk=pk),
                                                                   with_data=True)))

    def patch(self, request, pk):
        draft = get_object_or_404(SubscriptionDraft, pk=pk)
        return self.run(lambda: Response(service._jsonable(subscriptions.draft_dict(subscriptions.save_draft(
            request.data.get('data'), actor=request.user.username, draft=draft, ip=_ip(request)), with_data=True))))

    def delete(self, request, pk):
        draft = get_object_or_404(SubscriptionDraft, pk=pk)

        def go():
            subscriptions.discard_draft(draft, actor=request.user.username, ip=_ip(request))
            return Response(status=status.HTTP_204_NO_CONTENT)
        return self.run(go)


class PaymentListView(_Console):
    def get(self, request):
        p = request.query_params
        qs = SubscriptionPayment.objects.select_related('licence', 'client')
        if p.get('status'):
            qs = qs.filter(status__in=[s.strip().upper() for s in p['status'].split(',')])
        if p.get('client'):
            qs = qs.filter(client_id=p['client'])
        if p.get('licence'):
            qs = qs.filter(licence_id=p['licence'])
        if p.get('edition'):
            qs = qs.filter(licence__edition=p['edition'].upper())
        q = (p.get('search') or '').strip()
        if q:
            qs = qs.filter(Q(client__name__icontains=q) | Q(client__client_code__icontains=q)
                           | Q(licence__lic_id__icontains=q) | Q(reference__icontains=q))
        return Response(service._jsonable([subscriptions.payment_dict(r) for r in qs[:500]]))


class LicencePaymentsView(_LicenceAction):
    def get(self, request, pk):
        lic = _licence(pk)
        return Response(service._jsonable([subscriptions.payment_dict(r)
                                           for r in lic.payments.select_related('licence', 'client')]))

    def act(self, request, lic, d, actor, ip):
        payment = subscriptions.clean_payment(d, defaults=subscriptions.plan_payment_defaults(lic.plan))
        row = subscriptions.record_payment(lic, payment, actor=actor, ip=ip)
        return Response(service._jsonable(subscriptions.payment_dict(row)), status=status.HTTP_201_CREATED)


class PaymentDetailView(_Console):
    def patch(self, request, pk):
        row = get_object_or_404(SubscriptionPayment.objects.select_related('licence', 'client'), pk=pk)
        return self.run(lambda: Response(service._jsonable(subscriptions.payment_dict(subscriptions.update_payment(
            row, request.data, actor=request.user.username, ip=_ip(request))))))


class ChangeTermsView(_LicenceAction):
    def act(self, request, lic, d, actor, ip):
        out = subscriptions.change_terms(lic, _terms(d.get('terms')) or {}, actor=actor, confirm=self.flag(d, 'confirm'),
                                         reason=str(d.get('reason') or ''), ip=ip)
        return Response(out) if 'licence' not in out else self.done(out['licence'], {'preview': out['preview']})


class LicenceInstallationsView(_LicenceAction):
    def get(self, request, pk):
        lic = _licence(pk)
        return Response(service._jsonable({'limit': lic.installation_limit(),
                                           'used': subscriptions.installation_count(lic),
                                           'installations': subscriptions.installations_of(lic)}))

    def act(self, request, lic, d, actor, ip):
        try:
            install = tokens.parse_installation(str(d.get('installation') or ''))
        except ValueError as exc:
            raise service.LicenceError(str(exc), field='installation')
        kind, lic, row = subscriptions.add_installation(lic, install=install, meta=d, actor=actor, ip=ip)
        extra = {'installation_kind': kind}
        if row is not None and kind == 'ADDITIONAL':
            extra['installation'] = service._jsonable(subscriptions.installation_dict(row))
            extra['installation_key'] = row.key_token
        return Response(_licence_reply(lic, extra), status=status.HTTP_201_CREATED)


class InstallationKeyView(_Console):
    """The signed key of an additional installation (audited copy)."""
    def post(self, request, pk):
        row = get_object_or_404(LicenseInstallation.objects.select_related('licence'), pk=pk)
        if row.status != LicenseInstallation.APPROVED or row.is_primary or not row.key_token:
            return Response({'detail': 'This installation has no key of its own.'}, status=400)
        service.audit('KEY_COPIED', request.user.username, licence=row.licence, ip=_ip(request),
                      revision=row.revision, install_id=row.install_id, installation=str(row.pk))
        return Response({'lic_id': row.licence.lic_id, 'revision': row.revision, 'install_id': row.install_id,
                         'key': row.key_token})


class InstallationReleaseView(_Console):
    def post(self, request, pk):
        row = get_object_or_404(LicenseInstallation.objects.select_related('licence', 'client'), pk=pk)
        return self.run(lambda: Response(service._jsonable(subscriptions.installation_dict(
            subscriptions.release_installation(row, reason=str(request.data.get('reason') or ''),
                                               actor=request.user.username, ip=_ip(request))))))


class InstallationRequestListView(_Console):
    def get(self, request):
        st = (request.query_params.get('status') or LicenseInstallation.PENDING).upper()
        qs = LicenseInstallation.objects.filter(source=LicenseInstallation.CUSTOMER_REQUEST).select_related('licence', 'client')
        if st != 'ALL':
            qs = qs.filter(status=st)
        return Response(service._jsonable([subscriptions.installation_dict(r) for r in qs[:300]]))


class InstallationRequestApproveView(_Console):
    def post(self, request, pk):
        row = get_object_or_404(LicenseInstallation.objects.select_related('client'), pk=pk,
                                source=LicenseInstallation.CUSTOMER_REQUEST)
        lic = get_object_or_404(ClientLicense.objects.select_related('client', 'plan'), pk=request.data.get('licence_id'))

        def go():
            with transaction.atomic():
                kind, lic2, row2 = subscriptions.approve_request(row, lic, meta=request.data,
                                                                 actor=request.user.username, ip=_ip(request))
            extra = {'installation_kind': kind, 'installation': service._jsonable(subscriptions.installation_dict(row2))}
            if kind == 'ADDITIONAL':
                extra['installation_key'] = row2.key_token
            return Response(_licence_reply(lic2, extra))
        return self.run(go)


class InstallationRequestRejectView(_Console):
    def post(self, request, pk):
        row = get_object_or_404(LicenseInstallation.objects.select_related('client'), pk=pk,
                                source=LicenseInstallation.CUSTOMER_REQUEST)
        return self.run(lambda: Response(service._jsonable(subscriptions.installation_dict(
            subscriptions.reject_request(row, reason=str(request.data.get('reason') or ''),
                                         actor=request.user.username, ip=_ip(request))))))


class ReminderListView(_Console):
    def get(self, request):
        qs = ExpiryReminder.objects.select_related('licence__client')
        if request.query_params.get('licence'):
            qs = qs.filter(licence_id=request.query_params['licence'])
        return Response(service._jsonable([subscriptions.reminder_dict(r) for r in qs[:300]]))


class ExpiryRunView(_Console):
    def post(self, request):
        out = subscriptions.run_expiry_cycle(force=True)
        service.audit('EXPIRY_CHECK_RUN', request.user.username, ip=_ip(request), result=out)
        return Response(out)
