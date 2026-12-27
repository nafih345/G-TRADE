"""Prints the backend test modules of one shard: test_shard.py <1..n> <n>, run from backend/.
Django discovers test*.py; every such module lands in exactly one shard, the largest spread out first."""
import re
import sys
from pathlib import Path


def modules():
    out = []
    for path in sorted(Path('.').glob('**/test*.py')):
        if {'venv', '.venv', 'build', 'dist', 'node_modules'} & set(path.parts):
            continue
        count = len(re.findall(r'^\s+def test_', path.read_text(encoding='utf-8'), re.M))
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
