"""Installer upgrade rehearsal on a DISPOSABLE Windows machine (CI runner, elevated), real services.

Never run this on a PC that has a real G OPTICALS installation: it installs into the default
location (C:\\Program Files\\G-TRADE, C:\\ProgramData\\G-TRADE) and finally uninstalls. It refuses to
start if either already exists (``preflight``).

    python -m tests.ci_installer_rehearsal preflight
    python -m tests.ci_installer_rehearsal install  --exe <baseline Setup.exe>    (silent /S standalone)
    python -m tests.ci_installer_rehearsal seed                                    (data on the baseline)
    python -m tests.ci_installer_rehearsal snapshot --out before.json
    python -m tests.ci_installer_rehearsal rolled-back-state                       (optional: see the phase)
    python -m tests.ci_installer_rehearsal upgrade  --exe <new Setup.exe>          (silent /S over it)
    python -m tests.ci_installer_rehearsal verify   --before before.json --out after.json
    python -m tests.ci_installer_rehearsal backup-restore
    python -m tests.ci_installer_rehearsal failed-update                           (automatic rollback, real services)
    python -m tests.ci_installer_rehearsal restart
    python -m tests.ci_installer_rehearsal uninstall --exe-dir "C:\\Program Files\\G-TRADE"

Evidence (JSON per phase) goes to --evidence (default windows/out/ci_rehearsal). Exit 0 = phase passed.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from datetime import date
from pathlib import Path

INSTDIR = Path(r'C:\Program Files\G-TRADE')
DATA = Path(r'C:\ProgramData\G-TRADE')
SERVER = INSTDIR / 'resources' / 'server'
SERVICES = ('GTrade-DB', 'GTrade-App', 'GTrade-Web')
BASE = 'https://127.0.0.1:8443'
ADMIN_USER = 'owner'
ADMIN_PASS = 'Rehearsal-CI-' + 'Pass-2026!'  # disposable CI machine only
TODAY = date.today().isoformat()
CTX = ssl.create_default_context()
CTX.check_hostname = False
CTX.verify_mode = ssl.CERT_NONE  # loopback on a throwaway runner; the CA is per-install
EVIDENCE = Path(__file__).resolve().parents[1] / 'out' / 'ci_rehearsal'
STATE = EVIDENCE / 'state.json'


class Fail(Exception):
    pass


def check(cond, msg):
    if not cond:
        raise Fail(msg)


def save(name, data):
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    (EVIDENCE / name).write_text(json.dumps(data, indent=1, default=str), encoding='utf-8')


def state(update=None):
    s = json.loads(STATE.read_text()) if STATE.exists() else {}
    if update:
        s.update(update)
        EVIDENCE.mkdir(parents=True, exist_ok=True)
        STATE.write_text(json.dumps(s, indent=1))
    return s


# ---- HTTP -------------------------------------------------------------------------------------
TOKEN = {}


def call(method, path, body=None, auth=True, timeout=120):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header('Content-Type', 'application/json')
    if auth and TOKEN.get('access'):
        req.add_header('Authorization', f'Bearer {TOKEN["access"]}')
    try:
        with urllib.request.urlopen(req, context=CTX, timeout=timeout) as r:
            code, raw = r.status, r.read()
    except urllib.error.HTTPError as e:
        code, raw = e.code, e.read()
    try:
        return code, (json.loads(raw) if raw else None)
    except ValueError:
        return code, raw[:400].decode('utf-8', 'replace')


def wait_health(limit=300):
    t0, last = time.time(), None
    while time.time() - t0 < limit:
        try:
            code, res = call('GET', '/api/health/', auth=False, timeout=15)
            last = (code, res)
            if code == 200:
                return res
        except Exception as e:  # noqa: BLE001 - booting
            last = repr(e)
        time.sleep(3)
    raise Fail(f'health not OK after {limit}s: {last}')


def login():
    code, res = call('POST', '/api/auth/login/', {'username': ADMIN_USER, 'password': ADMIN_PASS}, auth=False)
    check(code == 200 and res.get('access'), f'login failed: {code} {res}')
    TOKEN['access'] = res['access']
    return res


def post_ok(path, body, codes=(200, 201)):
    code, res = call('POST', path, body)
    check(code in codes, f'POST {path} -> {code}: {res}')
    return res


def get_ok(path):
    code, res = call('GET', path)
    check(code == 200, f'GET {path} -> {code}: {res}')
    return res


def rows(res):
    return res.get('results', res) if isinstance(res, dict) else res


def count(path):
    res = get_ok(path)
    if isinstance(res, dict) and 'count' in res:
        return res['count']
    return len(rows(res))


# ---- Windows helpers --------------------------------------------------------------------------
def ps(cmd, check_rc=True):
    proc = subprocess.run(['powershell', '-NoProfile', '-NonInteractive', '-Command', cmd], capture_output=True, text=True)
    if check_rc and proc.returncode:
        raise Fail(f'powershell failed ({proc.returncode}): {cmd}\n{proc.stdout}\n{proc.stderr}')
    return proc.stdout.strip()


def services_state():
    out = ps("Get-CimInstance Win32_Service | Where-Object { $_.Name -like 'GTrade*' -or $_.Name -like '*postgres*' } | "
             "Select-Object Name,State,StartMode,StartName,PathName | ConvertTo-Json -Depth 2")
    data = json.loads(out) if out else []
    return [data] if isinstance(data, dict) else data


def postgres_processes():
    out = ps("Get-CimInstance Win32_Process -Filter \"Name='postgres.exe'\" | Select-Object ProcessId,ParentProcessId,"
             "ExecutablePath | ConvertTo-Json -Depth 2")
    data = json.loads(out) if out else []
    return [data] if isinstance(data, dict) else data


def postmasters():
    """postgres.exe processes whose parent is not postgres.exe = one per running cluster."""
    procs = postgres_processes()
    pids = {p['ProcessId'] for p in procs}
    return [p for p in procs if p['ParentProcessId'] not in pids]


def run_setup(exe, args, timeout=3600):
    exe = Path(exe)
    check(exe.is_file(), f'{exe} missing')
    t0 = time.time()
    proc = subprocess.run([str(exe), *args], timeout=timeout)
    return {'exe': exe.name, 'args': args, 'exit': proc.returncode, 'seconds': round(time.time() - t0)}


def ctl(*args, timeout=1800):
    py = SERVER / 'runtime' / 'python' / 'python.exe'
    cur = json.loads((SERVER / 'app' / 'current.json').read_text())
    app = cur.get('app_dir') or str(SERVER / 'app' / cur['version'])
    env = dict(os.environ, GTRADE_APP_DIR=app)
    proc = subprocess.run([str(py), '-m', 'gtrade_ctl', '--install-root', str(SERVER), '--data-root', str(DATA), *args],
                          capture_output=True, text=True, timeout=timeout, env=env, cwd=str(Path(app) / 'windows'))
    try:
        payload = json.loads(proc.stdout[proc.stdout.find('{'):]) if '{' in proc.stdout else proc.stdout[-2000:]
    except ValueError:
        payload = proc.stdout[-2000:]
    return proc.returncode, payload, proc.stderr[-2000:]


def latest_update_log():
    logs = sorted((DATA / 'logs' / 'update').glob('update-*.jsonl'))
    if not logs:
        return None, []
    lines = [json.loads(x) for x in logs[-1].read_text(encoding='utf-8').splitlines() if x.strip()]
    return logs[-1].name, lines


def build_id():
    cur = json.loads((SERVER / 'app' / 'current.json').read_text())
    app = Path(cur.get('app_dir') or SERVER / 'app' / cur['version'])
    return (app / 'BUILD_ID').read_text().strip()


# ---- phases -----------------------------------------------------------------------------------
def p_preflight(a):
    check(not INSTDIR.exists(), f'{INSTDIR} exists: refusing (this must be a disposable machine)')
    check(not DATA.exists(), f'{DATA} exists: refusing (this must be a disposable machine)')
    check(not [s for s in services_state() if s['Name'].startswith('GTrade')], 'GTrade-* services exist: refusing')
    rep = {'ok': True, 'services_before': services_state(), 'postmasters_before': len(postmasters())}
    save('00_preflight.json', rep)
    state({'postmasters_before': rep['postmasters_before'],
           'foreign_pg_services': [s['Name'] for s in rep['services_before'] if not s['Name'].startswith('GTrade')]})
    return rep


def p_install(a):
    answers = EVIDENCE / 'answers.ini'
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    answers.write_text('[answers]\ncompany_name=Rehearsal Opticals\nbranch_name=Main Branch\n'
                       f'admin_full_name=Rehearsal Owner\nadmin_email=owner@example.invalid\n'
                       f'admin_username={ADMIN_USER}\nadmin_password={ADMIN_PASS}\n', encoding='utf-8')
    rep = run_setup(a.exe, ['/S', '/MODE=standalone', f'/ANSWERS={answers}'])
    rep['install_complete'] = (DATA / 'config' / 'install.complete').exists()
    check(rep['exit'] == 0, f'baseline install exit {rep["exit"]}')
    check(rep['install_complete'], 'install.complete missing after baseline install')
    rep['health'] = wait_health()
    rep['build_id'] = build_id()
    rep['services'] = services_state()
    for name in SERVICES:
        s = next((x for x in rep['services'] if x['Name'] == name), None)
        check(s and s['State'] == 'Running', f'{name} not running after install: {s}')
    login()
    save('01_install.json', rep)
    state({'baseline_build_id': rep['build_id']})
    return rep


def p_seed(a):
    login()
    tag = uuid.uuid4().hex[:6].upper()
    ids = {'tag': tag}
    ids['category'] = post_ok('/api/masters/categories/', {'name': f'Frames {tag}', 'code': f'FR{tag}'})['id']
    ids['brand'] = post_ok('/api/masters/brands/', {'name': f'Brand {tag}', 'code': f'BR{tag}'})['id']
    ids['product'] = post_ok('/api/products/items/', {
        'name': f'Frame {tag}', 'sku': f'FR-{tag}', 'barcode': f'BC{tag}', 'category': ids['category'],
        'brand': ids['brand'], 'cost_price': 250, 'retail_price': 1000, 'stock': 0})['id']
    ids['customer'] = post_ok('/api/sales/customers/', {'name': f'Customer {tag}', 'phone': '9876543210'})['id']
    ids['supplier'] = post_ok('/api/purchase/suppliers/', {'name': f'Supplier {tag}', 'phone': '9876500000'})['id']
    ids['purchase'] = post_ok('/api/purchase/invoices/', {
        'invoice_number': f'PE-{tag}', 'supplier': ids['supplier'], 'purchase_date': TODAY,
        'purchase_type': 'CREDIT', 'payment_method': 'CREDIT', 'status': 'CONFIRMED', 'grand_total': 1000,
        'balance_amount': 1000, 'items': [{'product': ids['product'], 'quantity': 4, 'purchase_rate': 250,
                                           'line_total': 1000}]})['id']
    sale = post_ok('/api/sales/invoices/', {
        'customer_name': f'Customer {tag}', 'customer': ids['customer'], 'invoice_date': TODAY,
        'document_type': 'INVOICE', 'total_amount': '1000', 'net_amount': '1000', 'paid_amount': '1000',
        'payment_mode': 'CASH', 'items': [{'product': ids['product'], 'quantity': 1, 'unit_price': '1000', 'total': '1000'}]})
    ids['sale'], ids['sale_number'] = sale['id'], sale['invoice_number']
    # Opening Stock the OLD way (batch without lines): the upgrade's inventory 0008 must backfill its lines.
    batch = post_ok('/api/inventory/opening-stock/manual/', {
        'auto_barcode': False, 'client_token': uuid.uuid4().hex,
        'rows': [{'name': f'Opening Lens {tag}', 'barcode': f'OS1{tag}', 'category': f'Frames {tag}', 'brand': f'Brand {tag}',
                  'quantity': '5', 'cost_price': '120', 'mrp': '400'},
                 {'name': f'Opening Frame {tag}', 'barcode': f'OS2{tag}', 'category': f'Frames {tag}', 'brand': f'Brand {tag}',
                  'quantity': '3', 'cost_price': '300', 'mrp': '900'}]})
    ids['opening_batch'] = batch.get('id') or (batch.get('batch') or {}).get('id')
    check(ids['opening_batch'], f'opening stock batch id not returned: {batch}')
    save('02_seed.json', {'ids': ids, 'opening_batch_response': batch})
    state({'ids': ids})
    return ids


def snapshot():
    login()
    ids = state().get('ids', {})
    snap = {'build_id': build_id(), 'counts': {}, 'records': {}}
    for key, path in {'products': '/api/products/items/?page=1', 'customers': '/api/sales/customers/?page=1',
                      'suppliers': '/api/purchase/suppliers/', 'purchases': '/api/purchase/invoices/',
                      'sales': '/api/sales/invoices/?page=1', 'opening_stock': '/api/inventory/opening-stock/'}.items():
        snap['counts'][key] = count(path)
    prod = get_ok(f'/api/products/products/{ids["product"]}/')
    snap['records']['product_stock'] = float(prod['stock'])
    inv = get_ok(f'/api/sales/invoices/{ids["sale"]}/')
    snap['records']['sale'] = {k: inv.get(k) for k in ('invoice_number', 'net_amount', 'paid_amount', 'status', 'document_type')}
    pi = get_ok(f'/api/purchase/invoices/{ids["purchase"]}/')
    snap['records']['purchase'] = {k: pi.get(k) for k in ('invoice_number', 'grand_total', 'balance_amount', 'status')}
    cust = get_ok(f'/api/sales/customers/{ids["customer"]}/')
    snap['records']['customer'] = {k: cust.get(k) for k in ('name', 'phone', 'patient_code')}
    sup = get_ok(f'/api/purchase/suppliers/{ids["supplier"]}/')
    snap['records']['supplier'] = {k: sup.get(k) for k in ('name', 'phone', 'outstanding_balance')}
    tb = get_ok(f'/api/financial/statements/?type=trial_balance&as_on={TODAY}')
    snap['trial_balance_raw_keys'] = sorted(tb.keys()) if isinstance(tb, dict) else None
    snap['trial_balance_totals'] = ({k: tb.get(k) for k in ('balanced', 'difference', 'summary')}
                                    if isinstance(tb, dict) else None)
    check(snap['trial_balance_totals'] and snap['trial_balance_totals']['balanced'] is True,
          f'trial balance not balanced: {snap["trial_balance_totals"]}')
    so = get_ok('/api/inventory/stock-overview/')
    snap['stock_overview_totals'] = so.get('totals') or so.get('summary') if isinstance(so, dict) else None
    return snap


def p_snapshot(a):
    snap = snapshot()
    Path(a.out).write_text(json.dumps(snap, indent=1, default=str), encoding='utf-8')
    save(Path(a.out).name, snap)
    return snap


def app_process():
    """PID and command line of the application server started by GTrade-App."""
    out = ps("Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Where-Object { $_.CommandLine -like '*gtrade_server*' } | "
             "Select-Object ProcessId,CommandLine | ConvertTo-Json -Depth 2")
    data = json.loads(out) if out else []
    return [data] if isinstance(data, dict) else data


def stop_web_app():
    ps("Stop-Service GTrade-Web -Force; Stop-Service GTrade-App -Force; "
       "(Get-Service GTrade-App).WaitForStatus('Stopped',[TimeSpan]::FromSeconds(180))")


def p_rolled_back_state(a):
    """Put this machine in the state the owner's PC has been in since 2026-12-24: an earlier update was
    rolled back, so Program Files holds only the version that failed and the installed version runs from
    the copy in the data folder."""
    cur = json.loads((SERVER / 'app' / 'current.json').read_text())
    version, failed = cur['version'], cur['version'] + '9'
    src, copy_ = SERVER / 'app' / version, DATA / 'rollback' / f'app-{version}'
    stop_web_app()
    if not copy_.exists():
        shutil.copytree(src, copy_)
    code = ('import sys; from pathlib import Path; from gtrade_ctl import install_config, update; '
            'from gtrade_ctl.django_bridge import set_active; from gtrade_ctl.paths import layout; '
            'lay = layout(Path(sys.argv[1]), Path(sys.argv[2])); cfg = install_config.read(lay.install_json); '
            'd = Path(sys.argv[3]); update.Controller().switch_version(lay, cfg, d); set_active(lay, cfg.version, d)')
    proc = subprocess.run([str(SERVER / 'runtime' / 'python' / 'python.exe'), '-c', code, str(SERVER), str(DATA), str(copy_)],
                          capture_output=True, text=True, timeout=600, env=dict(os.environ, GTRADE_APP_DIR=str(copy_)),
                          cwd=str(copy_ / 'windows'))
    check(proc.returncode == 0, f'switch to the copy failed: {proc.stdout[-1500:]} {proc.stderr[-1500:]}')
    src.rename(SERVER / 'app' / failed)
    (SERVER / 'app' / failed / 'VERSION').write_text(failed)
    ps('Start-Service GTrade-App; Start-Service GTrade-Web')
    rep = {'version': version, 'health': wait_health(), 'current': json.loads((SERVER / 'app' / 'current.json').read_text()),
           'program_files': sorted(p.name for p in (SERVER / 'app').iterdir() if p.is_dir())}
    check(version not in rep['program_files'], f'{version} is still in Program Files')
    check(Path(rep['current'].get('app_dir', '')) == copy_, f'not running from the copy: {rep["current"]}')
    check(rep['health'].get('server_version') == version, f'health: {rep["health"]}')
    login()
    save('03_rolled_back_state.json', rep)
    state({'rolled_back_from': str(copy_)})
    return rep


def p_failed_update(a):
    """An update that breaks after the database was changed must bring the running version back by itself:
    data restored, and the broken version's process really gone (real services)."""
    cur = json.loads((SERVER / 'app' / 'current.json').read_text())
    version = cur['version']
    good, broken_version = Path(cur.get('app_dir') or SERVER / 'app' / version), '99.0.0'
    broken = SERVER / 'app' / broken_version
    before, procs = snapshot(), app_process()
    shutil.copytree(good, broken)
    (broken / 'VERSION').write_text(broken_version)
    rel = json.loads((broken / 'release.json').read_text(encoding='utf-8')) if (broken / 'release.json').exists() else {}
    (broken / 'release.json').write_text(json.dumps({'release_date': TODAY, 'min_upgrade_from': '1.0.0', 'requires_pg_major': 17,
                                                     **rel, 'version': broken_version}), encoding='utf-8')
    # The server answers, but never healthy: the process keeps running, as on 2026-12-24.
    urls = broken / 'backend' / 'config' / 'urls.py'
    urls.write_text(urls.read_text(encoding='utf-8') + "\n\nfrom django.http import JsonResponse as _J\n"
                    "urlpatterns.insert(0, path('api/health/', lambda r: _J({'status': 'broken'}, status=503)))\n", encoding='utf-8')
    t0 = time.time()
    rc, out, err = ctl('update', 'apply', '--version', broken_version, '--previous-app-dir', '')
    rep = {'rc': rc, 'seconds': round(time.time() - t0), 'out': out, 'err': err}
    save('06b_failed_update.json', rep)
    check(rc == 70, f'expected exit 70 (failed, previous version proven running), got {rc}: {str(out)[:3000]} {err}')
    rep['health'] = wait_health()
    check(rep['health'].get('server_version') == version, f'after the rollback: {rep["health"]}')
    rep['processes_before'], rep['processes_after'] = procs, app_process()
    old = {p['ProcessId'] for p in procs}
    check(rep['processes_after'] and not old & {p['ProcessId'] for p in rep['processes_after']}, 'the application was not restarted')
    check(not [p for p in rep['processes_after'] if broken_version in (p.get('CommandLine') or '')], 'the broken version still runs')
    rep['services'] = [s for s in services_state() if s['Name'].startswith('GTrade')]
    check(all(s['State'] == 'Running' for s in rep['services']), f'services: {rep["services"]}')
    check(not [s for s in rep['services'] if broken_version in (s.get('PathName') or '')], 'a service points at the broken version')
    after = snapshot()
    diff = {k: (before[k], after[k]) for k in ('build_id', 'counts', 'records', 'trial_balance_totals') if before[k] != after[k]}
    check(not diff, f'data differs after the rollback: {diff}')
    shutil.rmtree(broken)
    save('06b_failed_update.json', rep)
    return rep


def p_upgrade(a):
    before_services = services_state()
    rep = run_setup(a.exe, ['/S'])
    check(rep['exit'] == 0, f'upgrade installer exit {rep["exit"]}')
    rep['update_log'], lines = latest_update_log()
    rep['update_steps'] = [{k: x.get(k) for k in ('step', 'status', 'count', 'error') if k in x} for x in lines]
    check(lines and lines[-1].get('step') == 'update' and lines[-1].get('status') == 'complete',
          f'update log does not end complete: {lines[-3:] if lines else None}')
    copy_ = state().get('rolled_back_from')
    if copy_ and not state().get('new_build_id'):
        check((Path(copy_) / 'backend' / 'manage.py').exists(), 'the copy the old version ran from must be kept')
    rep['health'] = wait_health()
    rep['build_id'] = build_id()
    check(rep['build_id'] != state().get('baseline_build_id'), 'BUILD_ID unchanged: the new application was not switched in')
    rep['services_before'], rep['services_after'] = before_services, services_state()
    n = len(list(EVIDENCE.glob('04_upgrade*.json')))
    save('04_upgrade.json' if n == 0 else f'04_upgrade_{n + 1}.json', rep)  # a repeat run never overwrites the first
    state({'new_build_id': rep['build_id']})
    return rep


def p_verify(a):
    before = json.loads(Path(a.before).read_text())
    after = snapshot()
    problems = []
    for k, v in before['counts'].items():
        if after['counts'].get(k) != v:
            problems.append(f'count {k}: {v} -> {after["counts"].get(k)}')
    for k, v in before['records'].items():
        if after['records'].get(k) != v:
            problems.append(f'record {k}: {v} -> {after["records"].get(k)}')
    if before.get('trial_balance_totals') != after.get('trial_balance_totals'):
        problems.append(f'trial balance totals {before.get("trial_balance_totals")} -> {after.get("trial_balance_totals")}')
    ids = state().get('ids', {})
    # inventory 0007/0008: the pre-upgrade batch now has its lines (backfilled), stock untouched.
    entry = get_ok(f'/api/inventory/opening-stock/{ids["opening_batch"]}/')
    lines = entry.get('lines') or entry.get('rows') or []
    after['opening_stock_entry_lines'] = len(lines)
    if len(lines) != 2:
        problems.append(f'opening stock backfill: expected 2 lines, got {len(lines)} ({list(entry.keys())})')
    # financial 0017 (Mini Chart of Accounts): accounts list answers with the new is_group field.
    accts = rows(get_ok('/api/financial/accounts/?page_size=500'))
    after['accounts'] = len(accts)
    if not accts or 'is_group' not in accts[0]:
        problems.append('financial accounts: is_group missing (0017 not applied?)')
    h = wait_health()
    after['health'] = h
    mig = h.get('migrations') if isinstance(h, dict) else None
    if mig != 'up_to_date' or h.get('pending_migrations'):
        problems.append(f'health migrations: {mig} {h.get("pending_migrations")}')
    svcs = services_state()
    gtrade = [s for s in svcs if s['Name'].startswith('GTrade')]
    after['services'] = svcs
    if sorted(s['Name'] for s in gtrade) != sorted(SERVICES):
        problems.append(f'GTrade services: {[s["Name"] for s in gtrade]}')
    for s in gtrade:
        if s['State'] != 'Running':
            problems.append(f'{s["Name"]} {s["State"]}')
    st = state()
    pm = postmasters()
    after['postmasters'] = pm
    if len(pm) != st.get('postmasters_before', 0) + 1:
        problems.append(f'postgres clusters running: {len(pm)} (before install {st.get("postmasters_before")})')
    foreign = [s['Name'] for s in svcs if not s['Name'].startswith('GTrade')]
    if sorted(foreign) != sorted(st.get('foreign_pg_services', [])):
        problems.append(f'new non-GTrade postgres service(s): {foreign}')
    after['problems'] = problems
    Path(a.out).write_text(json.dumps(after, indent=1, default=str), encoding='utf-8')
    save(Path(a.out).name, after)
    check(not problems, '; '.join(problems))
    return after


def p_backup_restore(a):
    login()
    rep = {}
    rc, out, err = ctl('backup', 'run')
    rep['backup'] = {'rc': rc, 'out': out, 'err': err}
    check(rc == 0, f'backup run rc {rc}: {out} {err}')
    name = out.get('name') or out.get('backup') or (out.get('manifest') or {}).get('name')
    check(name, f'backup name not reported: {out}')
    rc, vout, verr = ctl('backup', 'verify', '--name', name, '--deep')
    rep['verify'] = {'rc': rc, 'out': vout}
    check(rc == 0, f'backup verify rc {rc}: {vout} {verr}')
    # A record created AFTER the backup must be gone after restoring it; the seeded data must remain.
    tag = uuid.uuid4().hex[:6].upper()
    extra = post_ok('/api/sales/customers/', {'name': f'After Backup {tag}', 'phone': '9000000000'})['id']
    rc, rout, rerr = ctl('backup', 'restore', '--name', name, '--confirm')
    rep['restore'] = {'rc': rc, 'out': rout, 'err': rerr}
    check(rc == 0, f'restore rc {rc}: {rout} {rerr}')
    wait_health()
    login()
    code, _ = call('GET', f'/api/sales/customers/{extra}/')
    rep['after_backup_customer_status'] = code
    check(code == 404, f'customer created after the backup still there after restore ({code})')
    ids = state()['ids']
    get_ok(f'/api/sales/invoices/{ids["sale"]}/')
    save('06_backup_restore.json', rep)
    return rep


def p_restart(a):
    """What a reboot does to the services: full stop (DB last) and an automatic-start-order start."""
    t0 = time.time()
    ps("Stop-Service GTrade-Web,GTrade-App -Force; Stop-Service GTrade-DB -Force; "
       "(Get-Service GTrade-DB).WaitForStatus('Stopped',[TimeSpan]::FromSeconds(180))")
    stopped = services_state()
    ps("Start-Service GTrade-DB; Start-Service GTrade-App; Start-Service GTrade-Web")
    h = wait_health()
    login()
    ids = state()['ids']
    get_ok(f'/api/sales/invoices/{ids["sale"]}/')
    rep = {'seconds': round(time.time() - t0), 'stopped': stopped, 'health': h,
           'start_modes': {s['Name']: s['StartMode'] for s in services_state() if s['Name'].startswith('GTrade')}}
    for n, mode in rep['start_modes'].items():
        check(mode == 'Auto', f'{n} start mode {mode} (must start after reboot)')
    save('07_restart.json', rep)
    return rep


def p_uninstall(a):
    un = Path(a.exe_dir) / 'Uninstall G-TRADE.exe'
    if not un.exists():
        cands = list(Path(a.exe_dir).glob('Uninstall*.exe'))
        check(cands, f'no uninstaller in {a.exe_dir}')
        un = cands[0]
    rep = run_setup(un, ['/S'])
    time.sleep(20)  # NSIS uninstaller copies itself to temp and returns early
    rep['services_after'] = [s for s in services_state() if s['Name'].startswith('GTrade')]
    rep['data_kept'] = {p: (DATA / p).exists() for p in ('pgsql', 'config', 'backups')}
    save('08_uninstall.json', rep)
    check(not rep['services_after'], f'services left after uninstall: {rep["services_after"]}')
    check(all(rep['data_kept'].values()), f'silent uninstall must keep data: {rep["data_kept"]}')
    return rep


PHASES = {'preflight': p_preflight, 'install': p_install, 'seed': p_seed, 'snapshot': p_snapshot, 'upgrade': p_upgrade,
          'verify': p_verify, 'backup-restore': p_backup_restore, 'restart': p_restart, 'uninstall': p_uninstall,
          'rolled-back-state': p_rolled_back_state, 'failed-update': p_failed_update}


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('phase', choices=sorted(PHASES))
    ap.add_argument('--exe')
    ap.add_argument('--exe-dir', default=str(INSTDIR))
    ap.add_argument('--out')
    ap.add_argument('--before')
    a = ap.parse_args(argv)
    try:
        rep = PHASES[a.phase](a)
        print(json.dumps({'phase': a.phase, 'ok': True, 'report': rep}, indent=1, default=str)[:20000])
        return 0
    except Fail as e:
        save(f'FAILED_{a.phase}.json', {'phase': a.phase, 'error': str(e)})
        print(json.dumps({'phase': a.phase, 'ok': False, 'error': str(e)}, indent=1))
        return 1


if __name__ == '__main__':
    sys.exit(main())
