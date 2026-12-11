"""Signed release manifest: the one description of a G OPTICALS release that the cloud update
service publishes and every Windows installation verifies before it downloads or installs anything.

    manifest = "GTR1." + b64url(canonical payload JSON) + "." + b64url(Ed25519 signature over b"GTR1." + payload_b64)

Same construction as licence keys (apps/licensing/licfmt.py), with its own prefix so a licence can
never be replayed as a release or the other way round. The private release-signing key lives only
on the release engineer's machine (windows/tooling/sign_release.py); the cloud server never holds
it — it only stores manifests that already verify against the trusted public keys below, and the
Windows app carries the same public keys (windows/desktop/lib/release-keys.json).

Payload fields (all required unless marked optional):
    product            "G OPTICALS"
    edition            "WINDOWS_LOCAL"
    channel            "stable" | "beta"
    version            "1.0.1"                      semantic version of the application
    build_id           "1.0.1-20261211T...-abcd1234" (BUILD_ID of the staged app)
    release_id         unique id of this release (uuid)
    released_at        ISO-8601 UTC
    title              short headline, e.g. "Print engine improvements"
    notes              release notes (plain text / markdown)
    min_supported_version   oldest installed version that may update directly to this one
    db: {migrations_hash, migration_count, requires_migrations, irreversible: [..]}
    package: {url, sha256, size, filename}       the installer; url must be https
    rollback: {app_rollback: bool, db_restore_from_backup: true}
    key_id             which trusted key signed it
"""

from __future__ import annotations

import base64
import json
import re
from pathlib import Path

PREFIX = 'GTR1'
MAX_BLOB = 128 * 1024
PRODUCT = 'G OPTICALS'
EDITIONS = ('WINDOWS_LOCAL',)
CHANNELS = ('stable', 'beta')
KEYS_FILE = Path(__file__).with_name('release_public_keys.json')
_SEMVER = re.compile(r'^\d+\.\d+\.\d+$')
_SHA256 = re.compile(r'^[0-9a-f]{64}$')


class ManifestError(ValueError):
    pass


def b64u_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b'=').decode('ascii')


def b64u_decode(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + '=' * (-len(text) % 4))


def canonical(payload: dict) -> bytes:
    return json.dumps(payload, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')


def parse_version(v) -> tuple:
    if not isinstance(v, str) or not _SEMVER.match(v.strip()):
        raise ManifestError(f'not a version number: {v!r}')
    return tuple(int(x) for x in v.strip().split('.'))


def trusted_keys(path: Path | None = None) -> dict:
    """key_id -> base64 raw Ed25519 public key. Empty until the owner's key ceremony."""
    p = Path(path) if path else KEYS_FILE
    try:
        data = json.loads(p.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    return {k: v for k, v in (data.get('keys') or {}).items() if isinstance(v, str) and v}


def validate_payload(p: dict) -> dict:
    """Structural checks shared by signing (refuse to sign junk) and verifying."""
    if not isinstance(p, dict):
        raise ManifestError('manifest payload must be an object')
    if p.get('product') != PRODUCT:
        raise ManifestError('manifest is for another product')
    if p.get('edition') not in EDITIONS:
        raise ManifestError('manifest is for another edition')
    if p.get('channel') not in CHANNELS:
        raise ManifestError('unknown release channel')
    parse_version(p.get('version'))
    parse_version(p.get('min_supported_version'))
    if parse_version(p['min_supported_version']) > parse_version(p['version']):
        raise ManifestError('min_supported_version is newer than the release itself')
    for k in ('build_id', 'release_id', 'released_at', 'key_id'):
        if not isinstance(p.get(k), str) or not p[k].strip():
            raise ManifestError(f'manifest field {k} is missing')
    if not str(p['build_id']).startswith(p['version'] + '-'):
        raise ManifestError('build_id does not belong to this version')
    pkg = p.get('package')
    if not isinstance(pkg, dict):
        raise ManifestError('manifest has no package')
    if not str(pkg.get('url', '')).startswith('https://'):
        raise ManifestError('package url must use https')
    if not _SHA256.match(str(pkg.get('sha256', ''))):
        raise ManifestError('package sha256 must be 64 lowercase hex characters')
    if not isinstance(pkg.get('size'), int) or pkg['size'] <= 0:
        raise ManifestError('package size must be a positive integer')
    db = p.get('db')
    if not isinstance(db, dict) or not isinstance(db.get('requires_migrations'), bool):
        raise ManifestError('manifest db section is missing')
    if not isinstance(db.get('irreversible', []), list):
        raise ManifestError('db.irreversible must be a list')
    return p


def encode(payload: dict, signer) -> str:
    """Release-engineer side only. signer(bytes) -> 64-byte Ed25519 signature."""
    validate_payload(payload)
    body = b64u_encode(canonical(payload))
    signed = f'{PREFIX}.{body}'.encode('ascii')
    return f'{PREFIX}.{body}.{b64u_encode(signer(signed))}'


def split(blob: str):
    blob = (blob or '').strip()
    if len(blob) > MAX_BLOB:
        raise ManifestError('manifest too large')
    parts = blob.split('.')
    if len(parts) != 3 or parts[0] != PREFIX:
        raise ManifestError('not a G OPTICALS release manifest')
    try:
        payload = json.loads(b64u_decode(parts[1]).decode('utf-8'))
        signature = b64u_decode(parts[2])
    except Exception as exc:
        raise ManifestError(f'corrupt release manifest ({type(exc).__name__})')
    return f'{parts[0]}.{parts[1]}'.encode('ascii'), signature, payload


def decode_unverified(blob: str) -> dict:
    return split(blob)[2]


def verify(blob: str, keys: dict | None = None) -> dict:
    """The payload if the signature verifies with a trusted key and the payload is well formed."""
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    signed, signature, payload = split(blob)
    keys = trusted_keys() if keys is None else keys
    raw = keys.get(payload.get('key_id') if isinstance(payload, dict) else None)
    if not raw:
        raise ManifestError('release signed by an unknown key — refused')
    try:
        Ed25519PublicKey.from_public_bytes(base64.b64decode(raw)).verify(signature, signed)
    except (InvalidSignature, ValueError):
        raise ManifestError('release signature is not valid (altered, or not issued by the vendor) — refused')
    return validate_payload(payload)


def compatibility(payload: dict, installed_version: str, channel: str = 'stable') -> dict:
    """What an installation running `installed_version` may do with this release."""
    cur = parse_version(installed_version)
    new = parse_version(payload['version'])
    reasons = []
    if new <= cur:
        reasons.append('not newer than the installed version')
    if cur < parse_version(payload['min_supported_version']):
        reasons.append(f"installed version {installed_version} is older than {payload['min_supported_version']}, "
                       'the oldest version this release can update — install the intermediate release first')
    if channel == 'stable' and payload['channel'] != 'stable':
        reasons.append('beta release (this installation follows Stable)')
    return {'update_available': new > cur and not reasons, 'compatible': not reasons, 'reasons': reasons}
