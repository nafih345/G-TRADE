"""Customer prescription records and history (CustomerPrescription).

    /api/sales/prescriptions/                       list (?customer=<id>) / create (MANUAL)
    /api/sales/prescriptions/<id>/                  detail / correct a MANUAL record (no DELETE)
    /api/sales/prescriptions/history/?customer=<id> every prescription on record for one customer,
                                                    newest first, eye tests merged in, latest flagged

Where records come from:
  * New Sale saves the Rx grid on the order / bill (Invoice.prescription). After the save,
    InvoiceViewSet calls sync_invoice_prescription(), which keeps exactly ONE record per invoice:
    the first save creates it, a re-save / retry / edit of that same order corrects it in place,
    and converting the order to an invoice keeps the same record (same Invoice row). A new sale
    with a new Rx is a new invoice, so it gets a new record — older ones are never overwritten.
  * Staff can add one by hand from the customer's Prescription History (MANUAL).
  * Eye examinations are read straight from EyeExamination when the history is listed; they are
    never copied here, so there is nothing to keep in step.

Nothing is ever deleted through the API. Clearing the Rx on an order leaves its record as it was.
"""
from datetime import date

from django.db import transaction
from django.utils import timezone
from rest_framework import permissions, serializers, viewsets
from rest_framework.decorators import action
from rest_framework.response import Response

from apps.common.branch_context import get_active_branch

from .models import Customer, CustomerPrescription, EyeExamination, HealthcareProfessional
from .order_status import label as order_status_label

EYE_KEYS = ('sph', 'cyl', 'axis', 'add', 'prism', 'base', 'pd', 'va')
_PLACEHOLDERS = {'-', '—', '–', 'null', 'none', 'undefined', 'n/a', 'na'}
SOURCE_LABELS = dict(CustomerPrescription.SOURCE_CHOICES) | {'EYE_TEST': 'Eye test'}


def _val(v, max_len=40):
    if v is None:
        return ''
    s = ' '.join(str(v).split())
    return '' if s.lower() in _PLACEHOLDERS else s[:max_len]


def clean_eye(raw):
    raw = raw if isinstance(raw, dict) else {}
    return {k: _val(raw.get(k)) for k in EYE_KEYS}


def eye_has_values(e):
    return any(_val((e or {}).get(k)) for k in EYE_KEYS)


def rx_has_values(re, le, distance_pd='', near_pd=''):
    return eye_has_values(re) or eye_has_values(le) or bool(_val(distance_pd)) or bool(_val(near_pd))


def _date(v):
    if isinstance(v, date):
        return v
    try:
        return date.fromisoformat(str(v or '').strip()[:10])
    except ValueError:
        return None


def _lens_names(invoice):
    names = []
    for it in invoice.items.all():
        unit = (it.selling_unit or '').upper()
        if (it.item_type or '').upper() == 'LENS' or unit in ('PAIR', 'PIECE'):
            n = _val(it.description or (it.product.name if it.product_id and it.product else ''), 150)
            if n and n not in names:
                names.append(n)
    return ', '.join(names)[:150]


# ---------------------------------------------------------------------------
# Invoice -> record
# ---------------------------------------------------------------------------

def fields_from_invoice_rx(rx):
    """Invoice.prescription (New Sale's payload) -> CustomerPrescription field values."""
    rx = rx if isinstance(rx, dict) else {}
    re, le = clean_eye(rx.get('re')), clean_eye(rx.get('le'))
    distance_pd = _val(rx.get('distance_pd') or rx.get('distancePd') or rx.get('pd'), 20)
    if not distance_pd and re.get('pd') and le.get('pd'):
        try:
            distance_pd = f"{float(re['pd']) + float(le['pd']):g}"
        except ValueError:
            distance_pd = ''
    return {
        're': re, 'le': le,
        'distance_pd': distance_pd,
        'near_pd': _val(rx.get('near_pd') or rx.get('nearPd'), 20),
        'doctor_name': _val(rx.get('doctor_name') or rx.get('doctor'), 150),
        'notes': str(rx.get('notes') or '')[:2000].strip(),
        'next_review_date': _date(rx.get('next_review_date') or rx.get('nextReviewDate')),
        'prescription_date': _date(rx.get('prescription_date') or rx.get('prescriptionDate')),
        'lens_type': _val(rx.get('lens_type') or rx.get('lens'), 150),
        'professional_id': rx.get('professional') or rx.get('professional_id') or None,
    }


def sync_invoice_prescription(invoice):
    """Create / correct the one CustomerPrescription row of an Order or Invoice. Quotations get
    none. An empty Rx never deletes or blanks an existing record. Returns the record or None."""
    doc_type = (invoice.document_type or '').upper()
    if doc_type not in ('ORDER', 'INVOICE') or (invoice.status or '').upper() == 'DRAFT':
        return None
    vals = fields_from_invoice_rx(invoice.prescription)
    if not rx_has_values(vals['re'], vals['le'], vals['distance_pd'], vals['near_pd']):
        return None
    pro_id = vals.pop('professional_id')
    if pro_id and not HealthcareProfessional.all_objects.filter(pk=pro_id).exists():
        pro_id = None
    if not vals['prescription_date']:
        vals['prescription_date'] = invoice.invoice_date or timezone.localdate()
    if not vals['lens_type']:
        vals['lens_type'] = _lens_names(invoice)
    customer = invoice.customer if invoice.customer_id else None
    wanted = {
        **vals,
        'professional_id': pro_id,
        'customer_id': invoice.customer_id,
        'customer_name': (invoice.customer_name or (customer.name if customer else ''))[:150],
        'test_no': _val(invoice.test_no, 20),
        'branch_id': invoice.branch_id,
    }
    with transaction.atomic():
        record = CustomerPrescription.all_objects.select_for_update().filter(invoice_id=invoice.pk).first()
        if record is None:
            return CustomerPrescription.all_objects.create(
                tenant_id=getattr(invoice, 'tenant_id', None), invoice_id=invoice.pk,
                source='ORDER' if doc_type == 'ORDER' else 'SALE', **wanted)
        changed = [k for k, v in wanted.items() if getattr(record, k) != v]
        if record.is_deleted:
            record.is_deleted = False
            changed.append('is_deleted')
        if changed:
            for k in changed:
                setattr(record, k, wanted.get(k, getattr(record, k)))
            record.save(update_fields=[*changed, 'updated_at'])
        return record


# ---------------------------------------------------------------------------
# History (records + eye tests)
# ---------------------------------------------------------------------------

def _exam_entry(exam):
    def eye(s):
        return {
            'sph': _val(getattr(exam, f'sub_sph_{s}')), 'cyl': _val(getattr(exam, f'sub_cyl_{s}')),
            'axis': _val(getattr(exam, f'sub_axis_{s}')), 'add': _val(getattr(exam, f'sub_add_{s}')),
            'prism': _val(getattr(exam, f'sub_prism_{s}')), 'base': '', 'pd': '',
            'va': _val(getattr(exam, f'sub_va_{s}')),
        }
    re, le = eye('od'), eye('os')
    day = timezone.localtime(exam.examination_date).date() if exam.examination_date else None
    return {
        'id': f'exam:{exam.pk}', 'kind': 'EYE_TEST', 'source': 'EYE_TEST', 'source_label': 'Eye test',
        'exam_id': str(exam.pk), 'prescription_date': day.isoformat() if day else '',
        'customer': str(exam.customer_id) if exam.customer_id else None,
        'customer_name': exam.patient_name or '',
        're': re, 'le': le, 'distance_pd': _val(exam.distance_pd), 'near_pd': _val(exam.near_pd),
        'lens_type': '', 'doctor_name': _val(exam.optometrist, 150), 'test_no': _val(exam.test_no, 20),
        'notes': _val(exam.primary_diagnosis, 255), 'next_review_date': '',
        'invoice': None, 'invoice_number': '', 'document_type': '', 'order_status': '', 'order_status_label': '',
        'created_at': exam.examination_date.isoformat() if exam.examination_date else '',
        'has_values': rx_has_values(re, le, exam.distance_pd, exam.near_pd),
    }


def customer_history(customer):
    """Every prescription on record for `customer`, newest first; [0] carries is_latest=True."""
    records = list(CustomerPrescription.objects.filter(customer=customer)
                   .select_related('invoice', 'professional'))
    rows = [PrescriptionSerializer(r).data for r in records]
    exams = EyeExamination.objects.filter(customer=customer)
    if customer.patient_code:
        exams = EyeExamination.objects.filter(customer=customer) | EyeExamination.objects.filter(
            customer__isnull=True, patient_id=customer.patient_code)
    for e in exams.distinct():
        entry = _exam_entry(e)
        if entry['has_values']:
            rows.append(entry)
    rows.sort(key=lambda r: (r.get('prescription_date') or '', r.get('created_at') or ''), reverse=True)
    for i, r in enumerate(rows):
        r['is_latest'] = i == 0
        r.pop('has_values', None)
    return rows


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------

class PrescriptionSerializer(serializers.ModelSerializer):
    kind = serializers.SerializerMethodField()
    source_label = serializers.SerializerMethodField()
    invoice_number = serializers.SerializerMethodField()
    document_type = serializers.SerializerMethodField()
    invoice_date = serializers.SerializerMethodField()
    order_status = serializers.SerializerMethodField()
    order_status_label = serializers.SerializerMethodField()
    customer_code = serializers.SerializerMethodField()
    customer_phone = serializers.SerializerMethodField()
    customer = serializers.PrimaryKeyRelatedField(queryset=Customer.objects.all(), allow_null=True, required=False)
    professional = serializers.PrimaryKeyRelatedField(queryset=HealthcareProfessional.objects.all(),
                                                      allow_null=True, required=False)

    class Meta:
        model = CustomerPrescription
        fields = ['id', 'kind', 'customer', 'customer_name', 'customer_code', 'customer_phone', 'invoice',
                  'invoice_number', 'invoice_date', 'document_type', 'order_status', 'order_status_label',
                  'source', 'source_label', 'prescription_date', 're', 'le', 'distance_pd', 'near_pd',
                  'lens_type', 'doctor_name', 'professional', 'test_no', 'notes', 'next_review_date',
                  'created_at', 'updated_at']
        read_only_fields = ['invoice', 'source', 'created_at', 'updated_at']
        extra_kwargs = {'prescription_date': {'required': False}}

    def get_kind(self, obj):
        return 'RECORD'

    def get_source_label(self, obj):
        return SOURCE_LABELS.get(obj.source, obj.source)

    def _inv(self, obj):
        return obj.invoice if obj.invoice_id else None

    def get_invoice_number(self, obj):
        inv = self._inv(obj)
        return inv.invoice_number if inv else ''

    def get_document_type(self, obj):
        inv = self._inv(obj)
        return inv.document_type if inv else ''

    def get_invoice_date(self, obj):
        inv = self._inv(obj)
        return inv.invoice_date.isoformat() if inv and inv.invoice_date else ''

    def get_order_status(self, obj):
        inv = self._inv(obj)
        return inv.order_status if inv else ''

    def get_order_status_label(self, obj):
        return order_status_label(self.get_order_status(obj))

    def get_customer_code(self, obj):
        return obj.customer.patient_code if obj.customer_id and obj.customer else ''

    def get_customer_phone(self, obj):
        return obj.customer.phone if obj.customer_id and obj.customer else ''

    def validate_re(self, v):
        return clean_eye(v)

    def validate_le(self, v):
        return clean_eye(v)

    def validate(self, attrs):
        attrs = super().validate(attrs)
        for k in ('distance_pd', 'near_pd'):
            if k in attrs:
                attrs[k] = _val(attrs[k], 20)
        merged = {k: attrs.get(k, getattr(self.instance, k, None) if self.instance else None)
                  for k in ('re', 'le', 'distance_pd', 'near_pd')}
        if not rx_has_values(merged['re'], merged['le'], merged['distance_pd'] or '', merged['near_pd'] or ''):
            raise serializers.ValidationError({'re': ['Enter at least one prescription value.']})
        customer = attrs.get('customer', getattr(self.instance, 'customer', None) if self.instance else None)
        if customer is None:
            raise serializers.ValidationError({'customer': ['Select the customer this prescription belongs to.']})
        if not attrs.get('customer_name') and customer is not None:
            attrs['customer_name'] = customer.name[:150]
        pro = attrs.get('professional')
        if pro is not None and not attrs.get('doctor_name'):
            attrs['doctor_name'] = (getattr(pro, 'display_name', '') or '')[:150]
        return attrs


class PrescriptionViewSet(viewsets.ModelViewSet):
    """Customer prescriptions. No DELETE: history is never removed. A record that came with an
    order / bill is corrected from that order in New Sale, not here."""
    serializer_class = PrescriptionSerializer
    permission_classes = [permissions.AllowAny]
    http_method_names = ['get', 'post', 'patch', 'put', 'head', 'options']

    def get_queryset(self):
        qs = CustomerPrescription.objects.select_related('invoice', 'customer', 'professional')
        params = self.request.query_params
        if params.get('customer'):
            qs = qs.filter(customer_id=params['customer'])
        if params.get('invoice'):
            qs = qs.filter(invoice_id=params['invoice'])
        return qs.order_by('-prescription_date', '-created_at')

    def perform_create(self, serializer):
        branch = get_active_branch(self.request)
        serializer.save(source='MANUAL', branch=branch if hasattr(branch, 'pk') else None,
                        prescription_date=serializer.validated_data.get('prescription_date') or timezone.localdate())

    def perform_update(self, serializer):
        if serializer.instance.invoice_id:
            raise serializers.ValidationError(
                {'detail': 'This prescription belongs to an order / bill — correct it from that order in New Sale.'})
        serializer.save()

    @action(detail=False, methods=['get'])
    def history(self, request):
        cid = request.query_params.get('customer')
        customer = Customer.all_objects.filter(pk=cid).first() if cid else None
        if customer is None:
            return Response({'detail': 'customer is required.'}, status=400)
        return Response({
            'customer': {'id': str(customer.pk), 'name': customer.name, 'patient_code': customer.patient_code or '',
                         'phone': customer.phone or '', 'email': customer.email or '',
                         'address': customer.address or '', 'age': customer.age or '',
                         'gender': customer.gender or ''},
            'results': customer_history(customer),
        })
