#!/bin/bash
# READ-ONLY inspection of the production VPS before the deploy pipeline is set up.
# Run as root:   sudo bash inspect-vps.sh 2>&1 | tee /root/greensol-inspect.txt
#
# It changes nothing, restarts nothing, and prints no secret values: from erp.env only the
# variable NAMES are shown (plus DEBUG / AUTO_MIGRATE / DEPLOYMENT_ENVIRONMENT, which are not
# secret). Lines of the settings diff that mention a key/password/secret are masked.
# Still: read the output before you paste it anywhere.
set -u
export LC_ALL=C.UTF-8
APP=/opt/greensol/app
sec() { echo; echo "===== $* ====="; }
mask() { sed -E 's/((SECRET|PASSWORD|PASSWD|TOKEN|KEY)[A-Za-z_]*[[:space:]]*[=:][[:space:]]*).*/\1<masked>/I'; }

sec "system"
. /etc/os-release; echo "$PRETTY_NAME  kernel $(uname -r)"
free -m | head -2; df -hP / /opt /var/backups 2>/dev/null
for c in python3 python3.12 python3.13 python3.14 node npm git curl flock setpriv pg_dump pg_restore psql nginx redis-cli shellcheck; do
  printf '%-12s %s\n' "$c" "$(command -v $c 2>/dev/null || echo -)"
done
python3 -V 2>&1; pg_dump --version 2>&1; ls /usr/lib/postgresql 2>/dev/null; pg_lsclusters 2>/dev/null
systemctl is-active postgresql redis-server nginx greensol-gunicorn 2>&1 | paste -sd' '

sec "users"
id greensol; id greensol-deploy
sudo -l -U greensol-deploy 2>&1 | tail -n +1
ls -la ~greensol-deploy/.ssh 2>&1
ssh-keygen -lf ~greensol-deploy/.ssh/authorized_keys 2>&1
grep -c 'command=' ~greensol-deploy/.ssh/authorized_keys 2>/dev/null | sed 's/^/authorized_keys lines with command=: /'

sec "directories (owner group mode path)"
for d in /opt/greensol /opt/greensol/app /opt/greensol/app/backend /opt/greensol/app/frontend \
         /opt/greensol/app/frontend/dist /opt/greensol/app/backend/static /opt/greensol/app/backend/media \
         /opt/greensol/app/backend/backups /opt/greensol/app/backend/logs /opt/greensol/app/logs \
         /opt/greensol/app/config /opt/greensol/venv-prod /opt/greensol/deploy /opt/greensol/deploy/releases \
         /opt/greensol/deploy/shared /opt/greensol/deploy/tmp /etc/greensol /var/backups/greensol /var/log/greensol; do
  [ -e "$d" ] && stat -c '%U %G %a %n' "$d" || echo "(absent) $d"
done
for d in /opt/greensol/app/backend/media /opt/greensol/app/backend/backups /opt/greensol/app/backend/logs /opt/greensol/app/logs; do
  [ -d "$d" ] && echo "$d: $(find "$d" -type f 2>/dev/null | wc -l) files, $(du -sh "$d" 2>/dev/null | cut -f1)"
done
ls -la /opt/greensol/app/config 2>/dev/null
echo "where does greensol write? (files owned by greensol under $APP, first 15)"
find "$APP" -user greensol -not -path '*/node_modules/*' 2>/dev/null | head -15
ls -la /var/backups/greensol 2>/dev/null | tail -n 8

sec "python environment"
cat /opt/greensol/venv-prod/pyvenv.cfg 2>&1
/opt/greensol/venv-prod/bin/python -V 2>&1
/opt/greensol/venv-prod/bin/python -m pip freeze --all 2>/dev/null | grep -iE '^(django|djangorestframework|gunicorn|psycopg|pillow|pandas|whitenoise|cryptography|redis|django-redis)'

sec "git state of $APP (read-only)"
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$APP"
git -C "$APP" log -1 --format='HEAD %H %cd %s' 2>&1
git -C "$APP" branch -vv 2>&1 | head -3
git -C "$APP" remote -v 2>&1 | sed -E 's#//[^@/]+@#//<credentials>@#'
echo "-- changed / untracked files:"; git -C "$APP" status --short 2>&1 | head -40
echo "-- diff of the production-specific edits (secret-looking lines masked):"
git -C "$APP" diff -- backend/config/settings.py frontend/src/utils/backendStatus.js 2>&1 | mask

sec "gunicorn service"
systemctl cat greensol-gunicorn 2>&1 | mask
systemctl show greensol-gunicorn -p User -p Group -p WorkingDirectory -p ExecStart -p EnvironmentFiles -p MainPID -p ActiveEnterTimestamp 2>&1 | mask

sec "environment file: names only"
stat -c '%U %G %a %n' /etc/greensol/erp.env
sed -nE 's/^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=.*/\2/p' /etc/greensol/erp.env | sort | paste -sd' '
grep -E '^[[:space:]]*(DEBUG|AUTO_MIGRATE|DEPLOYMENT_ENVIRONMENT|BACKUP_SCHEDULER|BACKUP_SCHEDULER_ENABLED|DB_HOST|DB_PORT)=' /etc/greensol/erp.env

sec "nginx site (no secrets in it; certificate paths are not secret)"
ls -la /etc/nginx/sites-enabled/ 2>&1
cat /etc/nginx/sites-available/greensol-erp 2>&1
nginx -t 2>&1 | tail -2

sec "health (read-only GETs)"
curl -sS --max-time 10 -H 'X-Forwarded-Proto: https' http://127.0.0.1:8000/api/health/live/; echo
curl -sS --max-time 10 https://greensolerp.com/api/health/live/; echo
curl -sS -o /dev/null -w 'GET / -> %{http_code}\n' --max-time 10 https://greensolerp.com/
curl -sS -o /dev/null -w 'GET /static/admin/css/base.css -> %{http_code}\n' --max-time 10 https://greensolerp.com/static/admin/css/base.css
curl -sS --max-time 20 https://greensolerp.com/api/health/ | head -c 1500; echo
echo; echo "inspection done - nothing was changed"
