"""CI: undo the newest migration of every app, one at a time, and apply it again (run from backend/, empty data).
Migrations that say they cannot be undone are listed, not failed: the deploy gate asks for approval there."""
import os
import sys

sys.path.insert(0, os.getcwd())
os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings')
os.environ.setdefault('SECRET_KEY', 'ci-only')
import django  # noqa: E402

django.setup()
from django.core.management import call_command  # noqa: E402
from django.db import connection  # noqa: E402
from django.db.migrations.exceptions import IrreversibleError  # noqa: E402
from django.db.migrations.loader import MigrationLoader  # noqa: E402

local = {p.name for p in __import__('pathlib').Path('apps').iterdir()}
graph = MigrationLoader(connection).graph
irreversible = []
for app, name in sorted(graph.leaf_nodes()):
    if app not in local:
        continue
    parents = [p for p in graph.node_map[(app, name)].parents if p.key[0] == app]
    if not parents:
        continue
    target = parents[0].key[1]
    try:
        call_command('migrate', app, target, interactive=False, verbosity=0)
        print(f'ok            {app}: {name} -> {target} -> again')
    except IrreversibleError:
        irreversible.append(f'{app}.{name}')
        print(f'IRREVERSIBLE  {app}: {name}')
    call_command('migrate', interactive=False, verbosity=0)
if irreversible:
    print('::warning::Newest migrations that cannot be undone: ' + ', '.join(irreversible))
