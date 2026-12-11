"""Release signing for the G OPTICALS update service (run on the release engineer's PC only).

    python windows/tooling/sign_release.py generate-key --out <dir>
        New Ed25519 release-signing key. Writes <dir>/release-signing-<key_id>.pem (PRIVATE: keep it
        offline / on removable media; never commit it, never copy it to a server) and prints the
        public key line to add to BOTH trusted-key files:
            backend/apps/releases/release_public_keys.json
            windows/desktop/lib/release-keys.json
        (a backend test and a desktop test fail if the two differ). Rebuild the app afterwards: only
        builds that carry the public key can verify updates.

    python windows/tooling/sign_release.py sign --installer <Setup.exe> --url https://.../Setup.exe
           --key <pem> --key-id <id> --title "..." --notes-file notes.md [--channel stable|beta]
           [--min-supported 1.0.0] [--stage windows/out/stage] [--out manifest.gtr]
        Reads version + BUILD_ID from the staged app, hashes the installer (SHA-256 + size), computes
        the migration fingerprint, and writes the signed manifest (GTR1.…). Publish it in the Super
        Admin console → Software Updates → Publish release (the server verifies it again).

    python windows/tooling/sign_release.py verify <manifest.gtr> [--installer <Setup.exe>]
        Checks the signature against the trusted keys in the repository (and the installer hash).

The private key can also come from the GTRADE_RELEASE_SIGNING_KEY environment variable (PEM text).
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import sys
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'backend'))

from apps.releases import manifest as mf  # noqa: E402  (pure module: no Django needed)


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def migration_fingerprint(backend_dir: Path) -> dict:
    names = sorted(f'{p.parent.parent.name}.{p.stem}' for p in backend_dir.glob('apps/*/migrations/0*.py'))
    return {'migration_count': len(names), 'migrations_hash': hashlib.sha256('\n'.join(names).encode()).hexdigest(), 'names': names}


def cmd_generate(args):
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    key = Ed25519PrivateKey.generate()
    key_id = args.key_id or f"gtr-{dt.date.today():%Y%m%d}-{uuid.uuid4().hex[:6]}"
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    pem = out / f'release-signing-{key_id}.pem'
    if pem.exists():
        sys.exit(f'{pem} already exists — refusing to overwrite a signing key')
    pem.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    import base64
    pub = base64.b64encode(key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)).decode()
    print(f'private key: {pem}  (keep offline; NEVER commit or upload)')
    print('add to backend/apps/releases/release_public_keys.json AND windows/desktop/lib/release-keys.json under "keys":')
    print(json.dumps({key_id: pub}))


def _load_key(path: str | None):
    from cryptography.hazmat.primitives import serialization
    text = Path(path).read_bytes() if path else os.environ.get('GTRADE_RELEASE_SIGNING_KEY', '').encode()
    if not text:
        sys.exit('no signing key: pass --key <pem> or set GTRADE_RELEASE_SIGNING_KEY')
    return serialization.load_pem_private_key(text, password=None)


def build_payload(args) -> dict:
    stage = Path(args.stage)
    current = json.loads((stage / 'app' / 'current.json').read_text(encoding='utf-8'))
    version = current['version']
    app = stage / 'app' / version
    build_id = (app / 'BUILD_ID').read_text(encoding='ascii').strip()
    inst = Path(args.installer)
    fp = migration_fingerprint(app / 'backend')
    prev = migration_fingerprint(Path(args.previous_backend)) if args.previous_backend else None
    new_migrations = sorted(set(fp['names']) - set(prev['names'])) if prev else None
    notes = Path(args.notes_file).read_text(encoding='utf-8') if args.notes_file else (args.notes or '')
    return {
        'product': mf.PRODUCT, 'edition': 'WINDOWS_LOCAL', 'channel': args.channel, 'version': version,
        'build_id': build_id, 'release_id': str(uuid.uuid4()),
        'released_at': dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace('+00:00', 'Z'),
        'title': args.title, 'notes': notes, 'min_supported_version': args.min_supported,
        'db': {'requires_migrations': bool(new_migrations) if new_migrations is not None else True,
               'migration_count': fp['migration_count'], 'migrations_hash': fp['migrations_hash'],
               'new_migrations': new_migrations or [], 'irreversible': list(args.irreversible or [])},
        'package': {'url': args.url, 'sha256': _sha256(inst), 'size': inst.stat().st_size, 'filename': inst.name},
        'rollback': {'app_rollback': True, 'db_restore_from_backup': True},
        'key_id': args.key_id,
    }


def cmd_sign(args):
    payload = build_payload(args)
    key = _load_key(args.key)
    blob = mf.encode(payload, key.sign)
    trusted = mf.trusted_keys()
    if args.key_id not in trusted:
        print(f'WARNING: key {args.key_id!r} is not in the repository trusted keys — installations built from this '
              'tree will REFUSE this release. Add the public key and rebuild first.', file=sys.stderr)
    else:
        mf.verify(blob, trusted)
    out = Path(args.out or f"release-{payload['version']}-{payload['channel']}.gtr")
    out.write_text(blob + '\n', encoding='ascii')
    print(json.dumps({k: payload[k] for k in ('version', 'build_id', 'channel', 'min_supported_version')}, indent=1))
    print(f"package sha256 {payload['package']['sha256']}  size {payload['package']['size']}")
    print(f'signed manifest: {out}')


def cmd_verify(args):
    blob = Path(args.manifest).read_text(encoding='ascii').strip()
    p = mf.verify(blob, mf.trusted_keys())
    print(f"signature OK ({p['key_id']}): {p['version']} {p['channel']} build {p['build_id']}")
    if args.installer:
        inst = Path(args.installer)
        ok = _sha256(inst) == p['package']['sha256'] and inst.stat().st_size == p['package']['size']
        print('installer matches the manifest' if ok else 'INSTALLER DOES NOT MATCH THE MANIFEST')
        if not ok:
            sys.exit(1)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    g = sub.add_parser('generate-key')
    g.add_argument('--out', required=True)
    g.add_argument('--key-id')
    s = sub.add_parser('sign')
    s.add_argument('--installer', required=True)
    s.add_argument('--url', required=True)
    s.add_argument('--key')
    s.add_argument('--key-id', required=True)
    s.add_argument('--title', required=True)
    s.add_argument('--notes')
    s.add_argument('--notes-file')
    s.add_argument('--channel', default='stable', choices=mf.CHANNELS)
    s.add_argument('--min-supported', default='1.0.0')
    s.add_argument('--irreversible', action='append')
    s.add_argument('--stage', default=str(ROOT / 'windows' / 'out' / 'stage'))
    s.add_argument('--previous-backend', help='backend folder of the previous release, to list the new migrations')
    s.add_argument('--out')
    v = sub.add_parser('verify')
    v.add_argument('manifest')
    v.add_argument('--installer')
    args = ap.parse_args(argv)
    {'generate-key': cmd_generate, 'sign': cmd_sign, 'verify': cmd_verify}[args.cmd](args)


if __name__ == '__main__':
    main()
