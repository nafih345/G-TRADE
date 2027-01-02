from django.core.exceptions import ValidationError
from django.db import transaction
from django.db.models import Count, Prefetch, Q
from rest_framework import viewsets, permissions, serializers, status
from rest_framework.decorators import action
from rest_framework.parsers import FormParser, JSONParser, MultiPartParser
from rest_framework.response import Response
from rest_framework.serializers import ModelSerializer, SerializerMethodField
from .models import ProductCategory, Brand, Unit, Tax, StorageRack, HSNMaster, BrandHSNMapping
from . import hsn_mapping
from .product_modes import category_mode, brand_mode, brand_usage
from apps.products.categories import move_products, product_ids_by_category

class ProductCategorySerializer(ModelSerializer):
    products_count = SerializerMethodField()
    resolved_mode = SerializerMethodField()

    class Meta:
        model = ProductCategory
        fields = '__all__'
        extra_kwargs = {'code': {'validators': []}}  # checked in validate()

    def get_resolved_mode(self, obj):
        return category_mode(obj)

    def get_products_count(self, obj):
        # The same rule the product list shows categories by, from one shared read of the products:
        # `context` is shared by every row of a list response.
        name = (obj.name or '').strip()
        if self.context.get('_created'):  # just added: only products already carrying its name
            from apps.products.models import Product
            return Product.objects.filter(category_name__iexact=name).count()
        rows = self.context.get('_products_by_category')
        if rows is None:
            rows = self.context['_products_by_category'] = product_ids_by_category()
        return len(rows.get(name.lower(), ()))

    def validate(self, attrs):
        """Name and code belong to one live category each: one read covers both checks. Codes still
        held by deleted categories are left in `_freed_codes` for the save to release."""
        was_name, was_code = ((self.instance.name or '').strip().lower(), self.instance.code) if self.instance else ('', '')
        for field in ('name', 'code'):
            if field in attrs:
                attrs[field] = (attrs[field] or '').strip()
        # Two older categories may share a name: each can still be edited.
        name = attrs.get('name', '').lower() if attrs.get('name', '').lower() != was_name else ''
        code = attrs.get('code', '') if attrs.get('code', '') != was_code else ''
        errors, self._freed_codes = {}, []
        if name or code:
            for pk, n, k, deleted in ProductCategory.all_objects.values_list('pk', 'name', 'code', 'is_deleted'):
                if self.instance is not None and pk == self.instance.pk:
                    continue
                if deleted:
                    if code and k == code:
                        self._freed_codes.append(pk)
                    continue
                if name and (n or '').strip().lower() == name:
                    errors['name'] = [f"Category {attrs['name']} already exists."]
                if code and k == code:
                    errors['code'] = [f'Code {code} is already used by {n}.']
        if errors:
            raise serializers.ValidationError(errors)
        return attrs

    def free_codes(self):
        """A deleted category still holds its code in the unique index: let it go for this one."""
        for pk in self._freed_codes:
            ProductCategory.all_objects.filter(pk=pk).update(code=f"{self.validated_data['code'][:40]}~{str(pk)[:8]}")

class BrandSerializer(ModelSerializer):
    products_count = SerializerMethodField()
    resolved_mode = SerializerMethodField()

    class Meta:
        model = Brand
        fields = '__all__'

    def get_resolved_mode(self, obj):
        try:
            return brand_mode(obj, brand_usage(self.context))
        except Exception:
            return obj.product_mode or 'FRAME'

    def _product_brand_rows(self):
        """(brand_id, lower-cased brand_name or None) for every product, read once per response.
        Counting per brand in SQL cost one query per row — on the hosted database a brand list of
        200 took ~50 s."""
        rows = self.context.get('_product_brand_rows')
        if rows is None:
            from apps.products.models import Product
            rows = [(bid, name.lower() if name is not None else None)
                    for bid, name in Product.objects.values_list('brand_id', 'brand_name')]
            self.context['_product_brand_rows'] = rows
        return rows

    def get_products_count(self, obj):
        try:
            # Same rule as before: linked by FK, or brand_name equals / contains the brand's
            # name or code (case-insensitive; NULL brand_name never matches a text test).
            name_str = (obj.name or '').strip().lower()
            code_str = (obj.code or '').strip().lower()
            return sum(1 for bid, bname in self._product_brand_rows()
                       if bid == obj.pk or (bname is not None and (name_str in bname or code_str in bname)))
        except Exception:
            try:
                return obj.products.count()
            except Exception:
                return 0

class UnitSerializer(ModelSerializer):
    class Meta:
        model = Unit
        fields = '__all__'

class TaxSerializer(ModelSerializer):
    class Meta:
        model = Tax
        fields = '__all__'

class StorageRackSerializer(ModelSerializer):
    class Meta:
        model = StorageRack
        fields = '__all__'

class HSNMasterSerializer(ModelSerializer):
    # Declared, so DRF adds no unique validator of its own: the uniqueness rule (per tenant,
    # live rows only) is checked on the normalised code in validate_hsn_code.
    hsn_code = serializers.CharField(max_length=40)
    mapped_brands = serializers.IntegerField(read_only=True, required=False)
    brands = SerializerMethodField()
    linked_products = SerializerMethodField()
    # Write-only: [{brand | brand_name, pattern_label, is_default}] — when sent, the code's brand
    # mappings become exactly this list (see hsn_mapping.sync_brand_links).
    brand_links = serializers.ListField(child=serializers.DictField(), write_only=True, required=False)

    class Meta:
        model = HSNMaster
        fields = ['id', 'hsn_code', 'description', 'tax_percentage', 'is_active', 'mapped_brands',
                  'brands', 'linked_products', 'brand_links', 'created_at', 'updated_at']
        read_only_fields = ['id', 'created_at', 'updated_at']

    def validate_hsn_code(self, value):
        code = hsn_mapping.normalize_hsn_code(value)
        clash = HSNMaster.objects.filter(hsn_code=code)
        if self.instance is not None:
            clash = clash.exclude(pk=self.instance.pk)
        if clash.exists():
            raise serializers.ValidationError(f'HSN code {code} already exists.')
        return code

    def validate_tax_percentage(self, value):
        if value is None or value < 0 or value > 100:
            raise serializers.ValidationError('Tax % must be between 0 and 100.')
        return value

    def get_brands(self, obj):
        # Prefetched as `live_mappings` by the viewset; a lone instance (create/update) reads them.
        mappings = getattr(obj, 'live_mappings', None)
        if mappings is None:
            return hsn_mapping.brand_links(obj)
        return [{'mapping_id': str(m.pk), 'brand': str(m.brand_id), 'brand_name': m.brand.name,
                 'pattern_label': m.pattern_label, 'is_default': m.is_default} for m in mappings]

    def get_linked_products(self, obj):
        counts = self.context.get('_linked_product_counts')
        if counts is None:
            counts = hsn_mapping.linked_product_counts()
            self.context['_linked_product_counts'] = counts
        return counts.get(obj.hsn_code, 0)

    def create(self, validated_data):
        links = validated_data.pop('brand_links', None)
        with transaction.atomic():
            hsn = super().create(validated_data)
            if links is not None:
                hsn_mapping.sync_brand_links(hsn, links)
        return hsn

    def update(self, instance, validated_data):
        links = validated_data.pop('brand_links', None)
        with transaction.atomic():
            hsn = super().update(instance, validated_data)
            if links is not None:
                hsn_mapping.sync_brand_links(hsn, links)
                hsn.__dict__.pop('live_mappings', None)  # stale prefetch → get_brands re-reads
        return hsn


class BrandHSNMappingSerializer(ModelSerializer):
    brand_name = serializers.CharField(source='brand.name', read_only=True)
    hsn_code = serializers.CharField(source='hsn.hsn_code', read_only=True)
    description = serializers.CharField(source='hsn.description', read_only=True)
    tax_percentage = serializers.DecimalField(source='hsn.tax_percentage', max_digits=5, decimal_places=2,
                                              read_only=True, coerce_to_string=False)

    class Meta:
        model = BrandHSNMapping
        fields = ['id', 'brand', 'brand_name', 'hsn', 'hsn_code', 'description', 'tax_percentage',
                  'pattern_label', 'is_default', 'created_at', 'updated_at']
        read_only_fields = ['id', 'created_at', 'updated_at']
        validators = []  # conditional uniques are checked in validate()

    def validate(self, attrs):
        brand = attrs.get('brand', getattr(self.instance, 'brand', None))
        hsn = attrs.get('hsn', getattr(self.instance, 'hsn', None))
        if brand is not None and hsn is not None:
            clash = BrandHSNMapping.objects.filter(brand=brand, hsn=hsn)
            if self.instance is not None:
                clash = clash.exclude(pk=self.instance.pk)
            if clash.exists():
                raise serializers.ValidationError({'hsn': f'{brand.name} is already mapped to HSN {hsn.hsn_code}.'})
        if 'pattern_label' in attrs:
            attrs['pattern_label'] = (attrs['pattern_label'] or '').strip()
        return attrs

    def _save_default(self, mapping, is_default):
        if is_default:
            hsn_mapping.make_default(mapping)
        elif is_default is False and mapping.is_default:
            mapping.is_default = False
            mapping.save(update_fields=['is_default', 'updated_at'])
        return mapping

    def create(self, validated_data):
        is_default = validated_data.pop('is_default', False)
        return self._save_default(super().create(validated_data), is_default)

    def update(self, instance, validated_data):
        is_default = validated_data.pop('is_default', None)
        return self._save_default(super().update(instance, validated_data), is_default)


DEFAULT_CATEGORIES = [
    {'name': 'Frames', 'code': 'FRA', 'description': 'Spectacle frames (Full Rim, Supra / Semi-Rimless, Rimless, Titanium & Acetate)', 'hsn_code': '90031100', 'gst_percentage': '18%'},
    {'name': 'Sunglasses', 'code': 'SUN', 'description': 'Sunglasses & UV Protection Eyewear (Polarized, Aviator, Wayfarer, Sports)', 'hsn_code': '90041000', 'gst_percentage': '18%'},
    {'name': 'Prescription Lenses', 'code': 'LNS', 'description': 'Ophthalmic Prescription Lenses (Single Vision, Bifocal, Progressive Digital, Blue Cut)', 'hsn_code': '90014010', 'gst_percentage': '12%'},
    {'name': 'Contact Lenses', 'code': 'CLN', 'description': 'Contact Lenses & Lens Care (Daily Disposable, Monthly, Toric, Color Cosmetic)', 'hsn_code': '90013000', 'gst_percentage': '12%'},
    {'name': 'Reading Glasses', 'code': 'RDG', 'description': 'Ready Readers (+1.00 to +3.50), Folding Readers & Anti-Blue Light Reading Glasses', 'hsn_code': '90049090', 'gst_percentage': '18%'},
    {'name': 'Accessories', 'code': 'ACC', 'description': 'Spectacle Chains & Cords, Microfiber Cloths, Nose Pads, Screws & Optical Tools', 'hsn_code': '90039000', 'gst_percentage': '18%'},
    {'name': 'Lens Solutions', 'code': 'SOL', 'description': 'Multi-Purpose Contact Lens Solutions, Saline Rinsing Liquids & Disinfecting Cleaners', 'hsn_code': '33079090', 'gst_percentage': '18%'},
    {'name': 'Cleaning Kits', 'code': 'CLK', 'description': 'Lens Cleaning Sprays, Anti-Fog Microfiber Wipes & Lens Care Maintenance Fluid', 'hsn_code': '34022090', 'gst_percentage': '18%'},
    {'name': 'Cases', 'code': 'CAS', 'description': 'Hard Shell Eyeglass Cases, Soft Leather Pouches & Contact Lens Storage Boxes', 'hsn_code': '42029200', 'gst_percentage': '18%'},
    {'name': 'Eye Drops', 'code': 'EYD', 'description': 'Lubricating Artificial Tears, Anti-Allergy Eye Drops & Contact Lens Relief Drops', 'hsn_code': '30049099', 'gst_percentage': '12%'}
]

def seed_default_categories():
    """The starter categories, for the current tenant, when it has none (one bulk insert).
    Called by client onboarding and lazily by the category list on a fresh install."""
    if ProductCategory.all_objects.exists():
        return 0
    ProductCategory.objects.bulk_create([ProductCategory(**cat) for cat in DEFAULT_CATEGORIES])
    return len(DEFAULT_CATEGORIES)


class ProductCategoryViewSet(viewsets.ModelViewSet):
    queryset = ProductCategory.objects.all().order_by('name')
    serializer_class = ProductCategorySerializer
    authentication_classes = []
    permission_classes = [permissions.AllowAny]

    def get_queryset(self):
        try:
            # Seed only a brand-new install: after wipe_database the empty list is deliberate,
            # and re-seeding here would undo the wipe on the very next page load.
            from apps.common.models import DataResetMarker
            if not ProductCategory.objects.exists() and DataResetMarker.current() is None:
                seed_default_categories()
        except Exception:
            pass
        return ProductCategory.objects.all().order_by('name')

    def perform_create(self, serializer):
        if serializer._freed_codes:
            with transaction.atomic():
                serializer.free_codes()
                serializer.save()
        else:
            serializer.save()
        serializer.context['_created'] = True

    def perform_update(self, serializer):
        """Renaming a category takes its products along."""
        old_name = (serializer.instance.name or '').strip()
        new_name = serializer.validated_data.get('name', old_name)
        with transaction.atomic():
            # Which products it holds depends on the category names: read them before the change.
            ids = product_ids_by_category().get(old_name.lower(), []) if new_name != old_name else []
            serializer.free_codes()
            category = serializer.save()
            twin = ProductCategory.objects.filter(name__iexact=old_name).exclude(pk=category.pk).exists()
            if new_name != old_name and not twin:
                move_products(old_name, category, ids)
        serializer.context.pop('_products_by_category', None)

    def perform_destroy(self, instance):
        name = (instance.name or '').strip()
        count = len(product_ids_by_category().get(name.lower(), []))
        twin = ProductCategory.objects.filter(name__iexact=name).exclude(pk=instance.pk).exists()
        if count and not twin:
            raise serializers.ValidationError(
                {'detail': f'{name} still has {count} product(s). Move them to another category first.'})
        instance.delete()

    @action(detail=False, methods=['post'], url_path='move-products')
    def move_products(self, request):
        """{from_name, to (id), delete_source}: every product of one category into another, and with
        delete_source the emptied category removed, all or nothing. from_name may be a name that
        only products carry (no category record)."""
        from_name = str(request.data.get('from_name') or '').strip()
        with transaction.atomic():
            try:
                target = ProductCategory.objects.select_for_update().filter(pk=request.data.get('to')).first()
            except (ValueError, ValidationError):
                target = None
            if not from_name or target is None:
                raise serializers.ValidationError({'detail': 'Choose the category to move the products to.'})
            sources = list(ProductCategory.objects.filter(name__iexact=from_name).exclude(pk=target.pk))
            if from_name.lower() == target.name.strip().lower():
                raise serializers.ValidationError({'detail': 'Choose a different category to move the products to.'})
            ids = product_ids_by_category().get(from_name.lower(), [])
            moved = move_products(from_name, target, ids)
            for source in sources:
                move_products(from_name, target, [], source=source)
                if request.data.get('delete_source') is True:
                    source.delete()
        return Response({'moved': moved, 'to': target.name})

class BrandViewSet(viewsets.ModelViewSet):
    queryset = Brand.objects.all().order_by('name')
    serializer_class = BrandSerializer
    authentication_classes = []
    permission_classes = [permissions.AllowAny]

    @action(detail=True, methods=['get'], url_path='hsn-mappings')
    def hsn_mappings(self, request, pk=None):
        """The brand's HSN patterns (code, label, tax %, default) — the product screens'
        lookup when a brand is picked."""
        return Response(hsn_mapping.mapping_rows(self.get_object()))

    @action(detail=False, methods=['get'], url_path='hsn-mappings-by-name')
    def hsn_mappings_by_name(self, request):
        """Same, by brand name: the product screens accept typed brand names. An unknown name
        is an empty list, not an error."""
        brand = hsn_mapping.resolve_brand(brand_name=request.query_params.get('name', ''))
        return Response(hsn_mapping.mapping_rows(brand) if brand else [])

    @action(detail=False, methods=['post'], url_path='quick-map-hsn')
    def quick_map_hsn(self, request):
        """Create the HSN code (if new) and map it to the brand in one transaction.
        Body: brand (id) or brand_name, hsn_code, pattern_label, description, tax_percentage,
        is_default."""
        d = request.data
        result = hsn_mapping.quick_map(
            brand_id=d.get('brand') or None, brand_name=d.get('brand_name'),
            hsn_code=d.get('hsn_code'), pattern_label=d.get('pattern_label', ''),
            description=d.get('description', ''), tax_percentage=d.get('tax_percentage'),
            is_default=str(d.get('is_default', '')).lower() in ('1', 'true', 'yes', 'on'),
        )
        created = result['hsn_created'] or result['mapping_created']
        return Response(result, status=status.HTTP_201_CREATED if created else status.HTTP_200_OK)

class UnitViewSet(viewsets.ModelViewSet):
    queryset = Unit.objects.all()
    serializer_class = UnitSerializer
    authentication_classes = []
    permission_classes = [permissions.AllowAny]

class TaxViewSet(viewsets.ModelViewSet):
    queryset = Tax.objects.all()
    serializer_class = TaxSerializer
    authentication_classes = []
    permission_classes = [permissions.AllowAny]

class StorageRackViewSet(viewsets.ModelViewSet):
    queryset = StorageRack.objects.all()
    serializer_class = StorageRackSerializer
    authentication_classes = []
    permission_classes = [permissions.AllowAny]


class HSNMasterViewSet(viewsets.ModelViewSet):
    """HSN / HS code master. ?search= matches code or description; ?active=1 hides inactive;
    ?brand=<id> / ?brand_name= keeps codes mapped to that brand. Each row carries its mapped
    brands and the number of products whose HSN code is this one."""
    serializer_class = HSNMasterSerializer
    authentication_classes = []
    permission_classes = [permissions.AllowAny]
    pagination_class = None
    parser_classes = [JSONParser, FormParser, MultiPartParser]

    def get_queryset(self):
        live = (BrandHSNMapping.objects.filter(brand__is_deleted=False)
                .select_related('brand').order_by('-is_default', 'brand__name'))
        qs = HSNMaster.objects.annotate(
            mapped_brands=Count('brand_mappings', filter=Q(brand_mappings__is_deleted=False,
                                                           brand_mappings__brand__is_deleted=False))
        ).prefetch_related(Prefetch('brand_mappings', queryset=live, to_attr='live_mappings')).order_by('hsn_code')
        params = self.request.query_params
        if params.get('active') in ('1', 'true'):
            qs = qs.filter(is_active=True)
        term = (params.get('search') or '').strip()
        if term:
            qs = qs.filter(Q(hsn_code__icontains=hsn_mapping.code_key(term) or term)
                           | Q(description__icontains=term)
                           | Q(brand_mappings__pattern_label__icontains=term, brand_mappings__is_deleted=False)
                           | Q(brand_mappings__brand__name__icontains=term, brand_mappings__is_deleted=False)
                           ).distinct()
        if params.get('brand'):
            qs = qs.filter(brand_mappings__brand_id=params['brand'], brand_mappings__is_deleted=False).distinct()
        elif (params.get('brand_name') or '').strip():
            qs = qs.filter(brand_mappings__brand__name__iexact=params['brand_name'].strip(),
                           brand_mappings__is_deleted=False).distinct()
        return qs

    @action(detail=True, methods=['get'])
    def details(self, request, pk=None):
        """Reverse lookup: the brands mapped to this code and the products that carry it."""
        return Response(hsn_mapping.hsn_details(self.get_object()))

    def destroy(self, request, *args, **kwargs):
        """Delete refuses (409) while products or purchase lines still carry the code — the
        caller is offered Deactivate instead. ?force=1 deletes anyway (products keep their own
        code text; only the master row and its brand mappings go)."""
        instance = self.get_object()
        usage = hsn_mapping.linked_usage(instance)
        force = request.query_params.get('force') in ('1', 'true')
        if (usage['products'] or usage['purchase_lines']) and not force:
            parts = []
            if usage['products']:
                parts.append(f"{usage['products']} product{'s' if usage['products'] != 1 else ''}")
            if usage['purchase_lines']:
                parts.append(f"{usage['purchase_lines']} purchase line{'s' if usage['purchase_lines'] != 1 else ''}")
            return Response({
                'detail': f"HSN {instance.hsn_code} is used by {' and '.join(parts)}. Deactivate it instead, "
                          'so it stops being offered but existing records keep it.',
                'code': 'hsn_in_use', 'usage': usage, 'can_deactivate': True,
            }, status=status.HTTP_409_CONFLICT)
        with transaction.atomic():
            BrandHSNMapping.objects.filter(hsn=instance).delete()
            instance.delete()  # soft delete
        return Response(status=status.HTTP_204_NO_CONTENT)

    @action(detail=False, methods=['post'], url_path='bulk-import')
    def bulk_import(self, request):
        """Body: {rows: [{hsn_code, brand_name, pattern_label, description, tax_percentage,
        is_default, row?}], dry_run?}. One transaction; bad rows are reported, not fatal."""
        rows = request.data.get('rows')
        dry_run = str(request.data.get('dry_run', '')).lower() in ('1', 'true', 'yes')
        return Response(hsn_mapping.bulk_import(rows, dry_run=dry_run))

    @action(detail=False, methods=['post'], url_path='bulk-import/parse-file')
    def parse_import_file(self, request):
        """multipart `file` (.xlsx / .csv) → {rows} for the import preview. Saves nothing."""
        upload = request.FILES.get('file')
        if upload is None:
            return Response({'file': 'Choose a file to upload.'}, status=status.HTTP_400_BAD_REQUEST)
        if upload.size > 5 * 1024 * 1024:
            return Response({'file': 'The file is larger than 5 MB.'}, status=status.HTTP_400_BAD_REQUEST)
        rows = hsn_mapping.parse_import_file(upload)
        if len(rows) > hsn_mapping.IMPORT_MAX_ROWS:
            return Response({'file': f'At most {hsn_mapping.IMPORT_MAX_ROWS} rows per import.'},
                            status=status.HTTP_400_BAD_REQUEST)
        return Response({'rows': rows, 'count': len(rows)})


class BrandHSNMappingViewSet(viewsets.ModelViewSet):
    """Brand ↔ HSN mappings. Filters: ?brand=<id>, ?brand_name=<name>, ?hsn=<id>."""
    serializer_class = BrandHSNMappingSerializer
    authentication_classes = []
    permission_classes = [permissions.AllowAny]
    pagination_class = None

    def get_queryset(self):
        qs = BrandHSNMapping.objects.filter(hsn__is_deleted=False, brand__is_deleted=False) \
            .select_related('brand', 'hsn')
        params = self.request.query_params
        if params.get('brand'):
            qs = qs.filter(brand_id=params['brand'])
        if params.get('brand_name'):
            qs = qs.filter(brand__name__iexact=params['brand_name'].strip())
        if params.get('hsn'):
            qs = qs.filter(hsn_id=params['hsn'])
        return qs
