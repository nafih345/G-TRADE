"""Settings → Store & Clinic Profile → WhatsApp Integration — the shop's own WhatsApp sender.

    GET   /api/company/whatsapp-settings/        the settings (the token is never returned)
    PATCH /api/company/whatsapp-settings/        enabled, provider, api_url, instance_id,
                                                 api_token (write-only; blank = keep), clear_token
    POST  /api/company/whatsapp-settings/test/   {phone, + optional unsaved form values}
                                                 sends a test text message and records the result

One row per tenant (company.WhatsAppSettings). Eye Test → "Send to WhatsApp" uses it before the
server-wide WHATSAPP_* fallback (apps/sales/whatsapp_gateway.py). Reads need a signed-in user;
writes and tests need a store-settings role (Super Admin / Administrator).
"""
from django.utils import timezone
from rest_framework import permissions
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.sales import whatsapp_gateway as gw
from .localization import actor_name, audit
from .models import WhatsAppSettings
from .store_profile import STORE_SETTINGS_ROLES, get_company
from apps.billing.views import user_role

PROVIDER_CHOICES = [
    {'value': 'ultramsg', 'label': 'UltraMsg', 'recommended': True,
     'note': 'Links your existing WhatsApp number by QR code. No 24-hour template limit.',
     'default_url': gw.DEFAULT_URLS['ultramsg'], 'instance_label': 'Instance ID', 'instance_required': True},
    {'value': 'wati', 'label': 'Wati', 'recommended': False,
     'note': 'WhatsApp Business API. Free-form messages only within 24 h of the patient\'s last message.',
     'default_url': '', 'instance_label': 'Instance ID (not used)', 'instance_required': False},
    {'value': 'meta', 'label': 'Meta WhatsApp Cloud API', 'recommended': False,
     'note': 'Official API. Free-form messages only within 24 h of the patient\'s last message.',
     'default_url': gw.DEFAULT_URLS['meta'], 'instance_label': 'Phone Number ID', 'instance_required': True},
]
PROVIDER_VALUES = {'none', *gw.PROVIDERS}
MAX = {'api_url': 255, 'instance_id': 120, 'api_token': 1024}


class WhatsAppSettingsPermission(permissions.BasePermission):
    message = 'Sign in as a Super Admin or Administrator to change the WhatsApp settings.'

    def has_permission(self, request, view):
        if not (request.user and request.user.is_authenticated):
            return False
        if request.method in permissions.SAFE_METHODS:
            return True
        return user_role(request.user) in STORE_SETTINGS_ROLES


def _hint(token):
    token = token or ''
    return f'••••{token[-4:]}' if len(token) >= 8 else ('••••' if token else '')


def serialize(row, request):
    return {
        'enabled': row.enabled,
        'provider': row.provider,
        'api_url': row.api_url,
        'instance_id': row.instance_id,
        'token_set': bool(row.api_token),
        'token_hint': _hint(row.api_token),
        'last_test_at': row.last_test_at,
        'last_test_ok': row.last_test_ok,
        'last_test_detail': row.last_test_detail,
        'updated_at': row.updated_at,
        'updated_by_name': row.updated_by_name,
        'status': gw.status(),
        'providers': PROVIDER_CHOICES,
        'can_edit': user_role(request.user) in STORE_SETTINGS_ROLES,
    }


def _clean(data, row):
    """Validated changes {field: value} or raise ValueError(message-dict)."""
    errors, changes = {}, {}
    if 'enabled' in data:
        changes['enabled'] = str(data.get('enabled')).lower() in ('true', '1', 'yes', 'on')
    if 'provider' in data:
        provider = str(data.get('provider') or 'none').strip().lower()
        if provider not in PROVIDER_VALUES:
            errors['provider'] = 'Choose UltraMsg, Wati or Meta Cloud API.'
        changes['provider'] = provider
    for field in ('api_url', 'instance_id'):
        if field in data:
            value = str(data.get(field) or '').strip()
            if len(value) > MAX[field]:
                errors[field] = f'At most {MAX[field]} characters.'
            changes[field] = value
    if changes.get('api_url') and not changes['api_url'].lower().startswith(('https://', 'http://')):
        errors['api_url'] = 'The API URL must start with https://'
    token = str(data.get('api_token') or '').strip()
    if token:
        if len(token) > MAX['api_token']:
            errors['api_token'] = 'The token is too long.'
        changes['api_token'] = token
    elif str(data.get('clear_token')).lower() in ('true', '1'):
        changes['api_token'] = ''

    merged = {f: changes.get(f, getattr(row, f)) for f in ('enabled', 'provider', 'api_url', 'instance_id', 'api_token')}
    if merged['enabled'] and not errors:
        problem = gw.config_problem(merged['provider'], merged['api_url'], merged['instance_id'], merged['api_token'])
        if problem:
            errors['enabled'] = f'Complete the setup before switching auto-send on: {problem}'
    if errors:
        raise ValueError(errors)
    return changes


class WhatsAppSettingsView(APIView):
    permission_classes = [WhatsAppSettingsPermission]

    def get(self, request):
        row = WhatsAppSettings.current() or WhatsAppSettings(api_url=WhatsAppSettings.DEFAULT_API_URL)
        return Response(serialize(row, request))

    def patch(self, request):
        row = WhatsAppSettings.load()
        try:
            changes = _clean(request.data, row)
        except ValueError as exc:
            errors = exc.args[0]
            return Response({'detail': next(iter(errors.values())), 'errors': errors}, status=400)
        diff = {}
        for field, value in changes.items():
            old = getattr(row, field)
            if old != value:
                diff[field] = ['set' if old else '', 'changed' if value else 'cleared'] if field == 'api_token' else [old, value]
                setattr(row, field, value)
        if diff:
            row.updated_by_name = actor_name(request)[:150]
            row.save()
            audit(request, 'WHATSAPP', 'UPDATE', f"WhatsApp Integration updated ({', '.join(sorted(diff))})", diff)
        return Response(serialize(row, request))

    put = patch


class WhatsAppSettingsTestView(APIView):
    """Send a test message with the form's values (unsaved edits included; a blank token means
    the saved one). The result is recorded on the saved settings."""
    permission_classes = [WhatsAppSettingsPermission]

    def post(self, request):
        from apps.sales.offer_contacts import calling_code, normalise_phone

        data = request.data
        row = WhatsAppSettings.current()
        saved = row or WhatsAppSettings()
        provider = str(data.get('provider') or saved.provider or '').strip().lower()
        url = str(data.get('api_url') if 'api_url' in data else saved.api_url or '').strip()
        instance = str(data.get('instance_id') if 'instance_id' in data else saved.instance_id or '').strip()
        token = str(data.get('api_token') or '').strip() or saved.api_token
        problem = gw.config_problem(provider, url, instance, token)
        if problem:
            return Response({'ok': False, 'code': 'incomplete', 'detail': problem}, status=400)
        phone = normalise_phone(data.get('phone'), calling_code())
        if not phone:
            return Response({'ok': False, 'code': 'no_phone', 'detail': 'Enter the mobile number to send the test message to.'},
                            status=400)

        company = get_company()
        store = ((company.display_name or company.name) if company else '') or 'your store'
        body = (f'✅ WhatsApp is connected to {store}.\n'
                'This is a test message from Settings → WhatsApp Integration. '
                'Eye Test records and receipts will now be sent from this number.')
        cfg = gw.build_config(provider, url, instance, token, 'tenant')
        try:
            sent = gw.send_text(phone, body, config=cfg)
            ok, detail, http = True, f'Test message sent to +{phone}.', 200
        except gw.WhatsAppSendError as exc:
            sent, ok, detail, http = None, False, f'WhatsApp refused the test: {exc}', 502

        if row is not None:
            row.last_test_at = timezone.now()
            row.last_test_ok = ok
            row.last_test_detail = detail[:255]
            row.save(update_fields=['last_test_at', 'last_test_ok', 'last_test_detail', 'updated_at'])
        payload = {'ok': ok, 'detail': detail, 'phone': phone, 'provider': provider,
                   'message_id': (sent or {}).get('message_id', '')}
        if not ok:
            payload['code'] = 'send_failed'
        return Response(payload, status=http)
