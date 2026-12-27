#!/bin/bash
# READ-ONLY inspection of the production VPS (Nginx, Gunicorn, paths, deploy settings).
#
#   Run as root:  bash inspect-vps.sh
#
# Prints to the terminal only. It writes no file (not even a report or a temp file), restarts
# nothing, changes no permission, runs no migration, no Django and no application code.
#
#  * /etc/greensol/erp.env: variable NAMES only, never a value.
#  * systemd Environment= lines: names only. Other config lines that look secret are masked.
#  * git runs as the owner of the checkout, not as root, with its index refresh disabled.
#  * `nginx -t` / `nginx -T` are not used: as root they can create missing log files and folders.
#
# Masking is a safety net, not a guarantee: read the output before you paste it anywhere.
set -u
set -f                                   # no wildcard expansion of anything read from a file
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C.UTF-8 SYSTEMD_PAGER=cat PAGER=cat
unset BASH_ENV ENV CDPATH PYTHONPATH LD_PRELOAD LD_LIBRARY_PATH

BASE=/opt/greensol
APP=$BASE/app
VENV=$BASE/venv-prod
DEPLOY=$BASE/deploy
ENV_FILE=/etc/greensol/erp.env
SERVICE=greensol-gunicorn
SITE=/etc/nginx/sites-available/greensol-erp
DOMAIN=greensolerp.com

[ "$(id -u)" -eq 0 ] || { echo "Run this as root (it only reads, but erp.env is root-only)." >&2; exit 1; }

sec() { echo; echo "===== $* ====="; }
have() { command -v "$1" >/dev/null 2>&1; }

# Hides values in config text: Environment= (with continuation lines), any line naming a secret,
# user:password@ in URLs, and long random-looking strings.
mask() {
  awk '
    hiding { print "    <continuation hidden>"; hiding = ($0 ~ /\\$/); next }
    /^[ \t]*Environment[ \t]*=/ {
      name = $0; sub(/^[ \t]*Environment[ \t]*=[ \t]*["\047]?/, "", name)
      if (name ~ /^[A-Za-z_][A-Za-z0-9_]*=/) sub(/=.*/, "", name); else name = "?"
      print "Environment=" name "=<hidden>"; hiding = ($0 ~ /\\$/); next
    }
    {
      low = tolower($0)
      if (match(low, /secret|passw|pwd|token|api_?key|private|credential|database_url|redis_url|dsn|authorization|bearer/)) {
        print substr($0, 1, RSTART + RLENGTH - 1) " <rest of line hidden>"; hiding = ($0 ~ /\\$/); next
      }
      print
    }' | sed -E 's#://[^/@[:space:]]+@#://<hidden>@#g; s#[A-Za-z0-9+=_-]{40,}#<long string hidden>#g'
}

# Shows a config file, masked. Refuses symlinks and non-files outside /etc, because the app user
# could point one at something only root may read.
show() {
  case "$1" in /etc/*) ;; *) [ -L "$1" ] && { echo "(symlink, not read) $1"; return; } ;; esac
  [ -f "$1" ] || { echo "(absent) $1"; return; }
  echo "--- $1"; mask < "$1"
}

perms() {
  local p
  for p in "$@"; do
    if [ -L "$p" ]; then echo "symlink $p -> $(readlink "$p")"
    elif [ -e "$p" ]; then stat -c '%U:%G %a %n' "$p"
    else echo "(absent) $p"; fi
  done
}

sec "system"
sed -n 's/^PRETTY_NAME=//p' /etc/os-release; uname -r
free -m | head -n 2
df -hP / /opt /var/backups 2>/dev/null
for c in python3 python3.12 python3.13 python3.14 node npm git curl flock setpriv pg_dump pg_restore psql nginx redis-cli; do
  printf '%-12s %s\n' "$c" "$(command -v "$c" || echo -)"
done
python3 -I -V 2>&1
ls /usr/lib/postgresql 2>/dev/null
for s in postgresql redis-server nginx "$SERVICE"; do
  printf '%-20s %s\n' "$s" "$(systemctl is-active "$s" 2>/dev/null)"
done
echo "-- listening TCP ports:"; ss -H -ltn 2>/dev/null | awk '{print $4}' | sort -u

sec "nginx"
nginx -v 2>&1
systemctl show nginx -p ActiveState -p ActiveEnterTimestamp -p FragmentPath
echo "-- enabled sites and conf.d:"
find /etc/nginx/sites-enabled /etc/nginx/conf.d -mindepth 1 -maxdepth 1 -printf '%p -> %l\n' 2>/dev/null
show /etc/nginx/nginx.conf
show "$SITE"
echo "-- every other config that mentions this app (names only):"
grep -rlE "greensol|127\.0\.0\.1:8000" /etc/nginx 2>/dev/null

sec "gunicorn service"
systemctl cat "$SERVICE" 2>&1 | mask
echo "-- effective values:"
systemctl show "$SERVICE" -p User -p Group -p WorkingDirectory -p ExecStart -p ExecReload \
  -p EnvironmentFiles -p FragmentPath -p DropInPaths -p MainPID -p ActiveState -p ActiveEnterTimestamp \
  -p NRestarts -p TimeoutStopUSec -p ProtectSystem -p ProtectHome -p ReadWritePaths 2>&1 | mask
show "$APP/backend/gunicorn.conf.py"

sec "application paths (owner:group mode path)"
perms "$BASE" "$APP" "$APP/backend" "$APP/backend/config/settings.py" "$APP/frontend" "$APP/frontend/dist" \
  "$APP/frontend/dist/index.html" "$APP/backend/static" "$APP/backend/staticfiles" "$APP/backend/media" \
  "$APP/backend/backups" "$APP/backend/logs" "$APP/logs" "$APP/config" "$VENV" /var/backups/greensol /var/log/greensol
echo "-- data folder sizes (no file names):"
for d in "$APP/backend/media" "$APP/backend/backups" "$APP/backend/logs" "$APP/logs" /var/backups/greensol; do
  [ -d "$d" ] && echo "$d: $(find "$d" -type f -printf . 2>/dev/null | wc -c) files, $(du -sh "$d" 2>/dev/null | cut -f1)"
done
echo "-- folders under $APP holding files owned by greensol (count, folder; media/backups left out):"
find "$APP" \( -name node_modules -o -name .git -o -path "$APP/backend/media" -o -path "$APP/backend/backups" \) -prune \
  -o -type f -user greensol -printf '%h\n' 2>/dev/null | sort | uniq -c | sort -rn | head -n 15

sec "python environment (read from files, venv not executed)"
if [ -f "$VENV/pyvenv.cfg" ] && [ ! -L "$VENV/pyvenv.cfg" ]; then
  grep -E '^(home|version|version_info|executable|include-system-site-packages)[[:space:]]*=' "$VENV/pyvenv.cfg"
else echo "(absent) $VENV/pyvenv.cfg"; fi
find "$VENV/lib" -maxdepth 3 -type d -name '*.dist-info' -printf '%f\n' 2>/dev/null | sed 's/\.dist-info$//' | sort -f

sec "git state of $APP"
if [ -d "$APP/.git" ] && have git && have setpriv; then
  OUID=$(stat -c %u "$APP/.git"); OGID=$(stat -c %g "$APP/.git")
  echo "(running git as uid $OUID, the owner of .git)"
  g() {
    setpriv --reuid="$OUID" --regid="$OGID" --clear-groups --no-new-privs \
      env -i PATH="$PATH" LC_ALL=C.UTF-8 HOME=/nonexistent GIT_CONFIG_GLOBAL=/dev/null \
      GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 GIT_NO_LAZY_FETCH=1 \
      git --no-pager -c safe.directory="$APP" -c core.fsmonitor=false -c diff.autoRefreshIndex=false -c core.hooksPath=/dev/null \
      -C "$APP" "$@" 2>&1
  }
  g log -1 --no-show-signature --format='HEAD %H%n%cd'
  echo "branch: $(g rev-parse --abbrev-ref HEAD)"
  echo "origin: $(g config --get remote.origin.url | sed -E 's#://[^/@]+@#://<hidden>@#; s#\?.*##')"
  echo "-- changed / untracked paths (first 40):"; g status --short | head -n 40
  echo "-- size of the local edits:"; g diff --no-ext-diff --no-textconv --stat | tail -n 40
  echo "-- setting names on changed lines of settings.py (no values):"
  g diff --no-ext-diff --no-textconv -U0 -- backend/config/settings.py |
    sed -nE 's/^([+-])[[:space:]]*([A-Z][A-Z0-9_]*)[[:space:]]*=.*/\1 \2/p' | sort -u
else echo "skipped: no $APP/.git directory, or git/setpriv missing"; fi

sec "environment file: names only"
perms /etc/greensol "$ENV_FILE"
if [ -f "$ENV_FILE" ]; then
  # Upper-case names only, so a stray line of a multi-line key can never be taken for a name.
  names=$(sed -nE 's/^[[:space:]]*(export[[:space:]]+)?([A-Z][A-Z0-9_]*)[[:space:]]*=.*/\2/p' "$ENV_FILE" | sort)
  printf '%s\n' "$names" | uniq
  echo "-- defined more than once: $(printf '%s\n' "$names" | uniq -d | paste -sd' ')"
  echo "-- names the deploy setup needs:"
  for n in DEPLOYMENT_ENVIRONMENT AUTO_MIGRATE ALLOWED_HOSTS MEDIA_ROOT BACKUP_DIR LOG_DIR BACKUP_SCHEDULER; do
    if printf '%s\n' "$names" | grep -qx "$n"; then echo "$n present"; else echo "$n MISSING"; fi
  done
fi

sec "deploy pipeline settings"
id greensol 2>&1; id greensol-deploy 2>&1
perms "$DEPLOY" "$DEPLOY/current" "$DEPLOY/releases" "$DEPLOY/shared" "$DEPLOY/tmp" "$DEPLOY/deploy-production.sh" \
  /usr/local/sbin/greensol-deployctl /usr/local/lib/greensol-deploy/migration_gate.py \
  /etc/sudoers.d/greensol-deploy /etc/greensol/deploy.conf /etc/greensol/deploy-approved-migrations
show /etc/sudoers.d/greensol-deploy
show /etc/greensol/deploy.conf
DHOME=$(getent passwd greensol-deploy | cut -d: -f6)
if [ -n "$DHOME" ]; then
  AK=$DHOME/.ssh/authorized_keys
  perms "$DHOME" "$DHOME/.ssh" "$AK"
  if [ -f "$AK" ] && [ ! -L "$AK" ]; then
    echo "keys: $(grep -cE '^[^#]*(ssh-|ecdsa-|sk-)' "$AK"), of which with a forced command: $(grep -cE '^[^#]*command=' "$AK")"
  fi
fi

sec "health (GET requests, no login)"
curl -q -sS --max-time 10 -H "Host: $DOMAIN" -H 'X-Forwarded-Proto: https' http://127.0.0.1:8000/api/health/live/ 2>&1 | head -c 500; echo
for u in / /api/health/live/ /static/admin/css/base.css; do
  curl -q -sS -o /dev/null -w "GET $u -> %{http_code}\n" --max-time 10 "https://$DOMAIN$u" 2>&1
done

echo; echo "Inspection finished. Nothing was changed."
