"""Release service rules (cloud). The server never signs: it only accepts manifests that verify
against the trusted release keys, and serves them unchanged."""

from __future__ import annotations

import datetime as dt
import hashlib
import os

from django.conf import settings
from django.db import transaction
from django.utils import timezone
from django.utils.dateparse import parse_datetime

from . import manifest as mf
from .models import Installation, Release, UpdateEvent

ACTIVE_DAYS = 30
REPORT_KINDS = set(UpdateEvent.KINDS)


def version_key(v: str) -> int:
    a, b, c = mf.parse_version(v)
    return a * 1_000_000 + b * 1_000 + c


def trusted_keys():
    """Settings override (tests, an emergency key rotation) or the shipped key file."""
    override = getattr(settings, 'RELEASE_TRUSTED_KEYS', None)
    return dict(override) if override is not None else mf.trusted_keys()


class PublishError(ValueError):
    pass


@transaction.atomic
def publish(signed_manifest: str, user_label: str = '') -> Release:
    try:
        p = mf.verify(signed_manifest, trusted_keys())
    except mf.ManifestError as exc:
        raise PublishError(str(exc))
    if Release.objects.filter(release_id=p['release_id']).exists():
        raise PublishError('this release is already published')
    if Release.objects.filter(version=p['version'], channel=p['channel'], edition=p['edition']).exists():
        raise PublishError(f"version {p['version']} is already published on the {p['channel']} channel")
    released = parse_datetime(p['released_at']) or timezone.now()
    if timezone.is_naive(released):
        released = timezone.make_aware(released, dt.timezone.utc)
    db = p['db']
    pkg = p['package']
    return Release.objects.create(
        release_id=p['release_id'], version=p['version'], version_key=version_key(p['version']),
        build_id=p['build_id'], channel=p['channel'], edition=p['edition'], title=p.get('title', '')[:200],
        notes=p.get('notes', ''), released_at=released, min_supported_version=p['min_supported_version'],
        requires_migrations=db['requires_migrations'], migration_count=int(db.get('migration_count') or 0),
        migrations_hash=str(db.get('migrations_hash') or '')[:64], package_url=pkg['url'],
        package_sha256=pkg['sha256'], package_size=pkg['size'], key_id=p['key_id'],
        signed_manifest=signed_manifest.strip(), published_by=user_label[:150],
    )


def latest(channel: str = 'stable', edition: str = 'WINDOWS_LOCAL'):
    """Newest PUBLISHED release an installation on `channel` should see (beta sees stable too)."""
    channels = ['stable', 'beta'] if channel == 'beta' else ['stable']
    return (Release.objects.filter(status=Release.STATUS_PUBLISHED, channel__in=channels, edition=edition)
            .order_by('-version_key', '-published_at').first())


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode('utf-8')).hexdigest()


def valid_token(token) -> bool:
    return isinstance(token, str) and 32 <= len(token) <= 128 and token.isascii()


@transaction.atomic
def record(token: str, *, version: str = '', build_id: str = '', channel: str = 'stable', kind: str = 'CHECK',
           to_version: str = '', message: str = '', label: str = '') -> Installation:
    """An installation's check-in / update outcome. Nothing but versions and short status text."""
    now = timezone.now()
    inst, _ = Installation.objects.select_for_update().get_or_create(token_hash=_token_hash(token))
    if version:
        inst.installed_version = version[:20]
    if build_id:
        inst.installed_build_id = build_id[:80]
    if channel in mf.CHANNELS:
        inst.channel = channel
    if label:
        inst.label = label[:120]
    inst.last_check_at = now
    if kind != 'CHECK':
        inst.last_status, inst.last_status_version, inst.last_status_at = kind, (to_version or version)[:20], now
        if kind == 'SUCCEEDED':
            inst.success_count += 1
            inst.last_error = ''
        elif kind in ('FAILED', 'ROLLED_BACK', 'VERIFY_FAILED'):
            inst.failure_count += 1
            inst.last_error = message[:500]
        UpdateEvent.objects.create(installation=inst, kind=kind, from_version=version[:20], to_version=to_version[:20],
                                   message=message[:500], at=now)
    inst.save()
    return inst


def dashboard() -> dict:
    now = timezone.now()
    active = Installation.objects.filter(last_check_at__gte=now - dt.timedelta(days=ACTIVE_DAYS))
    stable = latest('stable')
    newest = Release.objects.filter(status=Release.STATUS_PUBLISHED).order_by('-version_key').first()
    needing = 0
    for inst in active.only('installed_version', 'channel'):
        target = stable if inst.channel != 'beta' else latest('beta')
        try:
            if target and inst.installed_version and version_key(inst.installed_version) < target.version_key:
                needing += 1
        except mf.ManifestError:
            continue
    last_event = UpdateEvent.objects.filter(kind__in=['SUCCEEDED', 'FAILED', 'ROLLED_BACK']).first()
    by_version = {}
    for inst in active.only('installed_version'):
        by_version[inst.installed_version or 'unknown'] = by_version.get(inst.installed_version or 'unknown', 0) + 1
    return {
        'latest_stable': stable.version if stable else None,
        'latest_any': newest.version if newest else None,
        'cloud_version': getattr(settings, 'GTRADE_VERSION', '') or '',
        'cloud_commit': (os.environ.get('RENDER_GIT_COMMIT') or os.environ.get('VERCEL_GIT_COMMIT_SHA') or '')[:7],
        'active_installations': active.count(),
        'installations_needing_update': needing,
        'update_success_count': UpdateEvent.objects.filter(kind='SUCCEEDED').count(),
        'update_failure_count': UpdateEvent.objects.filter(kind__in=['FAILED', 'ROLLED_BACK', 'VERIFY_FAILED']).count(),
        'last_update_at': last_event.at.isoformat() if last_event else None,
        'versions_in_use': by_version,
        'trusted_key_ids': sorted(trusted_keys().keys()),
        'active_days': ACTIVE_DAYS,
    }
