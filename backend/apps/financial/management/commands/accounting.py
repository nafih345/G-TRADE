"""Accounting integration maintenance.

    python manage.py accounting status
    python manage.py accounting reconcile [--source sales.invoice] [--from 2026-04-01] [--to 2026-10-31]
    python manage.py accounting backfill --source purchasing.purchase_invoice [--from ...] [--to ...] [--commit]
    python manage.py accounting retry-failures
    python manage.py accounting recompute-balances
    python manage.py accounting restore-defaults [--commit]
    python manage.py accounting link-party-ledgers [--party supplier|dealer] [--commit]
    python manage.py accounting supplier-balances [--supplier SUP-1001] [--commit]
    python manage.py accounting purchase-audit [--tenant 3] [--supplier SUP-1001]
    python manage.py accounting party-openings [--tenant 3] [--commit]

backfill and restore-defaults are dry runs unless --commit is given. Run reconcile first and
review the list. restore-defaults puts back missing default accounts / posting-role mappings
(e.g. after wipe_database); postings also restore them on their own when a role was never mapped.
link-party-ledgers gives suppliers / dealers created before sub-ledgers existed their own AP / AR
ledger and re-books their posted documents onto it (new parties get one automatically).
supplier-balances lists suppliers whose Outstanding differs from their AP sub-ledger (e.g. inflated
by Purchase Entry edits before 2026-11-25) and, with --commit, sets it to the ledger balance where
the ledger is complete for that supplier (see apps/purchasing/supplier_balances.py).
purchase-audit is a read-only reconciliation report of purchase accounting (missing / duplicate /
mismatched journals, wrong allocations, overpaid bills, unattributed vouchers, balances, credits);
see apps/financial/purchase_audit.py. It never writes.
party-openings checks every customer / supplier opening balance; --commit takes a client backup
first and then repairs the fixable ones by reversal and re-posting (apps/financial/party_openings.py).
"""
import json

from django.core.management.base import BaseCommand, CommandError

from apps.financial import integration, reports
from apps.financial.accounting_catalog import SOURCES
from apps.financial.defaults import ensure_accounting_defaults, missing_defaults
from apps.financial.models import PostingFailure
from apps.financial.party_ledgers import PARTIES, link_existing_parties
from apps.financial.services import recompute_balance_cache


class Command(BaseCommand):
    help = 'Accounting integration: status, reconcile, backfill, retry-failures, recompute-balances, restore-defaults'

    def add_arguments(self, parser):
        parser.add_argument('action', choices=['status', 'reconcile', 'backfill', 'retry-failures', 'recompute-balances', 'restore-defaults',
                                               'link-party-ledgers', 'supplier-balances', 'purchase-audit', 'party-openings'])
        parser.add_argument('--party', choices=list(PARTIES), help='link-party-ledgers: only suppliers or only dealers')
        parser.add_argument('--supplier', help='supplier-balances / purchase-audit: only this supplier code')
        parser.add_argument('--tenant', type=int, help='purchase-audit / party-openings: only this tenant (company) id')
        parser.add_argument('--source', choices=list(SOURCES))
        parser.add_argument('--from', dest='date_from')
        parser.add_argument('--to', dest='date_to')
        parser.add_argument('--commit', action='store_true', help='backfill / restore-defaults / link-party-ledgers / supplier-balances: actually write (default is a dry run)')

    def out(self, data):
        self.stdout.write(json.dumps(data, indent=2, default=str))

    def handle(self, action, source=None, date_from=None, date_to=None, commit=False, party=None, supplier=None,
               tenant=None, **opts):
        df, dt = reports.parse_date(date_from), reports.parse_date(date_to)
        if action == 'status':
            self.out(integration.integration_status())
        elif action == 'reconcile':
            keys = [source] if source else list(SOURCES)
            self.out({'sources': [integration.reconcile_source(k, df, dt) for k in keys],
                      'subledgers': integration.subledger_reconciliation()})
        elif action == 'backfill':
            if not source:
                raise CommandError('--source is required for backfill.')
            rows = integration.backfill(source, df, dt, dry_run=not commit)
            self.out(rows)
            self.stdout.write(self.style.SUCCESS(f"{len(rows)} document(s) {'posted' if commit else 'would be posted (dry run)'}."))
        elif action == 'retry-failures':
            results = [integration.retry_failure(f) for f in PostingFailure.objects.filter(status='OPEN')]
            self.out(results)
        elif action == 'restore-defaults':
            if commit:
                self.out(ensure_accounting_defaults())
            else:
                accounts, roles = missing_defaults()
                self.out({'missing_accounts': accounts, 'unmapped_roles': roles})
                self.stdout.write(self.style.NOTICE('Dry run — re-run with --commit to restore them.'))
        elif action == 'link-party-ledgers':
            rows = link_existing_parties([party] if party else None, commit=commit)
            self.out(rows)
            docs = sum(r['documents'] for r in rows)
            self.stdout.write(self.style.SUCCESS(f"{len(rows)} part(y/ies), {docs} posted document(s) "
                                                 f"{'moved' if commit else 'would move (dry run — re-run with --commit)'}."))
        elif action == 'supplier-balances':
            from apps.purchasing.supplier_balances import reconcile
            rows = reconcile(supplier, commit=commit)
            self.out(rows)
            fixable = sum(r['action'] == 'set' for r in rows)
            done = sum(r['applied'] for r in rows)
            self.stdout.write(self.style.SUCCESS(
                f"{len(rows)} supplier(s) differ from their ledger; {fixable} can be set from it, "
                f"{len(rows) - fixable} skipped" + (f"; {done} updated." if commit else " (dry run - re-run with --commit).")))
        elif action == 'purchase-audit':
            from apps.common.models import Tenant
            from apps.common.tenancy import use_tenant
            from apps.financial.purchase_audit import audit_purchases
            tenants = Tenant.objects.filter(pk=tenant) if tenant else Tenant.objects.order_by('pk')
            reports_by_tenant = []
            for t in tenants:
                with use_tenant(t.pk):
                    reports_by_tenant.append({'tenant': t.pk, 'name': t.name, **audit_purchases(supplier)})
            self.out(reports_by_tenant)
            for r in reports_by_tenant:
                total = r['summary']['total_problems']
                style = self.style.SUCCESS if not total else self.style.WARNING
                self.stdout.write(style(f"[{r['tenant']}] {r['name']}: {total} problem(s); "
                                        f"{r['summary']['credits_to_adjust']} supplier credit(s) open."))
            self.stdout.write('Read-only audit: nothing was changed.')
        elif action == 'party-openings':
            from apps.common.models import Tenant
            from apps.common.tenancy import use_tenant
            from apps.financial.party_openings import audit_openings, reconcile
            from apps.security.backup import service
            for t in Tenant.objects.filter(pk=tenant) if tenant else Tenant.objects.order_by('pk'):
                with use_tenant(t.pk):
                    found = audit_openings()
                    self.out({'tenant': t.pk, 'name': t.name, **found})
                    if commit and found['fixable']:
                        backup = service.start_client_backup(t, run_async=False)
                        if backup.status != 'SUCCESS':
                            raise CommandError(f'[{t.pk}] backup failed, nothing changed: {backup.error_summary}')
                        self.out({'backup': backup.backup_identifier, 'results': reconcile()})
            if not commit:
                self.stdout.write('Read-only audit: nothing was changed. Re-run with --commit to repair.')
        elif action == 'recompute-balances':
            self.stdout.write(f"{recompute_balance_cache()} cached balance(s) corrected.")
