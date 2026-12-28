"""``gtrade-ctl share-lan``: let other PCs use THIS installation (Main PC -> secondary PCs).

A Standalone installation answers on this computer only, and neither the installer nor ``configure``
changes an installation's mode, so its owner could only set up the second PC as another, separate
installation: its own database, users, Installation ID and licence. This command turns the existing
Standalone installation into a LAN Server in place. On a LAN Server it refreshes the addresses (new
computer name / IP) and prints the connection sheet again.

Changed: mode, host names, server certificate (same CA, so paired PCs keep working), nginx listener,
the firewall rule (HTTPS port, private profile, local subnet). NOT changed: database, users, licence,
Installation ID, ports. PostgreSQL and the application server stay on loopback. If the server is not
healthy afterwards the previous configuration is put back.
"""

from __future__ import annotations

import copy
import time

from . import install_config
from .cli import EXIT, command, out, _cfg, _layout


def _apply(lay, cfg):
    """Write everything that depends on the mode / host names for `cfg`."""
    from . import certs, nginx
    from .django_bridge import active_app_dir
    install_config.write(lay.install_json, cfg)
    install_config.write_env(lay.env_file, install_config.env_values(cfg, lay))
    cert = certs.ensure(lay.tls_dir, cfg.install_id, [*cfg.hostnames, *cfg.ip_addresses])
    nginx.write(lay, cfg, active_app_dir(lay) / 'frontend')
    return cert


def _restart(lay):
    from . import services as svc
    svc.stop_all(lay, include_db=False)
    svc.start_all(lay)


def _tls_interceptor(lay, cfg):
    """Name of whoever answers HTTPS here with a certificate that is not this server's (an antivirus
    "web shield" scanning localhost), or None."""
    import socket
    import ssl

    from cryptography import x509
    ctx = ssl.create_default_context()
    ctx.check_hostname, ctx.verify_mode = False, ssl.CERT_NONE   # only reads the certificate; sends nothing
    with socket.create_connection(('localhost', cfg.https_port), timeout=5) as sock:
        with ctx.wrap_socket(sock, server_hostname='localhost') as tls:
            seen = tls.getpeercert(binary_form=True)
    if seen == ssl.PEM_cert_to_DER_cert((lay.tls_dir / 'server.crt').read_text()):
        return None
    issuer = x509.load_der_x509_certificate(seen).issuer
    names = issuer.get_attributes_for_oid(x509.NameOID.ORGANIZATION_NAME) or list(issuer)
    return str(names[0].value) if names else 'another program'


def _check(lay, cfg):
    """health.check_local, except that a certificate replaced on the way by an antivirus does not count
    as an unhealthy server: the application is then asked on its own loopback port instead."""
    from . import health
    rep = health.check_local(lay, cfg)
    if rep.get('ok') or 'CERTIFICATE_VERIFY_FAILED' not in str(rep.get('error')):
        return rep
    try:
        who = _tls_interceptor(lay, cfg)
        if who:
            code, full = health.get_json(f'http://127.0.0.1:{cfg.app_port}/api/health/',
                                         headers={'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '127.0.0.1'})
            rep.update(ok=code == 200 and full.get('status') == 'ok', health=full, intercepted_by=who)
    except (OSError, ValueError) as exc:
        rep['app_error'] = str(exc)
    return rep


def _wait_healthy(lay, cfg, seconds=120):
    deadline = time.monotonic() + seconds
    while True:
        rep = _check(lay, cfg)
        if rep.get('ok') or time.monotonic() > deadline:
            return rep
        time.sleep(3)


@command('share-lan', 'Main PC only: let other PCs on the network use this installation (Standalone -> LAN Server)')
def cmd_share_lan(args, sub=None):
    if sub:
        sub.add_argument('--no-services', action='store_true', help='test/technician mode: write the configuration only')
        return None
    from . import firewall, services as svc
    from .installer_cmds import _config_access_refusal, _fingerprint, pairing_code, write_client_config
    lay = _layout(args)
    refused = _config_access_refusal(lay, 'share-lan', write=True)
    if refused:
        return refused
    old = _cfg(lay)
    if not old.is_server_side:
        return out({'error': 'This PC is a LAN Workstation: it has no server or database of its own. Run this on '
                             'the main PC.', 'changed': False}, EXIT['config'])
    if not args.no_services and not svc.is_elevated():
        return out({'error': 'Run this from an elevated Command Prompt (Run as administrator).', 'changed': False},
                   EXIT['config'])
    names, ips = install_config.default_hostnames()
    cfg = copy.deepcopy(old)
    cfg.mode = 'server'
    # Current addresses first; earlier ones stay valid (a PC paired by an old name keeps working).
    cfg.hostnames = list(dict.fromkeys([*names, *old.hostnames]))
    cfg.ip_addresses = list(dict.fromkeys([*ips, *old.ip_addresses]))
    install_config.record_history(cfg, 'share-lan', previous_mode=old.mode)
    rep = {}
    rule_before = firewall.exists() if not args.no_services else False
    try:
        cert = _apply(lay, cfg)
        if not args.no_services:
            firewall.ensure(cfg.https_port)
            _restart(lay)
            rep = _wait_healthy(lay, cfg)
            if not rep.get('ok'):
                raise RuntimeError(f'the server did not become healthy: {rep.get("error") or rep.get("health")}')
    except Exception as exc:  # noqa: BLE001 - whatever failed, the shop must be able to keep working
        restored = 'previous configuration restored'
        try:
            _apply(lay, old)
            if not args.no_services:
                if not rule_before:
                    firewall.remove()
                _restart(lay)
                if not _wait_healthy(lay, old).get('ok'):
                    restored = 'previous configuration restored, but the server is not healthy: run gtrade-ctl repair'
        except Exception as rexc:  # noqa: BLE001
            restored = f'restoring the previous configuration ALSO failed: {rexc}. Run gtrade-ctl repair'
        return out({'error': f'Network sharing was not enabled: {exc}', 'recovery': restored}, EXIT['check'])
    ca = (lay.tls_dir / 'ca.crt').read_text()
    write_client_config(f'https://localhost:{cfg.https_port}', ca, cfg.mode)
    result = {'mode': cfg.mode, 'previous_mode': old.mode, 'install_id': cfg.install_id,
              'pairing_code': pairing_code(_fingerprint(ca)),
              'addresses': [f'{h}:{cfg.https_port}' for h in [*cfg.hostnames, *cfg.ip_addresses]],
              'certificate_renewed': cert['renewed'],
              'next': 'On each other PC install G OPTICALS as "LAN Workstation" with one address and the pairing '
                      'code. Users sign in there with their own G OPTICALS account.'}
    if rep.get('intercepted_by'):
        result['antivirus'] = (f'{rep["intercepted_by"]} replaces this server\'s HTTPS certificate on this PC (web / HTTPS '
                               'scanning). The server is running, but add localhost and the addresses above to its '
                               'exceptions here, and on any PC that cannot pair.')
    if not args.no_services and 'Private' not in firewall.active_profiles():
        result['warning'] = ('Windows marks this network as Public, so other PCs are blocked. Set it to Private in '
                             'Windows Settings -> Network.')
    return out(result)
