"""Doctor & Optometrist Master (HealthcareProfessional).

Administration -> "Doctors & Optometrists Master". Until this module the master lived only in
each browser's localStorage (`optical_doctors_db`) with a random `DOC-###` id, and every person
was saved as "Dr. <name>" — an Optometrist included. Now:

  * professional_type is explicit (DOCTOR / OPTOMETRIST) and chosen at registration;
  * the id comes from the server only, from one counter per type and tenant (DOC-0001..,
    OPT-0001..): ProfessionalIdSequence, bumped with one atomic UPDATE (apps.common.sequences),
    so two tills registering at the same moment never get the same id, and a number is never
    handed out again — deactivated / deleted records keep theirs;
  * the title (Dr. / Opt.) is never typed: `full_name` is stored bare and `display_name` adds the
    title for the type;
  * records already in a browser are carried over once with POST import-legacy/ — as DOCTOR (what
    the old screen saved them as), keeping their existing id and name, so appointments and eye
    tests that recorded "Dr. <name>" still point at the same person. A record that is really an
    Optometrist is fixed with POST <id>/reclassify/, which issues an OPT- id and remembers the
    old one in former_professional_id.

Same code on the hosted (cloud) build and the Windows edition — both run this Django app on
their own database, so each keeps its own series.
"""
import re

from django.db import IntegrityError, transaction
from django.db.models import Q
from rest_framework import permissions, serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import ValidationError
from rest_framework.response import Response

from apps.common.branch_context import get_active_branch, require_branch_permitted
from apps.common.branch_mixins import BranchScopedViewSetMixin
from apps.common.pagination import PageSizePagination
from apps.common.sequences import bump_sequence

from .models import HealthcareProfessional, ProfessionalIdSequence

DOCTOR = HealthcareProfessional.DOCTOR
OPTOMETRIST = HealthcareProfessional.OPTOMETRIST
TYPES = (DOCTOR, OPTOMETRIST)
ID_PREFIX = {DOCTOR: 'DOC', OPTOMETRIST: 'OPT'}
ID_DIGITS = 4

# A title typed into the name ("Dr. Rajesh", "Opt Anu", "Dr.Dr. X") — stripped so the stored
# name is bare and the display title is never doubled.
_TITLE_RE = re.compile(r'^\s*(?:(?:dr|doctor|opt|optom|optometrist)\b\.?\s*)+', re.IGNORECASE)


def strip_title(name):
    text = ' '.join(str(name or '').split())
    stripped = _TITLE_RE.sub('', text).strip()
    return stripped or text


def display_name_for(professional_type, full_name):
    title = HealthcareProfessional.TITLES.get(professional_type, '')
    return f"{title} {strip_title(full_name)}".strip()


def normalize_type(value):
    text = str(value or '').strip().upper()
    if text in ('DOC', 'DR', 'DR.'):
        text = DOCTOR
    if text in ('OPT', 'OPT.', 'OPTOM'):
        text = OPTOMETRIST
    return text if text in TYPES else None


def _format_id(professional_type, number):
    return f"{ID_PREFIX[professional_type]}-{number:0{ID_DIGITS}d}"


def _id_in_use(code):
    return HealthcareProfessional.all_objects.filter(professional_id=code).exists()


def reserve_professional_id(professional_type):
    """Hand out the next id for the type (consumes a number). Skips any number already taken —
    e.g. a carried-over record — so the result is always free at the moment it is returned; the
    unique constraint catches the rest (see ProfessionalViewSet.perform_create's retry)."""
    prefix = ID_PREFIX[professional_type]
    for _ in range(10000):
        n = bump_sequence(ProfessionalIdSequence, {'prefix': prefix}, 1, defaults={'last_number': 0})
        code = _format_id(professional_type, n)
        if not _id_in_use(code):
            return code
    raise ValidationError({'professional_id': 'Could not allocate a free professional id.'})


def peek_professional_id(professional_type):
    """Preview of the id the next registration of this type is likely to get. Consumes nothing —
    the real id is assigned when the record is saved, so two screens showing the same preview
    still end up with different ids."""
    prefix = ID_PREFIX[professional_type]
    last = (ProfessionalIdSequence.objects.filter(prefix=prefix)
            .values_list('last_number', flat=True).first()) or 0
    n = last + 1
    while _id_in_use(_format_id(professional_type, n)) and n < last + 10000:
        n += 1
    return _format_id(professional_type, n)


def registration_rules():
    from apps.company.localization import get_preferences
    prefs = get_preferences()
    return {
        'registration_number_required': bool(prefs.get('professional_registration_no_required', True)),
        'email_required': bool(prefs.get('professional_email_required', False)),
    }


def find_duplicate(professional_type, full_name, phone, registration_number, exclude_pk=None):
    """An existing (not deleted) record this registration would duplicate: same type and
    registration number, or same type, name and phone."""
    qs = HealthcareProfessional.objects.filter(professional_type=professional_type)
    if exclude_pk:
        qs = qs.exclude(pk=exclude_pk)
    reg = (registration_number or '').strip()
    if reg:
        hit = qs.filter(registration_number__iexact=reg).first()
        if hit:
            return hit, 'registration_number'
    name = strip_title(full_name)
    digits = re.sub(r'\D', '', phone or '')
    if name and digits:
        for row in qs.filter(full_name__iexact=name).only('pk', 'phone', 'professional_id', 'full_name',
                                                          'professional_type'):
            if re.sub(r'\D', '', row.phone or '') == digits:
                return row, 'phone'
    return None, None


class HealthcareProfessionalSerializer(serializers.ModelSerializer):
    display_name = serializers.CharField(read_only=True)
    title = serializers.CharField(read_only=True)
    professional_type_label = serializers.CharField(source='get_professional_type_display', read_only=True)
    branch_label = serializers.SerializerMethodField()
    status = serializers.SerializerMethodField()
    professional_type = serializers.ChoiceField(choices=HealthcareProfessional.TYPE_CHOICES)

    class Meta:
        model = HealthcareProfessional
        fields = [
            'id', 'professional_id', 'professional_type', 'professional_type_label', 'title',
            'full_name', 'display_name', 'qualification', 'registration_number', 'phone', 'email',
            'branch', 'branch_label', 'branch_name', 'consultation_fee', 'is_active', 'status',
            'former_professional_id', 'created_at', 'updated_at',
        ]
        read_only_fields = ['professional_id', 'former_professional_id', 'branch_name', 'created_at', 'updated_at']
        # Required / blank checks and duplicate rules live in validate() (one message per field,
        # and a readable duplicate error instead of a generic unique-set error).
        extra_kwargs = {'full_name': {'allow_blank': True, 'required': False}}
        validators = []

    def get_branch_label(self, obj):
        return obj.branch.name if obj.branch_id and obj.branch else (obj.branch_name or '')

    def get_status(self, obj):
        return 'Active' if obj.is_active else 'Inactive'

    def validate(self, attrs):
        instance = self.instance
        if instance is not None and 'professional_type' in attrs \
                and attrs['professional_type'] != instance.professional_type:
            raise ValidationError({'professional_type': 'Use "Change type" to re-classify a registered '
                                                        'professional — it issues the matching new id.'})
        ptype = attrs.get('professional_type', getattr(instance, 'professional_type', None))

        def val(key):
            return str(attrs[key] if key in attrs else (getattr(instance, key, '') or '')).strip()

        if 'full_name' in attrs:
            attrs['full_name'] = strip_title(attrs['full_name'])
        for key in ('qualification', 'registration_number', 'phone', 'email'):
            if key in attrs:
                attrs[key] = str(attrs[key] or '').strip()

        rules = registration_rules()
        errors = {}
        if not strip_title(val('full_name')):
            errors['full_name'] = 'Full Name is required.'
        if not val('qualification'):
            errors['qualification'] = 'Qualification is required.'
        if not val('phone'):
            errors['phone'] = 'Phone Number is required.'
        elif len(re.sub(r'\D', '', val('phone'))) < 6:
            errors['phone'] = 'Enter a valid phone number.'
        if rules['registration_number_required'] and not val('registration_number'):
            errors['registration_number'] = 'Registration Number is required.'
        email = val('email')
        if rules['email_required'] and not email:
            errors['email'] = 'Email Address is required.'
        elif email and not re.match(r'^[^@\s]+@[^@\s]+\.[^@\s]+$', email):
            errors['email'] = 'Enter a valid email address.'
        if errors:
            raise ValidationError(errors)

        dup, why = find_duplicate(ptype, val('full_name'), val('phone'), val('registration_number'),
                                  exclude_pk=getattr(instance, 'pk', None))
        if dup is not None:
            what = 'registration number' if why == 'registration_number' else 'name and phone number'
            raise ValidationError({
                'duplicate': f"{dup.display_name} ({dup.professional_id}) is already registered with this {what}.",
                'existing_id': dup.professional_id,
            })
        return attrs


class ProfessionalViewSet(BranchScopedViewSetMixin, viewsets.ModelViewSet):
    """/api/sales/professionals/ — list (filters: type, status=active|inactive, branch, search),
    create (server-assigned id), update, activate / deactivate. No delete: a professional named
    on appointments and eye tests is deactivated, never removed."""
    queryset = HealthcareProfessional.objects.select_related('branch')
    serializer_class = HealthcareProfessionalSerializer
    permission_classes = [permissions.AllowAny]
    pagination_class = PageSizePagination
    http_method_names = ['get', 'post', 'put', 'patch', 'head', 'options']
    # Carried-over records whose branch name matched no branch stay visible to unrestricted users.
    show_unassigned_to_unrestricted = True

    def initial(self, request, *args, **kwargs):
        # Refuse a request with no signed-in client up front ("Sign in to access this data."),
        # like the other masters — rather than answering from an empty scope.
        from apps.common.tenancy import TenantRequired, default_tenant_id
        if default_tenant_id() is None:
            raise TenantRequired()
        return super().initial(request, *args, **kwargs)

    def get_queryset(self):
        qs = super().get_queryset()
        params = self.request.query_params
        ptype = normalize_type(params.get('type') or params.get('professional_type'))
        if ptype:
            qs = qs.filter(professional_type=ptype)
        state = (params.get('status') or '').lower()
        if state == 'active':
            qs = qs.filter(is_active=True)
        elif state == 'inactive':
            qs = qs.filter(is_active=False)
        branch = params.get('branch')
        if branch and not getattr(self.request, 'multi_branch_enabled', False):
            # Multi-Branch ON: the mixin already applied ?branch= (and the caller's limits).
            try:
                import uuid
                qs = qs.filter(branch_id=uuid.UUID(str(branch)))
            except ValueError:
                qs = qs.none()
        term = (params.get('search') or '').strip()
        if term:
            bare = strip_title(term)
            cond = (Q(full_name__icontains=bare) | Q(professional_id__icontains=term)
                    | Q(former_professional_id__icontains=term) | Q(registration_number__icontains=term))
            digits = re.sub(r'\D', '', term)
            if len(digits) >= 3:
                cond |= Q(phone__icontains=digits)
            qs = qs.filter(cond)
        return qs

    def perform_create(self, serializer):
        stamp = self._branch_stamp_kwargs(serializer)
        if serializer.validated_data.get('branch') is None and stamp.get('branch') is None:
            raise ValidationError({'branch': 'Select the branch.'})
        ptype = serializer.validated_data['professional_type']
        for attempt in range(5):
            code = reserve_professional_id(ptype)
            try:
                with transaction.atomic():
                    serializer.save(professional_id=code, **stamp)
                return
            except IntegrityError as exc:
                # Another till took the same registration number at the same moment, or (only
                # if a number was assigned outside reserve_professional_id) the id is taken.
                if 'regno' in str(exc).lower() or 'registration_number' in str(exc).lower():
                    raise ValidationError({'duplicate': 'A professional with this registration number '
                                                        'was registered just now.'})
                if attempt == 4:
                    raise

    @action(detail=False, methods=['get'], url_path='next-id')
    def next_id(self, request):
        ptype = normalize_type(request.query_params.get('type'))
        if not ptype:
            return Response({'detail': 'type must be DOCTOR or OPTOMETRIST.'}, status=status.HTTP_400_BAD_REQUEST)
        return Response({'professional_type': ptype, 'professional_id': peek_professional_id(ptype),
                         'title': HealthcareProfessional.TITLES[ptype], 'preview': True})

    @action(detail=False, methods=['get'], url_path='rules')
    def rules(self, request):
        return Response(registration_rules())

    @action(detail=False, methods=['post'], url_path='set-rules')
    def set_rules(self, request):
        """Which registration fields are mandatory (stored in Business & Localization prefs)."""
        from apps.company.localization import audit
        from apps.company.models import BusinessSettings
        mapping = {'registration_number_required': 'professional_registration_no_required',
                   'email_required': 'professional_email_required'}
        clean = {}
        for key, pref in mapping.items():
            if key in request.data:
                if not isinstance(request.data[key], bool):
                    return Response({key: 'Must be on or off.'}, status=status.HTTP_400_BAD_REQUEST)
                clean[pref] = request.data[key]
        if clean:
            with transaction.atomic():
                obj = BusinessSettings.objects.select_for_update().get(pk=BusinessSettings.load().pk)
                stored = dict(obj.preferences or {})
                stored.update(clean)
                obj.preferences = stored
                obj.save(update_fields=['preferences', 'updated_at'])
            audit(request, 'LOCALIZATION', 'UPDATE', 'Doctor & Optometrist registration rules', clean)
        return Response(registration_rules())

    def _set_active(self, request, value):
        obj = self.get_object()
        if obj.is_active != value:
            obj.is_active = value
            obj.save(update_fields=['is_active', 'updated_at'])
        return Response(self.get_serializer(obj).data)

    @action(detail=True, methods=['post'])
    def activate(self, request, pk=None):
        return self._set_active(request, True)

    @action(detail=True, methods=['post'])
    def deactivate(self, request, pk=None):
        return self._set_active(request, False)

    @action(detail=True, methods=['post'])
    def reclassify(self, request, pk=None):
        """Change a record's type (Doctor <-> Optometrist). It gets a new id from the new type's
        series; the old id is kept in former_professional_id. History already written keeps the
        name it was written with."""
        obj = self.get_object()
        ptype = normalize_type(request.data.get('professional_type'))
        if not ptype:
            return Response({'professional_type': 'Select Doctor or Optometrist.'}, status=status.HTTP_400_BAD_REQUEST)
        if ptype == obj.professional_type:
            return Response(self.get_serializer(obj).data)
        dup, _why = find_duplicate(ptype, obj.full_name, obj.phone, obj.registration_number, exclude_pk=obj.pk)
        if dup is not None:
            return Response({'duplicate': f"{dup.display_name} ({dup.professional_id}) is already registered."},
                            status=status.HTTP_400_BAD_REQUEST)
        with transaction.atomic():
            obj.former_professional_id = obj.professional_id
            obj.professional_type = ptype
            obj.professional_id = reserve_professional_id(ptype)
            obj.save(update_fields=['former_professional_id', 'professional_type', 'professional_id', 'updated_at'])
        return Response(self.get_serializer(obj).data)

    @action(detail=False, methods=['post'], url_path='import-legacy')
    def import_legacy(self, request):
        """Carry over the browser-only Doctor Master (localStorage `optical_doctors_db`).

        Body: {"records": [{id, name, qualification, licenseNo, phone, email, branch,
        consultationFee, status}, ...]}. Each record becomes a DOCTOR (what the old screen saved
        everyone as) keeping its existing id and name. Idempotent: an id already on file is
        skipped, so every device can send its copy safely."""
        from apps.company.models import Branch
        records = request.data.get('records') if isinstance(request.data, dict) else None
        if not isinstance(records, list):
            return Response({'records': 'Send a list of records.'}, status=status.HTTP_400_BAD_REQUEST)
        branches = {b.name.strip().lower(): b for b in Branch.objects.all()}
        active = get_active_branch(request)
        created, skipped, renumbered = [], [], []

        def clean(v):
            text = str(v or '').strip()
            return '' if text.upper() in ('N/A', 'NA', '-', 'NONE', 'NULL', 'UNDEFINED') else text

        for rec in records[:1000]:
            if not isinstance(rec, dict):
                continue
            name = strip_title(rec.get('name'))
            code = clean(rec.get('id'))[:20]
            if not name:
                continue
            if code and _id_in_use(code):
                existing = HealthcareProfessional.all_objects.filter(professional_id=code).first()
                if existing and existing.full_name.lower() == name.lower():
                    skipped.append(code)
                    continue
                # Two browsers once drew the same random id for different people: keep the
                # first, give this one a fresh id.
                renumbered.append({'old': code, 'name': name})
                code = ''
            if not code:
                code = reserve_professional_id(DOCTOR)
            branch_label = clean(rec.get('branch'))
            branch = branches.get(branch_label.lower()) or (active if not branch_label else None)
            if branch is not None:
                require_branch_permitted(request, branch.pk)
            try:
                fee = float(str(rec.get('consultationFee') or 0).replace(',', '') or 0)
            except ValueError:
                fee = 0
            reg = clean(rec.get('licenseNo'))[:100]
            if reg and HealthcareProfessional.objects.filter(professional_type=DOCTOR,
                                                             registration_number__iexact=reg).exists():
                skipped.append(code)
                continue
            try:
                with transaction.atomic():
                    HealthcareProfessional.objects.create(
                        professional_type=DOCTOR, professional_id=code, full_name=name[:150],
                        qualification=clean(rec.get('qualification'))[:150], registration_number=reg,
                        phone=clean(rec.get('phone'))[:30], email=clean(rec.get('email'))[:150],
                        branch=branch, branch_name='' if branch else branch_label[:100],
                        consultation_fee=fee,
                        is_active=str(rec.get('status') or 'Active').strip().lower() != 'inactive',
                    )
                created.append(code)
            except IntegrityError:
                skipped.append(code)
        return Response({'created': created, 'skipped': skipped, 'renumbered': renumbered})
