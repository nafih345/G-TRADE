"""/api/financial/opening-entries/ — Accounts → Opening Entries (see opening_entries.py).

  GET    opening-entries/                      history (?status= &kind= &financial_year= &search=; ?export=xlsx)
  POST   opening-entries/                      new draft {kind, adjusts, opening_date, financial_year, reference,
                                               narration, branch, client_token, lines: [...]}
  GET    opening-entries/<id>/                 entry + rows + problems (drafts) + journal lines (?export=xlsx)
  PUT    opening-entries/<id>/                 replace a draft
  DELETE opening-entries/<id>/                 delete a draft
  POST   opening-entries/<id>/post/            post (finance admins); {confirm_unbalanced: true} when Dr != Cr
  POST   opening-entries/<id>/reverse/         {reason} reverse a posted entry
  GET    opening-entries/<id>/history/         audit trail
  POST   opening-entries/check/                {..draft body..} → problems without saving
  GET    opening-entries/options/              categories, sub types, suggested accounts, branches
  GET    opening-entries/summary/              opening balance summary + reconciliations
  GET    opening-entries/trial-balance/        opening trial balance (?entry=<id>)
  POST   opening-entries/import/               multipart file (.csv/.xlsx) → rows for the editor (nothing saved)

Reads: finance viewers. Writes: finance admins (FinancePermission); every write is company-wide
accounting, so a branch-restricted user may not make one.
"""
from django.http import HttpResponse
from django.shortcuts import get_object_or_404
from rest_framework import status, viewsets
from rest_framework.decorators import action
from rest_framework.parsers import FormParser, JSONParser, MultiPartParser
from rest_framework.response import Response

from . import opening_entries as oe
from .models import OpeningEntry, OpeningEntryLine
from .permissions import FinancePermission
from .services import AccountingError, error_text


def _err(exc, code=status.HTTP_400_BAD_REQUEST):
    return Response({'error': error_text(exc) if not isinstance(exc, str) else exc}, status=code)


def _xlsx(content, filename):
    resp = HttpResponse(content, content_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    resp['Content-Disposition'] = f'attachment; filename="{filename}"'
    return resp


def _company_name():
    try:
        from apps.company.models import Company
        c = Company.objects.order_by('created_at').first()
        return c.name if c else ''
    except Exception:
        return ''


class _Draft:
    """An unsaved entry for /check/: same rules as posting, nothing written."""
    def __init__(self, data):
        self.pk = None
        self.kind = str(data.get('kind') or 'OPENING').upper()
        self.adjusts_id = data.get('adjusts') or None
        self.adjusts = OpeningEntry.objects.filter(pk=oe._uuid(self.adjusts_id)).first() if self.adjusts_id else None
        if self.adjusts_id and self.adjusts is None:
            self.adjusts_id = None
        errs = []
        self.opening_date = oe._date(data.get('opening_date'), 'Opening date', errs)
        self.branch = oe._branch(data.get('branch')) if data.get('branch') else (self.adjusts.branch if self.adjusts else None)
        self.branch_id = self.branch.pk if self.branch else None


class OpeningEntryViewSet(viewsets.ViewSet):
    permission_classes = [FinancePermission]
    parser_classes = [JSONParser, MultiPartParser, FormParser]

    def initial(self, request, *args, **kwargs):
        super().initial(request, *args, **kwargs)
        from rest_framework.permissions import SAFE_METHODS
        if request.method not in SAFE_METHODS:
            from .views import require_all_branches
            require_all_branches(request)

    def _get(self, pk):
        return get_object_or_404(OpeningEntry.objects.filter(is_deleted=False), pk=pk)

    def list(self, request):
        p = request.query_params
        if p.get('export') == 'xlsx':
            qs = OpeningEntry.objects.filter(is_deleted=False).select_related('journal').order_by('opening_date', 'created_at')
            if p.get('status'):
                qs = qs.filter(status=p['status'].upper())
            return _xlsx(oe.export_xlsx(list(qs), _company_name()), 'opening-entries.xlsx')
        return Response({'results': oe.list_entries(p.get('status'), p.get('kind'), p.get('financial_year'),
                                                    (p.get('search') or '').strip())})

    def create(self, request):
        try:
            entry, messages, created = oe.save_draft(request.data, user=request.user)
        except AccountingError as exc:
            return _err(exc)
        data = oe.entry_detail(entry)
        data['row_messages'] = messages
        return Response(data, status=status.HTTP_201_CREATED if created else status.HTTP_200_OK)

    def retrieve(self, request, pk=None):
        entry = self._get(pk)
        if request.query_params.get('export') == 'xlsx':
            return _xlsx(oe.export_xlsx([entry], _company_name()), f"{entry.number}.xlsx")
        return Response(oe.entry_detail(entry))

    def update(self, request, pk=None):
        try:
            entry, messages, _ = oe.save_draft(request.data, user=request.user, entry=self._get(pk))
        except AccountingError as exc:
            return _err(exc)
        data = oe.entry_detail(entry)
        data['row_messages'] = messages
        return Response(data)

    partial_update = update

    def destroy(self, request, pk=None):
        try:
            oe.delete_draft(self._get(pk), user=request.user)
        except AccountingError as exc:
            return _err(exc)
        return Response(status=status.HTTP_204_NO_CONTENT)

    @action(detail=True, methods=['post'], url_path='post')
    def post_entry(self, request, pk=None):
        confirm = str(request.data.get('confirm_unbalanced', '')).lower() in ('1', 'true', 'yes')
        try:
            entry = oe.post_entry(self._get(pk), user=request.user, confirm_unbalanced=confirm)
        except oe.UnbalancedConfirmationRequired as exc:
            # Nothing posted: the screen shows the figures and asks for explicit confirmation.
            return Response({'error': error_text(exc), 'code': 'unbalanced_confirmation_required',
                             'total_debit': str(exc.total_debit), 'total_credit': str(exc.total_credit),
                             'difference': str(exc.difference)}, status=status.HTTP_409_CONFLICT)
        except AccountingError as exc:
            return _err(exc)
        except Exception as exc:  # e.g. DRF insufficient-stock ValidationError from the stock move
            detail = getattr(exc, 'detail', None)
            if detail is not None:
                return Response(detail if isinstance(detail, dict) else {'error': str(detail)}, status=400)
            raise
        return Response(oe.entry_detail(entry))

    @action(detail=True, methods=['post'])
    def reverse(self, request, pk=None):
        try:
            entry = oe.reverse_opening_entry(self._get(pk), user=request.user, reason=request.data.get('reason') or '')
        except AccountingError as exc:
            return _err(exc)
        except Exception as exc:
            detail = getattr(exc, 'detail', None)
            if detail is not None:
                return Response(detail if isinstance(detail, dict) else {'error': str(detail)}, status=400)
            raise
        return Response(oe.entry_detail(entry))

    @action(detail=True, methods=['get'])
    def history(self, request, pk=None):
        return Response({'results': oe.history(self._get(pk))})

    @action(detail=False, methods=['post'])
    def check(self, request):
        """Problems of an unsaved draft (the editor's live validation). Writes nothing — a
        template account that does not exist yet is reported, not created."""
        data = request.data or {}
        draft = _Draft(data)
        if draft.opening_date is None:
            return Response({'errors': ['Opening date is required.'], 'row_errors': {}, 'warnings': [],
                             'can_post': False, 'row_messages': {}})
        lines, messages = [], {}
        for i, raw in enumerate(data.get('lines') or [], start=1):
            line, msgs = oe.build_line(raw, i, kind=draft.kind, create_accounts=False)
            if line is None:
                messages[str(i)] = msgs
                continue
            if msgs:
                messages[str(i)] = msgs
            lines.append(line)
        result = oe.entry_problems(draft, lines)
        result['row_messages'] = messages
        return Response(result)

    @action(detail=False, methods=['get'])
    def options(self, request):
        return Response(oe.options())

    @action(detail=False, methods=['get'])
    def summary(self, request):
        return Response(oe.summary())

    @action(detail=False, methods=['get'], url_path='trial-balance')
    def trial_balance(self, request):
        return Response(oe.opening_trial_balance(oe._uuid(request.query_params.get('entry'))))

    @action(detail=False, methods=['get'])
    def products(self, request):
        """Product picker for inventory rows: name / SKU / barcode search, with cost and stock."""
        from django.db.models import Q
        from apps.products.models import Product
        q = (request.query_params.get('search') or '').strip()
        qs = Product.objects.all()
        if q:
            qs = qs.filter(Q(name__icontains=q) | Q(sku__icontains=q) | Q(barcode__iexact=q)
                           | Q(secondary_barcode__iexact=q))
        rows = []
        for p in qs.order_by('name')[:50]:
            rows.append({'id': str(p.pk), 'name': p.name, 'sku': p.sku or '', 'barcode': p.barcode or '',
                         'category': p.category_name or '', 'cost_price': str(p.cost_price or 0),
                         'stock': int(p.stock or 0), 'stock_source': p.stock_source or ''})
        return Response({'results': rows})

    @action(detail=False, methods=['get'])
    def parties(self, request):
        """Customers / dealers (kind=customer|dealer) or suppliers (kind=supplier)."""
        from .settlements import search_parties
        kind = request.query_params.get('kind') or 'customer'
        if kind not in ('customer', 'dealer', 'supplier'):
            return _err('kind must be customer, dealer or supplier.')
        voucher = 'PV' if kind == 'supplier' else 'RV'
        return Response(search_parties(voucher, request.query_params.get('search') or '', kind=kind, limit=30))

    @action(detail=False, methods=['post'], url_path='import')
    def import_file(self, request):
        upload = request.FILES.get('file')
        if upload is None:
            return _err('Choose a .csv or .xlsx file.')
        try:
            return Response(oe.parse_import(upload))
        except AccountingError as exc:
            return _err(exc)
