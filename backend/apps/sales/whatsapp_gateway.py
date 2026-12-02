"""WhatsApp Business API delivery: a document (PDF) + caption, or a plain text, to one number.

Where the sender credentials come from, in order:

1. The shop's own settings — company.WhatsAppSettings (Settings → Store & Clinic Profile →
   WhatsApp Integration), one row per tenant. Once a shop has entered its own credentials they
   are the only ones used for it: switched off (or incomplete) means no automatic sending — it
   never falls through to another number.
2. The server-wide fallback, only for shops that have not set up their own — environment
   variables (host settings, or backend/.env which is read for WHATSAPP_* keys only):

    WHATSAPP_API_PROVIDER     ultramsg | meta | wati        (optional — guessed from the URL)
    WHATSAPP_API_URL          provider base URL
                                ultramsg: https://api.ultramsg.com            (default)
                                meta:     https://graph.facebook.com/v20.0    (default)
                                wati:     your tenant API endpoint, e.g. https://live-mt-server.wati.io/123456
    WHATSAPP_API_INSTANCE_ID  ultramsg: instance id (e.g. instance12345)
                              meta:     Phone Number ID
                              wati:     not used
    WHATSAPP_API_TOKEN        ultramsg: token · meta: permanent access token · wati: API bearer token

   The older Meta variables used by the appointment text reminders (WHATSAPP_CLOUD_API_TOKEN +
   WHATSAPP_PHONE_ID) are accepted as a Meta configuration too.

Twilio is not supported for documents: it only sends media it can download from a public URL,
which an on-premises (Windows) install does not have.

Note for Meta Cloud API and Wati: WhatsApp only allows free-form (non-template) messages inside
the 24-hour window after the patient last messaged the business number. Outside it the provider
rejects the send; the error is returned to the caller, which falls back to the manual share.
UltraMsg links an existing WhatsApp number by QR code and has no such window.
"""
import base64
import logging
import os
from pathlib import Path

import requests

log = logging.getLogger(__name__)

PROVIDERS = ('ultramsg', 'meta', 'wati')
TIMEOUT = 25  # seconds — a document upload, not a ping
DEFAULT_URLS = {'ultramsg': 'https://api.ultramsg.com', 'meta': 'https://graph.facebook.com/v20.0'}


class WhatsAppNotConfigured(Exception):
    """No (complete) provider configuration — the caller should use the manual share."""


class WhatsAppSendError(Exception):
    """The provider was reached but refused or failed the send."""


# ── configuration ───────────────────────────────────────────────────────────────────────────
_ENV_FILE = Path(__file__).resolve().parents[2] / '.env'   # backend/.env
_file_values = None


def _dotenv_whatsapp():
    """WHATSAPP_* keys from backend/.env (Django does not load that file itself). Only these
    keys are read, so the file never changes any other setting (e.g. the database)."""
    global _file_values
    if _file_values is None:
        values = {}
        try:
            for raw in _ENV_FILE.read_text(encoding='utf-8-sig').splitlines():
                line = raw.strip()
                if not line or line.startswith('#') or '=' not in line:
                    continue
                key, _, value = line.partition('=')
                key = key.strip().removeprefix('export ').strip()
                if key.startswith('WHATSAPP_'):
                    values[key] = value.strip().strip('"').strip("'")
        except OSError:
            pass
        _file_values = values
    return _file_values


def _env(name):
    # The real environment (host dashboard / service config) wins over backend/.env.
    return (os.environ.get(name) or _dotenv_whatsapp().get(name) or '').strip()


def config_problem(provider, url, instance, token):
    """Why these credentials cannot send ('' when they are complete)."""
    if provider not in PROVIDERS:
        return 'Choose a WhatsApp provider.'
    if not token:
        return 'Enter the API token.'
    if provider in ('ultramsg', 'meta') and not instance:
        return 'Enter the Instance ID.' if provider == 'ultramsg' else 'Enter the Phone Number ID.'
    if provider == 'wati' and not url:
        return 'Enter your Wati API endpoint URL.'
    if url and not url.lower().startswith(('https://', 'http://')):
        return 'The API URL must start with https://'
    return ''


def build_config(provider, url, instance, token, source):
    """A config dict from raw values, or None when incomplete."""
    provider = (provider or '').strip().lower()
    url, instance, token = (url or '').strip(), (instance or '').strip(), (token or '').strip()
    if provider == 'ultramsg' and url.lower().startswith('https://graph.facebook'):
        url = ''                                          # a default left over from switching
    if config_problem(provider, url, instance, token):
        return None
    if provider != 'wati' and not url:
        url = DEFAULT_URLS[provider]
    return {'provider': provider, 'url': url.rstrip('/'), 'instance': instance, 'token': token, 'source': source}


def env_config():
    """The server-wide fallback from the environment / backend/.env, or None."""
    provider = _env('WHATSAPP_API_PROVIDER').lower()
    url = _env('WHATSAPP_API_URL')
    instance = _env('WHATSAPP_API_INSTANCE_ID')
    token = _env('WHATSAPP_API_TOKEN')

    if not provider and url:
        low = url.lower()
        provider = ('ultramsg' if 'ultramsg' in low else 'meta' if 'graph.facebook' in low
                    else 'wati' if 'wati' in low else '')
    if not provider and token and instance:
        provider = 'ultramsg' if instance.lower().startswith('instance') else ''
    # Legacy Meta variables (appointment reminders).
    if not provider and not token and _env('WHATSAPP_CLOUD_API_TOKEN') and _env('WHATSAPP_PHONE_ID'):
        provider, token, instance = 'meta', _env('WHATSAPP_CLOUD_API_TOKEN'), _env('WHATSAPP_PHONE_ID')
    return build_config(provider, url, instance, token, 'server')


def tenant_settings():
    """The current tenant's WhatsAppSettings row, or None (never creates one)."""
    try:
        from apps.company.models import WhatsAppSettings
        return WhatsAppSettings.current()
    except Exception:                                    # table missing before migrate, no tenant…
        log.exception('WhatsApp settings could not be read')
        return None


def tenant_has_own(row):
    """The shop has entered its own credentials (whether or not they are switched on)."""
    return bool(row and row.provider in PROVIDERS and (row.api_token or row.instance_id))


def get_config():
    """The active sender config for the current tenant, or None when nothing can send."""
    row = tenant_settings()
    if tenant_has_own(row):
        if not row.enabled:
            return None
        return build_config(row.provider, row.api_url, row.instance_id, row.api_token, 'tenant')
    return env_config()


def status():
    """What the Eye Test screen / Settings card shows: {configured, provider, source, reason}."""
    row = tenant_settings()
    if tenant_has_own(row):
        if not row.enabled:
            return {'configured': False, 'provider': row.provider, 'source': 'tenant', 'reason': 'disabled'}
        cfg = build_config(row.provider, row.api_url, row.instance_id, row.api_token, 'tenant')
        if not cfg:
            return {'configured': False, 'provider': row.provider, 'source': 'tenant', 'reason': 'incomplete'}
        return {'configured': True, 'provider': cfg['provider'], 'source': 'tenant', 'reason': ''}
    cfg = env_config()
    if cfg:
        return {'configured': True, 'provider': cfg['provider'], 'source': 'server', 'reason': ''}
    return {'configured': False, 'provider': '', 'source': '', 'reason': 'not_configured'}


# ── sending ─────────────────────────────────────────────────────────────────────────────────
def _json(res):
    try:
        return res.json()
    except ValueError:
        return None


def _error_text(res):
    data = _json(res)
    if data is None:
        return f'HTTP {res.status_code}: {res.text[:200]}'
    if isinstance(data, dict):
        err = data.get('error')
        if isinstance(err, dict):
            return err.get('error_user_msg') or err.get('message') or str(err)[:200]
        if err:
            return str(err)[:200]
        return str(data.get('message') or data.get('info') or data)[:200]
    return str(data)[:200]


def _ultramsg_result(res):
    data = _json(res) or {}
    sent = str(data.get('sent', '')).lower() == 'true' if isinstance(data, dict) else False
    if res.status_code >= 400 or not sent:
        raise WhatsAppSendError(_error_text(res))
    return str(data.get('id') or '')


def _meta_result(res):
    if res.status_code >= 400:
        raise WhatsAppSendError(_error_text(res))
    msgs = (_json(res) or {}).get('messages') or [{}]
    return str(msgs[0].get('id') or '')


def _wati_result(res):
    data = _json(res)
    if res.status_code >= 400 or (isinstance(data, dict) and data.get('result') is False):
        raise WhatsAppSendError(_error_text(res))
    return str(data.get('id') or '') if isinstance(data, dict) else ''


def _wati_auth(cfg):
    token = cfg['token']
    return {'Authorization': token if token.lower().startswith('bearer ') else f'Bearer {token}'}


def _send_ultramsg(cfg, phone, pdf_bytes, filename, caption):
    return _ultramsg_result(requests.post(
        f"{cfg['url']}/{cfg['instance']}/messages/document",
        data={
            'token': cfg['token'], 'to': f'+{phone}', 'filename': filename, 'caption': caption,
            'document': base64.b64encode(pdf_bytes).decode('ascii'),
        },
        timeout=TIMEOUT,
    ))


def _send_meta(cfg, phone, pdf_bytes, filename, caption):
    auth = {'Authorization': f"Bearer {cfg['token']}"}
    up = requests.post(
        f"{cfg['url']}/{cfg['instance']}/media", headers=auth,
        data={'messaging_product': 'whatsapp', 'type': 'application/pdf'},
        files={'file': (filename, pdf_bytes, 'application/pdf')}, timeout=TIMEOUT,
    )
    media_id = (_json(up) or {}).get('id') if up.status_code < 400 else None
    if not media_id:
        raise WhatsAppSendError(f'Upload failed — {_error_text(up)}')
    return _meta_result(requests.post(
        f"{cfg['url']}/{cfg['instance']}/messages", headers=auth, timeout=TIMEOUT,
        json={'messaging_product': 'whatsapp', 'to': phone, 'type': 'document',
              'document': {'id': media_id, 'filename': filename, 'caption': caption}},
    ))


def _send_wati(cfg, phone, pdf_bytes, filename, caption):
    return _wati_result(requests.post(
        f"{cfg['url']}/api/v1/sendSessionFile/{phone}", headers=_wati_auth(cfg),
        params={'caption': caption}, files={'file': (filename, pdf_bytes, 'application/pdf')}, timeout=TIMEOUT,
    ))


def _text_ultramsg(cfg, phone, body):
    return _ultramsg_result(requests.post(
        f"{cfg['url']}/{cfg['instance']}/messages/chat",
        data={'token': cfg['token'], 'to': f'+{phone}', 'body': body}, timeout=TIMEOUT,
    ))


def _text_meta(cfg, phone, body):
    return _meta_result(requests.post(
        f"{cfg['url']}/{cfg['instance']}/messages", headers={'Authorization': f"Bearer {cfg['token']}"},
        json={'messaging_product': 'whatsapp', 'to': phone, 'type': 'text', 'text': {'body': body}},
        timeout=TIMEOUT,
    ))


def _text_wati(cfg, phone, body):
    return _wati_result(requests.post(
        f"{cfg['url']}/api/v1/sendSessionMessage/{phone}", headers=_wati_auth(cfg),
        params={'messageText': body}, timeout=TIMEOUT,
    ))


SENDERS = {'ultramsg': _send_ultramsg, 'meta': _send_meta, 'wati': _send_wati}
TEXT_SENDERS = {'ultramsg': _text_ultramsg, 'meta': _text_meta, 'wati': _text_wati}


def _masked(phone):
    return phone[-4:].rjust(len(phone), '*')


def _dispatch(fn, cfg, *args):
    try:
        return fn(cfg, *args)
    except WhatsAppSendError:
        raise
    except requests.RequestException as exc:
        raise WhatsAppSendError(f'Could not reach the WhatsApp provider: {exc.__class__.__name__}') from exc
    except (ValueError, KeyError, TypeError, AttributeError) as exc:
        raise WhatsAppSendError(f'Unexpected reply from the WhatsApp provider: {exc}') from exc


def send_document(phone, pdf_bytes, filename, caption, config=None):
    """Send one PDF with its caption. Returns {'provider', 'source', 'message_id'}.

    Raises WhatsAppNotConfigured when no provider is set up and WhatsAppSendError when the
    provider fails (network errors included)."""
    cfg = config or get_config()
    if not cfg:
        raise WhatsAppNotConfigured('WhatsApp API is not configured.')
    message_id = _dispatch(SENDERS[cfg['provider']], cfg, phone, pdf_bytes, filename, caption)
    log.info('WhatsApp document sent via %s (%s) to %s (%s)', cfg['provider'], cfg.get('source'), _masked(phone), message_id)
    return {'provider': cfg['provider'], 'source': cfg.get('source', ''), 'message_id': message_id}


def send_text(phone, body, config=None):
    """Send a plain text message (Settings → Test Connection). Same errors as send_document."""
    cfg = config or get_config()
    if not cfg:
        raise WhatsAppNotConfigured('WhatsApp API is not configured.')
    message_id = _dispatch(TEXT_SENDERS[cfg['provider']], cfg, phone, body)
    log.info('WhatsApp text sent via %s (%s) to %s (%s)', cfg['provider'], cfg.get('source'), _masked(phone), message_id)
    return {'provider': cfg['provider'], 'source': cfg.get('source', ''), 'message_id': message_id}
