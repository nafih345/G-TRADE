#!/usr/bin/env python3
"""Production migration gate for the VPS deploy (deploy/vps/README.md).

Installed root-owned at /usr/local/lib/greensol-deploy/migration_gate.py and run by
greensol-deployctl as the application user, with the *release's* virtualenv and code:

    cd <release>/backend && <release>/venv/bin/python migration_gate.py \
        --policy manual|safe --approved-file /etc/greensol/deploy-approved-migrations [--db-check-only]

It never changes the database. It reads the migration plan for the release against the live
database and decides whether `migrate` may run unattended:

  exit 0   nothing pending (and the database is the expected one)
  exit 10  migrations pending, every one of them permitted by the policy / approval list
  exit 20  BLOCKED: something pending needs a human (or the release/database is inconsistent)
  exit 2   could not evaluate (no database connection, import error, ...) - treated as blocked

Policy
  manual  every pending migration must be listed in the approval file (default; first deploys)
  safe    purely additive, reversible migrations (CreateModel, nullable/defaulted AddField,
          AddIndex, metadata-only AlterField / AlterModelOptions ...) apply unattended; anything
          else - RemoveField, DeleteModel, renames, type changes, RunPython, RunSQL, irreversible
          or non-atomic migrations - must be listed in the approval file.

The approval file holds one `app_label.migration_name sha256:<hash of the migration file>` per line
(# comments allowed); a blocked run prints the exact lines. The hash ties the approval to the file
that was reviewed: if a later commit changes the migration, it is blocked again. A name without a
hash approves nothing. The file is root-owned, so approving needs someone with root on the server -
a pushed commit cannot approve its own migrations.

This guards against accidents, not against a malicious release: the release's own code is
imported to build the plan.
"""
import argparse
import hashlib
import json
import os
import re
import sys

EXIT_NONE, EXIT_PERMITTED, EXIT_BLOCKED, EXIT_ERROR = 0, 10, 20, 2

SAFE, REVIEW, DESTRUCTIVE = 'safe', 'review', 'destructive'

# AlterField changes that touch no data and no column type (state / Python-side only, or
# strictly widening). Anything else in an AlterField is a review item.
_ALTERFIELD_HARMLESS_KWARGS = {
    'help_text', 'verbose_name', 'choices', 'default', 'blank', 'editable', 'validators',
    'related_name', 'related_query_name', 'limit_choices_to', 'on_delete', 'error_messages',
    'db_comment', 'auto_now', 'auto_now_add', 'upload_to', 'storage',
}


def _field_kwargs(field):
    _name, path, args, kwargs = field.deconstruct()
    return path, list(args), kwargs


def classify_alter_field(old_field, new_field):
    """(level, reason) for an AlterField, given the field before and after."""
    if old_field is None:
        return REVIEW, 'previous field definition unknown'
    old_path, old_args, old_kw = _field_kwargs(old_field)
    new_path, new_args, new_kw = _field_kwargs(new_field)
    if old_path != new_path:
        return REVIEW, f'field type changes {old_path} -> {new_path}'
    if old_args != new_args:
        return REVIEW, 'positional field arguments change'
    changed = {k for k in set(old_kw) | set(new_kw) if old_kw.get(k) != new_kw.get(k)}
    risky = []
    for key in sorted(changed - _ALTERFIELD_HARMLESS_KWARGS):
        old, new = old_kw.get(key), new_kw.get(key)
        if key == 'null' and bool(new) and not bool(old):
            continue  # NOT NULL -> NULL: widening
        if key == 'max_length' and old is not None and new is not None and new >= old:
            continue  # widening a varchar
        if key == 'max_length' and new is None and old is not None and new_path.endswith('TextField'):
            continue
        risky.append(f'{key}: {old!r} -> {new!r}')
    if risky:
        return REVIEW, 'changes ' + ', '.join(risky)
    return SAFE, 'metadata-only change' if changed else 'no effective change'


def classify_operation(op, state, app_label):
    """(level, reason, irreversible) for one migration operation, before it is applied to `state`."""
    from django.db import migrations as m

    name = type(op).__name__
    irreversible = not getattr(op, 'reversible', True)

    if isinstance(op, m.SeparateDatabaseAndState):
        worst, reasons, irr = SAFE, [], irreversible
        for inner in op.database_operations:
            level, reason, inner_irr = classify_operation(inner, state.clone(), app_label)
            irr = irr or inner_irr
            if _rank(level) > _rank(worst):
                worst = level
            reasons.append(f'{type(inner).__name__}: {reason}')
        return worst, 'database ops: ' + ('; '.join(reasons) or 'none'), irr

    if isinstance(op, (m.RemoveField, m.DeleteModel)):
        return DESTRUCTIVE, f'{name} drops data', irreversible
    if isinstance(op, m.RunPython):
        return REVIEW, ('data migration (RunPython)' + ('' if op.reversible else ', IRREVERSIBLE: no reverse_code')), not op.reversible
    if isinstance(op, m.RunSQL):
        return REVIEW, ('raw SQL (RunSQL)' + ('' if op.reversible else ', IRREVERSIBLE: no reverse_sql')), not op.reversible
    if isinstance(op, (m.RenameField, m.RenameModel, m.AlterModelTable, m.RenameIndex)):
        return REVIEW, f'{name}: the previous release cannot run against the renamed schema (rollback breaks)', irreversible
    if isinstance(op, (m.RemoveIndex, m.RemoveConstraint)):
        return REVIEW, f'{name} (no data loss; may slow queries the old code relies on)', irreversible
    if isinstance(op, (m.AddConstraint, m.AlterUniqueTogether)) or name == 'AlterIndexTogether':
        return REVIEW, f'{name} can fail on existing rows and locks the table while it validates', irreversible
    if isinstance(op, m.AlterOrderWithRespectTo):
        return REVIEW, f'{name} adds/removes a column', irreversible
    if isinstance(op, m.AlterField):
        try:
            old = state.models[app_label, op.model_name_lower].fields.get(op.name)
        except KeyError:
            old = None
        level, reason = classify_alter_field(old, op.field)
        return level, reason, irreversible
    if isinstance(op, m.AddField):
        field = op.field
        if getattr(field, 'many_to_many', False):
            return SAFE, 'adds a many-to-many table', irreversible
        if getattr(field, 'unique', False) and not getattr(field, 'primary_key', False):
            return REVIEW, 'adds a UNIQUE column (index build; fails on duplicate values)', irreversible
        from django.db.models.fields import NOT_PROVIDED
        has_default = field.has_default() or getattr(field, 'db_default', NOT_PROVIDED) is not NOT_PROVIDED
        if field.null or has_default:
            return SAFE, 'adds a nullable or defaulted column', irreversible
        return REVIEW, 'adds a NOT NULL column without a default (fails if the table has rows)', irreversible
    if isinstance(op, (m.CreateModel, m.AddIndex, m.AlterModelOptions, m.AlterModelManagers)):
        return SAFE, f'{name} is additive / metadata only', irreversible
    if name == 'AlterModelTableComment':
        return SAFE, 'table comment', irreversible
    return REVIEW, f'unrecognised operation {name}', irreversible


def _rank(level):
    return {SAFE: 0, REVIEW: 1, DESTRUCTIVE: 2}[level]


def file_hash(migration):
    """sha256 of the migration's source file (line endings normalised), or '' if it cannot be read."""
    try:
        with open(sys.modules[type(migration).__module__].__file__, 'rb') as fh:
            return hashlib.sha256(fh.read().replace(b'\r\n', b'\n')).hexdigest()
    except (KeyError, AttributeError, TypeError, OSError):
        return ''


def load_approvals(path):
    """{(migration, sha256)}. A line in any other form is reported and approves nothing."""
    approved = set()
    if not path:
        return approved
    try:
        with open(path, encoding='utf-8') as fh:
            for line in fh:
                line = line.split('#', 1)[0].strip()
                if not line:
                    continue
                match = re.fullmatch(r'(\w+\.\w+)\s+sha256:([0-9a-f]{64})', line)
                if match:
                    approved.add(match.groups())
                else:
                    print(f'WARNING: approval line ignored, it needs "app.name sha256:<hash>": {line[:120]}')
    except FileNotFoundError:
        pass
    return approved


def decide(migrations_report, policy, approved):
    """Mark each pending migration permitted/blocked. Returns (exit_code, blocked_names)."""
    if not migrations_report:
        return EXIT_NONE, []
    blocked = []
    for item in migrations_report:
        label = item['migration']
        if item.get('sha256') and (label, item['sha256']) in approved:
            item['decision'] = 'approved'
        elif policy == 'safe' and item['level'] == SAFE and not item['irreversible'] and item['atomic']:
            item['decision'] = 'auto (additive)'
        else:
            changed = any(name == label for name, _hash in approved)
            item['decision'] = ('BLOCKED: the file is not the one that was approved' if changed
                                else 'BLOCKED: needs approval')
            blocked.append(label)
    return (EXIT_BLOCKED if blocked else EXIT_PERMITTED), blocked


def build_report():
    """Pending migrations of this code against the connected database, classified."""
    from django.db import DEFAULT_DB_ALIAS, connections
    from django.db.migrations.executor import MigrationExecutor

    connection = connections[DEFAULT_DB_ALIAS]
    executor = MigrationExecutor(connection)
    loader = executor.loader
    problems = []

    conflicts = loader.detect_conflicts()
    if conflicts:
        problems.append('conflicting migrations (multiple leaf nodes): ' +
                        ', '.join(f"{app}: {sorted(names)}" for app, names in conflicts.items()))

    plan = executor.migration_plan(loader.graph.leaf_nodes())
    backwards = [f'{mig.app_label}.{mig.name}' for mig, is_backwards in plan if is_backwards]
    if backwards:
        problems.append('the plan would UNAPPLY migrations: ' + ', '.join(backwards))

    applied = set(loader.applied_migrations)
    unknown_applied = sorted(f'{a}.{n}' for a, n in applied if (a, n) not in loader.disk_migrations
                             and a in loader.migrated_apps)

    # Project state with everything already applied, advanced op by op through the plan so each
    # AlterField is compared against the field it replaces.
    state = executor._create_project_state(with_applied_migrations=True)
    report = []
    for mig, _backwards in plan:
        ops = []
        worst, irreversible = SAFE, False
        for op in mig.operations:
            level, reason, irr = classify_operation(op, state, mig.app_label)
            ops.append({'operation': type(op).__name__, 'describe': _describe(op), 'level': level, 'reason': reason,
                        'irreversible': irr})
            if _rank(level) > _rank(worst):
                worst = level
            irreversible = irreversible or irr
            op.state_forwards(mig.app_label, state)
        atomic = getattr(mig, 'atomic', True)
        if not atomic:
            worst = worst if _rank(worst) >= _rank(REVIEW) else REVIEW
        report.append({'migration': f'{mig.app_label}.{mig.name}', 'sha256': file_hash(mig), 'level': worst,
                       'irreversible': irreversible, 'atomic': atomic, 'operations': ops})

    # Models changed without a migration: the release's code would expect columns that the
    # migrations never create.
    try:
        from django.apps import apps as global_apps
        from django.db.migrations.autodetector import MigrationAutodetector
        from django.db.migrations.state import ProjectState
        changes = MigrationAutodetector(loader.project_state(), ProjectState.from_apps(global_apps)).changes(graph=loader.graph)
        if changes:
            problems.append('models have changes with no migration in this release: ' + ', '.join(sorted(changes)))
    except Exception as exc:  # pragma: no cover - informational
        problems.append(f'could not compare models with migrations: {exc}')

    return report, problems, unknown_applied


def _describe(op):
    try:
        return op.describe()
    except Exception:
        return type(op).__name__


def db_identity():
    from django.conf import settings
    from django.db import connection
    connection.ensure_connection()
    with connection.cursor() as cur:
        cur.execute('SELECT current_database(), current_setting(\'server_version_num\')')
        name, version = cur.fetchone()
    expected = getattr(settings, 'EXPECTED_DATABASE_NAME', None)
    return {'database': name, 'expected': expected, 'server_version_num': int(version),
            'vendor': connection.vendor, 'matches': (expected is None or expected == name)}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('--policy', choices=('manual', 'safe'), default='manual')
    parser.add_argument('--approved-file', default='')
    parser.add_argument('--db-check-only', action='store_true')
    parser.add_argument('--json', action='store_true', help='print the full report as JSON')
    args = parser.parse_args(argv)

    os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings')
    sys.path.insert(0, os.getcwd())
    try:
        import django
        django.setup()
        ident = db_identity()
    except Exception as exc:
        print(f'GATE ERROR: cannot reach the database / load the release: {type(exc).__name__}: {exc}')
        return EXIT_ERROR

    print(f"database: {ident['database']} (expected: {ident['expected'] or 'not set'}) "
          f"vendor={ident['vendor']} server_version_num={ident['server_version_num']}")
    if ident['vendor'] != 'postgresql':
        print('GATE BLOCKED: production must run on PostgreSQL')
        return EXIT_BLOCKED
    if not ident['matches']:
        print('GATE BLOCKED: connected database is not EXPECTED_DATABASE_NAME')
        return EXIT_BLOCKED
    if args.db_check_only:
        print('database check: OK')
        return EXIT_NONE

    try:
        report, problems, unknown_applied = build_report()
    except Exception as exc:
        print(f'GATE ERROR: could not build the migration plan: {type(exc).__name__}: {exc}')
        return EXIT_ERROR

    approved = load_approvals(args.approved_file)
    code, blocked = decide(report, args.policy, approved)

    print(f'policy: {args.policy}   pending migrations: {len(report)}   approvals on file: {len(approved)}')
    for item in report:
        flags = [item['level'].upper()]
        if item['irreversible']:
            flags.append('IRREVERSIBLE')
        if not item['atomic']:
            flags.append('NON-ATOMIC')
        print(f"  [{item['decision']}] {item['migration']}  ({', '.join(flags)})")
        for op in item['operations']:
            print(f"      - {op['level']:<11} {op['describe']}  -- {op['reason']}")
    if unknown_applied:
        print('note: applied in the database but absent from this release (newer schema than this code?): '
              + ', '.join(unknown_applied[:20]) + (' ...' if len(unknown_applied) > 20 else ''))
    for problem in problems:
        print(f'PROBLEM: {problem}')

    if args.json:
        print('JSON:' + json.dumps({'policy': args.policy, 'pending': report, 'problems': problems,
                                    'unknown_applied': unknown_applied, 'database': ident}))

    if problems:
        print('GATE BLOCKED: release / database inconsistency (see PROBLEM lines)')
        return EXIT_BLOCKED
    if code == EXIT_NONE:
        print('GATE: no pending migrations')
    elif code == EXIT_PERMITTED:
        print('GATE: pending migrations are permitted')
    else:
        print('GATE BLOCKED: approve after review by adding these lines to the approval file (as root):')
        for item in report:
            if item['migration'] in blocked:
                print(f"    {item['migration']} sha256:{item['sha256']}")
    return code


if __name__ == '__main__':
    sys.exit(main())
