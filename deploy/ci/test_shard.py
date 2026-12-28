"""Prints the backend test modules of one shard: test_shard.py <1..n> <n>, run from backend/.
Django discovers test*.py; every such module lands in exactly one shard, the largest spread out first.
Modules for the Windows Local edition skip themselves under the cloud settings. Named directly, that would count
as an error, so they are left out here and listed on stderr; the Windows release workflow runs them."""
import re
import sys
from pathlib import Path


def modules():
    out = []
    for path in sorted(Path('.').glob('**/test*.py')):
        if {'venv', '.venv', 'build', 'dist', 'node_modules'} & set(path.parts):
            continue
        text = path.read_text(encoding='utf-8')
        if re.search(r"^if 'apps\.licensing' not in settings\.INSTALLED_APPS.*:.*\n\s+raise unittest\.SkipTest", text, re.M):
            print(f'Windows Local only: {path}', file=sys.stderr)
            continue
        count = len(re.findall(r'^\s+def test_', text, re.M))
        if count:
            out.append((count, '.'.join(path.with_suffix('').parts)))
    return out


def shards(n):
    groups = [[0, []] for _ in range(n)]
    for count, name in sorted(modules(), key=lambda m: (-m[0], m[1])):
        lightest = min(groups, key=lambda g: g[0])
        lightest[0] += count + 2  # + the fixed cost of a module
        lightest[1].append(name)
    return [names for _, names in groups]


if __name__ == '__main__':
    print('\n'.join(shards(int(sys.argv[2]))[int(sys.argv[1]) - 1]))
