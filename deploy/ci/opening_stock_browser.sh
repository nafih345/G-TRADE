#!/bin/bash
# CI: Inventory -> Opening Stock in a real browser, over entries that went through migrations 0008 / 0009.
# Needs an empty throwaway PostgreSQL in DATABASE_URL, the backend's packages, Chrome and frontend/dist
# built with VITE_SAME_ORIGIN_API=true.
set -euo pipefail
cd "$(dirname "$0")/../../backend"
work=${RUNNER_TEMP:-$(mktemp -d)}
export AUTO_MIGRATE=False BACKUP_SCHEDULER=False DEBUG=True SECRET_KEY=${SECRET_KEY:-ci-only-browser-test-key-0123456789abcdef}
BROWSER_TEST_PASSWORD="Bt1!$(python -c 'import secrets; print(secrets.token_hex(12))')"
export BROWSER_TEST_PASSWORD

python manage.py migrate --noinput -v 0
python manage.py migrate inventory 0007 --noinput -v 0
python ../deploy/ci/opening_stock_data.py seed "$work/opening.json"
python manage.py migrate --noinput -v 1 | tee "$work/migrate.log"
python ../deploy/ci/opening_stock_data.py locked "$work/opening.json"

python manage.py runserver 127.0.0.1:8000 --noreload > "$work/server.log" 2>&1 &
server=$!
trap 'kill $server 2>/dev/null || true' EXIT
for _ in $(seq 60); do curl -fs -o /dev/null http://127.0.0.1:8000/api/health/live/ && break; sleep 1; done

rc=0
node ../frontend/scripts/opening-stock-browser/run.mjs "$work/opening.json" || rc=$?
if [ "$rc" != 0 ]; then tail -n 60 "$work/server.log"; exit "$rc"; fi
python ../deploy/ci/opening_stock_data.py verify "$work/opening.json"
