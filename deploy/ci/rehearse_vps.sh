#!/bin/bash
# CI only: installs the real server files on a throwaway Ubuntu machine and takes the deploy through its
# whole life. Refuses to run anywhere but on a GitHub runner. Needs frontend/dist. Run as root.
set -Eeuo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] && [ "$(id -u)" = 0 ] || { echo "only for GitHub-hosted runners"; exit 1; }
[ ! -e /opt/greensol ] && [ ! -e /etc/greensol ] || { echo "this machine already has a GreenSol installation"; exit 1; }
trap 'annotate "rehearsal stopped at line $LINENO: $BASH_COMMAND"' ERR
REPO=$(git -C "$(dirname "$0")" -c safe.directory='*' rev-parse --show-toplevel)
V=$REPO/deploy/vps; D=/opt/greensol/deploy; SITE=greensolerp.com
HTTP_PORT=18080; HTTPS_PORT=18443  # nginx listens here: GitHub's own outbound-proxy may hold an address on port 443
n=0
section() { echo "::endgroup::"; echo "::group::$*"; }
ok() { n=$((n + 1)); echo "PASS $n: $*"; echo "- PASS $*" >> "$GITHUB_STEP_SUMMARY"; }
annotate() { echo "::error::$1%0A$(tail -n 25 /tmp/out 2>/dev/null | tail -c 1800 | sed 's/%/%25/g' | sed ':a;N;$!ba;s/\n/%0A/g')"; }
bad() { trap - ERR; annotate "rehearsal: $*"; exit 1; }
expect() { local what=$1; shift; if "$@"; then ok "$what"; else bad "$what"; fi; }
as_deploy() { sudo -u greensol-deploy SSH_ORIGINAL_COMMAND="$D/deploy-production.sh $*" "$D/deploy-production.sh" --ssh; }
sql() { runuser -u postgres -- psql -XAtq -d greensol_optical -c "$1"; }
run_deploy() { rc=0; as_deploy "$@" > /tmp/out 2>&1 || rc=$?; cat /tmp/out; }
said() { grep -qF -- "$1" /tmp/out; }
live_is() { curl -fsS "https://$SITE/api/health/live/" | grep -q "\"${1:0:7}\""; }

echo "::group::Packages"
echo "### VPS deployment rehearsal" >> "$GITHUB_STEP_SUMMARY"
export DEBIAN_FRONTEND=noninteractive
systemctl stop postgresql 2>/dev/null || true
install -d /usr/share/postgresql-common/pgdg
curl -fsSo /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc
echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" > /etc/apt/sources.list.d/pgdg.list
apt-get update -qq
for old in $(pg_lsclusters -h 2>/dev/null | awk '{print $1":"$2}'); do pg_dropcluster --stop "${old%:*}" "${old#*:}"; done
apt-get install -y -qq postgresql-18 nginx redis-server python3-venv >/dev/null
systemctl start postgresql redis-server
runuser -u postgres -- psql -Atc 'select version()'

section "Server as in the README's one-time setup"
useradd --system --home /nonexistent --shell /usr/sbin/nologin greensol
useradd --create-home --shell /bin/bash greensol-deploy
install -d -o greensol -g greensol /opt/greensol /opt/greensol/app /opt/greensol/data
install -d -o greensol -g greensol -m 0750 /opt/greensol/data/{app-backups,media,logs}
install -d -o greensol-deploy -g greensol-deploy -m 0755 $D $D/releases $D/shared
install -d -o greensol-deploy -g greensol-deploy -m 0700 $D/tmp $D/logs
install -d -m 0755 /etc/greensol /usr/local/lib/greensol-deploy
install -d -m 0700 /var/backups/greensol-predeploy
install -m 0755 $V/greensol-deployctl /usr/local/sbin/
install -m 0644 $V/migration_gate.py /usr/local/lib/greensol-deploy/
install -m 0755 $V/greensol-backup-check $V/greensol-health-check /usr/local/bin/
install -m 0644 $V/greensol-*-check.service $V/greensol-*-check.timer /etc/systemd/system/
install -m 0644 $V/deploy.conf.example /etc/greensol/deploy.conf
install -o greensol-deploy -g greensol-deploy -m 0750 $V/deploy-production.sh $D/
echo 'PYTHON_BIN=/usr/bin/python3.12' > $D/shared/deploy.env
visudo -cf $V/sudoers.greensol-deploy && install -m 0440 $V/sudoers.greensol-deploy /etc/sudoers.d/greensol-deploy
db_pw=$(openssl rand -hex 24)
runuser -u postgres -- psql -Xq -v pw="$db_pw" <<<"CREATE ROLE greensol_app LOGIN PASSWORD :'pw';"
runuser -u postgres -- createdb -O greensol_app greensol_optical
(umask 077; cat > /etc/greensol/erp.env <<ENV
DEPLOYMENT_ENVIRONMENT=production
DEBUG=False
AUTO_MIGRATE=False
BACKUP_SCHEDULER=True
SECRET_KEY=$(openssl rand -hex 32)
ALLOWED_HOSTS=$SITE,www.$SITE,localhost,127.0.0.1
DB_NAME=greensol_optical
DB_USER=greensol_app
DB_PASSWORD=$db_pw
DB_HOST=127.0.0.1
DB_PORT=5432
EXPECTED_DATABASE_NAME=greensol_optical
MEDIA_ROOT=/opt/greensol/data/media
LOG_DIR=/opt/greensol/data/logs
BACKUP_DIR=/opt/greensol/data/app-backups
WEB_CONCURRENCY=2
ENV
)
echo "127.0.0.1 $SITE www.$SITE" >> /etc/hosts
openssl req -x509 -newkey rsa:2048 -nodes -days 60 -subj "/CN=$SITE" -addext "subjectAltName=DNS:$SITE,DNS:www.$SITE" \
  -keyout /etc/ssl/private/site.key -out /usr/local/share/ca-certificates/site.crt 2>/dev/null
update-ca-certificates >/dev/null 2>&1
install -m 0644 $V/nginx-greensol-tuning.conf /etc/nginx/conf.d/greensol-tuning.conf
rm -f /etc/nginx/sites-enabled/default
sed "s/@HTTP@/$HTTP_PORT/; s/@HTTPS@/$HTTPS_PORT/" > /etc/nginx/sites-enabled/greensol-erp <<'NGINX'
server { listen 127.0.0.1:@HTTP@; server_name greensolerp.com www.greensolerp.com; return 301 https://$host$request_uri; }
server {
  listen 127.0.0.1:@HTTPS@ ssl; server_name greensolerp.com www.greensolerp.com;
  ssl_certificate /usr/local/share/ca-certificates/site.crt; ssl_certificate_key /etc/ssl/private/site.key;
  root /opt/greensol/deploy/current/frontend/dist; index index.html;
  location /static/ { alias /opt/greensol/deploy/current/backend/static/; }
  location ~ ^/(api|admin|media)/ { proxy_pass http://127.0.0.1:8000; proxy_set_header Host $host; proxy_set_header X-Forwarded-Proto $scheme; proxy_set_header X-Forwarded-For $remote_addr; }
  location / { try_files $uri $uri/ /index.html; }
}
NGINX
# The server scripts use https://greensolerp.com and 127.0.0.1:443, and are tested as they are: this machine
# sends its own connections to exactly 127.0.0.1 on to the test ports. Other addresses are left alone.
iptables -w -t nat -I OUTPUT -d 127.0.0.1/32 -p tcp --dport 80 -j REDIRECT --to-ports $HTTP_PORT
iptables -w -t nat -I OUTPUT -d 127.0.0.1/32 -p tcp --dport 443 -j REDIRECT --to-ports $HTTPS_PORT
# What outbound-proxy does on some runners (127.0.0.2:443), on every run: port 443 is partly taken.
python3 -m http.server 443 --bind 127.0.0.3 --directory "$(mktemp -d)" >/dev/null 2>&1 & taken=$!
trap 'kill $taken 2>/dev/null || true' EXIT
cat > /etc/systemd/system/greensol-gunicorn.service <<'UNIT'
[Unit]
After=network.target postgresql.service
[Service]
User=greensol
Group=greensol
EnvironmentFile=/etc/greensol/erp.env
WorkingDirectory=/opt/greensol/app/backend
ExecStart=/opt/greensol/venv-prod/bin/gunicorn config.wsgi:application
Restart=always
RestartSec=2
UNIT
install -d /etc/systemd/system/greensol-gunicorn.service.d
install -m 0644 $V/greensol-gunicorn-release.conf /etc/systemd/system/greensol-gunicorn.service.d/release.conf
systemctl daemon-reload

section "Bundles: the commit, and one whose backend cannot start"
A=$(git -C "$REPO" -c safe.directory='*' rev-parse HEAD); BROKEN=$(printf 'b%.0s' {1..40}); NOFRONT=$(printf 'c%.0s' {1..40})
bundle() {  # bundle <name> <source-dir>
  tar -C "$2" --owner=0 --group=0 -czf "/tmp/$1.tar.gz" release
}
mkdir -p /tmp/src/release/frontend
git -C "$REPO" -c safe.directory='*' archive HEAD backend deploy | tar -x -C /tmp/src/release
cp -r "$REPO/frontend/dist" /tmp/src/release/frontend/dist
bundle "$A" /tmp/src
cp -r /tmp/src /tmp/src-broken
echo 'raise RuntimeError("rehearsal: this release cannot start")' >> /tmp/src-broken/release/backend/config/wsgi.py
bundle "$BROKEN" /tmp/src-broken
rm -rf /tmp/src-broken/release/frontend/dist; bundle "$NOFRONT" /tmp/src-broken
send() { as_deploy receive "$1" "$(sha256sum "/tmp/$1.tar.gz" | cut -c1-64)" < "/tmp/$1.tar.gz"; }

section "A pre-pipeline app is live, two migrations behind"
cp -r /tmp/src/release/{backend,frontend} /opt/greensol/app/
python3.12 -m venv /opt/greensol/venv-prod
/opt/greensol/venv-prod/bin/pip install -q --disable-pip-version-check -r /opt/greensol/app/backend/requirements.txt
/opt/greensol/venv-prod/bin/pip freeze > $D/shared/constraints.txt; chown -R greensol-deploy: $D/shared
install -d -o greensol-deploy -g greensol-deploy $D/releases/legacy
ln -s /opt/greensol/app/backend /opt/greensol/app/frontend $D/releases/legacy/; ln -s /opt/greensol/venv-prod $D/releases/legacy/venv
chown -R greensol: /opt/greensol/app
old() { (cd /opt/greensol/app/backend; set -a; . /etc/greensol/erp.env; set +a; export BACKUP_SCHEDULER=False; exec setpriv --reuid=greensol --regid=greensol --init-groups /opt/greensol/venv-prod/bin/python manage.py "$@"); }
old collectstatic --noinput -v 0
old migrate --noinput -v 0
old shell -c "
from django.contrib.auth import get_user_model
from apps.common.tenancy import use_tenant
from apps.products.models import Product
get_user_model().objects.create_user(username='rehearsal', password='Rehearsal-only-77')
with use_tenant(1):
    for i in range(50): Product.objects.create(name=f'Rehearsal {i}', sku=f'R{i}', cost_price=10, retail_price=20)"
old migrate inventory 0006 -v 0
ln -sfn $D/releases/legacy $D/current; chown -h greensol-deploy: $D/current
systemctl enable --now greensol-gunicorn 2>/dev/null
nginx -t > /tmp/out 2>&1 || bad "the nginx configuration is not valid"
ok "the nginx configuration is valid"
expect "port 443 is in use by something else" test -n "$(ss -ltnH 'src 127.0.0.3 and sport = :443')"
systemctl restart nginx || {
  { journalctl -u nginx -n 12 --no-pager -o cat; ss -ltnp; } > /tmp/out 2>&1 || true
  bad "nginx did not restart"
}
ss -ltnpH | awk '/"nginx"/ {print $4}' | sort -u > /tmp/out
expect "nginx listens on the test ports only" test "$(paste -sd' ' /tmp/out)" = "127.0.0.1:$HTTP_PORT 127.0.0.1:$HTTPS_PORT"
sleep 5
expect "the pre-pipeline app is serving" curl -fsS -o /dev/null "https://$SITE/api/health/live/"
applied=$(sql "select count(*) from django_migrations"); rows=$(sql "select count(*) from products_product")

section "The key can only deploy"
for c in 'bash -i' 'id' "$D/deploy-production.sh deploy x; id" 'status$(id)'; do
  if sudo -u greensol-deploy SSH_ORIGINAL_COMMAND="$c" "$D/deploy-production.sh" --ssh >/dev/null 2>&1; then bad "accepted: $c"; fi
done; ok "other commands over SSH are refused"
if sudo -u greensol-deploy sudo -n id >/dev/null 2>&1; then bad "greensol-deploy can become root"; fi; ok "greensol-deploy cannot run anything else as root"
if sudo -u greensol-deploy cat /etc/greensol/erp.env >/dev/null 2>&1; then bad "erp.env is readable"; fi; ok "greensol-deploy cannot read erp.env"
echo x > /tmp/tampered; if as_deploy receive "$A" "$(printf '0%.0s' {1..64})" < /tmp/tampered >/dev/null 2>&1; then bad "checksum"; fi; ok "a bundle with a wrong checksum is refused"

section "Dry run with migrations nobody approved"
send "$A"; run_deploy deploy "$A" dry-run
expect "dry run stops for approval" test "$rc" != 0
expect "the backup restores and the migrations go forward, back and forward on a copy" said 'rehearsal PASSED'
expect "rollback leaves every table as in the backup" said 'back: OK, every table is identical'
expect "the copy is gone" test -z "$(sql "select 1 from pg_database where datname like 'precheck%'")"
expect "the live database was not migrated" test "$(sql "select count(*) from django_migrations")" = "$applied"
expect "the pre-pipeline app is still live" test "$(basename "$(readlink $D/current)")" = legacy
grep -oE '^ +inventory\.[0-9a-z_]+ sha256:[0-9a-f]{64}' /tmp/out | sed 's/^ *//' | sort -u > /tmp/approve; cat /tmp/approve
expect "it prints the approval lines" test -s /tmp/approve

section "Live deploy: unapproved, approved by name only, approved for other content"
run_deploy deploy "$A" live; expect "live deploy without approval is refused" test "$rc" != 0
(umask 022; cut -d' ' -f1 /tmp/approve > /etc/greensol/deploy-approved-migrations)
run_deploy deploy "$A" live; expect "a name without a hash approves nothing" test "$rc" != 0
sed 's/sha256:....../sha256:000000/' /tmp/approve > /etc/greensol/deploy-approved-migrations
run_deploy deploy "$A" live; expect "an approval for a changed file is refused" said 'not the one that was approved'
expect "nothing was migrated by the refused deploys" test "$(sql "select count(*) from django_migrations")" = "$applied"

section "Live deploy, approved"
cat /tmp/approve > /etc/greensol/deploy-approved-migrations
( for _ in $(seq 1 600); do curl -s -o /dev/null -w '%{http_code}\n' --max-time 5 "https://$SITE/api/health/live/"; sleep 0.2; done > /tmp/during ) & probe=$!
run_deploy deploy "$A" live; kill $probe 2>/dev/null || true
expect "live deploy succeeds" test "$rc" = 0
expect "the public health check reports the commit" live_is "$A"
expect "migrations are applied" test "$(sql "select count(*) from django_migrations")" -gt "$applied"
expect "business rows are unchanged" test "$(sql "select count(*) from products_product")" = "$rows"
expect "the migration run is recorded for root" sh -c 'grep -q "result: exit 0" /var/lib/greensol-deploy/migrated-*.log'
echo "answers during the deploy:"; sort /tmp/during | uniq -c
run_deploy deploy "$A" live; expect "deploying the same commit again changes nothing" said 'already live'

section "Website"
h() { curl -fsS -D- -o /dev/null --compressed "$@" | tr -d '\r'; }
asset=$(grep -oE 'assets/[A-Za-z0-9._-]+\.js' $D/current/frontend/dist/index.html | head -1)
h "https://$SITE/$asset" > /tmp/h1; h "https://$SITE/" > /tmp/h2; h -H 'Origin: https://evil.example' "https://$SITE/api/health/live/" > /tmp/h3
expect "JavaScript is compressed" grep -qi '^content-encoding: gzip' /tmp/h1
expect "hashed files are cached for a year" grep -qi 'immutable' /tmp/h1
expect "index.html is never served stale" grep -qi '^cache-control: no-cache' /tmp/h2
expect "the start page has the security headers" test "$(grep -ciE '^(x-content-type-options|x-frame-options|strict-transport-security):' /tmp/h2)" = 3
expect "API headers are not doubled" test "$(grep -ciE '^x-frame-options:' /tmp/h3)" = 1
if grep -qi '^access-control-allow-origin' /tmp/h3; then bad "another website may call the API"; fi; ok "another website may not call the API"
expect "http goes to https" test "$(curl -s -o /dev/null -w '%{http_code}' "http://$SITE/")" = 301
expect "admin page and its styles" curl -fsSL -o /dev/null -o /dev/null "https://$SITE/admin/login/" "https://$SITE/static/admin/css/base.css"
login() { curl -s -o /tmp/login -w '%{http_code}' -H 'Content-Type: application/json' -d "{\"username\":\"rehearsal\",\"password\":\"$1\"}" "https://$SITE/api/auth/login/"; }
expect "a wrong password is refused" test "$(login wrong)" != 200
echo "right password: HTTP $(login Rehearsal-only-77), $(head -c 160 /tmp/login | sed -E 's/"(access|refresh)": *"[^"]*"/"\1": "***"/g')"
expect "unknown API paths are not the web page" test "$(curl -s -o /dev/null -w '%{http_code}' "https://$SITE/api/none/")" = 404

section "Broken releases"
send "$NOFRONT"; run_deploy deploy "$NOFRONT" live
expect "a bundle without a frontend is refused" test "$rc" != 0; expect "... and the site stays up" live_is "$A"
send "$BROKEN"; run_deploy deploy "$BROKEN" live
expect "a backend that cannot start fails the deploy" test "$rc" != 0
expect "... it was switched on and rolled back by itself" said "is serving again"
expect "... the previous release answers" live_is "$A"
expect "... rows are still unchanged" test "$(sql "select count(*) from products_product")" = "$rows"

section "Rollback by hand and forward again"
run_deploy rollback legacy; expect "rollback to the pre-pipeline app" test "$rc" = 0
expect "it serves, on the migrated database" curl -fsS -o /dev/null "https://$SITE/api/health/live/"
run_deploy deploy "$A" live; expect "forward again" live_is "$A"

section "Monitoring"
systemctl start greensol-health-check; journalctl -u greensol-health-check -n 3 --no-pager -o cat
ok "health check passes"
systemctl stop greensol-gunicorn; if systemctl start greensol-health-check; then bad "health check missed a stopped app"; fi; journalctl -u greensol-health-check -n 6 --no-pager -o cat
ok "health check reports a stopped app"; systemctl start greensol-gunicorn
expect "pre-deploy backups are there, for root only" test "$(find /var/backups/greensol-predeploy -name '*.dump' -perm 600 -user root | wc -l)" -ge 2
echo "::endgroup::"; echo "ALL $n REHEARSAL CHECKS PASSED"; echo "**All $n checks passed**" >> "$GITHUB_STEP_SUMMARY"
