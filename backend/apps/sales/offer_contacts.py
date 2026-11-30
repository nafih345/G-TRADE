"""WhatsApp offer sharing: the customer numbers to send an offer to.

GET /api/sales/whatsapp/contacts/ — every phone number the store has on file, from the Sales
customer register (`Customer.phone`) and from Eye Test visits (`EyeExamination.phone`), merged by
normalised number so one person appears once with every source they came from.

Numbers are normalised to international digits for wa.me links using the store country
(Business & Localization), never a hard-coded "91": a local number gets the store's calling code,
a number already written with + / 00 / its calling code is kept as it is. Numbers too short to be
real are left out and counted in `skipped`.
"""
import re

from rest_framework import viewsets
from rest_framework.response import Response

from apps.common.branch_mixins import BranchScopedViewSetMixin
from apps.company.localization import get_preference
from .models import Customer, EyeExamination

# Store country → international calling code (countries in localization.COUNTRIES).
CALLING_CODES = {
    'IN': '91', 'AE': '971', 'SA': '966', 'QA': '974', 'OM': '968', 'KW': '965', 'BH': '973',
    'BD': '880', 'NP': '977', 'LK': '94', 'BT': '975', 'MV': '960', 'PK': '92', 'SG': '65',
    'MY': '60', 'ID': '62', 'TH': '66', 'PH': '63', 'CN': '86', 'JP': '81', 'KR': '82',
    'HK': '852', 'AU': '61', 'NZ': '64', 'GB': '44', 'IE': '353', 'DE': '49', 'FR': '33',
    'IT': '39', 'ES': '34', 'NL': '31', 'CH': '41', 'US': '1', 'CA': '1', 'MX': '52', 'BR': '55',
    'ZA': '27', 'NG': '234', 'KE': '254', 'EG': '20', 'AT': '43', 'BE': '32', 'PT': '351',
    'GR': '30', 'FI': '358', 'SE': '46', 'DK': '45', 'PL': '48', 'CZ': '420', 'LU': '352',
}

MIN_DIGITS = 7      # shorter than this is not a phone number
MAX_LOCAL = 11      # a local number with a trunk 0 (e.g. 0 98470 12345) is at most this long


def calling_code(country=None):
    return CALLING_CODES.get(str(country or get_preference('country') or '').upper(), '')


def normalise_phone(raw, code):
    """International digits (no +) for wa.me, or '' when the value is not a usable number."""
    text = str(raw or '').strip()
    if not text:
        return ''
    explicit = text.startswith('+') or text.startswith('00')
    digits = re.sub(r'\D', '', text)
    if text.startswith('00'):
        digits = digits[2:]
    if len(digits) < MIN_DIGITS:
        return ''
    if explicit or not code:
        return digits
    if digits.startswith(code) and len(digits) - len(code) >= MIN_DIGITS and len(digits) > 10:
        return digits                                    # already has the calling code
    if len(digits) <= MAX_LOCAL:
        return code + digits.lstrip('0')                 # local number, drop the trunk 0
    return digits


def _clean_name(value):
    return ' '.join(str(value or '').split())


class OfferContactsViewSet(BranchScopedViewSetMixin, viewsets.GenericViewSet):
    """Read-only list. Eye Test visits follow the same branch scope as the Eye Test screen;
    the customer register is tenant-wide, as it is everywhere else."""
    branch_field = 'branch_ref'
    show_unassigned_to_unrestricted = True
    queryset = EyeExamination.objects.all()
    pagination_class = None

    def list(self, request):
        code = calling_code()
        contacts = {}
        skipped = 0

        def add(raw_phone, name, source, customer_id=None, patient_code='', seen=None):
            nonlocal skipped
            number = normalise_phone(raw_phone, code)
            if not number:
                skipped += 1
                return
            row = contacts.get(number)
            if row is None:
                row = contacts[number] = {
                    'phone': number, 'raw_phone': str(raw_phone).strip(), 'name': '', 'names': [],
                    'patient_code': '', 'customer_id': None, 'sources': [], 'last_seen': None,
                }
            name = _clean_name(name)
            if name and name.lower() not in (n.lower() for n in row['names']):
                row['names'].append(name)
            if not row['name'] and name:
                row['name'] = name
            if customer_id and not row['customer_id']:
                row['customer_id'] = str(customer_id)
            if patient_code and not row['patient_code']:
                row['patient_code'] = patient_code
            if source not in row['sources']:
                row['sources'].append(source)
            if seen and (row['last_seen'] is None or seen > row['last_seen']):
                row['last_seen'] = seen

        customers = (Customer.objects.exclude(phone__isnull=True).exclude(phone='')
                     .values_list('id', 'name', 'phone', 'patient_code', 'created_at'))
        for cid, name, phone, pcode, created in customers:
            add(phone, name, 'Sales', cid, pcode or '', created.date().isoformat() if created else None)

        exams = (self.get_queryset().exclude(phone__isnull=True).exclude(phone='')
                 .values_list('customer_id', 'patient_name', 'phone', 'patient_id', 'examination_date'))
        for cid, name, phone, pcode, exam_date in exams:
            seen = exam_date.date().isoformat() if hasattr(exam_date, 'date') else (
                exam_date.isoformat() if exam_date else None)
            add(phone, name, 'Eye Test', cid, pcode or '', seen)

        rows = sorted(contacts.values(), key=lambda r: (r['name'].lower() or '~', r['phone']))
        return Response({
            'calling_code': code,
            'count': len(rows),
            'skipped': skipped,
            'results': rows,
        })
