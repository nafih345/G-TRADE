"""Prove a staged runtime is byte-identical to the one in a reference build.

    python windows/tooling/compare_runtime.py [--stage windows/out/stage] [--reference windows/tooling/runtime_reference_1.0.5.json]

Hashes every file under <stage>/runtime and compares it with the reference (SHA-256 per path). Any
missing, extra or different file is listed and the exit code is 1. Used by the clean-machine (CI)
build: the rebuilt installer must ship exactly the Python, PostgreSQL, nginx and WinSW runtime that
the installed 1.0.5 already has, so an update changes only the application.

Allowed (reported, not fatal) - measured on the first clean-machine build 2026-12-23:
  * __pycache__/*.pyc  bytecode caches; the reference stage had them because tests ran it. Python
                       regenerates them; the build itself installs with --no-compile.
  * *.dist-info/RECORD pip's install record (metadata only; differs by pip version, never imported).
  * EDB add-ons that the developer's PostgreSQL install folder carried but the official EDB binaries
    zip does not: pgAgent, system_stats, StackBuilder/wx i18n, gettext/bison/libiconv catalogues.
    G OPTICALS never uses them (missing only - an EXTRA file is always fatal).
Everything else - every executable, DLL, Python module and PostgreSQL file - must be identical.
"""
import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open('rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


_EDB_EXTRAS = re.compile(r'^runtime/pgsql/(bin/(pgagent\.exe|pgaevent\.dll|boost_[^/]+\.dll)'
                         r'|share/extension/(pgagent|system_stats)[^/]*'
                         r'|share/i18n/.+'
                         r'|share/locale/locale\.alias'
                         r'|share/locale/[^/]+/LC_MESSAGES/(bison|bison-runtime|gettext-runtime|gettext-tools|libiconv)\.mo)$')


def allowed(kind: str, path: str) -> str | None:
    """Name of the non-functional category a difference belongs to, or None (= fatal)."""
    if '/__pycache__/' in path and path.endswith('.pyc') and kind in ('missing', 'different', 'extra'):
        return 'pyc_cache'
    if path.endswith('.dist-info/RECORD') and kind == 'different':
        return 'pip_record'
    if kind == 'missing' and _EDB_EXTRAS.match(path):
        return 'edb_addons_not_used'
    return None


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
    result['allowed'] = {}
    result['fatal'] = {}
    for kind in ('missing', 'extra', 'different'):
        for name in result[kind]:
            cat = allowed(kind, name)
            if cat:
                result['allowed'].setdefault(f'{kind}:{cat}', 0)
                result['allowed'][f'{kind}:{cat}'] += 1
            else:
                result['fatal'].setdefault(kind, []).append(name)
    result['functionally_identical'] = not result['fatal']
    if a.report:
        Path(a.report).write_text(json.dumps(result, indent=1), encoding='utf-8')
    for kind, names in result['fatal'].items():
        for name in names[:200]:
            print(f'FATAL {kind}: {name}')
    print(json.dumps({k: (len(v) if isinstance(v, list) else v) for k, v in result.items()}))
    return 0 if result['functionally_identical'] else 1


if __name__ == '__main__':
    sys.exit(main())
