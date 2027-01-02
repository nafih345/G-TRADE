from django.urls import path, include
from rest_framework.routers import DefaultRouter

from . import views
from .opening_views import OpeningEntryViewSet
from .party_opening_views import (party_opening_view, party_openings_audit_view, party_openings_reconcile_view,
                                  party_openings_view)
from .banks import (bank_accounts_view, bank_history_view, bank_master_detail_view, bank_master_list_view,
                    bank_reveal_view)

router = DefaultRouter()
router.register(r'groups', views.AccountGroupViewSet, basename='account-group')
router.register(r'accounts', views.ChartOfAccountViewSet, basename='chart-of-account')
router.register(r'vouchers', views.VoucherTypeViewSet, basename='voucher-type')
router.register(r'journals', views.JournalEntryViewSet, basename='journal-entry')
router.register(r'ledger', views.LedgerEntryViewSet, basename='ledger-entry')
router.register(r'integration/mappings', views.AccountMappingViewSet, basename='account-mapping')
router.register(r'integration/failures', views.PostingFailureViewSet, basename='posting-failure')
router.register(r'integration/periods', views.FiscalPeriodViewSet, basename='fiscal-period')
router.register(r'opening-entries', OpeningEntryViewSet, basename='opening-entry')
router.register(r'integration/audit-log', views.FinancialAuditLogViewSet, basename='financial-audit-log')

urlpatterns = [
    path('bank-accounts/', bank_accounts_view),
    path('party-openings/', party_openings_view),
    path('party-openings/audit/', party_openings_audit_view),
    path('party-openings/reconcile/', party_openings_reconcile_view),
    path('party-openings/<str:kind>/<uuid:pk>/', party_opening_view),
    path('banks/', bank_master_list_view),
    path('banks/<uuid:pk>/', bank_master_detail_view),
    path('banks/<uuid:pk>/reveal/', bank_reveal_view),
    path('banks/<uuid:pk>/history/', bank_history_view),
    path('voucher-print/<uuid:pk>/', views.voucher_print_view),
    path('voucher-print/', views.voucher_print_view),
    path('recent-vouchers/', views.recent_vouchers_view),
    path('voucher-print-settings/', views.voucher_print_settings_view),
    path('reports/trial-balance/', views.trial_balance_view),
    path('reports/profit-loss/', views.profit_loss_view),
    path('reports/profit-loss-statement/', views.profit_loss_statement_view),
    path('reports/balance-sheet/', views.balance_sheet_view),
    path('reports/general-ledger/', views.general_ledger_view),
    path('reports/ledger-register/', views.ledger_register_view),
    path('reports/daybook/', views.daybook_view),
    path('reports/vouchers/', views.voucher_report_view),
    path('reports/expenses/', views.expense_report_view),
    path('reports/customer-outstanding/', views.outstanding_report_view, {'side': 'receivable'}),
    path('reports/supplier-outstanding/', views.outstanding_report_view, {'side': 'payable'}),
    path('reports/accounts-activity/', views.accounts_activity_view),
    path('reports/transactions/', views.transaction_report_view),
    path('reports/transactions/options/', views.transaction_options_view),
    path('reports/transactions/stamp/', views.transaction_stamp_view),
    path('transactions/entries/<uuid:journal_id>/<uuid:account_id>/', views.transaction_detail_view),
    path('reports/cashbook/', views.cashbook_view),
    path('reports/bankbook/', views.bankbook_view),
    path('reports/bankbook/accounts/', views.bankbook_accounts_view),
    path('bankbook/entries/<uuid:journal_id>/<uuid:account_id>/', views.bankbook_entry_detail_view),
    path('bankbook/pending/', views.bankbook_pending_view),
    path('bankbook/pending/<uuid:pk>/', views.bankbook_pending_detail_view),
    path('bankbook/pending/<uuid:pk>/matches/', views.bankbook_pending_matches_view),
    path('reports/cashbook/accounts/', views.cashbook_accounts_view),
    path('reports/account-balances/', views.account_balances_view),
    path('reports/source-breakdown/', views.source_breakdown_view),
    path('statements/', views.statement_view),
    path('statements/options/', views.statement_options_view),
    path('statements/parties/', views.statement_parties_view),
    path('integration/status/', views.integration_status_view),
    path('integration/catalog/', views.catalog_view),
    path('integration/preview/', views.preview_view),
    path('integration/reconciliation/', views.reconciliation_view),
    path('integration/backfill/', views.backfill_view),
    path('integration/opening-balances/', views.opening_balances_view),
    path('integration/recompute-balances/', views.recompute_balances_view),
    path('integration/policy/', views.policy_view),
    path('settlements/parties/', views.settlement_parties_view),
    path('settlements/due-bills/', views.settlement_due_bills_view),
    path('settlements/receipt/', views.settlement_receipt_view),
    path('settlements/payment/', views.settlement_payment_view),
    path('settlements/batch/<str:voucher>/', views.settlement_batch_view),
    path('settlements/supplier-credits/', views.supplier_credits_view),
    path('settlements/adjust/', views.credit_adjustment_view),
    path('settlements/statement/', views.settlement_statement_view),
    path('settlements/voucher/', views.settlement_voucher_view),
    path('settlements/party-ledger/', views.settlement_party_ledger_view),
    path('cheques/', views.cheque_register_view),
    path('cheques/<uuid:pk>/', views.cheque_detail_view),
    path('', include(router.urls)),
]
