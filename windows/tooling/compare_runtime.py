"""Prove a staged runtime is byte-identical to the one in a reference build.

    python windows/tooling/compare_runtime.py [--stage windows/out/stage] [--reference windows/tooling/runtime_reference_1.0.5.json]

Hashes every file under <stage>/runtime and compares it with the reference (SHA-256 per path). Any
missing, extra or different file is listed and the exit code is 1. Used by the clean-machine (CI)
build: the rebuilt installer must ship exactly the Python, PostgreSQL, nginx and WinSW runtime that
the installed 1.0.5 already has, so an update changes only the application.
"""
import argparse
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open('rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def compare(stage: Path, reference: dict) -> dict:
    want = {k: v for k, v in reference['files'].items() if k.startswith('runtime/')}
    have = {p.relative_to(stage).as_posix(): sha256(p) for p in sorted((stage / 'runtime').rglob('*')) if p.is_file()}
    return {
        'reference_build': reference.get('source_build_id'),
        'files_reference': len(want),
        'files_staged': len(have),
        'missing': sorted(set(want) - set(have)),
        'extra': sorted(set(have) - set(want)),
        'different': sorted(k for k in set(want) & set(have) if want[k] != have[k]),
    }


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--stage', default=str(ROOT / 'windows' / 'out' / 'stage'))
    ap.add_argument('--reference', default=str(Path(__file__).with_name('runtime_reference_1.0.5.json')))
    ap.add_argument('--report', help='write the result as JSON here')
    a = ap.parse_args(argv)
    result = compare(Path(a.stage), json.loads(Path(a.reference).read_text(encoding='utf-8')))
    result['identical'] = not (result['missing'] or result['extra'] or result['different'])
    if a.report:
        Path(a.report).write_text(json.dumps(result, indent=1), encoding='utf-8')
    for key in ('missing', 'extra', 'different'):
        for name in result[key][:200]:
            print(f'{key}: {name}')
    print(json.dumps({k: (len(v) if isinstance(v, list) else v) for k, v in result.items()}))
    return 0 if result['identical'] else 1


if __name__ == '__main__':
    sys.exit(main())
