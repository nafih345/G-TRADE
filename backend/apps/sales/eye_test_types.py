"""
Eye Test Master: the Test Types the Eye Test screen offers, each with its own price.

* `/api/sales/eye-test-types/` — list (`?active=1` for the picker), create, update, and
  activate / deactivate (PATCH `is_active`, or POST `<id>/activate/` / `<id>/deactivate/`).
  There is no delete: an old visit must always resolve its test, so a test is retired by
  deactivating it. Names and codes are unique per company, case-insensitively.
* A visit picks ONE test by id (`test_type_ids: [id]` on the eye-examinations API; more than
  one is refused). The server copies it into `EyeExamination.test_types` as `[{id, code, name,
  price}]` with the master's price *at that moment*; a pick already on the visit keeps the price
  it was saved with, so
  editing the master never changes a saved visit or its bill. Inactive tests can't be newly
  picked, but stay on the visits that already carry them.
* The test's price becomes the visit's procedure charge unless the request states one (the
  Eye Test screen sends the charge it shows, which starts at that price and may be adjusted).
  The charge lives on the visit row itself, so re-saving a visit never adds a second charge;
  once a bill carries the fee (BILLED) the test can no longer change.

The frontend mirror is frontend/src/utils/eyeTestTypes.js.
"""
import re
import uuid
from decimal import Decimal

from django.db import IntegrityError, transaction
from rest_framework import permissions, serializers, viewsets
from rest_framework.decorators import action
from rest_framework.response import Response

from .models import EyeTestType

_CENT = Decimal('0.01')
MAX_PRICE = Decimal('9999999999.99')
CODE_PREFIX = 'ET'

# The tests a new company starts with (example prices — the clinic sets its own in the master).
DEFAULT_EYE_TEST_TYPES = (
    ('ET001', 'Eye Test', 0, 'Standard eye test'),
    ('ET002', 'Free Eye Test', 0, 'Complimentary eye test — no charge'),
    ('ET003', 'Comprehensive Eye Test', 100, 'Full refraction and eye health examination'),
    ('ET004', 'Contact Lens Evaluation', 200, 'Contact lens fitting and evaluation'),
    ('ET005', 'Routine Refraction', 0, 'Refraction only'),
)


def _clean_name(value):
    return re.sub(r'\s+', ' ', str(value or '')).strip()


def seed_default_eye_test_types():
    """The default tests for the current company when it has none at all (deactivated ones
    count, so a company that retired them doesn't get them back). Returns how many were added."""
    if EyeTestType.all_objects.exists():
        return 0
    EyeTestType.objects.bulk_create([
        EyeTestType(code=code, name=name, price=Decimal(price), description=desc, sort_order=i)
        for i, (code, name, price, desc) in enumerate(DEFAULT_EYE_TEST_TYPES, start=1)])
    return len(DEFAULT_EYE_TEST_TYPES)


def next_eye_test_code():
    """Next 'ETnnn', past every code ever used (soft-deleted rows included)."""
    top = 0
    for code in EyeTestType.all_objects.values_list('code', flat=True):
        m = re.fullmatch(rf'{CODE_PREFIX}(\d+)', str(code or '').strip().upper())
        if m:
            top = max(top, int(m.group(1)))
    return f'{CODE_PREFIX}{top + 1:03d}'


class EyeTestTypeSerializer(serializers.ModelSerializer):
    name = serializers.CharField(max_length=120)
    code = serializers.CharField(max_length=20, required=False, allow_blank=True)
    price = serializers.DecimalField(max_digits=12, decimal_places=2, min_value=Decimal('0'), max_value=MAX_PRICE,
                                     error_messages={'min_value': 'Price cannot be negative.'})
    description = serializers.CharField(required=False, allow_blank=True, allow_null=True)

    class Meta:
        model = EyeTestType
        fields = ('id', 'code', 'name', 'price', 'description', 'is_active', 'sort_order', 'created_at', 'updated_at')
        read_only_fields = ('id', 'created_at', 'updated_at')

    def _others(self):
        qs = EyeTestType.objects.all()
        return qs.exclude(pk=self.instance.pk) if self.instance is not None else qs

    def validate_name(self, value):
        name = _clean_name(value)
        if not name:
            raise serializers.ValidationError('Test name is required.')
        if self._others().filter(name__iexact=name).exists():
            raise serializers.ValidationError(f'An eye test named "{name}" already exists.')
        return name

    def validate_code(self, value):
        code = _clean_name(value).upper()
        if code and self._others().filter(code__iexact=code).exists():
            raise serializers.ValidationError(f'Test code {code} is already used by another eye test.')
        return code

    def validate_description(self, value):
        return (value or '').strip()


class EyeTestTypeViewSet(viewsets.ModelViewSet):
    serializer_class = EyeTestTypeSerializer
    permission_classes = [permissions.AllowAny]  # module_access gates writes (optical / admin)
    pagination_class = None
    http_method_names = ['get', 'post', 'put', 'patch', 'head', 'options']  # deactivate, never delete

    def get_queryset(self):
        if self.action == 'list':
            seed_default_eye_test_types()
        qs = EyeTestType.objects.all()
        active = (self.request.query_params.get('active') or '').strip().lower()
        if active in ('1', 'true', 'yes'):
            qs = qs.filter(is_active=True)
        elif active in ('0', 'false', 'no'):
            qs = qs.filter(is_active=False)
        return qs.order_by('sort_order', 'name')

    def perform_create(self, serializer):
        code = serializer.validated_data.get('code') or next_eye_test_code()
        order = (EyeTestType.all_objects.order_by('-sort_order').values_list('sort_order', flat=True).first() or 0) + 1
        for attempts_left in (2, 1, 0):
            try:
                with transaction.atomic():
                    serializer.save(code=code, sort_order=serializer.validated_data.get('sort_order') or order)
                return
            except IntegrityError:
                # Two saves raced onto the same code or name: re-roll an auto code; a name clash
                # is a real duplicate.
                if attempts_left <= 0 or serializer.validated_data.get('code') or EyeTestType.objects.filter(
                        name__iexact=serializer.validated_data['name']).exists():
                    raise serializers.ValidationError({'name': 'An eye test with this name or code already exists.'})
                code = next_eye_test_code()

    def perform_update(self, serializer):
        try:
            with transaction.atomic():
                serializer.save()
        except IntegrityError:
            raise serializers.ValidationError({'name': 'An eye test with this name or code already exists.'})

    @action(detail=True, methods=['post'])
    def activate(self, request, pk=None):
        return self._set_active(True)

    @action(detail=True, methods=['post'])
    def deactivate(self, request, pk=None):
        return self._set_active(False)

    def _set_active(self, active):
        row = self.get_object()
        if row.is_active != active:
            row.is_active = active
            row.save(update_fields=['is_active', 'updated_at'])
        return Response(self.get_serializer(row).data)


# ── Visits ──────────────────────────────────────────────────────────────────────────────────

def snapshot_of(test):
    return {'id': str(test.pk), 'code': test.code or '', 'name': test.name,
            'price': str(Decimal(test.price or 0).quantize(_CENT))}


def snapshots_total(snapshots):
    total = Decimal('0')
    for snap in snapshots or ():
        try:
            total += Decimal(str(snap.get('price') or 0))
        except Exception:  # noqa: BLE001 — a malformed legacy snapshot counts as 0
            pass
    return total.quantize(_CENT)


def _is_uuid(value):
    try:
        uuid.UUID(str(value))
        return True
    except (ValueError, TypeError, AttributeError):
        return False


def apply_exam_test_types(attrs, instance=None):
    """
    Turn the request's `test_type_ids` (popped from attrs) into the visit's snapshot columns.
    Absent → the visit's test is untouched. One test per visit (the same id repeated counts once).
    A test already on the visit keeps its saved price; a new pick takes the master's current price
    and must be active. A visit whose fee is already on a bill (BILLED) can't change its test.
    """
    if 'test_type_ids' not in attrs:
        return attrs
    raw_ids = attrs.pop('test_type_ids') or []

    order = []
    for raw in raw_ids:
        key = str(raw or '').strip()
        if key and key not in order:
            order.append(key)
    if len(order) > 1:
        raise serializers.ValidationError({'test_type_ids': 'Select only one eye test type per visit.'})
    prior = {str(s.get('id')): s for s in (getattr(instance, 'test_types', None) or []) if isinstance(s, dict)}
    if instance is not None and instance.fee_status == 'BILLED':
        if order and order[0] not in prior:
            bill = instance.fee_invoice.invoice_number if instance.fee_invoice_id and instance.fee_invoice else 'a bill'
            raise serializers.ValidationError({'test_type_ids': f'The eye test fee is already billed on {bill}; '
                                                               'the test type can no longer change.'})
        return attrs
    wanted = [i for i in order if i not in prior]
    bad = [i for i in wanted if not _is_uuid(i)]
    masters = {str(t.pk): t for t in EyeTestType.objects.filter(pk__in=[i for i in wanted if _is_uuid(i)])}

    snapshots, problems = [], []
    if bad:
        problems.append('an unknown test')
    for key in order:
        if key in prior:
            snapshots.append(prior[key])
            continue
        if key in bad:
            continue
        test = masters.get(key)
        if test is None:
            problems.append('a test that no longer exists')
        elif not test.is_active:
            problems.append(f'"{test.name}" (inactive)')
        else:
            snapshots.append(snapshot_of(test))
    if problems:
        raise serializers.ValidationError({'test_type_ids': 'Cannot select ' + ', '.join(problems) + '.'})

    total = snapshots_total(snapshots)
    attrs['test_types'] = snapshots
    attrs['test_types_total'] = total
    if snapshots:
        attrs['test_type'] = ' + '.join(s['name'] for s in snapshots)[:255]
    if 'procedure_charge' not in attrs:
        attrs['procedure_charge'] = total
    return attrs
