#!/bin/bash
# Fails when a tracked file looks like it holds a real secret. Prints file names and line numbers only.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)" || exit 1
bad=0
# Test keys made for the desktop TLS tests, and tests that check secrets are masked or refused.
allow='^(windows/desktop/test/fixtures/|windows/tests/|deploy/ci/secret_scan\.sh)'
hits=$(git grep -nIE -e '-----BEGIN [A-Z ]*PRIVATE KEY-----|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|sk-ant-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|(^|[^A-Za-z0-9])EAA[A-Za-z0-9]{100,}|npg_[A-Za-z0-9]{10,}' | cut -d: -f1,2 | grep -vE "$allow")
[ -z "$hits" ] || { echo "possible secrets:"; echo "$hits"; bad=1; }
files=$(git ls-files | grep -E '(^|/)\.env(\.(local|production|prod))?$|\.(pem|key|pfx|p12|dump|gbackup|sqlite3)$|(^|/)id_(rsa|ed25519)$' | grep -vE "$allow")
[ -z "$files" ] || { echo "files that do not belong in the repository:"; echo "$files"; bad=1; }
[ "$bad" = 0 ] && echo "no secrets found" || echo "::error::possible secrets in the repository (see above)"
exit "$bad"
