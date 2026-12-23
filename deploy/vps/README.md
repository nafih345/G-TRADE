# GreenSol ERP: production deploy to the VPS

Push to `main` → GitHub Actions tests and builds → SSH to the VPS as `greensol-deploy` → `deploy-production.sh`
builds an immutable release, checks it, backs up the database, applies only approved migrations,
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
  /etc/greensol/deploy.conf                          MIGRATION_POLICY, backup retention
  /etc/greensol/deploy-approved-migrations           migrations a human approved (one app.name per line)
  /etc/greensol/erp.env                              secrets (unchanged; 5 non-secret keys added once)
  /var/backups/greensol/predeploy_*.dump             pre-deploy pg_dump archives
```

Data stays where it is today (`MEDIA_ROOT`, `BACKUP_DIR` and `LOG_DIR` in erp.env point at the existing folders).
A release is read-only to `greensol`, so the running app cannot change its own code.

## Trust boundaries

| Who | Can | Cannot |
|---|---|---|
| GitHub Actions (SSH key) | upload a bundle, build/deploy/roll back releases as `greensol-deploy` | read erp.env, run anything as root |
| `greensol-deploy` | build releases, `sudo greensol-deployctl <fixed subcommand>` | arbitrary root commands, read secrets, approve migrations |
| `greensol-deployctl` (root) | read erp.env, pg_dump, run Django **as greensol**, restart the service | run release code as root |
| root (you) | approve migrations, change the wrapper/gate/sudoers | — |

## Migration safety

Every deploy prints the migration plan. `MIGRATION_POLICY=manual` (start here): any pending migration blocks the
deploy until approved. `safe`: purely additive, reversible ones (new tables, nullable/defaulted columns, indexes,
metadata-only changes) apply unattended. Removes, renames, type changes, RunPython/RunSQL, irreversible and non-atomic migrations
always need approval. Migrations run only after a validated backup of the same release taken within 90 minutes.
A code rollback never undoes migrations, and **no backup is ever restored automatically**.

Approve after reviewing the printed plan:
```
echo 'sales.0049_payment_corrections' | sudo tee -a /etc/greensol/deploy-approved-migrations
```
then re-run the workflow.

## Running by hand (as greensol-deploy)

```
/opt/greensol/deploy/deploy-production.sh status
/opt/greensol/deploy/deploy-production.sh deploy <sha> dry-run     # needs a received bundle
/opt/greensol/deploy/deploy-production.sh rollback                 # to the previous release
/opt/greensol/deploy/deploy-production.sh rollback legacy          # to the pre-pipeline app
```

## Updating the deploy scripts

`deploy-production.sh` is not updated by deploys (the workflow warns when the server copy differs). Every release
contains `deploy/vps/`, so after reviewing a change:
```
# as greensol-deploy
install -m 0750 /opt/greensol/deploy/current/deploy/vps/deploy-production.sh /opt/greensol/deploy/deploy-production.sh
# as root (wrapper / gate)
install -o root -g root -m 0755 /opt/greensol/deploy/current/deploy/vps/greensol-deployctl /usr/local/sbin/greensol-deployctl
install -o root -g root -m 0644 /opt/greensol/deploy/current/deploy/vps/migration_gate.py /usr/local/lib/greensol-deploy/migration_gate.py
```

## GitHub settings

* Repository **variable** `PRODUCTION_DEPLOY_MODE`: `off` (default) / `dry-run` / `live` decides what a push to main does.
  Manual runs choose `dry-run` or `live` themselves.
* Optional variables: `VPS_PYTHON_VERSION` (CI Python, set to the VPS's version), `DEPLOY_BACKEND_TEST_LABELS`.
* Optional: Settings → Environments → `production` → required reviewers, to approve each deploy by click.

## One-time setup

The exact commands are given step by step in the setup conversation, after the read-only inspection
(`inspect-vps.sh`). In outline:

1. Inspect (read-only): `sudo bash inspect-vps.sh`.
2. erp.env: add `DEPLOYMENT_ENVIRONMENT=production`, `ALLOWED_HOSTS=…`, `MEDIA_ROOT`, `BACKUP_DIR`, `LOG_DIR`
   (pointing at today's folders) and make sure `AUTO_MIGRATE=False`. The running app ignores the new keys.
   Note: the app reads `BACKUP_SCHEDULER`, not `BACKUP_SCHEDULER_ENABLED`.
3. Install the wrapper, gate, sudoers (`visudo -cf` first), deploy.conf, an empty approvals file.
4. Directory modes for `/opt/greensol/deploy`; install `deploy-production.sh`; `shared/constraints.txt` from
   `venv-prod` (`pip freeze --exclude-editable`).
5. Create `releases/legacy` (symlinks to `/opt/greensol/app/{backend,frontend}` and `venv-prod`) and `current -> releases/legacy`.
6. Dry run from GitHub (manual run, `dry-run`): builds and checks everything and takes a backup; production unchanged.
7. **Cut over** (one restart, needs approval): a systemd drop-in pointing gunicorn's WorkingDirectory/ExecStart at
   `/opt/greensol/deploy/current/...`, and nginx `root`/`alias` for `dist` and `static` pointing at `current/...`. Still the same
   legacy code, so this only changes paths. Undo: delete the drop-in and restore the nginx backup.
8. First live deploy (manual run, `live`), verify, then set `PRODUCTION_DEPLOY_MODE=live`.
