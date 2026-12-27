#!/bin/bash
# GreenSol ERP - production deploy on the VPS, run as greensol-deploy (deploy/vps/README.md).
#
# Installed at /opt/greensol/deploy/deploy-production.sh (greensol-deploy, 0750). GitHub Actions
# calls it over SSH; it can equally be run by hand. Privileged steps go through
# `sudo -n /usr/local/sbin/greensol-deployctl`, nothing else.
#
#   deploy-production.sh receive  <sha> <sha256>      bundle on stdin -> tmp/<sha>.tar.gz
#   deploy-production.sh deploy   <sha> dry-run|live   build release, gate, backup, rehearse, [migrate, activate]
#   deploy-production.sh rollback [<sha>|legacy]       re-activate the previous (or a named) release
#   deploy-production.sh status
#   deploy-production.sh --ssh                         dispatcher for an authorized_keys command=
#
# Layout (all under /opt/greensol/deploy, owned by greensol-deploy):
#   releases/<sha>/{backend,frontend/dist,venv->shared/venvs/<key>,REVISION,.complete}
#   releases/legacy/  symlinks to the pre-pipeline /opt/greensol/app (first rollback target)
#   current -> releases/<sha>     what nginx and gunicorn serve
#   shared/venvs/<key>/           virtualenvs keyed by python + requirements + constraints
#   shared/state/{previous,last_deploy}
#   logs/deploy-*.log             one log per run
#
# The live release is never modified: a new release is built beside it and becomes live by an
# atomic symlink switch, only after every check passed and a validated database backup exists.
set -Eeuo pipefail
umask 022
export PATH=/usr/local/bin:/usr/bin:/bin
export LC_ALL=C.UTF-8

# Raise SCRIPT_VERSION with every change here, and EXPECTED_WRAPPER_VERSION together with
# WRAPPER_VERSION in greensol-deployctl, so that scripts of different age never work together.
readonly SCRIPT_VERSION=3
readonly EXPECTED_WRAPPER_VERSION=3
readonly ROOT=/opt/greensol/deploy
readonly RELEASES=$ROOT/releases
readonly SHARED=$ROOT/shared
readonly VENVS=$SHARED/venvs
readonly STATE=$SHARED/state
readonly TMP=$ROOT/tmp
readonly LOGS=$ROOT/logs
readonly CURRENT=$ROOT/current
readonly WRAPPER=/usr/local/sbin/greensol-deployctl
readonly GATE=/usr/local/lib/greensol-deploy/migration_gate.py
readonly CTL="sudo -n $WRAPPER"
readonly MAX_BUNDLE_BYTES=$((400 * 1024 * 1024))

# Non-secret settings; $SHARED/deploy.env may override them (KEY=VALUE lines, see README).
PYTHON_BIN=""                      # empty = the interpreter /opt/greensol/venv-prod was built with
PIP_CONSTRAINTS=$SHARED/constraints.txt
KEEP_RELEASES=5
LOCAL_HEALTH_URL=http://127.0.0.1:8000/api/health/live/
PUBLIC_URL=https://greensolerp.com
HEALTH_TIMEOUT=90

die() { echo "deploy: ERROR: $*" >&2; exit 1; }
say() { echo "deploy: [$(date -u +%H:%M:%S)] $*"; }
step() { echo; echo "==> $*"; }

[ "$(id -un)" = greensol-deploy ] || die "run as greensol-deploy"

# Started by hand from root's shell the working directory may be unreadable (/root), which breaks
# child processes such as Python's parallel byte-compile.
SELF=$(readlink -f "$0"); readonly SELF
cd "$ROOT"

load_settings() {
  local f=$SHARED/deploy.env key value
  [ -f "$f" ] || return 0
  while IFS='=' read -r key value; do
    key=${key//[[:space:]]/}; value=${value%%#*}; value=$(echo "$value" | xargs)
    case "$key" in
      ''|\#*) ;;
      PYTHON_BIN) [[ $value =~ ^(/usr(/local)?|/opt/greensol/python/[A-Za-z0-9][A-Za-z0-9._-]*)/bin/python3(\.[0-9]+)?$ ]] || die "bad PYTHON_BIN"; PYTHON_BIN=$value ;;
      PIP_CONSTRAINTS) [[ $value =~ ^$SHARED/[A-Za-z0-9._-]+$ || -z $value ]] || die "bad PIP_CONSTRAINTS"; PIP_CONSTRAINTS=$value ;;
      KEEP_RELEASES) [[ $value =~ ^[0-9]+$ ]] && (( value >= 2 )) || die "bad KEEP_RELEASES"; KEEP_RELEASES=$value ;;
      LOCAL_HEALTH_URL) [[ $value =~ ^http://127\.0\.0\.1:[0-9]+/[A-Za-z0-9/_-]*$ ]] || die "bad LOCAL_HEALTH_URL"; LOCAL_HEALTH_URL=$value ;;
      PUBLIC_URL) [[ $value =~ ^https://[A-Za-z0-9.-]+$ ]] || die "bad PUBLIC_URL"; PUBLIC_URL=$value ;;
      HEALTH_TIMEOUT) [[ $value =~ ^[0-9]+$ ]] || die "bad HEALTH_TIMEOUT"; HEALTH_TIMEOUT=$value ;;
      *) die "unknown key in $f: $key" ;;
    esac
  done < "$f"
}

valid_sha() { [[ $1 =~ ^[0-9a-f]{40}$ ]]; }

start_log() {
  mkdir -p "$LOGS"; chmod 700 "$LOGS"
  LOG_FILE="$LOGS/deploy-$(date -u +%Y%m%d-%H%M%S)-$1.log"
  # A lost SSH connection must not stop a deploy halfway (between the switch and the health check
  # there would be no rollback). So hang-ups and closed pipes are ignored, and the output goes
  # through a reader that keeps writing the log when nobody is listening any more.
  trap '' HUP PIPE
  exec > >(copy_output) 2>&1
  say "log: $LOG_FILE"
}

copy_output() {
  local line
  trap '' HUP PIPE INT TERM
  while IFS= read -r line || [ -n "$line" ]; do
    printf '%s\n' "$line" 2>/dev/null >> "$LOG_FILE" || true
    printf '%s\n' "$line" 2>/dev/null || true
  done
}

# From the first change to production until it is verified (or rolled back), Ctrl-C and a plain
# kill are ignored too.
no_interrupts() { trap '' INT TERM; }

lock() {
  exec 9>"$ROOT/.deploy.lock"
  flock -n 9 || die "another deployment is running"
}

current_target() { [ -L "$CURRENT" ] && basename "$(readlink "$CURRENT")" || echo ""; }

# ---- receive ------------------------------------------------------------------------------------
cmd_receive() {
  local sha=$1 sum=$2
  valid_sha "$sha" || die "bad sha"
  [[ $sum =~ ^[0-9a-f]{64}$ ]] || die "bad sha256"
  mkdir -p "$TMP"; chmod 700 "$TMP"
  local part="$TMP/$sha.tar.gz.partial" out="$TMP/$sha.tar.gz"
  head -c $((MAX_BUNDLE_BYTES + 1)) > "$part"
  local size; size=$(stat -c %s "$part")
  (( size <= MAX_BUNDLE_BYTES )) || { rm -f "$part"; die "bundle larger than limit"; }
  echo "$sum  $part" | sha256sum -c --quiet - || { rm -f "$part"; die "bundle checksum mismatch"; }
  mv -f "$part" "$out"
  echo "$sum" > "$out.sha256"
  say "received bundle for $sha ($((size / 1024)) KiB, sha256 verified)"
  # Old bundles: keep the last few.
  { ls -1t "$TMP"/*.tar.gz 2>/dev/null || true; } | tail -n +6 | while read -r f; do rm -f -- "$f" "$f.sha256"; done
}

# ---- build --------------------------------------------------------------------------------------
resolve_python() {
  if [ -z "$PYTHON_BIN" ]; then
    local cfg=/opt/greensol/venv-prod/pyvenv.cfg exe home ver
    exe=$(awk -F' = ' '$1=="executable"{print $2}' "$cfg" 2>/dev/null || true)
    home=$(awk -F' = ' '$1=="home"{print $2}' "$cfg" 2>/dev/null || true)
    ver=$(awk -F' = ' '$1=="version" || $1=="version_info"{print $2}' "$cfg" 2>/dev/null | head -1 | cut -d. -f1,2)
    if [ -n "$exe" ] && [ -x "$exe" ]; then PYTHON_BIN=$exe
    elif [ -n "$home" ] && [ -n "$ver" ] && [ -x "$home/python$ver" ]; then PYTHON_BIN=$home/python$ver
    elif [ -n "$home" ] && [ -x "$home/python3" ]; then PYTHON_BIN=$home/python3
    else die "cannot determine the production Python; set PYTHON_BIN in $SHARED/deploy.env"; fi
  fi
  [ -x "$PYTHON_BIN" ] || die "PYTHON_BIN $PYTHON_BIN not executable"
}

extract_release() {
  local sha=$1 dest=$2
  local bundle="$TMP/$sha.tar.gz"
  [ -f "$bundle" ] || die "no bundle for $sha (run receive first)"
  echo "$(cat "$bundle.sha256")  $bundle" | sha256sum -c --quiet - || die "bundle checksum mismatch"
  # Refuse anything but plain files/dirs under release/ - no absolute paths, '..', links or devices.
  local bad
  bad=$(tar -tvzf "$bundle" | awk '$1 !~ /^[-d]/ {print}' | head -3)
  [ -z "$bad" ] || die "bundle contains links or special files: $bad"
  bad=$(tar -tzf "$bundle" | grep -Ev '^release/' | head -3 || true)
  [ -z "$bad" ] || die "bundle has entries outside release/: $bad"
  bad=$(tar -tzf "$bundle" | grep -E '(^|/)\.\.(/|$)' | head -3 || true)
  [ -z "$bad" ] || die "bundle has '..' entries"
  mkdir -p "$dest"
  tar -xzf "$bundle" -C "$dest" --strip-components=1 --no-same-owner --no-same-permissions
}

ensure_venv() {  # ensure_venv <release-dir>  -> echoes venv path
  local rel=$1 req="$1/backend/requirements.txt" key cons_hash=none
  [ -f "$req" ] || die "release has no backend/requirements.txt"
  [ -n "$PIP_CONSTRAINTS" ] && [ -f "$PIP_CONSTRAINTS" ] && cons_hash=$(sha256sum "$PIP_CONSTRAINTS" | cut -c1-64)
  key=$( { "$PYTHON_BIN" -c 'import sys; print(sys.version)'; sha256sum "$req" | cut -c1-64; echo "$cons_hash"; } | sha256sum | cut -c1-16)
  local venv="$VENVS/$key"
  if [ -f "$venv/.complete" ]; then
    say "virtualenv $key reused (requirements unchanged)" >&2
  else
    say "building virtualenv $key with $PYTHON_BIN" >&2
    rm -rf -- "$venv"; mkdir -p "$VENVS"
    "$PYTHON_BIN" -m venv "$venv" >&2
    local cons=(); [ "$cons_hash" != none ] && cons=(-c "$PIP_CONSTRAINTS")
    "$venv/bin/python" -m pip install --disable-pip-version-check --no-input --quiet --upgrade pip >&2
    "$venv/bin/python" -m pip install --disable-pip-version-check --no-input --require-virtualenv \
      -r "$req" "${cons[@]}" >&2
    "$venv/bin/python" -m pip check >&2
    "$venv/bin/python" -m pip freeze --all > "$venv/requirements.freeze"
    chmod -R go-w "$venv"
    touch "$venv/.complete"
  fi
  echo "$venv"
}

build_release() {
  local sha=$1 rel="$RELEASES/$1"
  if [ -f "$rel/.complete" ]; then
    say "release $sha already built; reusing it"
    return 0
  fi
  [ -e "$rel" ] && { say "removing an incomplete earlier build of $sha"; chmod -R u+w "$rel"; rm -rf -- "$rel"; }

  step "Extract release $sha"
  extract_release "$sha" "$rel"
  [ -f "$rel/frontend/dist/index.html" ] || die "bundle has no frontend/dist/index.html (frontend is built in CI)"
  grep -q '<div id="root"' "$rel/frontend/dist/index.html" || die "frontend/dist/index.html does not look like the SPA"
  echo "$sha" > "$rel/REVISION"

  step "Backend dependencies"
  resolve_python
  local venv; venv=$(ensure_venv "$rel")
  ln -sfn "$venv" "$rel/venv"
  say "python: $("$rel/venv/bin/python" -V 2>&1); django $("$rel/venv/bin/python" -c 'import django; print(django.get_version())')"

  step "Byte-compile and collect static files (no database, no secrets)"
  "$rel/venv/bin/python" -m compileall -q -j 0 "$rel/backend" >/dev/null
  local scratch; scratch=$(mktemp -d "$TMP/build.XXXXXX")
  (
    cd "$rel/backend"
    env -i PATH=/usr/bin:/bin HOME="$scratch" LANG=C.UTF-8 \
      DJANGO_SETTINGS_MODULE=config.settings SECRET_KEY="build-only-$(head -c 24 /dev/urandom | base64 | tr -dc A-Za-z0-9)" \
      DEBUG=False LOG_DIR="$scratch" AUTO_MIGRATE=False BACKUP_SCHEDULER=False PYTHONDONTWRITEBYTECODE=1 \
      "$rel/venv/bin/python" manage.py collectstatic --noinput --clear -v 0
  )
  rm -rf -- "$scratch"
  [ -d "$rel/backend/static/admin" ] || die "collectstatic produced no admin assets"
  rm -f "$rel/backend/db.sqlite3"   # never ship a SQLite file, even an empty one

  # Readable by the app (greensol) and nginx, writable by nobody but this user.
  chmod -R u+rwX,go+rX,go-w "$rel"
  touch "$rel/.complete"
  say "release $sha built"
}

# ---- health -------------------------------------------------------------------------------------
wait_local_health() {  # wait_local_health <expected-commit-prefix or ''>
  # Real host name: ALLOWED_HOSTS of an older release may not list 127.0.0.1, and a 400 here would
  # make a good rollback look broken.
  local want=$1 deadline=$(( $(date +%s) + HEALTH_TIMEOUT )) body="" host=${PUBLIC_URL#https://}
  while (( $(date +%s) < deadline )); do
    body=$(curl -fsS --max-time 5 -H "Host: $host" -H 'X-Forwarded-Proto: https' "$LOCAL_HEALTH_URL" 2>/dev/null || true)
    if [[ $body == *'"status": "ok"'* || $body == *'"status":"ok"'* ]]; then
      if [ -z "$want" ] || [[ $body == *"\"${want:0:7}\""* ]]; then
        say "local health OK: $body"; return 0
      fi
    fi
    sleep 2
  done
  say "local health FAILED (last answer: ${body:-none})"
  return 1
}

check_public() {  # check_public <expected-commit-prefix>
  local want=$1 body code asset
  body=$(curl -fsS --max-time 15 "$PUBLIC_URL/api/health/live/" 2>/dev/null || true)
  [[ $body == *"\"${want:0:7}\""* ]] || { say "public health did not report ${want:0:7}: ${body:-no answer}"; return 1; }
  say "public health OK: $body"
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$PUBLIC_URL/")
  [ "$code" = 200 ] || { say "public / answered HTTP $code"; return 1; }
  # One hashed asset of the NEW index.html must be served (proves nginx serves the new build).
  asset=$(grep -o 'assets/[A-Za-z0-9._-]*\.js' "$RELEASES/$want/frontend/dist/index.html" | head -1 || true)
  if [ -n "$asset" ]; then
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$PUBLIC_URL/$asset")
    [ "$code" = 200 ] || { say "new frontend asset $asset answered HTTP $code"; return 1; }
    say "public frontend OK (index + $asset)"
  fi
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$PUBLIC_URL/static/admin/css/base.css")
  [ "$code" = 200 ] || say "WARNING: /static/admin/css/base.css answered HTTP $code"
  return 0
}

# ---- activate / rollback ------------------------------------------------------------------------
switch_to() {  # atomic: current -> releases/<name>
  local name=$1
  [ -d "$RELEASES/$name" ] || die "release $name not found"
  ln -sfn "$RELEASES/$name" "$ROOT/.current.tmp"
  mv -Tf "$ROOT/.current.tmp" "$CURRENT"
  say "current -> releases/$name"
}

rollback_to() {  # rollback_to <name>; returns non-zero if the rollback itself is unhealthy
  local name=$1
  say "ROLLING BACK to $name"
  switch_to "$name"
  $CTL restart || { say "restart during rollback failed"; return 1; }
  local want=""; [ "$name" != legacy ] && want=$name
  wait_local_health "$want" || return 1
  say "rollback to $name healthy"
}

prune() {
  local cur prev n=0 d
  cur=$(current_target); prev=$(cat "$STATE/previous" 2>/dev/null || true)
  while IFS= read -r d; do
    d=$(basename "$d")
    valid_sha "$d" || continue
    if [ "$d" = "$cur" ] || [ "$d" = "$prev" ]; then continue; fi
    n=$((n + 1))
    if (( n > KEEP_RELEASES )); then
      chmod -R u+w "$RELEASES/$d"; rm -rf -- "${RELEASES:?}/$d"; say "pruned old release $d"
    fi
  done < <(ls -1dt "$RELEASES"/*/ 2>/dev/null)
  # Virtualenvs no release links to any more.
  local used; used=$(for d in "$RELEASES"/*/venv; do readlink -f "$d" 2>/dev/null; done | sort -u)
  for d in "$VENVS"/*/; do
    d=${d%/}
    [ -d "$d" ] || continue
    grep -qxF "$d" <<<"$used" || { chmod -R u+w "$d"; rm -rf -- "$d"; say "pruned unused virtualenv $(basename "$d")"; }
  done
  find "$LOGS" -maxdepth 1 -name 'deploy-*.log' -mtime +120 -delete 2>/dev/null || true
}

require_backup_window() {
  step "ERP backup window"
  $CTL backup-window || die "an ERP backup or restore is running or about to (or its state is unknown). Nothing was changed; deploy again later."
}

# ---- deploy -------------------------------------------------------------------------------------
cmd_deploy() {
  local sha=$1 mode=$2
  valid_sha "$sha" || die "bad sha"
  [[ $mode =~ ^(dry-run|live)$ ]] || die "mode must be dry-run or live"
  start_log "${sha:0:12}"
  lock
  load_settings
  say "GreenSol deploy: release $sha, mode $mode, script v$SCRIPT_VERSION"
  local wv; wv=$($CTL version) || die "privileged wrapper not available (sudo rule / install missing)"
  [ "$wv" = "$EXPECTED_WRAPPER_VERSION" ] || die "greensol-deployctl is v$wv, this script needs v$EXPECTED_WRAPPER_VERSION: reinstall it (README)"
  local before; before=$(current_target)
  say "currently live: ${before:-<none: pipeline not cut over yet>}"

  # Early, to fail before the build; checked again right before anything changes.
  [ "$mode" != live ] || require_backup_window

  build_release "$sha"

  step "Preflight (environment, permissions, disk)"
  $CTL preflight "$sha"
  step "Django checks and database identity"
  $CTL check "$sha"
  step "Migration plan"
  local gate=0; $CTL migration-plan "$sha" || gate=$?
  case $gate in
    0) say "no pending migrations" ;;
    10) say "pending migrations are permitted by policy/approval" ;;
    20) [ "$mode" = dry-run ] || die "migration gate BLOCKED the deploy. Nothing was changed. Review the plan above; approve with the README procedure, then re-run."
        say "migrations are NOT approved yet; the dry run goes on, to rehearse them on a copy for the review" ;;
    *) die "migration gate BLOCKED the deploy (exit $gate). Nothing was changed. Review the plan above; approve with the README procedure, then re-run." ;;
  esac

  step "Database backup (pg_dump -Fc, validated with pg_restore -l)"
  $CTL backup "$sha"
  if [ "$gate" != 0 ]; then
    step "Migration rehearsal on a restored copy of that backup"
    $CTL rehearse "$sha" || die "the rehearsal failed. The live database was not touched."
  fi

  if [ "$mode" = dry-run ] && [ "$gate" = 20 ]; then
    die "dry run finished: release $sha is built and its migrations passed the rehearsal, but they need approval (see the plan above and the README). Production was not changed."
  fi
  if [ "$mode" = dry-run ]; then
    step "DRY RUN complete: release $sha is built and verified; production was not changed"
    [ "$gate" = 10 ] && say "a live deploy WOULD apply the pending migrations listed above"
    return 0
  fi
  if [ "$before" = "$sha" ]; then
    say "release $sha is already live; restarting it is not needed"
    wait_local_health "$sha" && check_public "$sha" && return 0
    die "already-live release is unhealthy; investigate (rollback: deploy-production.sh rollback)"
  fi
  [ -n "$before" ] || die "no current release: complete the one-time cut-over (README step 'Cut over') before a live deploy"

  require_backup_window
  no_interrupts
  if [ "$gate" = 10 ]; then
    step "Apply migrations"
    $CTL migrate "$sha"
  fi

  step "Activate release $sha"
  echo "$before" > "$STATE/previous.tmp" && mv -f "$STATE/previous.tmp" "$STATE/previous"
  switch_to "$sha"
  local ok=1
  $CTL restart || ok=0
  if (( ok )); then wait_local_health "$sha" || ok=0; fi
  if (( ok )); then check_public "$sha" || ok=0; fi
  if (( ! ok )); then
    step "Deploy FAILED after activation: rolling back"
    if rollback_to "$before"; then
      [ "$gate" = 10 ] && say "NOTE: migrations applied for $sha stay in the database (additive by policy). The pre-deploy backup is listed above; it is NOT restored automatically."
      die "deploy of $sha failed; $before is serving again"
    fi
    die "deploy of $sha failed AND the rollback to $before is unhealthy: manual intervention needed NOW"
  fi

  printf 'release=%s\nprevious=%s\nat=%s\n' "$sha" "$before" "$(date -u +%FT%TZ)" > "$STATE/last_deploy"
  step "Deploy of $sha SUCCEEDED (previous release $before kept for rollback)"
  prune
}

cmd_rollback() {
  local target=${1:-}
  start_log rollback
  lock
  load_settings
  [ -n "$target" ] || target=$(cat "$STATE/previous" 2>/dev/null || true)
  [ -n "$target" ] || die "no previous release recorded; name one: rollback <sha>|legacy"
  [[ $target == legacy ]] || valid_sha "$target" || die "bad release name"
  [ -f "$RELEASES/$target/.complete" ] || [ "$target" = legacy ] || die "release $target is not a complete build"
  # A rollback is an emergency: warn, never refuse.
  $CTL backup-window || say "WARNING: an ERP backup or restore may be interrupted by this rollback; check the backup history afterwards"
  local before; before=$(current_target)
  [ "$before" != "$target" ] || die "$target is already live"
  no_interrupts
  echo "$before" > "$STATE/previous"
  rollback_to "$target" || die "rollback to $target is unhealthy: manual intervention needed"
  [ "$target" = legacy ] || check_public "$target" || say "WARNING: public check failed after rollback"
  say "rolled back from $before to $target (the database was not changed)"
}

cmd_status() {
  load_settings
  echo "script_version=$SCRIPT_VERSION"
  echo "script_sha256=$(sha256sum "$SELF" | cut -c1-64)"
  echo "wrapper_version=$($CTL version 2>/dev/null || echo unavailable)"
  echo "wrapper_sha256=$(sha256sum "$WRAPPER" 2>/dev/null | cut -c1-64)"
  echo "gate_sha256=$(sha256sum "$GATE" 2>/dev/null | cut -c1-64)"
  echo "current=$(current_target)"
  echo "previous=$(cat "$STATE/previous" 2>/dev/null || true)"
  echo "releases=$(ls -1t "$RELEASES" 2>/dev/null | tr '\n' ' ')"
  [ -f "$STATE/last_deploy" ] && sed 's/^/last_deploy_/' "$STATE/last_deploy"
  return 0
}

# Forced-command dispatcher: authorized_keys  restrict,command="/opt/greensol/deploy/deploy-production.sh --ssh" ...
cmd_ssh() {
  local cmdline=${SSH_ORIGINAL_COMMAND:-}
  [[ $cmdline =~ ^[A-Za-z0-9\ ./_-]*$ ]] || die "rejected command"
  read -r -a words <<<"$cmdline"
  [ "${words[0]:-}" = "$ROOT/deploy-production.sh" ] && words=("${words[@]:1}")
  case "${words[0]:-}" in
    receive|deploy|rollback|status) exec "$SELF" "${words[@]}" ;;
    *) die "rejected command" ;;
  esac
}

mkdir -p "$RELEASES" "$VENVS" "$STATE" "$TMP" "$LOGS"
case "${1:-}" in
  receive) [ $# -eq 3 ] || die "usage: receive <sha> <sha256>"; cmd_receive "$2" "$3" ;;
  deploy) [ $# -eq 3 ] || die "usage: deploy <sha> dry-run|live"; cmd_deploy "$2" "$3" ;;
  rollback) [ $# -le 2 ] || die "usage: rollback [<sha>|legacy]"; cmd_rollback "${2:-}" ;;
  status) cmd_status ;;
  --ssh) cmd_ssh ;;
  *) die "usage: receive <sha> <sha256> | deploy <sha> dry-run|live | rollback [<sha>|legacy] | status" ;;
esac
