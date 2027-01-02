import uuid
from rest_framework import viewsets, permissions, status, serializers
from rest_framework.decorators import action
from rest_framework.response import Response
from rest_framework.serializers import ModelSerializer
from django.db import transaction, IntegrityError
from django.db.models import Prefetch, Sum
from django.utils import timezone
from .models import Supplier, PurchaseOrder, PurchaseOrderItem, PurchaseInvoice, PurchaseInvoiceItem
from .supplier_utils import reserve_supplier_codes, get_or_create_supplier_ledger_account
from apps.authentication.edit_permissions import EditApprovalMixin
from apps.inventory.models import StockLedger
from apps.inventory.stock_utils import adjust_branch_stock, adjust_branch_stock_many
from apps.products.models import Product
from apps.common.branch_mixins import BranchScopedViewSetMixin, _is_uuid
from apps.financial.banks import validate_bank_account
from apps.common.request_actor import actor_from_request
from apps.deletions.mixins import ManagedDeleteMixin

class SupplierSerializer(ModelSerializer):
    # Free text, not EmailField: email is informational here, and strict validation rejected
    # the whole supplier (400) whenever staff typed a partial/placeholder address.
    email = serializers.CharField(max_length=254, required=False, allow_blank=True, allow_null=True)

    class Meta:
        model = Supplier
        fields = '__all__'

    def update(self, instance, validated_data):
        # outstanding_balance is the opening due typed when the supplier is created; after that it
        # is moved only by the documents (Purchase Entry, Payment Voucher, purchase return). A
        # supplier edit must never overwrite it — the screen's figure would no longer match the
        # payable ledger. (accounting supplier-balances realigns it with the ledger if needed.)
        validated_data.pop('outstanding_balance', None)
        return super().update(instance, validated_data)

    def validate_name(self, value):
        # Same company typed again (any case/spacing) must not become a second supplier row —
        # duplicates split the payable ledger and clutter the Purchase Entry picker.
        name = ' '.join((value or '').split())
        dupes = Supplier.objects.filter(name__iexact=name, is_deleted=False)
        if self.instance is not None:
            dupes = dupes.exclude(pk=self.instance.pk)
        if dupes.exists():
            raise serializers.ValidationError(f"A supplier named '{name}' already exists.")
        return name

class PurchaseOrderItemSerializer(ModelSerializer):
    class Meta:
        model = PurchaseOrderItem
        fields = '__all__'
        extra_kwargs = {'purchase_order': {'required': False}}

class PurchaseOrderSerializer(ModelSerializer):
    items = PurchaseOrderItemSerializer(many=True, required=False)

    class Meta:
        model = PurchaseOrder
        fields = '__all__'

    def create(self, validated_data):
        items_data = validated_data.pop('items', [])
        order = PurchaseOrder.objects.create(**validated_data)
        PurchaseOrderItem.objects.bulk_create(
            [PurchaseOrderItem(purchase_order=order, **item_data) for item_data in items_data])
        return order

    def update(self, instance, validated_data):
        items_data = validated_data.pop('items', None)
        for attr, value in validated_data.items():
            setattr(instance, attr, value)
        instance.save()

        if items_data is not None:
            instance.items.all().delete()
            PurchaseOrderItem.objects.bulk_create(
                [PurchaseOrderItem(purchase_order=instance, **item_data) for item_data in items_data])
            instance._prefetched_objects_cache = {}

        return instance

def _sequence_number(doc_type, model, field, client_number=None):
    """Settings → Numbering Sequences: the system number for a new document, or None to keep the
    number the screen sent. The screen's own number stays its double-submit guard: a repeat of an
    entry already saved is refused like the UNIQUE column refused it before. all_objects: a
    soft-deleted row still holds its number."""
    from apps.company.numbering import DuplicateSubmission, issue_number
    manager = getattr(model, 'all_objects', model.objects)
    try:
        return issue_number(doc_type, lambda n: manager.filter(**{field: n}).exists(), client_token=client_number)
    except DuplicateSubmission as dup:
        raise serializers.ValidationError({field: [f'This entry was already saved as {dup.number}.']})


class SupplierViewSet(ManagedDeleteMixin, viewsets.ModelViewSet):
    delete_policy = 'purchase.supplier'  # DELETE goes through Delete Management (apps.deletions)
    queryset = Supplier.objects.filter(is_deleted=False).order_by('supplier_code', 'name')
    serializer_class = SupplierSerializer
    # Small master list: return every supplier in one response. The global PAGE_SIZE=20 cut the
    # Suppliers Directory / pickers off at the first 20 rows.
    pagination_class = None
    # AllowAny (not IsAuthenticated): this app's demo/offline login issues a mock JWT that
    # LenientJWTAuthentication downgrades to AnonymousUser rather than a hard 401, so an
    # IsAuthenticated endpoint here silently rejected every "Add Supplier" attempt from the
    # frontend — the dialog appeared to work but nothing ever reached the database. Matches
    # the AllowAny pattern already used for Customer/Invoice/Payment for the same reason.
    permission_classes = [permissions.AllowAny]

    def perform_create(self, serializer):
        from apps.financial.party_openings import save_with_party
        supplier_code = serializer.validated_data.get('supplier_code')
        if not supplier_code:
            supplier_code = reserve_supplier_codes()[0]
        try:
            with transaction.atomic():
                supplier = serializer.save(supplier_code=supplier_code)
                save_with_party(self.request, 'supplier', supplier)
        except IntegrityError:
            # Lost a race with a concurrent save of the same name (uniq_live_supplier_name_ci).
            raise serializers.ValidationError({'name': [f"A supplier named '{serializer.validated_data.get('name')}' already exists."]})
        # The AP sub-ledger is provisioned by the post_save hook (financial.party_ledgers);
        # this only covers a hook that failed to run.
        get_or_create_supplier_ledger_account(supplier)

class PurchaseOrderViewSet(ManagedDeleteMixin, BranchScopedViewSetMixin, viewsets.ModelViewSet):
    delete_policy = 'purchase.order'  # DELETE goes through Delete Management (apps.deletions)
    queryset = PurchaseOrder.objects.all()
    serializer_class = PurchaseOrderSerializer
    authentication_classes = []
    permission_classes = [permissions.AllowAny]

    def get_queryset(self):
        # Lines in one query for the whole page, not one per order.
        qs = super().get_queryset().prefetch_related('items').order_by('-order_date', '-created_at')
        status_param = self.request.query_params.get('status')
        supplier_param = self.request.query_params.get('supplier')
        if status_param:
            qs = qs.filter(status=status_param)
        if supplier_param:
            qs = qs.filter(supplier_id=supplier_param)
        return qs

    @transaction.atomic
    def perform_create(self, serializer):
        extra = self._branch_stamp_kwargs(serializer)
        number = _sequence_number('PURCHASE_ORDER', PurchaseOrder, 'order_number',
                                  serializer.validated_data.get('order_number'))
        if number:
            extra['order_number'] = number
        po = serializer.save(**extra)
        if po.status == 'RECEIVED':
            self._update_inventory(po)

    def perform_update(self, serializer):
        po = serializer.save()
        if po.status == 'RECEIVED':
            self._update_inventory(po)

    def _update_inventory(self, po):
        # When a PO is received, add stock to the PO's branch (default branch for legacy rows).
        from apps.company.models import Branch
        branch = po.branch or Branch.get_default()
        for item in po.items.all():
            if StockLedger.objects.filter(reference_id=po.id, product=item.product).exists():
                continue
            adjust_branch_stock(
                item.product, branch, item.quantity,
                ledger={
                    'transaction_type': 'IN',
                    'reference_id': po.id,
                    'notes': f"Received via PO {po.order_number}",
                    'reference_number': po.order_number,
                    'unit_cost': item.unit_price,
                },
            )

    @action(detail=True, methods=['post'], url_path='mark-converted')
    def mark_converted(self, request, pk=None):
        # Flips status to RECEIVED without running _update_inventory: the linked
        # Purchase Entry (PurchaseInvoice) is what actually updates stock, so
        # running it here too would double-count the received quantity.
        po = self.get_object()
        po.status = 'RECEIVED'
        po.save()
        return Response(PurchaseOrderSerializer(po).data)


# ==========================================
# PURCHASE ENTRY (single-page ERP POS-style screen)
# ==========================================

class _PrefetchedProductField(serializers.PrimaryKeyRelatedField):
    """Product PK that resolves from the products PurchaseInvoiceSerializer fetched in one
    query, instead of one lookup per line. Unknown ids fall through to normal validation."""

    def to_internal_value(self, data):
        product = self.context.get('_purchase_products', {}).get(str(data))
        return product if product is not None else super().to_internal_value(data)


class PurchaseInvoiceItemSerializer(ModelSerializer):
    # Read-only convenience for the Purchase Order Reports list and the "Edit" flow:
    # the raw model only stores the product UUID, but both the report table and the
    # re-populated Purchase Entry grid need the product's display name.
    product_name = serializers.CharField(source='product.name', read_only=True)
    product = _PrefetchedProductField(queryset=Product.objects.all())

    class Meta:
        model = PurchaseInvoiceItem
        fields = '__all__'
        # labels_printed only moves through the label print jobs (label_printing.py).
        read_only_fields = ['labels_printed', 'line_no']
        extra_kwargs = {'purchase_invoice': {'required': False}}


class PurchaseInvoiceSerializer(ModelSerializer):
    items = PurchaseInvoiceItemSerializer(many=True)
    supplier_name = serializers.CharField(source='supplier.name', read_only=True)
    # Validate against every supplier, not just active ones: the default `Supplier.objects`
    # manager hides soft-deleted rows, so a PurchaseInvoice whose supplier was later deleted
    # would otherwise fail PK validation on every future save ("object does not exist"),
    # permanently locking that invoice out of edits even though it still reads back fine.
    supplier = serializers.PrimaryKeyRelatedField(queryset=Supplier.all_objects.all())
    bank_account_name = serializers.CharField(source='bank_account.name', read_only=True, default=None)

    class Meta:
        model = PurchaseInvoice
        fields = '__all__'
        read_only_fields = ('attachment_name',)

    def validate_bank_account(self, value):
        return validate_bank_account(value)

    def validate_attachment(self, value):
        from .attachments import validate_attachment
        return validate_attachment(value)

    def to_representation(self, instance):
        # Never a public /media/ URL (P1 Task 2): the authenticated, branch-checked endpoint.
        from .attachments import attachment_api_url
        data = super().to_representation(instance)
        url = attachment_api_url(instance)
        data['attachment'] = url
        data['attachment_url'] = url
        data['has_attachment'] = bool(url)
        return data

    def to_internal_value(self, data):
        # Fetch every line's product in one query up front (see _PrefetchedProductField).
        items = data.get('items') if hasattr(data, 'get') else None
        if isinstance(items, list):
            ids = set()
            for item in items:
                try:
                    ids.add(uuid.UUID(str(item.get('product'))))
                except (ValueError, TypeError, AttributeError):
                    pass
            field = self.fields['items'].child.fields['product']
            self.context['_purchase_products'] = (
                {str(p.pk): p for p in field.get_queryset().filter(pk__in=ids)} if ids else {})
        return super().to_internal_value(data)

    def validate(self, attrs):
        attrs = super().validate(attrs)
        method = attrs.get('payment_method', self.instance.payment_method if self.instance else 'CASH')
        # A bank only means something for BANK / UPI / CARD, Paid/Unpaid only for CASH — drop
        # stale values left over from switching the pay mode, so the books never use them.
        if method not in ('BANK', 'UPI', 'CARD'):
            attrs['bank_account'] = None
        if method != 'CASH':
            attrs['payment_status'] = ''
        elif attrs.get('payment_status') == 'UNPAID':
            attrs['paid_amount'] = 0
        if 'attachment' in attrs:
            from .attachments import clean_display_name
            attrs['attachment_name'] = clean_display_name(attrs['attachment']) if attrs['attachment'] else ''
        return attrs

    def create(self, validated_data):
        items_data = validated_data.pop('items', [])
        invoice = PurchaseInvoice.objects.create(**validated_data)
        # One INSERT for all lines. bulk_create skips the items' post_save, which only queues
        # this invoice for accounting — and the header save above has already queued it.
        PurchaseInvoiceItem.objects.bulk_create(
            [PurchaseInvoiceItem(purchase_invoice=invoice, line_no=n, **item_data) for n, item_data in enumerate(items_data, 1)])
        return invoice

    def update(self, instance, validated_data):
        items_data = validated_data.pop('items', None)
        for attr, value in validated_data.items():
            setattr(instance, attr, value)
        instance.save()

        if items_data is not None:
            from .label_printing import carry_over_label_progress
            old_items = list(instance.items.all())
            instance.items.all().delete()
            new_items = PurchaseInvoiceItem.objects.bulk_create(
                [PurchaseInvoiceItem(purchase_invoice=instance, line_no=n, **item_data) for n, item_data in enumerate(items_data, 1)])
            # The lines are recreated on every edit: keep their printed-label counts.
            carry_over_label_progress(instance, old_items, new_items)

        return instance


def _posts(invoice):
    """A DRAFT or CANCELLED entry holds no stock and owes nothing; every other status does."""
    return invoice.status not in ('DRAFT', 'CANCELLED')


def _line_units(invoice):
    """{product_id: units} the entry's lines receive - quantity + free, two lines of one
    product summed. Matched by product id, never by line position."""
    units = {}
    for pid, qty, free in invoice.items.values_list('product_id', 'quantity', 'free_quantity'):
        units[pid] = units.get(pid, 0) + int((qty or 0) + (free or 0))
    return units


def _payable_claim(invoice):
    """{supplier_id: amount} this entry adds to its supplier's Outstanding — exactly what its
    purchase journals leave on the supplier's payable ledger (posting_rules.purchase_payable),
    nothing while DRAFT / CANCELLED. Read from the row passed in, never from a cached supplier."""
    if invoice is None or not invoice.supplier_id:
        return {}
    from apps.financial.posting_rules import purchase_payable
    amount = purchase_payable(invoice)
    return {invoice.supplier_id: amount} if amount else {}


def _move_supplier_balances(before, after):
    """Apply after - before to each supplier's outstanding_balance as one atomic SQL increment
    per supplier (F expression on the row, in a fixed order). Never assigns a value computed
    from an in-memory Supplier: that object can predate the reversal of the old figure, which
    is how an edit used to add the whole balance again on every save. Unchanged -> no write."""
    from django.db.models import F
    deltas = {}
    for sid in set(before) | set(after):
        delta = after.get(sid, 0) - before.get(sid, 0)
        if delta:
            deltas[sid] = delta
    for sid in sorted(deltas, key=str):
        Supplier.all_objects.filter(pk=sid).update(outstanding_balance=F('outstanding_balance') + deltas[sid])
    return deltas


def _accounting_status(invoice_id):
    """What the books did with this entry's save — read after perform_create's transaction has
    committed, which is when the accounting engine posts (on_commit). `failed` lists open
    posting failures, so the screen can say so instead of the entry silently missing the ledgers."""
    if not invoice_id:
        return None
    from apps.financial.models import JournalEntry, PostingFailure
    events = ('purchase_invoice', 'purchase_payment')
    posted = JournalEntry.objects.filter(source_module='purchasing', source_event__in=events, reference_id=invoice_id,
                                         status='POSTED', is_reversal=False).order_by('created_at')
    failed = PostingFailure.objects.filter(source_module='purchasing', source_event__in=events, reference_id=invoice_id,
                                           status='OPEN')
    return {
        'posted': [{'event': e.source_event, 'entry_number': e.entry_number} for e in posted],
        'failed': [{'event': f.source_event, 'error': f.error} for f in failed],
    }


class PurchaseInvoiceViewSet(ManagedDeleteMixin, EditApprovalMixin, BranchScopedViewSetMixin, viewsets.ModelViewSet):
    edit_module = 'purchase'
    edit_ref_fields = ('invoice_number', 'supplier_invoice_number')
    edit_draft_statuses = ('DRAFT',)
    edit_exempt_fields = ('attachment',)
    # Joined/prefetched so serializing a list (or the save response) costs a few queries
    # instead of supplier + bank + every line's product, one round trip each.
    delete_policy = 'purchase.invoice'  # DELETE goes through Delete Management (apps.deletions)
    queryset = PurchaseInvoice.objects.all().order_by('-purchase_date', '-created_at') \
        .select_related('supplier', 'bank_account') \
        .prefetch_related(Prefetch('items', queryset=PurchaseInvoiceItem.objects.select_related('product')))
    serializer_class = PurchaseInvoiceSerializer
    authentication_classes = []
    permission_classes = [permissions.AllowAny]

    @action(detail=False, methods=['get'], url_path='report')
    def report(self, request):
        """Purchase reports: ?date_from=&date_to=&status= — every Purchase Entry in range, unpaged
        (the list endpoint pages at 20, which left the reports short), see purchase_report.py."""
        from .purchase_report import build_purchase_report, purchase_report_queryset

        base = super().get_queryset()
        return Response({'results': build_purchase_report(purchase_report_queryset(base, request.query_params),
                                                          payment_status=request.query_params.get('payment_status'))})

    def create(self, request, *args, **kwargs):
        response = super().create(request, *args, **kwargs)
        response.data['accounting'] = _accounting_status(response.data.get('id'))
        return response

    # ---- attachment (P1 Task 2) -----------------------------------------------------------------
    # get_object() runs the tenant scope and the branch scope (BranchScopedViewSetMixin), so
    # another client's or another branch's entry is 404, like opening the entry itself.

    def _signed_in(self, request):
        from rest_framework.exceptions import NotAuthenticated
        if not (request.user and request.user.is_authenticated):
            raise NotAuthenticated('Sign in to open attachments.')

    @action(detail=True, methods=['get'], url_path='attachment')
    def attachment_file(self, request, pk=None):
        from .attachments import file_response
        self._signed_in(request)
        return file_response(self.get_object())

    @action(detail=True, methods=['get'], url_path='attachment-link')
    def attachment_link(self, request, pk=None):
        """A 60-second signed URL the browser can open natively (no bearer header)."""
        from .attachments import make_link
        self._signed_in(request)
        invoice = self.get_object()
        if not invoice.attachment:
            return Response({'detail': 'This purchase entry has no attachment.'}, status=status.HTTP_404_NOT_FOUND)
        return Response(make_link(invoice, request.user))

    def update(self, request, *args, **kwargs):
        response = super().update(request, *args, **kwargs)
        response.data['accounting'] = _accounting_status(response.data.get('id'))
        return response

    def _reload_for_response(self, serializer):
        """Point the serializer at a prefetched copy so the save response is cheap too."""
        fresh = self.queryset.model.objects.filter(pk=serializer.instance.pk) \
            .select_related('supplier', 'bank_account') \
            .prefetch_related(Prefetch('items', queryset=PurchaseInvoiceItem.objects.select_related('product'))) \
            .first()
        if fresh is not None:
            serializer.instance = fresh

    def _check_linked_documents(self, lens_po):
        """A Purchase Entry converting a Lens PO, or receiving customer orders by Order Number,
        may only take ones in a branch the caller can use (checked before anything is written)."""
        from apps.common.branch_context import require_branch_permitted
        if lens_po is not None:
            require_branch_permitted(self.request, lens_po.branch_id,
                                     'That lens purchase order belongs to a branch you cannot use.')
        orders = self.request.data.get('lens_sales_orders')
        if isinstance(orders, list) and orders:
            from apps.sales.models import Invoice
            wanted = [str(o) for o in orders if o and _is_uuid(o)]
            for branch_id in Invoice.all_objects.filter(pk__in=wanted).values_list('branch_id', flat=True):
                require_branch_permitted(self.request, branch_id,
                                         'A customer order on this entry belongs to a branch you cannot use.')

    @transaction.atomic
    def perform_create(self, serializer):
        # Converting a Lens Purchase Order: lock it first so two saves can't both bill it; the
        # link commits (or rolls back) together with this entry's stock and payables.
        lens_po_id = self.request.data.get('lens_purchase_order')
        lens_po = None
        if lens_po_id:
            from .lens_orders import lock_for_conversion
            lens_po = lock_for_conversion(lens_po_id)
        extra = self._branch_stamp_kwargs(serializer)
        self._check_linked_documents(lens_po)
        number = _sequence_number('PURCHASE_BILL', PurchaseInvoice, 'invoice_number',
                                  serializer.validated_data.get('invoice_number'))
        if number:
            extra['invoice_number'] = number
        invoice = serializer.save(**extra)
        self._sync_stock(invoice, before={})
        _move_supplier_balances({}, _payable_claim(invoice))
        if lens_po is not None:
            from .lens_orders import link_purchase_invoice
            link_purchase_invoice(lens_po, invoice)
        # Customer orders pulled in by Order Number: their waiting lenses are received on the
        # actual received date and their Lens POs billed by this entry — or the whole save rolls back.
        lens_orders = self.request.data.get('lens_sales_orders')
        if isinstance(lens_orders, list) and lens_orders:
            from .lens_orders import receive_orders_into_invoice
            receive_orders_into_invoice(invoice, lens_orders, self.request.data.get('lens_received_date'))
        self._reload_for_response(serializer)

    @transaction.atomic
    def perform_update(self, serializer):
        # Editing an existing entry (the "Edit" button on Purchase Order Reports).
        # Stock moves by the DIFFERENCE only: what this entry has already put on the shelf (its
        # live StockLedger rows, per branch and product) against what the saved lines now say.
        # Unchanged lines move nothing, a raised quantity adds only the increase, a removed line
        # takes back what it received. Earlier ledger rows are never deleted: each edit adds
        # correcting rows, so Stock Overview -> History still shows the original receipt.
        # Row lock first: two simultaneous saves of the same entry must not both diff against
        # the same starting point (that would double-count the received quantity).
        # The supplier's Outstanding moves the same way: by what the entry owed before (read from
        # this locked row) against what it owes now, per supplier — so an identical re-save moves
        # nothing, a supplier change takes the old figure off one and puts the new on the other.
        old = PurchaseInvoice.objects.select_for_update().filter(pk=serializer.instance.pk).first()
        before = self._received_stock(old) if old else {}
        owed_before = _payable_claim(old)

        invoice = serializer.save()
        self._sync_stock(invoice, before=before)
        _move_supplier_balances(owed_before, _payable_claim(invoice))
        self._reload_for_response(serializer)

    # ---- stock ---------------------------------------------------------------------------------

    def _received_stock(self, invoice):
        """{(branch_id, product_id): units} this entry has put into stock so far - read before
        the serializer replaces the lines. The live ledger rows are the record of what actually
        moved BranchStock (grouped by the branch each row was posted to, whatever the entry's
        branch says now). An entry posted with no ledger rows at all (saved while the install had
        no warehouse, so the audit row could not be written) received exactly its lines."""
        received = {}
        rows = (StockLedger.objects.filter(reference_id=invoice.pk).order_by()
                .values_list('branch_id', 'product_id').annotate(q=Sum('quantity')))
        for branch_id, product_id, qty in rows:
            received[(branch_id, product_id)] = int(qty or 0)
        if received or not _posts(invoice):
            return received
        branch_id = getattr(self._stock_branch(invoice), 'pk', None)
        return {(branch_id, pid): qty for pid, qty in _line_units(invoice).items()}

    @staticmethod
    def _stock_branch(invoice):
        from apps.company.models import Branch
        return invoice.branch or Branch.get_default()

    def _sync_stock(self, invoice, *, before):
        """Bring this entry's stock to exactly what its lines say (nothing while DRAFT/CANCELLED),
        moving each (branch, product) by target - already received. Running it again with the
        same lines moves nothing, so a repeated save can't add stock twice."""
        from apps.company.models import Branch
        branch = self._stock_branch(invoice)
        branch_id = getattr(branch, 'pk', None)
        target = {}
        if _posts(invoice):
            self._update_prices(invoice)
            target = {(branch_id, pid): qty for pid, qty in _line_units(invoice).items()}

        deltas_by_branch = {}
        for key in set(before) | set(target):
            delta = target.get(key, 0) - before.get(key, 0)
            if delta:
                deltas_by_branch.setdefault(key[0], {})[key[1]] = delta
        if not deltas_by_branch:
            return

        product_ids = {pid for d in deltas_by_branch.values() for pid in d}
        products = {p.pk: p for p in Product.all_objects.filter(pk__in=product_ids)}
        branches = {b.pk: b for b in Branch.all_objects.filter(pk__in=[k for k in deltas_by_branch if k])}
        first_posting = not before
        for b_id, deltas in deltas_by_branch.items():
            b = branches.get(b_id) if b_id else None
            warehouse = invoice.warehouse if (invoice.warehouse_id and b_id == branch_id
                                              and invoice.warehouse.branch_id == b_id) else None
            for sign, kind in ((1, 'IN'), (-1, 'OUT')):
                part = {products[pid]: d for pid, d in deltas.items() if pid in products and d * sign > 0}
                if not part:
                    continue
                if first_posting:
                    notes = f"Received via Purchase Entry {invoice.invoice_number}"
                elif not _posts(invoice):
                    notes = f"Purchase Entry {invoice.invoice_number} {invoice.status.lower()} - receipt reversed"
                else:
                    notes = f"Purchase Entry {invoice.invoice_number} edited - quantity difference"
                adjust_branch_stock_many(part, b, append=True, ledger={
                    'warehouse': warehouse,
                    'transaction_type': kind,
                    'reference_id': invoice.pk,
                    'notes': notes,
                    'reference_number': invoice.invoice_number,
                })

    @staticmethod
    def _update_prices(invoice):
        """Last purchase rate / selling price on the entry become the product's cost / retail."""
        products = {}
        for item in invoice.items.select_related('product'):
            product = products.setdefault(item.product_id, item.product)
            if item.purchase_rate:
                product.cost_price = item.purchase_rate
            if item.selling_price:
                product.retail_price = item.selling_price
        if products:
            now = timezone.now()
            for product in products.values():
                product.updated_at = now
            Product.objects.bulk_update(products.values(), ['cost_price', 'retail_price', 'updated_at'])

    # ---- Barcode Printing (label_printing.py) -------------------------------------------

    @action(detail=False, methods=['get'], url_path='label-queue')
    def label_queue(self, request):
        from .label_printing import label_queue
        return Response(label_queue(self.get_queryset()))

    @action(detail=True, methods=['get'], url_path='label-status')
    def label_status(self, request, pk=None):
        from .label_printing import label_status
        return Response(label_status(self.get_object()))

    @action(detail=True, methods=['post'], url_path='label-jobs')
    def label_jobs(self, request, pk=None):
        from .label_printing import LabelPrintError, start_job
        try:
            job = start_job(self.get_object(), request.data, actor_from_request(request))
        except LabelPrintError as e:
            return Response({'detail': str(e)}, status=e.status)
        return Response(job, status=status.HTTP_201_CREATED)

    @action(detail=True, methods=['post'], url_path=r'label-jobs/(?P<job_id>[^/.]+)/confirm')
    def confirm_label_job(self, request, pk=None, job_id=None):
        from .label_printing import LabelPrintError, confirm_job
        try:
            result = confirm_job(self.get_object(), job_id, request.data, actor_from_request(request))
        except LabelPrintError as e:
            return Response({'detail': str(e)}, status=e.status)
        return Response(result)

    @action(detail=False, methods=['get'], url_path='last-rate')
    def last_rate(self, request):
        product_id = request.query_params.get('product')
        supplier_id = request.query_params.get('supplier')
        if not product_id:
            return Response({'detail': 'product query param is required.'}, status=status.HTTP_400_BAD_REQUEST)

        # A product that only exists in the frontend's local inventory has a non-UUID
        # id and therefore no purchase history — answer "not found" instead of 500ing.
        try:
            uuid.UUID(str(product_id))
        except (ValueError, TypeError, AttributeError):
            return Response({'found': False})

        qs = PurchaseInvoiceItem.objects.filter(product_id=product_id).order_by('-created_at')
        if supplier_id:
            qs = qs.filter(purchase_invoice__supplier_id=supplier_id)

        last_item = qs.select_related('purchase_invoice').first()
        if not last_item:
            return Response({'found': False})

        return Response({
            'found': True,
            'purchase_rate': last_item.purchase_rate,
            'date': last_item.purchase_invoice.purchase_date,
            'invoice_number': last_item.purchase_invoice.invoice_number,
        })

    @action(detail=False, methods=['get'], url_path='check-duplicate')
    def check_duplicate(self, request):
        supplier_id = request.query_params.get('supplier')
        supplier_invoice_number = request.query_params.get('supplier_invoice_number')
        if not supplier_id or not supplier_invoice_number:
            return Response({'duplicate': False})

        matches = PurchaseInvoice.objects.filter(
            supplier_id=supplier_id,
            supplier_invoice_number__iexact=supplier_invoice_number
        ).exclude(status='CANCELLED')

        exclude_id = request.query_params.get('exclude')
        if exclude_id:
            matches = matches.exclude(id=exclude_id)

        if matches.exists():
            match = matches.first()
            return Response({
                'duplicate': True,
                'invoice_number': match.invoice_number,
                'purchase_date': match.purchase_date,
                'grand_total': match.grand_total,
            })
        return Response({'duplicate': False})
