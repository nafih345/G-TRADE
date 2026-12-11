"""Release service endpoints.

Public (no account; an installation identifies itself only by a random token it generated):
    GET  /api/updates/v1/latest?channel=stable&version=1.0.0   -> {manifest, release} (signed, unchanged)
    POST /api/updates/v1/report   {token, version, build_id, channel, kind, to_version, message}
    GET  /api/updates/v1/health

Super Admin console (IsPlatformAdmin): /api/superadmin/releases/
    GET  dashboard/                  counts for the Software Updates page
    GET  releases/  POST releases/   list / publish a vendor-signed manifest (verified here)
    POST releases/<id>/pause|resume|withdraw   {reason}
    GET  installations/             GET installations/<id>/events/
"""

from rest_framework import permissions, status
from rest_framework.response import Response
from rest_framework.throttling import SimpleRateThrottle
from rest_framework.views import APIView

from apps.common.permissions import IsPlatformAdmin

from . import manifest as mf
from . import service
from .models import Installation, Release

MAX_BODY = 16 * 1024


class ReleaseServiceThrottle(SimpleRateThrottle):
    scope = 'release_service'

    def get_cache_key(self, request, view):
        return self.cache_format % {'scope': self.scope, 'ident': self.get_ident(request)}


class _Public(APIView):
    authentication_classes = []
    permission_classes = [permissions.AllowAny]
    throttle_classes = [ReleaseServiceThrottle]


def release_summary(r: Release) -> dict:
    return {
        'id': str(r.id), 'release_id': r.release_id, 'version': r.version, 'build_id': r.build_id,
        'channel': r.channel, 'edition': r.edition, 'title': r.title, 'notes': r.notes,
        'released_at': r.released_at.isoformat(), 'min_supported_version': r.min_supported_version,
        'requires_migrations': r.requires_migrations, 'migration_count': r.migration_count,
        'package_url': r.package_url, 'package_sha256': r.package_sha256, 'package_size': r.package_size,
        'key_id': r.key_id, 'status': r.status, 'status_reason': r.status_reason,
        'published_by': r.published_by, 'published_at': r.published_at.isoformat(),
    }


class LatestView(_Public):
    def get(self, request):
        channel = request.query_params.get('channel', 'stable')
        if channel not in mf.CHANNELS:
            return Response({'detail': 'unknown channel'}, status=400)
        r = service.latest(channel)
        return Response({'manifest': r.signed_manifest if r else None, 'release': release_summary(r) if r else None})


class ReportView(_Public):
    def post(self, request):
        if len(request.body or b'') > MAX_BODY:
            return Response({'detail': 'request too large'}, status=413)
        d = request.data if isinstance(request.data, dict) else {}
        token = d.get('token')
        if not service.valid_token(token):
            return Response({'detail': 'installation token required'}, status=400)
        kind = str(d.get('kind') or 'CHECK').upper()
        if kind not in service.REPORT_KINDS:
            return Response({'detail': 'unknown report kind'}, status=400)
        version = str(d.get('version') or '')
        try:
            if version:
                mf.parse_version(version)
        except mf.ManifestError:
            return Response({'detail': 'bad version'}, status=400)
        service.record(token, version=version, build_id=str(d.get('build_id') or ''), channel=str(d.get('channel') or 'stable'),
                       kind=kind, to_version=str(d.get('to_version') or ''), message=str(d.get('message') or ''),
                       label=str(d.get('label') or ''))
        return Response({'ok': True})


class HealthView(_Public):
    def get(self, request):
        return Response({'status': 'ok', 'trusted_keys': len(service.trusted_keys())})


class _Admin(APIView):
    permission_classes = [permissions.IsAuthenticated, IsPlatformAdmin]


class DashboardView(_Admin):
    def get(self, request):
        return Response(service.dashboard())


class ReleaseListView(_Admin):
    def get(self, request):
        return Response({'results': [release_summary(r) for r in Release.objects.all()[:200]]})

    def post(self, request):
        blob = (request.data or {}).get('signed_manifest') if isinstance(request.data, dict) else None
        if not isinstance(blob, str) or not blob.strip():
            return Response({'detail': 'Paste the signed release manifest (GTR1…) produced by sign_release.py.'}, status=400)
        try:
            r = service.publish(blob, getattr(request.user, 'username', '') or '')
        except service.PublishError as exc:
            return Response({'detail': str(exc)}, status=400)
        return Response(release_summary(r), status=status.HTTP_201_CREATED)


class ReleaseStateView(_Admin):
    target = None

    def post(self, request, pk):
        r = Release.objects.filter(pk=pk).first()
        if not r:
            return Response({'detail': 'not found'}, status=404)
        if r.status == Release.STATUS_WITHDRAWN:
            return Response({'detail': 'a withdrawn release cannot be changed'}, status=400)
        reason = str((request.data or {}).get('reason') or '')[:300] if isinstance(request.data, dict) else ''
        if self.target in (Release.STATUS_PAUSED, Release.STATUS_WITHDRAWN) and not reason.strip():
            return Response({'detail': 'Give a reason (shown in the release history).'}, status=400)
        r.status, r.status_reason = self.target, reason
        r.save(update_fields=['status', 'status_reason', 'updated_at'])
        return Response(release_summary(r))


def installation_summary(i: Installation) -> dict:
    return {
        'id': str(i.id), 'label': i.label, 'channel': i.channel, 'installed_version': i.installed_version,
        'installed_build_id': i.installed_build_id, 'first_seen_at': i.first_seen_at.isoformat(),
        'last_check_at': i.last_check_at.isoformat(), 'last_status': i.last_status,
        'last_status_version': i.last_status_version,
        'last_status_at': i.last_status_at.isoformat() if i.last_status_at else None,
        'last_error': i.last_error, 'success_count': i.success_count, 'failure_count': i.failure_count,
    }


class InstallationListView(_Admin):
    def get(self, request):
        return Response({'results': [installation_summary(i) for i in Installation.objects.all()[:500]]})


class InstallationEventsView(_Admin):
    def get(self, request, pk):
        i = Installation.objects.filter(pk=pk).first()
        if not i:
            return Response({'detail': 'not found'}, status=404)
        return Response({'installation': installation_summary(i), 'results': [
            {'kind': e.kind, 'from_version': e.from_version, 'to_version': e.to_version, 'message': e.message, 'at': e.at.isoformat()}
            for e in i.events.all()[:200]]})
