import datetime
import uuid

from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import transaction
from django.db.models import Q
from django.shortcuts import get_object_or_404
from django.utils import timezone
from apps.authentication.edit_permissions import EditApprovalMixin
from apps.common.pagination import PageSizePagination
from rest_framework import viewsets, status
from rest_framework.decorators import action, api_view, permission_classes
from rest_framework.pagination import PageNumberPagination
from rest_framework.response import Response

from . import (accounts_reports, bankbook, cashbook, cheques, daybook, expense_categories, integration, mini_coa, reports, settlements, statements,
               transactions, voucher_report)
from .accounting_catalog import SOURCES, ROLES
from .mapping import role_status, save_mapping, deactivate_mapping, accounts_in_active_mappings
from .models import (
    AccountGroup, ChartOfAccount, VoucherType, JournalEntry, LedgerEntry, AccountMapping, PostingFailure,
    FiscalPeriod, AccountingPolicy, FinancialAuditLog, Cheque, PendingBankSettlement, OpeningEntryLine,
)
from .party_openings import refuse_direct_reversal
from .permissions import FinancePermission, FINANCE_OVERRIDE_ROLES, user_role
from .serializers import (
    AccountGroupSerializer, ChartOfAccountSerializer, VoucherTypeSerializer, JournalEntrySerializer,
    LedgerEntrySerializer, VoucherInputSerializer, AccountMappingSerializer, PostingFailureSerializer,
    FiscalPeriodSerializer, AccountingPolicySerializer, FinancialAuditLogSerializer,
)
from .services import (
    AccountingError, error_text, create_journal, post_draft, reverse_entry, audit, normalize_lines,
    post_opening_balances, recompute_balance_cache, resolve_account,
)


class OptionalPagination(PageSizePagination):
    """Paginate only when the client asks (?page= or ?page_size=); otherwise return the
    plain list the existing Financial screens expect."""
    page_size = 50
    page_size_query_param = 'page_size'
    max_page_size = 500

    def paginate_queryset(self, queryset, request, view=None):
        if 'page' not in request.query_params and 'page_size' not in request.query_params:
            return None
        return super().paginate_queryset(queryset, request, view)


def _error(exc, code=status.HTTP_400_BAD_REQUEST):
    return Response({'error': error_text(exc) if not isinstance(exc, str) else exc}, status=code)


def _date_param(request, name, default=None):
    try:
        return reports.parse_date(request.query_params.get(name), default)
    except ValueError:
        raise AccountingError(f"'{request.query_params.get(name)}' is not a valid {name} (use YYYY-MM-DD).")


def _check_voucher_date(date, user):
    """Backdating window (Accounting policy) and a sanity cap on future dates for posted vouchers."""
    policy = AccountingPolicy.get()
    if (policy.backdate_limit_days
            and date < timezone.localdate() - datetime.timedelta(days=policy.backdate_limit_days)
            and user_role(user) not in FINANCE_OVERRIDE_ROLES):
        raise AccountingError(f"Vouchers dated more than {policy.backdate_limit_days} day(s) back need an Administrator.")
    if date > timezone.localdate() + datetime.timedelta(days=366):
        raise AccountingError('Voucher date is too far in the future.')


class FinanceViewSetMixin:
    permission_classes = [FinancePermission]
    pagination_class = OptionalPagination


class CompanyWideAccountingMixin:
    """Company-wide accounting configuration and tools (P1 Task 1).

    These rows are not tied to one branch: the chart of accounts, voucher types, posting
    mappings, fiscal periods, the accounting policy, the posting-failure queue and the
    financial audit log. Changing them changes every branch's books, and several expose
    company-wide amounts (audit before/after, failure payloads). In Multi-Branch mode a
    branch-restricted user may not write them (403); with company_wide_reads they may not read
    them either. Unrestricted users and single-branch installs are unaffected."""
    company_wide_reads = False
    # Actions a branch-restricted user may still call (e.g. Record Expense's category quick-add).
    branch_user_actions = ()

    def initial(self, request, *args, **kwargs):
        super().initial(request, *args, **kwargs)
        from rest_framework.permissions import SAFE_METHODS
        if getattr(self, 'action', None) in self.branch_user_actions:
            return
        if self.company_wide_reads or request.method not in SAFE_METHODS:
            require_all_branches(request)


# ---------------------------------------------------------------------------
# Chart of Accounts
# ---------------------------------------------------------------------------

class AccountGroupViewSet(CompanyWideAccountingMixin, FinanceViewSetMixin, viewsets.ModelViewSet):
    queryset = AccountGroup.objects.all().order_by('name')
    serializer_class = AccountGroupSerializer

    def destroy(self, request, *args, **kwargs):
        group = self.get_object()
        if ChartOfAccount.all_objects.filter(account_group=group).exists():
            return _error('This group still has accounts.')
        group.hard_delete()
        return Response(status=status.HTTP_204_NO_CONTENT)


class ChartOfAccountViewSet(CompanyWideAccountingMixin, FinanceViewSetMixin, viewsets.ModelViewSet):
    serializer_class = ChartOfAccountSerializer
    branch_user_actions = ('expense_category',)

    def get_queryset(self):
        qs = ChartOfAccount.objects.select_related('account_group', 'parent_account').order_by('code')
        p = self.request.query_params
        if p.get('search'):
            s = p['search'].strip()
            qs = qs.filter(Q(code__icontains=s) | Q(name__icontains=s) | Q(account_group__name__icontains=s)
                           | Q(parent_account__name__icontains=s) | Q(description__icontains=s))
        if p.get('account_type'):
            qs = qs.filter(account_group__account_type__iexact=p['account_type'])
        if p.get('status'):
            qs = qs.filter(status__iexact=p['status'])
        if p.get('subtype'):
            qs = qs.filter(account_subtype=p['subtype'])
        return qs

    def list(self, request, *args, **kwargs):
        response = super().list(request, *args, **kwargs)
        rows = response.data['results'] if isinstance(response.data, dict) else response.data
        balances = None
        if request.query_params.get('with_balances'):
            branches, _label = viewset_branches(request)
            balances = {r['id']: r for r in reports.account_balances(branch=branches)}
            for row in rows:
                b = balances.get(str(row['id']))
                row['ledger_balance'] = b['balance'] if b else '0.00'
                row['total_debit'] = b['total_debit'] if b else '0.00'
                row['total_credit'] = b['total_credit'] if b else '0.00'
        self._scope_cached_balance(request, rows, balances)
        return response

    def retrieve(self, request, *args, **kwargs):
        response = super().retrieve(request, *args, **kwargs)
        self._scope_cached_balance(request, [response.data])
        return response

    @staticmethod
    def _scope_cached_balance(request, rows, balances=None):
        """`current_balance` is the company-wide balance cache. A branch-restricted user gets the
        balance of their permitted branches instead (P1 Task 1: no other-branch amounts)."""
        from apps.common.branch_context import is_branch_restricted
        if not rows or not is_branch_restricted(request):
            return
        if balances is None:
            branches, _label = viewset_branches(request)
            balances = {r['id']: r for r in reports.account_balances(branch=branches)}
        for row in rows:
            if isinstance(row, dict) and 'current_balance' in row:
                b = balances.get(str(row.get('id')))
                row['current_balance'] = b['balance'] if b else '0.00'
                row['balance_scope'] = 'permitted_branches'

    def perform_create(self, serializer):
        acc = serializer.save(created_by=self.request.user)
        audit('ACCOUNT_CREATED', 'account', acc.pk, f"{acc.code} - {acc.name}", user=self.request.user)

    def perform_update(self, serializer):
        before = ChartOfAccountSerializer(serializer.instance).data
        acc = serializer.save(updated_by=self.request.user)
        audit('ACCOUNT_CHANGED', 'account', acc.pk, f"{acc.code} - {acc.name}",
              before={k: str(v) for k, v in before.items()},
              after={k: str(v) for k, v in ChartOfAccountSerializer(acc).data.items()}, user=self.request.user)

    def destroy(self, request, *args, **kwargs):
        acc = self.get_object()
        if acc.is_system:
            return _error(f"'{acc.code} - {acc.name}' is a system account used by automated posting and cannot be deleted.")
        if acc.pk in accounts_in_active_mappings():
            return _error(f"'{acc.code} - {acc.name}' is used by an active posting mapping. Re-map that role first.")
        if acc.ledger_entries.exists():
            return _error(f"Cannot delete account '{acc.code} - {acc.name}'. It has ledger postings; mark it Inactive instead.")
        if acc.children.filter(is_deleted=False).exists():
            return _error(f"'{acc.code} - {acc.name}' has child accounts.")
        if OpeningEntryLine.objects.filter(Q(account=acc) | Q(contra_account=acc)).exists():
            return _error(f"'{acc.code} - {acc.name}' is used in an opening entry; mark it Inactive instead.")
        acc.is_deleted = True
        acc.save(update_fields=['is_deleted', 'updated_at'])
        audit('ACCOUNT_DELETED', 'account', acc.pk, f"{acc.code} - {acc.name}", user=request.user)
        return Response({'message': f"Account '{acc.code}' deleted successfully."})

    @action(detail=False, methods=['post'], url_path='expense-category')
    def expense_category(self, request):
        """Quick-add an expense category from Record Expense = a new Expense ledger under
        Indirect (default) or Direct Expenses, so it shows in the P&L, Trial Balance and Ledger."""
        from rest_framework import serializers as drf_serializers
        try:
            acc = expense_categories.create_expense_category(request.data, request.user)
        except drf_serializers.ValidationError as exc:
            detail = exc.detail if isinstance(exc.detail, dict) else {'error': exc.detail}
            flat = {k: (v[0] if isinstance(v, list) and v else v) for k, v in detail.items()}
            flat.setdefault('error', flat.get('name') or flat.get('expense_type') or 'Invalid category.')
            return Response(flat, status=status.HTTP_400_BAD_REQUEST)
        audit('ACCOUNT_CREATED', 'account', acc.pk, f"{acc.code} - {acc.name} (expense category)", user=request.user)
        data = ChartOfAccountSerializer(acc).data
        data['expense_type'] = expense_categories.expense_type_of(acc)
        return Response(data, status=status.HTTP_201_CREATED)

    # -- Mini Chart of Accounts (mini_coa.py): a simple screen over these same accounts ---------
    @staticmethod
    def _mini_error(exc):
        body = dict(getattr(exc, 'fields', None) or {'error': str(exc.messages[0] if hasattr(exc, 'messages') else exc)})
        return Response(body, status=status.HTTP_400_BAD_REQUEST)

    @action(detail=False, methods=['get'], url_path='mini')
    def mini_list(self, request):
        branches, _label = viewset_branches(request)
        return Response({'results': mini_coa.list_rows(request.query_params, branches)})

    @action(detail=False, methods=['get'], url_path='mini-options')
    def mini_options(self, request):
        return Response(mini_coa.options(request.user))

    @action(detail=False, methods=['post'], url_path='mini-create')
    def mini_create(self, request):
        try:
            acc, info = mini_coa.create_account(request.data, request.user)
        except AccountingError as exc:
            return self._mini_error(exc)
        branches, _label = viewset_branches(request)
        row = next((r for r in mini_coa.list_rows({}, branches) if r['id'] == str(acc.pk)), None)
        return Response({**(row or {}), **info}, status=status.HTTP_201_CREATED)

    @action(detail=True, methods=['get', 'patch'], url_path='mini')
    def mini_detail(self, request, pk=None):
        acc = self.get_object()
        branches, _label = viewset_branches(request)
        if request.method == 'PATCH':
            try:
                acc, info = mini_coa.update_account(acc, request.data, request.user)
            except AccountingError as exc:
                return self._mini_error(exc)
            row = next((r for r in mini_coa.list_rows({}, branches) if r['id'] == str(acc.pk)), None)
            return Response({**(row or {}), **info})
        try:
            data = mini_coa.account_detail(acc, _date_param(request, 'date_from'), _date_param(request, 'date_to'), branches)
        except AccountingError as exc:
            return _error(exc)
        return Response(data)

    @action(detail=True, methods=['post'], url_path='set-status')
    def set_status(self, request, pk=None):
        acc = self.get_object()
        active = str(request.data.get('status') or '').lower() == 'active'
        try:
            acc = mini_coa.set_status(acc, active, request.user)
        except AccountingError as exc:
            return self._mini_error(exc)
        return Response({'id': str(acc.pk), 'status': acc.status})

    @action(detail=True, methods=['get'])
    def ledger(self, request, pk=None):
        acc = self.get_object()
        try:
            branches, label = report_branches(request)
            data = _scoped_report(request, reports.general_ledger(
                acc, _date_param(request, 'date_from'), _date_param(request, 'date_to'), branches), label)
        except AccountingError as exc:
            return _error(exc)
        return Response(data)


class VoucherTypeViewSet(CompanyWideAccountingMixin, FinanceViewSetMixin, viewsets.ModelViewSet):
    queryset = VoucherType.objects.all().order_by('code')
    serializer_class = VoucherTypeSerializer


# ---------------------------------------------------------------------------
# Journals / vouchers
# ---------------------------------------------------------------------------

class JournalEntryViewSet(EditApprovalMixin, FinanceViewSetMixin, viewsets.ModelViewSet):
    """Register of all journals. Manual vouchers are created here (through the posting
    service); automated entries are read-only. Posted entries are corrected by reversal."""
    serializer_class = JournalEntrySerializer
    http_method_names = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']
    # Direct Edit switch 'accounts': changing a draft is free; reversing a posted voucher (the
    # ledger's only correction) needs an approved edit request when the switch is OFF.
    edit_module = 'accounts'
    edit_actions = ('update', 'partial_update', 'reverse', 'correct')
    edit_ref_fields = ('entry_number',)
    edit_draft_statuses = ('DRAFT', 'PENDING_APPROVAL')

    def get_queryset(self):
        qs = (JournalEntry.objects.select_related('voucher_type', 'reversed_entry', 'created_by', 'posted_by')
              .prefetch_related('lines__account').order_by('-date', '-created_at'))
        p = self.request.query_params
        if p.get('status'):
            qs = qs.filter(status__in=p['status'].upper().split(','))
        if p.get('voucher_type'):
            qs = qs.filter(voucher_type__code__in=p['voucher_type'].upper().split(','))
        if p.get('source_module'):
            qs = qs.filter(source_module=p['source_module'])
        if p.get('source_key'):
            m, _, e = p['source_key'].partition('.')
            qs = qs.filter(source_module=m, source_event=e)
        if p.get('manual'):
            qs = qs.filter(Q(source_module='financial', source_event='voucher') | Q(source_module=''))
        if p.get('reference_id'):
            qs = qs.filter(reference_id=p['reference_id'])
        if p.get('account'):
            qs = qs.filter(lines__account_id=p['account']).distinct()
        if p.get('date_from'):
            qs = qs.filter(date__gte=p['date_from'])
        if p.get('date_to'):
            qs = qs.filter(date__lte=p['date_to'])
        if p.get('search'):
            s = p['search'].strip()
            qs = qs.filter(Q(entry_number__icontains=s) | Q(narration__icontains=s) | Q(source_number__icontains=s)
                           | Q(metadata__reference__icontains=s))
        # Branch scope (P1 / N3). Every detail route — retrieve, update, delete, post, reverse,
        # correction, correct — resolves its row through get_object() on this queryset, so another
        # branch's journal answers 404 exactly like one that does not exist. A branch-restricted user
        # never sees journals without a branch (head-office / legacy entries).
        branches, _label = viewset_branches(self.request)
        return reports.by_branch(qs, branches)

    def edit_row_visible(self, pk):
        """EditApprovalMixin looks the row up before the view runs (to ask for an approval); a
        journal outside the caller's branches must not reach that prompt (it names the entry)."""
        return self.get_queryset().filter(pk=pk).exists()

    def _voucher_payload(self, request):
        ser = VoucherInputSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        data = ser.validated_data
        if data['status'] == 'POSTED':
            _check_voucher_date(data['date'], request.user)
        elif data['date'] > timezone.localdate() + datetime.timedelta(days=366):
            raise AccountingError('Voucher date is too far in the future.')
        return data

    def create(self, request, *args, **kwargs):
        try:
            data = self._voucher_payload(request)
            # B-4: the branch is authorised before anything is read or written (journal, cheques,
            # idempotency key) — the same check as a correction. No branch given → the caller's
            # working branch in Multi-Branch mode (unassigned in single-branch mode, as before).
            branch = authorized_write_branch(request, data.get('branch')) or _request_branch(request)
            if branch is None and getattr(request, 'multi_branch_enabled', False):
                from apps.common.branch_context import is_branch_restricted
                if is_branch_restricted(request):
                    from rest_framework.exceptions import PermissionDenied
                    raise PermissionDenied('No branch is assigned to your account, so you cannot post vouchers.')
            code = data['voucher_type_code']
            cheque_lines = [l for l in data['lines'] if l.get('cheque')]
            if cheque_lines:
                if code not in cheques.DIRECTION_OF:
                    raise AccountingError('Cheque details are taken on Receipt and Payment Vouchers only.')
                if data['status'] != 'POSTED':
                    raise AccountingError('Cheque details can only be saved on a posted voucher.')
                side = 'debit' if code == 'RV' else 'credit'
                if any(l[side] <= 0 for l in cheque_lines):
                    raise AccountingError(f"A cheque belongs on the cash / bank {side} line of the voucher.")
            key = data.get('idempotency_key') or None
            repeated = bool(key) and JournalEntry.all_objects.filter(idempotency_key=key).exists()
            with transaction.atomic():
                entry = create_journal(
                    lines=[{k: v for k, v in l.items() if k != 'cheque'} for l in data['lines']], date=data['date'],
                    narration=data['narration'], status=data['status'], voucher_type_code=code,
                    source_module='financial', source_event='voucher', source_number=data['reference_no'],
                    reference_type={'RV': 'RECEIPT_VOUCHER', 'PV': 'PAYMENT_VOUCHER', 'CV': 'CONTRA_ENTRY', 'JV': 'JOURNAL_VOUCHER'}[code],
                    branch=branch, user=request.user, idempotency_key=key,
                    metadata={'reference': data['reference'].strip()} if data['reference'].strip() else None,
                )
                if cheque_lines and not repeated:
                    # The cheque is filed under the voucher's own (authorised) branch.
                    book = cheques.ChequeBook(code, user=request.user, branch=branch)
                    for l in cheque_lines:
                        book.add(l['cheque'], l['debit'] or l['credit'], voucher_number=entry.entry_number, journal=entry,
                                 bank_account=resolve_account(l['account']), party_name=data['reference_no'])
                    book.save()
        except AccountingError as exc:
            return _error(exc)
        audit('VOUCHER_CREATED', 'journal', entry.pk, f"{entry.entry_number} ({entry.status}) ₹{entry.total_amount}",
              user=request.user)
        return Response(JournalEntrySerializer(entry).data, status=status.HTTP_201_CREATED)

    def update(self, request, *args, **kwargs):
        entry = self.get_object()
        if not entry.is_editable:
            return _error(f"{entry.entry_number} is {entry.status}. Posted journals cannot be edited; reverse it instead.")
        if entry.source_module not in ('financial', ''):
            return _error('Automated entries cannot be edited.')
        try:
            data = self._voucher_payload(request)
            parsed = normalize_lines([dict(l) for l in data['lines']])
            with transaction.atomic():
                entry.lines.all().delete()
                LedgerEntry.objects.bulk_create([LedgerEntry(journal_entry=entry, account=l['account'], debit=l['debit'],
                                                             credit=l['credit'], memo=l['memo']) for l in parsed])
                entry.date, entry.narration, entry.source_number = data['date'], data['narration'], data['reference_no']
                entry.metadata = {**(entry.metadata or {}), 'reference': data['reference'].strip()}
                entry.total_amount = sum(l['debit'] for l in parsed)
                entry.save()
            if data['status'] == 'POSTED':
                entry = post_draft(entry, user=request.user)
        except AccountingError as exc:
            return _error(exc)
        return Response(JournalEntrySerializer(entry).data)

    partial_update = update

    def destroy(self, request, *args, **kwargs):
        entry = self.get_object()
        if not entry.is_editable:
            return _error(f"{entry.entry_number} is {entry.status} and cannot be deleted; reverse it instead.")
        number = entry.entry_number
        entry.delete()
        audit('DRAFT_DELETED', 'journal', '', f"Draft {number} deleted", user=request.user)
        return Response(status=status.HTTP_204_NO_CONTENT)

    @action(detail=True, methods=['post'], url_path='post')
    def post_entry(self, request, pk=None):
        try:
            entry = post_draft(self.get_object(), user=request.user)
        except AccountingError as exc:
            return _error(exc)
        return Response(JournalEntrySerializer(entry).data)

    @action(detail=True, methods=['post'])
    def reverse(self, request, pk=None):
        entry = self.get_object()
        reason = (request.data.get('reason') or '').strip()
        if entry.source_event == 'opening_entry':
            return _error(f"{entry.entry_number} is an Opening Entry ({entry.source_number}). Reverse it from "
                          f"Accounts → Opening Entries so its opening stock and party balances are reversed too.")
        if refuse_direct_reversal(entry):
            return _error(refuse_direct_reversal(entry))
        if entry.source_module not in ('financial', '') and not request.data.get('confirm_automated'):
            return _error(f"{entry.entry_number} was posted automatically from {entry.source_key} {entry.source_number}. "
                          f"Correct or cancel the source document instead; pass confirm_automated to override.")
        try:
            with transaction.atomic():
                reversal = reverse_entry(entry, user=request.user, reason=reason)
                settlements.on_voucher_reversed(entry)
                cheques.on_voucher_reversed(entry)
        except AccountingError as exc:
            return _error(exc)
        audit('JOURNAL_REVERSED', 'journal', entry.pk, f"{entry.entry_number} reversed by {reversal.entry_number}: {reason}",
              user=request.user)
        return Response({'message': 'Journal entry reversed successfully.', 'reversal_entry_number': reversal.entry_number,
                         'reversal': JournalEntrySerializer(reversal).data})


    @action(detail=True, methods=['get'])
    def correction(self, request, pk=None):
        """The voucher as an editable payload (Transaction Report → Edit starts from it)."""
        return Response(transactions.correction_template(self.get_object()))

    @action(detail=True, methods=['post'])
    def correct(self, request, pk=None):
        """Administrative correction of a posted journal.

        mode=text: narration / reference changed in place (no figure moves; audited).
        mode=voucher: a manual voucher is reversed and the corrected voucher posted in one
        transaction (the ledger's only way to change an amount, account or date)."""
        entry = self.get_object()
        mode = (request.data.get('mode') or 'text').lower()
        try:
            if mode == 'text':
                with transaction.atomic():
                    entry, changed = transactions.edit_text(entry, narration=request.data.get('narration'),
                                                            reference=request.data.get('reference'), user=request.user)
                return Response({'changed': changed, 'entry': JournalEntrySerializer(entry).data})
            if mode != 'voucher':
                return _error('mode must be text or voucher.')
            data = self._voucher_payload(request)
            if data['status'] != 'POSTED':
                return _error('A correction posts the corrected voucher; status must be POSTED.')
            # Checked before anything is written: a correction must not re-post the voucher into a
            # branch the caller may not use (no branch given → the original voucher's branch).
            branch = authorized_write_branch(request, data.get('branch'))
            with transaction.atomic():
                reversal, corrected = transactions.correct_entry(
                    entry, data, request.data.get('reason') or '', user=request.user, branch=branch)
        except AccountingError as exc:
            return _error(exc)
        return Response({'message': f"{entry.entry_number} corrected: reversed by {reversal.entry_number}, "
                                    f"replaced by {corrected.entry_number}.",
                         'reversal_entry_number': reversal.entry_number,
                         'corrected': JournalEntrySerializer(corrected).data})


def _branch(pk):
    if not pk:
        return None
    from apps.company.models import Branch
    return Branch.objects.filter(pk=pk).first()


def _request_branch(request):
    """The working branch (X-Branch-Id) in multi-branch mode, else None."""
    if not getattr(request, 'multi_branch_enabled', False):
        return None
    branch = getattr(request, 'active_branch', None)
    return branch if getattr(branch, 'pk', None) else None


class LedgerEntryViewSet(FinanceViewSetMixin, viewsets.ReadOnlyModelViewSet):
    serializer_class = LedgerEntrySerializer

    def get_queryset(self):
        branches, _label = viewset_branches(self.request)
        qs = (reports.posted_lines(branch=branches).select_related('account', 'journal_entry')
              .order_by('-journal_entry__date'))
        if self.request.query_params.get('account'):
            qs = qs.filter(account_id=self.request.query_params['account'])
        return qs


# ---------------------------------------------------------------------------
# Reports
# ---------------------------------------------------------------------------

def _report(fn):
    @api_view(['GET'])
    @permission_classes([FinancePermission])
    def view(request, **kwargs):
        try:
            return Response(fn(request, **kwargs))
        except (AccountingError, ValueError) as exc:
            return _error(exc)
    view.__name__ = fn.__name__
    return view


@_report
def trial_balance_view(request):
    branches, label = report_branches(request)
    return _scoped_report(request, reports.trial_balance(_date_param(request, 'as_of'), branches), label)


@_report
def profit_loss_view(request):
    branches, label = report_branches(request)
    return _scoped_report(request, reports.profit_and_loss(_date_param(request, 'date_from'),
                                                           _date_param(request, 'date_to'), branches), label)


@_report
def profit_loss_statement_view(request):
    """Accounts → Profit & Loss: direct/indirect grouped statement (pl_statement.py)."""
    from . import pl_statement
    p = request.query_params
    branch_ids, branch_label = _cashbook_branches(request)
    data = pl_statement.profit_and_loss_statement(
        _date_param(request, 'date_from'), _date_param(request, 'date_to'), branch_ids=branch_ids,
        compare=p.get('compare') in ('1', 'true'), breakdown=(p.get('breakdown') or '').strip() or None)
    data['branch'] = {'id': (p.get('branch') or 'all') if getattr(request, 'multi_branch_enabled', False) else 'all',
                      'label': branch_label}
    return data


@_report
def balance_sheet_view(request):
    branches, label = report_branches(request)
    return _scoped_report(request, reports.balance_sheet(_date_param(request, 'as_of'), branches), label)


@_report
def general_ledger_view(request):
    acc = get_object_or_404(ChartOfAccount.all_objects, pk=request.query_params.get('account'))
    branches, label = report_branches(request)
    return _scoped_report(request, reports.general_ledger(acc, _date_param(request, 'date_from'),
                                                          _date_param(request, 'date_to'), branches), label)


@_report
def ledger_register_view(request):
    p = request.query_params
    sources = [s for s in (p.get('source') or '').split(',') if s.strip()]
    branches, label = report_branches(request)
    return _scoped_report(request, reports.ledger_register(
        _date_param(request, 'date_from'), _date_param(request, 'date_to'), branches, sources=sources,
        services_only=p.get('services') in ('1', 'true'), search=p.get('search') or ''), label)


def report_branches(request):
    """(branch scope, label) for every financial read: reports, ledger lines, the journal register.

    The scope is what reports.by_branch takes: None = every branch, else a list of branch ids.
    Multi-Branch ON → the Cashbook rules (_cashbook_branches): no ?branch= or ?branch=all means
    *the caller's permitted branches* (every branch only for unrestricted users), a branch the
    caller may not use is 403 and an unknown one 400 — so leaving the parameter out can never
    widen what a branch-restricted user sees. Multi-Branch OFF → no restriction applies (single-
    branch install); an explicit ?branch= still filters, as these reports always did."""
    if getattr(request, 'multi_branch_enabled', False):
        return _cashbook_branches(request)
    wanted = (request.query_params.get('branch') or 'all').strip()
    if wanted == 'all':
        return None, 'All branches'
    from apps.company.models import Branch
    try:
        branch = Branch.objects.filter(pk=wanted).first()
    except (DjangoValidationError, ValueError):
        branch = None
    if branch is None:
        raise AccountingError('Unknown branch.')
    return [str(branch.pk)], branch.name


def _report_branch_label(request, label):
    return {'id': (request.query_params.get('branch') or 'all').strip(), 'label': label}


def _scoped_report(request, data, label):
    """Attach the branch scope a report was computed for (dict reports only)."""
    if isinstance(data, dict):
        data['branch'] = _report_branch_label(request, label)
    return data


def viewset_branches(request):
    """report_branches for a DRF viewset: an unknown branch answers 400 instead of 500."""
    from rest_framework.exceptions import ValidationError
    try:
        return report_branches(request)
    except AccountingError as exc:
        raise ValidationError({'error': error_text(exc)})


def require_all_branches(request):
    """Company-wide accounting tools (integration monitoring, reconciliation) total every branch's
    ledger; a branch-restricted user may not read them."""
    from apps.common.branch_context import get_allowed_branch_ids
    from rest_framework.exceptions import PermissionDenied
    if getattr(request, 'multi_branch_enabled', False) and get_allowed_branch_ids(request) is not None:
        raise PermissionDenied('This company-wide accounting view needs access to every branch.')


def authorized_write_branch(request, branch_id):
    """The branch a manual voucher may be posted into: None when none was given (callers keep their
    own default), else the branch — 400 if unknown, 403 if the caller may not use it."""
    if not branch_id:
        return None
    from apps.common.branch_context import get_allowed_branch_ids
    from apps.company.models import Branch
    from rest_framework.exceptions import PermissionDenied
    try:
        branch = Branch.objects.filter(pk=branch_id).first()
    except (DjangoValidationError, ValueError):
        branch = None
    if branch is None:
        raise AccountingError('Unknown branch.')
    allowed = get_allowed_branch_ids(request) if getattr(request, 'multi_branch_enabled', False) else None
    if allowed is not None and str(branch.pk) not in allowed:
        raise PermissionDenied('You do not have access to the selected branch.')
    return branch


def _cashbook_branches(request):
    """(branch ids the Cashbook may read or None for every branch, label). Single-branch mode
    reads everything; a user limited to some branches never gets rows from the others."""
    from rest_framework.exceptions import PermissionDenied
    from apps.common.branch_context import get_allowed_branch_ids
    from apps.company.models import Branch

    if not getattr(request, 'multi_branch_enabled', False):
        return None, 'All branches'
    allowed = get_allowed_branch_ids(request)
    wanted = (request.query_params.get('branch') or 'all').strip()
    if wanted == 'all':
        if allowed is None:
            return None, 'All branches'
        return sorted(allowed), 'All permitted branches'
    try:
        branch = Branch.objects.filter(pk=wanted).first()
    except (ValueError, DjangoValidationError):
        branch = None
    if branch is None:
        raise AccountingError('Unknown branch.')
    if allowed is not None and str(branch.pk) not in allowed:
        raise PermissionDenied('You do not have access to the selected branch.')
    return [str(branch.pk)], branch.name


@_report
def cashbook_accounts_view(request):
    return {'accounts': cashbook.cash_accounts()}


@_report
def cashbook_view(request):
    p = request.query_params
    wanted = (p.get('account') or '').strip()
    if wanted == 'all':
        account_ids = [a['id'] for a in cashbook.cash_accounts()]
        if not account_ids:
            raise AccountingError('No cash accounts in the Chart of Accounts.')
    else:
        wanted = wanted or cashbook.default_cash_account_id()
        if not wanted:
            raise AccountingError('No cash accounts in the Chart of Accounts.')
        try:
            uuid.UUID(str(wanted))
        except ValueError:
            raise AccountingError('Select a valid cash account.')
        account_ids = [wanted]
    branch_ids, branch_label = _cashbook_branches(request)
    try:
        data = cashbook.cashbook(
            account_ids, all_accounts=wanted == 'all', date_from=_date_param(request, 'date_from'),
            date_to=_date_param(request, 'date_to'), branch_ids=branch_ids, search=p.get('search') or '',
            show_reversed=p.get('show_reversed') in ('1', 'true'), page=_int(p.get('page'), 1),
            page_size=_int(p.get('page_size'), 100), export=p.get('export') in ('1', 'true'))
    except cashbook.CashbookError as exc:
        raise AccountingError(str(exc))
    data['branch'] = {'id': (p.get('branch') or 'all') if getattr(request, 'multi_branch_enabled', False) else 'all',
                      'label': branch_label}
    return data


@_report
def daybook_view(request):
    p = request.query_params
    today = timezone.localdate()
    date_from = _date_param(request, 'date_from', today)
    date_to = _date_param(request, 'date_to', date_from)
    if (date_to - date_from).days > 366:
        raise AccountingError('The Day Book covers at most one year at a time. Narrow the dates.')
    split = lambda name: [v.strip() for v in (p.get(name) or '').split(',') if v.strip()]  # noqa: E731
    branch_ids, branch_label = _cashbook_branches(request)
    try:
        data = daybook.daybook(
            date_from, date_to, branch_ids=branch_ids, search=p.get('search') or '',
            kinds=split('kind'), modes=split('mode'), show_reversed=p.get('show_reversed') in ('1', 'true'),
            page=_int(p.get('page'), 1), page_size=_int(p.get('page_size'), 100),
            export=p.get('export') in ('1', 'true'))
    except daybook.DayBookError as exc:
        raise AccountingError(str(exc))
    data['branch'] = {'id': (p.get('branch') or 'all') if getattr(request, 'multi_branch_enabled', False) else 'all',
                      'label': branch_label}
    return data


@_report
def voucher_report_view(request):
    """Accounts → Reports → Payment / Receipt / Contra / Journal Voucher Report (?voucher=PV|RV|CV|JV)."""
    p = request.query_params
    today = timezone.localdate()
    date_from = _date_param(request, 'date_from', today.replace(day=1))
    date_to = _date_param(request, 'date_to', today)
    if (date_to - date_from).days > 366:
        raise AccountingError('A voucher report covers at most one year at a time. Narrow the dates.')
    branch_ids, branch_label = _cashbook_branches(request)
    try:
        data = voucher_report.voucher_report(
            p.get('voucher'), date_from, date_to, branch_ids=branch_ids, search=p.get('search') or '',
            status=p.get('status') or '', origin=p.get('origin') or 'all',
            modes=[v.strip() for v in (p.get('mode') or '').split(',') if v.strip()],
            account=_uuid_or_none(p.get('account')),
            page=_int(p.get('page'), 1), page_size=_int(p.get('page_size'), 100),
            export=p.get('export') in ('1', 'true'))
    except voucher_report.VoucherReportError as exc:
        raise AccountingError(str(exc))
    data['branch'] = {'id': (p.get('branch') or 'all') if getattr(request, 'multi_branch_enabled', False) else 'all',
                      'label': branch_label}
    return data


@_report
def recent_vouchers_view(request):
    """The latest vouchers by entry time, whatever date they carry (?voucher=RV&limit=25): the list under
    the voucher entry screens of both accounting modules (the report above is Accounts only)."""
    p = request.query_params
    try:
        return voucher_report.recent_vouchers(p.get('voucher'), _int(p.get('limit'), 25), _cashbook_branches(request)[0])
    except voucher_report.VoucherReportError as exc:
        raise AccountingError(str(exc))


@_report
def voucher_print_view(request, pk=None):
    """One Payment / Receipt / Contra / Journal voucher, ready to print (bank details masked).
    By id (voucher-print/<id>/) or ?number=PV-2026-00012. Shared by Finance and Accounts."""
    from rest_framework.exceptions import PermissionDenied
    try:
        data = voucher_report.voucher_print(pk=pk, number=request.query_params.get('number'))
    except voucher_report.VoucherReportError as exc:
        raise AccountingError(str(exc))
    branch_ids, _ = _cashbook_branches(request)
    if branch_ids is not None and data.get('branch_id') and data['branch_id'] not in branch_ids:
        raise PermissionDenied('You do not have access to this voucher\'s branch.')
    data['print_settings'] = voucher_print_settings()
    return data


VOUCHER_PRINT_FIELDS = ('payee', 'amount_in_words', 'pay_mode', 'bank_name', 'account_holder', 'account_number',
                        'ifsc_code', 'branch_name', 'reference', 'narration', 'accounts', 'bills', 'prepared_by',
                        'signature')


def voucher_print_settings():
    """Which fields the voucher print shows (Settings → voucher print options). All on by default;
    the account number is only ever printed masked."""
    from apps.company.models import BusinessSettings
    stored = (BusinessSettings.load().preferences or {}).get('voucher_print') or {}
    return {f: bool(stored.get(f, True)) for f in VOUCHER_PRINT_FIELDS}


@api_view(['GET', 'PUT'])
@permission_classes([FinancePermission])
def voucher_print_settings_view(request):
    if request.method == 'GET':
        return Response(voucher_print_settings())
    from .permissions import FINANCE_ADMIN_ROLES, user_role
    if user_role(request.user) not in FINANCE_ADMIN_ROLES:
        return Response({'detail': 'Only Super Admin, Administrator or Accountant can change the voucher print.'},
                        status=403)
    from apps.company.models import BusinessSettings
    data = request.data if isinstance(request.data, dict) else {}
    settings_row = BusinessSettings.load()
    prefs = dict(settings_row.preferences or {})
    current = voucher_print_settings()
    prefs['voucher_print'] = {f: bool(data.get(f, current[f])) for f in VOUCHER_PRINT_FIELDS}
    settings_row.preferences = prefs
    settings_row.save(update_fields=['preferences'])
    audit('VOUCHER_PRINT_SETTINGS', 'settings', '', 'Voucher print options changed', after=prefs['voucher_print'],
          user=request.user)
    return Response(prefs['voucher_print'])


# ---------------------------------------------------------------------------
# Accounts → Transaction Report (transactions.py): every cash & bank movement
# ---------------------------------------------------------------------------

@_report
def transaction_report_view(request):
    p = request.query_params
    today = timezone.localdate()
    date_from = _date_param(request, 'date_from', today.replace(day=1))
    date_to = _date_param(request, 'date_to', today)
    if (date_to - date_from).days > 366:
        raise AccountingError('The transaction report covers at most one year at a time. Narrow the dates.')
    branch_ids, branch_label = _cashbook_branches(request)
    split = lambda v: [x.strip().upper() for x in (v or '').split(',') if x.strip()]  # noqa: E731
    try:
        data = transactions.report(
            date_from, date_to, branch_ids=branch_ids, channel=p.get('channel') or 'all',
            account_id=_uuid_or_none(p.get('account')), direction=p.get('direction') or '',
            modes=split(p.get('mode')), kinds=split(p.get('kind')), origin=p.get('origin') or 'all',
            search=p.get('search') or '', show_reversed=p.get('show_reversed') in ('1', 'true'),
            page=_int(p.get('page'), 1), page_size=_int(p.get('page_size'), 100),
            export=p.get('export') in ('1', 'true'))
    except transactions.TransactionReportError as exc:
        raise AccountingError(str(exc))
    data['branch'] = _branch_label(request, branch_label)
    return data


@_report
def transaction_options_view(request):
    return transactions.options()


@_report
def transaction_stamp_view(request):
    return {'stamp': transactions.stamp()}


@api_view(['PUT', 'PATCH'])
@permission_classes([FinancePermission])
def transaction_detail_view(request, journal_id, account_id):
    """Reference / UTR, mode, value date and remarks of one cash or bank movement (tracking only)."""
    journal = get_object_or_404(JournalEntry, pk=journal_id)
    if not _check_branch_access(request, journal.branch_id):
        return _error('You do not have access to this entry.', status.HTTP_403_FORBIDDEN)
    account = get_object_or_404(ChartOfAccount.all_objects.select_related('account_group'), pk=account_id)
    ser = bankbook.EntryDetailSerializer(data=request.data, partial=True)
    ser.is_valid(raise_exception=True)
    try:
        with transaction.atomic():
            d = transactions.save_detail(journal, account, ser.validated_data, user=request.user)
    except AccountingError as exc:
        return _error(exc)
    return Response({'reference': d.reference, 'mode': d.mode, 'value_date': d.value_date, 'remarks': d.remarks})


def _accounts_report(request, fn, *args, max_days=366, dated=True, **kwargs):
    """Shared plumbing of the Accounts → Reports endpoints: dates (default this month), the
    branch scope, paging / export, and the report's own errors as 400s."""
    p = request.query_params
    today = timezone.localdate()
    if dated:
        date_from = _date_param(request, 'date_from', today.replace(day=1))
        date_to = _date_param(request, 'date_to', today)
        if (date_to - date_from).days > max_days:
            raise AccountingError('A report covers at most one year at a time. Narrow the dates.')
    else:
        date_from, date_to = _date_param(request, 'date_from'), _date_param(request, 'date_to')
    branch_ids, branch_label = _cashbook_branches(request)
    try:
        data = fn(*args, date_from=date_from, date_to=date_to, branch_ids=branch_ids, search=p.get('search') or '',
                  page=_int(p.get('page'), 1), page_size=_int(p.get('page_size'), 100),
                  export=p.get('export') in ('1', 'true'), **kwargs)
    except accounts_reports.AccountsReportError as exc:
        raise AccountingError(str(exc))
    data['branch'] = {'id': (p.get('branch') or 'all') if getattr(request, 'multi_branch_enabled', False) else 'all',
                      'label': branch_label}
    return data


@_report
def expense_report_view(request):
    """Accounts → Reports → Expense Report."""
    p = request.query_params
    return _accounts_report(request, accounts_reports.expense_report, bucket=p.get('bucket') or '',
                            group=p.get('group') or '', account=_uuid_or_none(p.get('account')))


@_report
def outstanding_report_view(request, side):
    """Accounts → Reports → Customer Outstanding (receivable) / Supplier Outstanding (payable).
    Dues are as on today; date_from / date_to (optional) narrow by bill date."""
    p = request.query_params
    return _accounts_report(request, accounts_reports.outstanding_report, side, dated=False,
                            kind=p.get('kind') or '', aging=p.get('aging') or '',
                            overdue_only=p.get('overdue') in ('1', 'true'))


@_report
def accounts_activity_view(request):
    """Accounts → Reports → Accounts Activity (?view=register|accounts)."""
    p = request.query_params
    if p.get('view') == 'accounts':
        return _accounts_report(request, accounts_reports.account_activity, account_type=p.get('account_type') or '',
                                include_zero=p.get('include_zero') in ('1', 'true'))
    return _accounts_report(request, accounts_reports.activity_register,
                            voucher_types=[v.strip() for v in (p.get('voucher_type') or '').split(',') if v.strip()],
                            origin=p.get('origin') or 'all', status=p.get('status') or '',
                            account=_uuid_or_none(p.get('account')))


def _uuid_or_none(value):
    if not value:
        return None
    try:
        return uuid.UUID(str(value))
    except ValueError:
        raise AccountingError('account must be a valid id.')


def _int(value, default):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


@_report
def account_balances_view(request):
    branches, _label = report_branches(request)
    return reports.account_balances(_date_param(request, 'as_of'), branches)


@_report
def source_breakdown_view(request):
    branches, _label = report_branches(request)
    return reports.source_breakdown(_date_param(request, 'date_from'), _date_param(request, 'date_to'), branches)


# ---------------------------------------------------------------------------
# Financial → Statements (statements.py): every book in one shape, on screen or as .xlsx
# ---------------------------------------------------------------------------

@_report
def statement_options_view(request):
    return statements.options()


@_report
def statement_parties_view(request):
    """GET statements/parties/?kind=supplier|dealer|customer&q= — the Party Statement picker
    (at most 50 per kind; suppliers / dealers show their ledger head)."""
    from django.db.models import Q as _Q
    from .account_statement import PARTY_LABELS, party_models
    from .settlements import _ORDER, _SEARCH_FIELDS
    kind = (request.query_params.get('kind') or '').strip().lower()
    text = (request.query_params.get('q') or '').strip()
    kinds = [kind] if kind in PARTY_LABELS else list(PARTY_LABELS)
    out = []
    for k in kinds:
        model = party_models()[k]
        qs = model.objects.all()
        if k != 'customer':
            qs = qs.select_related('ledger_account')
        if text:
            q = _Q()
            for f in _SEARCH_FIELDS[k]:
                q |= _Q(**{f'{f}__icontains': text})
            qs = qs.filter(q)
        for p in qs.order_by(_ORDER[k])[:50]:
            code = {'customer': 'patient_code', 'dealer': 'dealer_code', 'supplier': 'supplier_code'}[k]
            name = p.business_name if k == 'dealer' else p.name
            acc = getattr(p, 'ledger_account', None) if k != 'customer' else None
            out.append({'kind': k, 'kind_label': PARTY_LABELS[k], 'id': str(p.pk), 'code': getattr(p, code) or '',
                        'name': name, 'phone': p.phone or '',
                        'ledger_account_id': str(acc.pk) if acc is not None else None,
                        'ledger_account': f"{acc.code} {acc.name}" if acc is not None else ''})
    return {'results': out}


@api_view(['GET'])
@permission_classes([FinancePermission])
def statement_view(request):
    """GET /financial/statements/?type=...&from_date=&to_date=&account_id=... (&format=xlsx)."""
    p = request.query_params
    try:
        date_from = _date_param(request, 'from_date') or _date_param(request, 'date_from')
        date_to = _date_param(request, 'to_date') or _date_param(request, 'date_to') or timezone.localdate()
        if (p.get('all_time') or '').lower() in ('1', 'true', 'yes'):
            # All Time: from the very first posting to the last one, future-dated included.
            from django.db.models import Max
            date_from = None
            last = JournalEntry.objects.aggregate(d=Max('date'))['d']
            date_to = max(filter(None, (last, timezone.localdate())))
        branch_ids, branch_label = _cashbook_branches(request)
        data = statements.build(p.get('type'), p, date_from=date_from, date_to=date_to, branch_ids=branch_ids)
    except (AccountingError, ValueError) as exc:
        return _error(exc)
    data['branch'] = _branch_label(request, branch_label)
    if (p.get('export') or '').lower() == 'xlsx':  # not ?format= (DRF's renderer override)
        from django.http import HttpResponse
        from apps.company.store_profile import get_company
        company = get_company()
        name = (company.display_name or company.name) if company else ''
        resp = HttpResponse(statements.to_xlsx(data, name),
                            content_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        resp['Content-Disposition'] = f'attachment; filename="{data["type"]}_{data["date_from"] or ""}_{data["date_to"] or ""}.xlsx"'
        return resp
    return Response(data)


# ---------------------------------------------------------------------------
# Accounting integration (administration & monitoring)
# ---------------------------------------------------------------------------

@_report
def integration_status_view(request):
    require_all_branches(request)  # company-wide ledger totals
    return integration.integration_status()


@_report
def catalog_view(request):
    return {'sources': [{'key': k, 'label': v[0], 'rule': v[1]} for k, v in SOURCES.items()],
            'roles': [{'role': k, 'label': v[0], 'default_code': v[1], 'allowed_types': list(v[2]), 'description': v[3]}
                      for k, v in ROLES.items()]}


class AccountMappingViewSet(CompanyWideAccountingMixin, FinanceViewSetMixin, viewsets.ModelViewSet):
    serializer_class = AccountMappingSerializer
    http_method_names = ['get', 'post', 'patch', 'delete', 'head', 'options']

    def get_queryset(self):
        qs = AccountMapping.objects.select_related('account', 'branch').order_by('role', '-effective_from')
        from apps.common.branch_context import get_allowed_branch_ids, is_branch_restricted
        if is_branch_restricted(self.request):
            # Company-wide mappings plus those of the caller's own branches.
            qs = qs.filter(Q(branch__isnull=True) | Q(branch_id__in=list(get_allowed_branch_ids(self.request))))
        if self.request.query_params.get('role'):
            qs = qs.filter(role=self.request.query_params['role'])
        if not self.request.query_params.get('include_inactive'):
            qs = qs.filter(is_active=True)
        return qs

    @action(detail=False, methods=['get'])
    def roles(self, request):
        wanted = request.query_params.get('branch')
        if wanted:
            from apps.common.branch_context import resolve_requested_branch
            resolve_requested_branch(request, wanted)  # 400 unknown / 403 not permitted
        return Response(role_status(_branch(wanted)))

    @action(detail=False, methods=['post'])
    def validate(self, request):
        from .mapping import mapping_problems
        acc = ChartOfAccount.objects.select_related('account_group').filter(pk=request.data.get('account')).first()
        problems = mapping_problems(request.data.get('role'), acc)
        return Response({'valid': not problems, 'problems': problems})

    def create(self, request, *args, **kwargs):
        ser = self.get_serializer(data=request.data)
        ser.is_valid(raise_exception=True)
        d = ser.validated_data
        try:
            m = save_mapping(role=d['role'], account=d['account'], branch=d.get('branch'),
                             effective_from=d.get('effective_from'), notes=d.get('notes', ''), user=request.user)
        except AccountingError as exc:
            return _error(exc)
        return Response(AccountMappingSerializer(m).data, status=status.HTTP_201_CREATED)

    def partial_update(self, request, *args, **kwargs):
        m = self.get_object()
        acc = ChartOfAccount.objects.select_related('account_group').filter(pk=request.data.get('account', m.account_id)).first()
        try:
            m = save_mapping(role=m.role, account=acc, branch=m.branch, effective_from=m.effective_from,
                             notes=request.data.get('notes', m.notes), user=request.user, mapping=m)
        except AccountingError as exc:
            return _error(exc)
        return Response(AccountMappingSerializer(m).data)

    def destroy(self, request, *args, **kwargs):
        m = self.get_object()
        deactivate_mapping(m, user=request.user)
        return Response(AccountMappingSerializer(m).data)


class PostingFailureViewSet(CompanyWideAccountingMixin, FinanceViewSetMixin, viewsets.ReadOnlyModelViewSet):
    """The posting-failure queue is company-wide (its rows name every branch's documents and
    amounts) and retrying books journals: unrestricted users only (P1 Task 1)."""
    serializer_class = PostingFailureSerializer
    company_wide_reads = True

    def get_queryset(self):
        qs = PostingFailure.objects.select_related('resolved_by')
        st = self.request.query_params.get('status', 'OPEN')
        if st != 'ALL':
            qs = qs.filter(status=st)
        return qs

    @action(detail=True, methods=['post'])
    def retry(self, request, pk=None):
        failure = self.get_object()
        result = integration.retry_failure(failure, user=request.user)
        failure.refresh_from_db()
        return Response({'result': result, 'failure': PostingFailureSerializer(failure).data})

    @action(detail=False, methods=['post'], url_path='retry-all')
    def retry_all(self, request):
        results = [integration.retry_failure(f, user=request.user) for f in PostingFailure.objects.filter(status='OPEN')[:200]]
        return Response({'retried': len(results), 'succeeded': sum(1 for r in results if r.get('outcome') != 'failed')})

    @action(detail=True, methods=['post'])
    def ignore(self, request, pk=None):
        failure = self.get_object()
        if not (request.data.get('reason') or '').strip():
            return _error('Give a reason for ignoring this failure.')
        failure.status, failure.resolved_at, failure.resolved_by = 'IGNORED', timezone.now(), request.user
        failure.save(update_fields=['status', 'resolved_at', 'resolved_by', 'updated_at'])
        audit('POSTING_FAILURE_IGNORED', 'posting_failure', failure.pk, request.data['reason'][:200], user=request.user)
        return Response(PostingFailureSerializer(failure).data)


def _source_key(request):
    key = request.data.get('source_key') or request.query_params.get('source_key')
    if key not in SOURCES:
        raise AccountingError(f"Unknown source '{key}'. Expected one of: {', '.join(SOURCES)}.")
    return key


@api_view(['GET'])
@permission_classes([FinancePermission])
def preview_view(request):
    require_all_branches(request)  # dry-runs any document's posting, whatever its branch
    try:
        return Response(integration.preview(_source_key(request), request.query_params.get('id')))
    except (AccountingError, ValueError) as exc:
        return _error(exc)


@api_view(['GET'])
@permission_classes([FinancePermission])
def reconciliation_view(request):
    require_all_branches(request)  # company-wide trial balance and sub-ledgers
    try:
        df, dt = _date_param(request, 'date_from'), _date_param(request, 'date_to')
        keys = [_source_key(request)] if request.query_params.get('source_key') else list(SOURCES)
        return Response({
            'sources': [integration.reconcile_source(k, df, dt) for k in keys],
            'subledgers': integration.subledger_reconciliation(),
            'trial_balance': {k: v for k, v in reports.trial_balance().items() if k != 'rows'},
        })
    except AccountingError as exc:
        return _error(exc)


@api_view(['POST'])
@permission_classes([FinancePermission])
def backfill_view(request):
    require_all_branches(request)  # posts every branch's historic documents
    try:
        key = _source_key(request)
        df = reports.parse_date(request.data.get('date_from'))
        dt = reports.parse_date(request.data.get('date_to'))
        dry_run = request.data.get('dry_run', True) not in (False, 'false', 0, '0')
        return Response({'source_key': key, 'dry_run': dry_run,
                         'rows': integration.backfill(key, df, dt, dry_run=dry_run, user=request.user)})
    except (AccountingError, ValueError) as exc:
        return _error(exc)


@api_view(['POST'])
@permission_classes([FinancePermission])
def opening_balances_view(request):
    require_all_branches(request)  # company-wide opening journal
    try:
        return Response({'results': post_opening_balances(user=request.user, as_of=reports.parse_date(request.data.get('as_of')),
                                                          account_ids=request.data.get('account_ids') or None)})
    except (AccountingError, ValueError) as exc:
        return _error(exc)


@api_view(['POST'])
@permission_classes([FinancePermission])
def recompute_balances_view(request):
    require_all_branches(request)  # rewrites the company-wide balance cache
    changed = recompute_balance_cache()
    audit('BALANCES_RECOMPUTED', 'account', '', f"{changed} cached balance(s) corrected", user=request.user)
    return Response({'corrected': changed})


@api_view(['GET', 'PATCH'])
@permission_classes([FinancePermission])
def policy_view(request):
    policy = AccountingPolicy.get()
    if request.method == 'GET':
        return Response(AccountingPolicySerializer(policy).data)
    require_all_branches(request)  # one policy for every branch
    before = AccountingPolicySerializer(policy).data
    ser = AccountingPolicySerializer(policy, data=request.data, partial=True)
    ser.is_valid(raise_exception=True)
    ser.save()
    audit('POLICY_CHANGED', 'policy', 1, 'Accounting policy updated', before=dict(before), after=dict(ser.data), user=request.user)
    return Response(ser.data)


class FiscalPeriodViewSet(CompanyWideAccountingMixin, FinanceViewSetMixin, viewsets.ModelViewSet):
    queryset = FiscalPeriod.objects.select_related('closed_by').all()
    serializer_class = FiscalPeriodSerializer

    def perform_create(self, serializer):
        p = serializer.save()
        audit('PERIOD_CREATED', 'fiscal_period', p.pk, f"{p.name} {p.start_date}–{p.end_date}", user=self.request.user)

    def destroy(self, request, *args, **kwargs):
        p = self.get_object()
        if p.status == 'CLOSED':
            return _error('Re-open the period before deleting it.')
        p.hard_delete()
        audit('PERIOD_DELETED', 'fiscal_period', '', p.name, user=request.user)
        return Response(status=status.HTTP_204_NO_CONTENT)

    @action(detail=True, methods=['post'])
    def close(self, request, pk=None):
        p = self.get_object()
        drafts = JournalEntry.objects.filter(status__in=('DRAFT', 'PENDING_APPROVAL'), date__range=(p.start_date, p.end_date)).count()
        failures = PostingFailure.objects.filter(status='OPEN').count()
        if (drafts or failures) and not request.data.get('force'):
            return _error(f"{drafts} draft voucher(s) in this period and {failures} open posting failure(s). "
                          f"Resolve them first or pass force to close anyway.", status.HTTP_409_CONFLICT)
        p.status, p.closed_at, p.closed_by = 'CLOSED', timezone.now(), request.user
        p.save(update_fields=['status', 'closed_at', 'closed_by', 'updated_at'])
        audit('PERIOD_CLOSED', 'fiscal_period', p.pk, p.name, user=request.user)
        return Response(FiscalPeriodSerializer(p).data)

    @action(detail=True, methods=['post'])
    def reopen(self, request, pk=None):
        if user_role(request.user) not in FINANCE_OVERRIDE_ROLES:
            return _error('Only an Administrator can re-open a closed period.', status.HTTP_403_FORBIDDEN)
        p = self.get_object()
        p.status, p.closed_at, p.closed_by = 'OPEN', None, None
        p.save(update_fields=['status', 'closed_at', 'closed_by', 'updated_at'])
        audit('PERIOD_REOPENED', 'fiscal_period', p.pk, p.name, user=request.user)
        return Response(FiscalPeriodSerializer(p).data)


class FinancialAuditLogViewSet(CompanyWideAccountingMixin, FinanceViewSetMixin, viewsets.ReadOnlyModelViewSet):
    """Company-wide trail with before/after amounts of every branch: unrestricted users only."""
    serializer_class = FinancialAuditLogSerializer
    company_wide_reads = True

    def get_queryset(self):
        qs = FinancialAuditLog.objects.all()
        if self.request.query_params.get('object_type'):
            qs = qs.filter(object_type=self.request.query_params['object_type'])
        return qs[:1000] if 'page' not in self.request.query_params else qs


# ---------------------------------------------------------------------------
# Bill-to-bill settlement (Receipt / Payment Voucher "Bill to Bill" mode) — see settlements.py
# ---------------------------------------------------------------------------

@_report
def settlement_parties_view(request):
    p = request.query_params
    voucher = (p.get('voucher') or 'RV').upper()
    if voucher not in settlements.PARTY_KINDS:
        raise AccountingError("voucher must be RV or PV.")
    kind = p.get('kind') or None
    if kind and kind not in settlements.PARTY_KINDS[voucher]:
        raise AccountingError(f"'{kind}' is not a party type for {voucher}.")
    try:
        limit = int(p.get('limit') or 50)
    except ValueError:
        raise AccountingError('limit must be a number.')
    return settlements.search_parties(voucher, p.get('search') or '', kind=kind,
                                      only_due=p.get('only_due') in ('1', 'true'), limit=limit,
                                      date_from=_date_param(request, 'date_from'), date_to=_date_param(request, 'date_to'),
                                      branch_ids=settlement_branches(request))


@_report
def settlement_due_bills_view(request):
    p = request.query_params
    kind = p.get('party_kind')
    if kind not in ('customer', 'dealer', 'supplier'):
        raise AccountingError('party_kind must be customer, dealer or supplier.')
    try:
        import uuid
        party = uuid.UUID(str(p.get('party')))
    except (ValueError, TypeError):
        raise AccountingError('party must be a valid id.')
    bills = settlements.open_bills(kind, party_ids=[party], date_from=_date_param(request, 'date_from'),
                                   date_to=_date_param(request, 'date_to'),
                                   branch_ids=settlement_branches(request)).get(party, [])
    money_fields = ('total', 'paid', 'due', 'returned', 'adjusted')
    total_due = sum((settlements.money(b['due']) for b in bills), settlements.ZERO)
    bills = [{k: (str(v) if k in money_fields else v) for k, v in b.items()} for b in bills]
    body = {'party_kind': kind, 'party': str(party), 'bills': bills, 'total_due': str(total_due)}
    # Unapplied supplier credits (returns beyond their bill, advances, plain payments to the
    # ledger) / customer advances: what can be set off against these bills.
    from .supplier_credits import serialize_credit
    row = settlements._party_models()[kind].objects.filter(pk=party).first()
    credits = _party_credits(kind)(row, branch_ids=settlement_branches(request)) if row else []
    credits = [c for c in credits if c['available'] > 0]
    available = sum((c['available'] for c in credits), settlements.ZERO)
    body.update(credits=[serialize_credit(c) for c in credits], available_credit=str(available),
                net_due=str(total_due - available))
    return body


def settlement_branches(request):
    """Bills a settlement may list or settle: None (every branch) for unrestricted callers and
    single-branch installs, else the caller's permitted branch ids. Bills without a branch are
    left out for a restricted user, like every other branch-scoped read (P1-Q2)."""
    from apps.common.branch_context import get_allowed_branch_ids, is_branch_restricted
    return sorted(get_allowed_branch_ids(request)) if is_branch_restricted(request) else None


def _settlement_input(request, voucher):
    ser = settlements.SettlementInputSerializer(data=request.data)
    ser.is_valid(raise_exception=True)
    data = ser.validated_data
    if data['party_kind'] not in settlements.PARTY_KINDS[voucher]:
        raise AccountingError(f"A {'Receipt' if voucher == 'RV' else 'Payment'} Voucher cannot settle {data['party_kind']} bills.")
    _check_voucher_date(data['date'], request.user)
    return data


@api_view(['POST'])
@permission_classes([FinancePermission])
def settlement_receipt_view(request):
    try:
        result, created = settlements.post_bill_receipt(_settlement_input(request, 'RV'), user=request.user,
                                                       branch=_request_branch(request),
                                                       branch_ids=settlement_branches(request))
    except AccountingError as exc:
        return _error(exc)
    return Response(dict(result, duplicate=not created), status=status.HTTP_201_CREATED if created else status.HTTP_200_OK)


@api_view(['POST'])
@permission_classes([FinancePermission])
def settlement_payment_view(request):
    try:
        entry, created = settlements.post_bill_payment(_settlement_input(request, 'PV'), user=request.user,
                                                      branch=_request_branch(request),
                                                      branch_ids=settlement_branches(request))
    except AccountingError as exc:
        return _error(exc)
    return Response(dict(JournalEntrySerializer(entry).data, duplicate=not created),
                    status=status.HTTP_201_CREATED if created else status.HTTP_200_OK)


@api_view(['POST'])
@permission_classes([FinancePermission])
def settlement_batch_view(request, voucher):
    """Several parties settled together (Bill to Bill with more than one party ticked)."""
    voucher = voucher.upper()
    if voucher not in settlements.PARTY_KINDS:
        return _error('voucher must be RV or PV.')
    ser = settlements.BatchInputSerializer(data=request.data)
    ser.is_valid(raise_exception=True)
    try:
        items = ser.validated_data['settlements']
        for data in items:
            if data['party_kind'] not in settlements.PARTY_KINDS[voucher]:
                raise AccountingError(f"A {'Receipt' if voucher == 'RV' else 'Payment'} Voucher cannot settle {data['party_kind']} bills.")
            _check_voucher_date(data['date'], request.user)
        results, duplicate = settlements.post_bill_batch(voucher, items, user=request.user,
                                                         branch=_request_branch(request),
                                                         branch_ids=settlement_branches(request))
    except AccountingError as exc:
        return _error(exc)
    if voucher == 'PV':
        results = JournalEntrySerializer(results, many=True).data
    return Response({'results': results, 'duplicate': duplicate},
                    status=status.HTTP_200_OK if duplicate else status.HTTP_201_CREATED)


def _party_credits(kind):
    from .customer_credits import customer_credits
    from .dealer_credits import dealer_credits
    from .supplier_credits import supplier_credits
    return {'dealer': dealer_credits, 'customer': customer_credits, 'supplier': supplier_credits}[kind]


@_report
def supplier_credits_view(request):
    """GET settlements/supplier-credits/?party=<id>[&party_kind=dealer|customer][&all=1] — a supplier's
    credits (purchase returns beyond their bill, advances, plain payments to its ledger), or a
    customer's advances, with what is used / still available, plus the open bills: what
    the Adjust Credit dialog works from."""
    from .dealer_credits import open_dealer_bills
    from .supplier_credits import serialize_credit
    kind = request.query_params.get('party_kind') or 'supplier'
    if kind not in ('supplier', 'dealer', 'customer'):
        raise AccountingError('party_kind must be customer, dealer or supplier.')
    try:
        party = uuid.UUID(str(request.query_params.get('party')))
    except (ValueError, TypeError):
        raise AccountingError('party must be a valid id.')
    row = settlements._party_models()[kind].objects.filter(pk=party).first()
    if row is None:
        raise AccountingError(f"That {'supplier' if kind == 'supplier' else 'customer'} was not found.")
    scope = settlement_branches(request)
    credits = _party_credits(kind)(row, branch_ids=scope)
    if request.query_params.get('all') not in ('1', 'true'):
        credits = [c for c in credits if c['available'] > 0]
    bills = (open_dealer_bills(row, branch_ids=scope) if kind == 'dealer'
             else settlements.open_bills(kind, party_ids=[party], branch_ids=scope).get(party, []))
    who = settlements._party_row(kind, row)
    money_fields = ('total', 'paid', 'due', 'returned', 'adjusted')
    return {
        'party': str(party), 'party_kind': kind, 'name': who['name'], 'code': who['code'] or '',
        'credits': [serialize_credit(c) for c in credits],
        'available_credit': str(sum((c['available'] for c in credits), settlements.ZERO)),
        'bills': [{k: (str(v) if k in money_fields else v) for k, v in b.items()} for b in bills],
        'total_due': str(sum((b['due'] for b in bills), settlements.ZERO)),
    }


@api_view(['POST'])
@permission_classes([FinancePermission])
def credit_adjustment_view(request):
    """POST settlements/adjust/ — apply a supplier's credits / a customer's advances to
    their open bills (supplier_credits.py)."""
    from .supplier_credits import CreditAdjustmentSerializer, post_credit_adjustment
    ser = CreditAdjustmentSerializer(data=request.data)
    ser.is_valid(raise_exception=True)
    try:
        _check_voucher_date(ser.validated_data['date'], request.user)
        entry, created = post_credit_adjustment(ser.validated_data, user=request.user,
                                                branch=_request_branch(request),
                                                branch_ids=settlement_branches(request))
    except AccountingError as exc:
        return _error(exc)
    return Response(dict(JournalEntrySerializer(entry).data, duplicate=not created),
                    status=status.HTTP_201_CREATED if created else status.HTTP_200_OK)


# ---------------------------------------------------------------------------
# Bill-to-Bill Settlement Statement — see settlement_statement.py
# ---------------------------------------------------------------------------

def _xlsx_response(content, filename):
    from django.http import HttpResponse
    resp = HttpResponse(content, content_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    resp['Content-Disposition'] = f'attachment; filename="{filename}"'
    return resp


def _company_name():
    from apps.company.store_profile import get_company
    company = get_company()
    return (company.display_name or company.name) if company else ''


@api_view(['GET'])
@permission_classes([FinancePermission])
def settlement_statement_view(request):
    """GET /financial/settlements/statement/?voucher=RV|PV&party_kind=&party=&date_from=&date_to=
    &search=&status=POSTED|REVERSED (&export=xlsx): bill-to-bill vouchers with their payment
    source breakdown and the bills each one settled."""
    from . import settlement_statement as ss
    p = request.query_params
    try:
        voucher = (p.get('voucher') or '').upper() or None
        party_kind = p.get('party_kind') or None
        if party_kind and party_kind not in ('customer', 'dealer', 'supplier'):
            raise AccountingError('party_kind must be customer, dealer or supplier.')
        status_filter = (p.get('status') or '').upper() or None
        date_from, date_to = _date_param(request, 'date_from'), _date_param(request, 'date_to')
        data = ss.settlement_list(voucher=voucher, party_kind=party_kind, party_id=p.get('party') or None,
                                  date_from=date_from, date_to=date_to, search=p.get('search') or '',
                                  status=status_filter, branch_ids=settlement_branches(request))
    except (AccountingError, ValueError) as exc:
        return _error(exc)
    if (p.get('export') or '').lower() == 'xlsx':
        header = ['Voucher No', 'Type', 'Date', 'Party', 'Party Code', 'Payment Modes', 'Payment Detail', 'Total',
                  'On Account', 'Bill No', 'Bill Date', 'Bill Amount', 'Due Before', 'Settled', 'Remaining Due',
                  'Bill Status', 'Voucher Status']
        lines = []
        for r in data['results']:
            pay = '; '.join(f"{x['method']} {x['amount']}{' (' + x['detail'] + ')' if x['detail'] else ''}" for x in r['payments'])
            first = [r['number'], r['voucher'], r['date'], r['party_name'], r['party_code'], r['pay_modes'], pay,
                     r['total'], r['on_account']]
            if not r['bills']:
                lines.append(first + ['', '', '', '', '', '', '', r['status']])
            for i, b in enumerate(r['bills']):
                lines.append((first if i == 0 else [r['number']] + [''] * 8)
                             + [b['bill_number'], b['bill_date'], b['bill_total'], b['previous_due'], b['settled'],
                                b['remaining_due'], b['status'], r['status']])
        meta = [f"Period: {date_from or '…'} to {date_to or '…'}"]
        content = ss.to_xlsx('Bill-to-Bill Settlement Statement', meta, header, lines, _company_name(),
                             money_cols=(7, 8, 11, 12, 13, 14))
        return _xlsx_response(content, f"settlement_statement_{date_from or ''}_{date_to or ''}.xlsx")
    return Response(data)


@_report
def settlement_voucher_view(request):
    """GET /financial/settlements/voucher/?number=BR-…|PV-… or ?journal=<entry number>: one
    voucher's settlement breakdown ("View Settlement Breakdown")."""
    from . import settlement_statement as ss
    p = request.query_params
    number, journal = (p.get('number') or '').strip(), (p.get('journal') or '').strip()
    if not number and not journal:
        raise AccountingError('Give the voucher number or journal number.')
    data = ss.settlement_detail(number or None, journal or None, branch_ids=settlement_branches(request))
    if data is None:
        raise AccountingError(f"{number or journal} is not a bill-to-bill settlement voucher "
                              "(no bills were settled by it).")
    return data


@api_view(['GET'])
@permission_classes([FinancePermission])
def settlement_party_ledger_view(request):
    """GET /financial/settlements/party-ledger/?party_kind=&party=&date_from=&date_to= (&export=xlsx):
    a party's bills and receipts / payments with a running balance and bill ↔ voucher mapping."""
    from . import settlement_statement as ss
    p = request.query_params
    try:
        import uuid
        try:
            party = uuid.UUID(str(p.get('party')))
        except (ValueError, TypeError):
            raise AccountingError('party must be a valid id.')
        date_from, date_to = _date_param(request, 'date_from'), _date_param(request, 'date_to')
        data = ss.party_ledger(p.get('party_kind'), party, date_from, date_to, branch_ids=settlement_branches(request))
    except (AccountingError, ValueError) as exc:
        return _error(exc)
    if (p.get('export') or '').lower() == 'xlsx':
        header = ['Date', 'Type', 'Document No', 'Ref', 'Description', 'Bill Amount', 'Paid / Received', 'Balance Due',
                  'Settled By / Settles']
        lines = [['', 'OPENING', '', '', 'Opening balance', '', '', data['opening_balance'], '']]
        for r in data['rows']:
            link = r['settled_by'] if r['type'] == 'BILL' else r['settles']
            text = '; '.join(f"{x.get('number') or x.get('bill_number')} {x['amount']}" for x in link)
            lines.append([r['date'], r['type'], r['number'], r['ref'], r['description'], r['bill_amount'],
                          r['paid_amount'], r['balance'], text])
        lines.append(['', 'CLOSING', '', '', 'Closing balance', data['total_billed'], data['total_paid'],
                      data['closing_balance'], ''])
        party_label = f"{data['party']['name']} ({data['party']['code']})" if data['party']['code'] else data['party']['name']
        meta = [party_label, f"Period: {date_from or '…'} to {date_to or '…'}",
                f"Outstanding (open bills): {data['outstanding_bills']}"]
        content = ss.to_xlsx('Party Settlement Ledger', meta, header, lines, _company_name(), money_cols=(5, 6, 7))
        return _xlsx_response(content, f"party_ledger_{data['party']['code'] or 'party'}.xlsx")
    return Response(data)


# ---------------------------------------------------------------------------
# Cheque Register
# ---------------------------------------------------------------------------

@_report
def cheque_register_view(request):
    """GET /financial/cheques/ — cheques from Receipt / Payment Vouchers, filtered, with a summary."""
    p = request.query_params
    direction = (p.get('direction') or '').upper()
    if direction and direction not in ('RECEIVED', 'ISSUED'):
        raise AccountingError('direction must be RECEIVED or ISSUED.')
    statuses = [s for s in (p.get('status') or '').upper().split(',') if s]
    valid = {s for s, _ in Cheque.STATUS_CHOICES}
    if any(s not in valid for s in statuses):
        raise AccountingError(f"status must be one of {', '.join(sorted(valid))}.")
    if p.get('bank_account'):
        try:
            uuid.UUID(p['bank_account'])
        except ValueError:
            raise AccountingError('Select a valid bank account.')
    branch_ids, branch_label = _cashbook_branches(request)
    data = cheques.cheque_register(
        direction=direction, statuses=statuses, date_field=p.get('date_field') or 'cheque',
        date_from=_date_param(request, 'date_from'), date_to=_date_param(request, 'date_to'),
        search=p.get('search') or '', due=(p.get('due') or '').lower(), bank_account=p.get('bank_account') or '',
        voucher=p.get('voucher') or '', branch_ids=branch_ids, sort=p.get('sort') or 'due', page=_int(p.get('page'), 1),
        page_size=_int(p.get('page_size'), 100), export=p.get('export') in ('1', 'true'))
    data['branch'] = {'id': (p.get('branch') or 'all') if getattr(request, 'multi_branch_enabled', False) else 'all',
                      'label': branch_label}
    return data


@api_view(['GET', 'PATCH'])
@permission_classes([FinancePermission])
def cheque_detail_view(request, pk):
    cheque = get_object_or_404(Cheque.objects.select_related('bank_account', 'branch', 'created_by'), pk=pk)
    from apps.common.branch_context import get_allowed_branch_ids
    allowed = get_allowed_branch_ids(request) if getattr(request, 'multi_branch_enabled', False) else None
    if allowed is not None and str(cheque.branch_id) not in allowed:
        return _error('You do not have access to this cheque.', status.HTTP_403_FORBIDDEN)
    if request.method == 'PATCH':
        ser = cheques.ChequeUpdateSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        # Cheque detail edits rewrite the posted voucher's memo / receipt notes: Direct Edit
        # 'accounts'. Status tracking (deposited / cleared / bounced + dates) stays free.
        from apps.authentication import edit_permissions
        clearance = None
        if set(request.data) - {'status', 'deposited_date', 'cleared_date', 'status_note'}:
            clearance = edit_permissions.require_clearance(
                request, 'accounts', cheque.pk, f'Cheque {cheque.cheque_number}', cheque.created_by_id, cheque.created_at)
        try:
            with transaction.atomic():
                cheques.update_cheque(Cheque.objects.select_for_update().get(pk=cheque.pk),
                                      ser.validated_data, user=request.user)
        except AccountingError as exc:
            return _error(exc)
        edit_permissions.complete(clearance)
        cheque = Cheque.objects.select_related('bank_account', 'branch', 'created_by').get(pk=cheque.pk)
    return Response(cheques.cheque_row(cheque))


# ---------------------------------------------------------------------------
# Bank Book
# ---------------------------------------------------------------------------

def _branch_label(request, label):
    return {'id': (request.query_params.get('branch') or 'all') if getattr(request, 'multi_branch_enabled', False) else 'all',
            'label': label}


@_report
def bankbook_accounts_view(request):
    return {'accounts': bankbook.bank_accounts()}


@_report
def bankbook_view(request):
    p = request.query_params
    wanted = (p.get('account') or '').strip()
    if wanted == 'all':
        account_ids = [a['id'] for a in bankbook.bank_accounts()]
        if not account_ids:
            raise AccountingError('No bank accounts in the Chart of Accounts.')
    else:
        wanted = wanted or bankbook.default_bank_account_id()
        if not wanted:
            raise AccountingError('No bank accounts in the Chart of Accounts.')
        try:
            uuid.UUID(str(wanted))
        except ValueError:
            raise AccountingError('Select a valid bank account.')
        account_ids = [wanted]
    branch_ids, branch_label = _cashbook_branches(request)
    try:
        data = bankbook.bankbook(
            account_ids, all_accounts=wanted == 'all', date_from=_date_param(request, 'date_from'),
            date_to=_date_param(request, 'date_to'), branch_ids=branch_ids, search=p.get('search') or '',
            txn_type=p.get('type') or '', modes=[m.strip() for m in (p.get('mode') or '').split(',') if m.strip()],
            show_reversed=p.get('show_reversed') in ('1', 'true'), page=_int(p.get('page'), 1),
            page_size=_int(p.get('page_size'), 100), export=p.get('export') in ('1', 'true'))
    except bankbook.BankBookError as exc:
        raise AccountingError(str(exc))
    data['branch'] = _branch_label(request, branch_label)
    return data


def _check_branch_access(request, branch_id):
    from apps.common.branch_context import get_allowed_branch_ids
    allowed = get_allowed_branch_ids(request) if getattr(request, 'multi_branch_enabled', False) else None
    return allowed is None or str(branch_id) in allowed


@api_view(['PUT', 'PATCH'])
@permission_classes([FinancePermission])
def bankbook_entry_detail_view(request, journal_id, account_id):
    """Set the UTR / reference, mode, bank date and remarks of one Bank Book row."""
    journal = get_object_or_404(JournalEntry, pk=journal_id)
    if not _check_branch_access(request, journal.branch_id):
        return _error('You do not have access to this entry.', status.HTTP_403_FORBIDDEN)
    account = get_object_or_404(ChartOfAccount.all_objects.select_related('account_group'), pk=account_id)
    ser = bankbook.EntryDetailSerializer(data=request.data, partial=True)
    ser.is_valid(raise_exception=True)
    try:
        with transaction.atomic():
            d = bankbook.save_entry_detail(journal, account, ser.validated_data, user=request.user)
    except AccountingError as exc:
        return _error(exc)
    return Response({'reference': d.reference, 'mode': d.mode, 'value_date': d.value_date, 'remarks': d.remarks})


@api_view(['GET', 'POST'])
@permission_classes([FinancePermission])
def bankbook_pending_view(request):
    """GET: pending bank settlements, filtered, with a summary. POST: record a new one."""
    if request.method == 'POST':
        ser = bankbook.PendingInputSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        try:
            with transaction.atomic():
                row = bankbook.create_pending(ser.validated_data, user=request.user, branch=_request_branch(request))
        except AccountingError as exc:
            return _error(exc)
        return Response(bankbook.pending_row(row), status=status.HTTP_201_CREATED)
    p = request.query_params
    direction = (p.get('direction') or '').upper()
    if direction and direction not in ('RECEIVE', 'PAY'):
        return _error('direction must be RECEIVE or PAY.')
    statuses = [s for s in (p.get('status') or '').upper().split(',') if s]
    if any(s not in bankbook.PENDING_TRANSITIONS for s in statuses):
        return _error('status must be PENDING, SETTLED or CANCELLED.')
    if p.get('bank_account'):
        try:
            uuid.UUID(p['bank_account'])
        except ValueError:
            return _error('Select a valid bank account.')
    try:
        branch_ids, branch_label = _cashbook_branches(request)
        data = bankbook.pending_list(
            direction=direction, statuses=statuses, due=(p.get('due') or '').lower(), search=p.get('search') or '',
            bank_account=p.get('bank_account') or '', branch_ids=branch_ids,
            date_from=_date_param(request, 'date_from'), date_to=_date_param(request, 'date_to'),
            page=_int(p.get('page'), 1), page_size=_int(p.get('page_size'), 100),
            export=p.get('export') in ('1', 'true'))
    except AccountingError as exc:
        return _error(exc)
    data['branch'] = _branch_label(request, branch_label)
    return Response(data)


def _pending_qs():
    return PendingBankSettlement.objects.select_related('bank_account', 'branch', 'created_by', 'updated_by', 'journal_entry')


@api_view(['GET', 'PATCH'])
@permission_classes([FinancePermission])
def bankbook_pending_detail_view(request, pk):
    row = get_object_or_404(_pending_qs(), pk=pk)
    if not _check_branch_access(request, row.branch_id):
        return _error('You do not have access to this settlement.', status.HTTP_403_FORBIDDEN)
    if request.method == 'PATCH':
        ser = bankbook.PendingUpdateSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        try:
            with transaction.atomic():
                bankbook.update_pending(PendingBankSettlement.objects.select_for_update().get(pk=row.pk),
                                        ser.validated_data, user=request.user)
        except AccountingError as exc:
            return _error(exc)
        row = _pending_qs().get(pk=row.pk)
    return Response(bankbook.pending_row(row))


@api_view(['GET'])
@permission_classes([FinancePermission])
def bankbook_pending_matches_view(request, pk):
    row = get_object_or_404(PendingBankSettlement, pk=pk)
    if not _check_branch_access(request, row.branch_id):
        return _error('You do not have access to this settlement.', status.HTTP_403_FORBIDDEN)
    try:
        branch_ids, _label = _cashbook_branches(request)
    except AccountingError as exc:
        return _error(exc)
    return Response({'results': bankbook.settlement_matches(row, branch_ids=branch_ids)})
