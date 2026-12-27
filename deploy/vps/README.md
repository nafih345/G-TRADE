# GreenSol ERP: production deploy to the VPS

Push to `main` → GitHub Actions tests and builds → SSH to the VPS as `greensol-deploy` → `deploy-production.sh`
builds an immutable release, checks it, backs up the database, rehearses and applies only approved migrations,
switches one symlink, restarts gunicorn, verifies health, and rolls back the code by itself if the new release is unhealthy.

## Layout on the server

```
/opt/greensol/deploy/                      greensol-deploy, 0755
  deploy-production.sh                     the deploy (runs as greensol-deploy)
  current -> releases/<sha>                what nginx and gunicorn serve (atomic switch)
  releases/<40-hex sha>/                   immutable: backend/, frontend/dist/, venv -> shared/venvs/<key>, REVISION
  releases/legacy/                         symlinks to the pre-pipeline /opt/greensol/app + venv-prod (first rollback target)
  shared/venvs/<key>/                      virtualenvs keyed by python + requirements.txt + constraints
  shared/constraints.txt                   exact package versions (seeded from venv-prod)
  shared/deploy.env                        non-secret deploy settings (deploy.env.example)
  shared/state/                            previous release, last deploy
  logs/deploy-*.log                        one log per run (0700)
  tmp/                                     received bundles (0700)

root-owned, installed by hand, never changed by a deploy:
  /usr/local/sbin/greensol-deployctl                 the only thing greensol-deploy may sudo
  /usr/local/lib/greensol-deploy/migration_gate.py   migration plan classifier
  /etc/sudoers.d/greensol-deploy
  /etc/systemd/system/greensol-gunicorn.service.d/release.conf   gunicorn runs from current/ (greensol-gunicorn-release.conf)
  /etc/greensol/deploy.conf                          MIGRATION_POLICY, backup retention, backup guard
  /usr/local/bin/greensol-backup-check + systemd .service/.timer   hourly check of the ERP's own backups
  /etc/greensol/deploy-approved-migrations           migrations a human approved (one app.name per line)
  /etc/greensol/erp.env                              secrets (unchanged; 6 non-secret keys added once)
  /var/backups/greensol-predeploy/predeploy_*.dump   pre-deploy pg_dump archives (root, 0700)
```

Media and logs stay where they are today: `MEDIA_ROOT` and `LOG_DIR` in erp.env point at the existing
`/opt/greensol/app/backend/{media,logs}`. The app's own backups go to a new folder,
`/opt/greensol/data/app-backups` (`BACKUP_DIR`). `/var/backups/greensol` belongs to `postgres`; nothing here touches it.
Never pull, clean or delete `/opt/greensol/app`: it holds that data and is the `legacy` rollback target.
`deploy`, `releases` and `shared` must be 0755, or neither nginx nor gunicorn can reach a release.
A release is read-only to `greensol`, so the running app cannot change its own code.

## Trust boundaries

| Who | Can | Cannot |
|---|---|---|
| GitHub Actions (SSH key) | upload a bundle, build/deploy/roll back releases as `greensol-deploy` | open erp.env itself, run anything as root |
| `greensol-deploy` | build releases, `sudo greensol-deployctl <fixed subcommand>` | arbitrary root commands, open erp.env itself, approve migrations |
| `greensol-deployctl` (root) | read erp.env, pg_dump, run Django **as greensol**, restart the service | run release code as root |
| root (you) | approve migrations, change the wrapper/gate/sudoers | — |

Deployed code runs as `greensol`, which has the database password. So whoever holds the deploy key or can
push to `main` can reach the data through the code they deploy; the gate stops accidents, not a malicious release.

## Migration safety

Every deploy prints the migration plan. `MIGRATION_POLICY=manual` (start here): any pending migration blocks the
deploy until approved. `safe`: purely additive, reversible ones (new tables, nullable/defaulted columns, indexes,
metadata-only changes) apply unattended (after the same rehearsal). Removes, renames, type changes, RunPython/RunSQL, irreversible and non-atomic migrations
always need approval. Migrations run only after a validated backup of the same release taken within 90 minutes,
and only once gunicorn runs from `current/` (after the cut-over).
A code rollback never undoes migrations, and **no backup is ever restored automatically**.

**Rehearsal**: while a migration is pending, every dry run and every live deploy first restores its own backup into the
throwaway database `precheck_rehearsal`, runs the opening stock precheck (when the release has it), applies the migrations, undoes
them, compares every table with the backup, and applies them again. Then the copy is dropped. `migrate` refuses to run without a
rehearsal of the same release that passed in the last 90 minutes. The deploy log is public, so it only shows the verdict and counts. The details are in
`/var/lib/greensol-deploy/rehearsal-*.txt`, and each live run in `migrated-*.log` there (root only).

To approve: read the plan in the dry run's log and the rehearsal report on the server, then add the lines the plan printed, as root:
```
echo 'sales.0049_payment_corrections sha256:<64 characters from the log>' >> /etc/greensol/deploy-approved-migrations
```
and run the workflow with `live`. The hash is that of the migration file, so if a later commit changes it, it is blocked again. A name without a hash approves nothing.

## Backups

| Backup | Made by | Folder | Kept |
|---|---|---|---|
| Automatic (daily 02:00 business time) | the ERP's scheduler, inside gunicorn | `/opt/greensol/data/app-backups` | the ERP's retention setting |
| Pre-deploy `pg_dump` | `greensol-deployctl backup`, every deploy | `/var/backups/greensol-predeploy` | `DB_BACKUP_KEEP` |

Both are on the server's own disk: keep a copy elsewhere too.

* The schedule lives in the database, so releases, rollbacks and restarts keep it. A run missed while the app was down starts
  shortly after it is back. A run *interrupted* by a restart is not retried until the next night, hence the guard.
* **Guard**: a live deploy is refused while an ERP backup or restore runs, or when one is due within `BACKUP_GUARD_MINUTES` (30),
  and also when that cannot be determined. A rollback only warns.
* **Hourly check**: `greensol-backup-check.timer` fails when the schedule is off, overdue or stale, or the newest file is missing or
  the wrong size. See `systemctl --failed` and `journalctl -u greensol-backup-check`. It does not send messages.
* Turn the schedule on in the ERP (Settings > System Security & Backup), never with SQL: saving there also computes the next run.
* `/opt/greensol/app/backend/backups` is a link to the backup folder, so the pre-pipeline app writes there as well.

## Health check

`greensol-health-check.timer` looks every five minutes at the services, the API and its database connection, the start page, the
certificate, the disks and the memory. It only reports: `systemctl --failed`, `journalctl -u greensol-health-check`. Install as root:
```
install -m 0755 greensol-health-check /usr/local/bin/
install -m 0644 greensol-health-check.service greensol-health-check.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now greensol-health-check.timer
```

## Nginx compression, caching and headers

`nginx-greensol-tuning.conf` is one file beside the site, which stays as it is. Install as root; if `nginx -t` complains, delete it again:
```
install -m 0644 nginx-greensol-tuning.conf /etc/nginx/conf.d/greensol-tuning.conf && nginx -t && systemctl reload nginx
```

## Checks on every pull request

`.github/workflows/checks.yml` runs for pull requests and for `ci/`, `fix/` and `feature/` branches, and again before each deploy: the whole
backend suite, every migration on PostgreSQL 17 and 18 with undo and redo of the newest ones, the frontend, a secret scan, and
`deploy/ci/rehearse_vps.sh`. That last one installs these very server files on a throwaway Ubuntu machine and tests refused approvals, a live
deploy, broken releases with automatic rollback, and rollback by hand. Make `All checks passed` a required check for `main`.

## Running by hand (as greensol-deploy)

```
/opt/greensol/deploy/deploy-production.sh status
/opt/greensol/deploy/deploy-production.sh deploy <sha> dry-run     # needs a received bundle
/opt/greensol/deploy/deploy-production.sh rollback                 # to the previous release
/opt/greensol/deploy/deploy-production.sh rollback legacy          # to the pre-pipeline app
```

If the connection drops during a deploy or rollback, it carries on by itself and keeps writing its log. Look at `status`
and the newest `logs/deploy-*.log` before starting anything again. From the moment production changes, Ctrl-C is ignored too.

## Updating the deploy scripts

`deploy-production.sh`, `greensol-deployctl` and `migration_gate.py` are installed by hand, never by a deploy. The workflow
stops before uploading anything when one of them differs from the commit it deploys. After changing one, raise
`SCRIPT_VERSION`, or `WRAPPER_VERSION` together with `EXPECTED_WRAPPER_VERSION`. Update the server **before** merging the
change to `main`, when no deploy is running.

1. On the PC (Git Bash), in a checkout of the reviewed commit. Each update gets its own folder:
```
D=greensol-update-$(date +%Y%m%d-%H%M); echo "$D"
scp -r deploy/vps root@greensolerp.com:/root/$D
```
2. On the server as root, in that folder. This keeps the old files and does not restart the ERP:
```
(
set -e
for f in greensol-deployctl deploy-production.sh; do bash -n $f; done
if grep -l $'\r' greensol-deployctl deploy-production.sh migration_gate.py; then echo 'STOP: Windows line endings'; exit 1; fi
O=/var/backups/greensol-legacy/scripts-$(date +%Y%m%d-%H%M%S); install -d -m 0700 "$O"
cp -a /usr/local/sbin/greensol-deployctl /usr/local/lib/greensol-deploy/migration_gate.py /opt/greensol/deploy/deploy-production.sh "$O/"
install -o root -g root -m 0755 greensol-deployctl /usr/local/sbin/greensol-deployctl
install -o root -g root -m 0644 migration_gate.py /usr/local/lib/greensol-deploy/migration_gate.py
install -o greensol-deploy -g greensol-deploy -m 0750 deploy-production.sh /opt/greensol/deploy/deploy-production.sh
sha256sum greensol-deployctl migration_gate.py deploy-production.sh
runuser -u greensol-deploy -- /opt/greensol/deploy/deploy-production.sh status
)
```
The three `*_sha256` lines of `status` must equal the three sums above it, and `script_version` and `wrapper_version` must be the
new ones. Undo: install the three files from the `scripts-...` folder the same way.

## GitHub settings

* Repository **variable** `PRODUCTION_DEPLOY_MODE`: `off` (default) / `dry-run` / `live` decides what a push to main does.
  Manual runs choose `dry-run` or `live` themselves.
* The VPS is contacted only from `main`, and only for its newest commit. Runs happen one at a time, in the order of the pushes.
  To return to an older release use `rollback`, not a re-run.
* Settings → Environments → `production`: limit **deployment branches** to `main`, and keep the five `VPS_*` secrets in this
  environment instead of in the repository. This matters: the check inside the workflow file can be edited on a branch, this cannot.
  Required reviewers are optional: they approve each deploy by click.
* Optional variables: `VPS_PYTHON_VERSION` (CI Python, set to the VPS's version), `DEPLOY_BACKEND_TEST_LABELS`.
* The repository is public, so deploy logs are too. They show the database name, server paths and the migration plan, never a secret.
* GitHub's actions are pinned to exact commits (the version is in the comment). To update one, look up the commit of its new tag.

## One-time setup

Each stage needs its own go-ahead. Server facts these steps rely on (inspected 2026-12-24): Ubuntu 26.04 with
sudo-rs, Python 3.12.5 in `/opt/greensol/python`, PostgreSQL 18.

1. **Inspect** (read-only): `inspect-vps.sh`.
2. **Safety copy** of `/opt/greensol/app`, erp.env, the nginx site and the systemd unit in `/var/backups/greensol-legacy` (0700).
3. **Folders**: `deploy`, `releases`, `shared` to 0755, `tmp` to 0700; create `/opt/greensol/data/app-backups`
   (greensol, 0750), the link `/opt/greensol/app/backend/backups` to it, and `/var/backups/greensol-predeploy` (root, 0700).
4. **erp.env**: add `DEPLOYMENT_ENVIRONMENT=production`, `ALLOWED_HOSTS`, `MEDIA_ROOT`, `LOG_DIR`, `BACKUP_DIR` and
   `BACKUP_SCHEDULER=True`. The app ignores the existing `BACKUP_SCHEDULER_ENABLED`. `AUTO_MIGRATE` must be `False`, `0` or `no`;
   the app reads any other value, `off` included, as on. Set it here: a systemd `Environment=` line loses to `EnvironmentFile`.
5. **Install** the wrapper, gate, `deploy.conf`, an empty approvals file, `deploy-production.sh`, `shared/deploy.env`, and the
   sudoers rule (`visudo -cf` first). `sudo -n greensol-deployctl version` must work for greensol-deploy and `sudo -n id` must not.
6. **Pin and link**: `shared/constraints.txt` from venv-prod (`pip freeze --exclude-editable`); `releases/legacy/` with links
   `backend`, `frontend` and `venv` to the current app. Do **not** create `current` yet: without it a live deploy stops
   before migrating.
   Then in the ERP make one manual backup, turn on the daily schedule, and enable `greensol-backup-check.timer`.
7. **Restrict the key**: put `restrict,command="/opt/greensol/deploy/deploy-production.sh --ssh"` and a space in front of it in
   greensol-deploy's authorized_keys. The workflow refuses to work with an unrestricted key.
8. **Dry run** from GitHub (manual run, `dry-run`): builds and checks everything and takes a backup; the live app is unchanged.
   The first run stops at the migration gate and prints the plan. That is expected: review it, approve, run again.
9. **Cut over** (one restart; it may also come before the dry run): `current -> releases/legacy`; install `greensol-gunicorn-release.conf` as the drop-in
   `greensol-gunicorn.service.d/release.conf`, daemon-reload, restart; point nginx `root` and the `/static/` alias at
   `current/frontend/dist` and `current/backend/static/`, `nginx -t`, reload. Same code, new paths.
   Undo: delete the drop-in, restore the nginx copy, daemon-reload, restart, reload nginx.
10. **First live deploy**: run `live`, verify, then set `PRODUCTION_DEPLOY_MODE=live` if wanted.
