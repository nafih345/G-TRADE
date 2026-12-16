"""READ-ONLY report: retail bills whose posted journal disagrees with the bill's own discounts /
service revenue. Nothing is changed — corrections are a separate, reviewed step (edit the bill in
New Sale, which re-books it, or reverse + re-post from Financial).

    manage.py sales_discount_reconciliation                    # every tenant, mismatches only
    manage.py sales_discount_reconciliation --tenant 3 --all   # every bill with a service line
    manage.py sales_discount_reconciliation --csv out.csv

What it checks, per Tax Invoice with a posted journal:
  * Discount — the bill's real discount (lines' own + bill-level) vs the journal's "Bill discount"
    debit. Bills saved by New Sale before 2026-12-16 left the coupon / overall discount out of
    discount_amount, so the journal booked revenue net of it and no discount line.
  * Service revenue — the service lines' revenue before discount, ex-tax, vs the journal's
    "Service revenue" credit (it used to be split by tax-inclusive, after-discount subtotals).
Older lines don't record their discount: it is implied as qty x price + tax - subtotal (New Sale
priced lines tax-exclusive), and the bill-level part as sum(subtotals) - net.
"""
import csv
from decimal import Decimal

from django.apps import apps as django_apps
from django.core.management.base import BaseCommand

from apps.common import tenancy
from apps.sales.bill_math import ZERO, money
from apps.sales.branch_backfill import tenant_ids

TOL = Decimal('0.01')
COLUMNS = ['tenant', 'invoice_number', 'invoice_date', 'net_amount', 'expected_discount', 'posted_discount',
           'expected_service_revenue', 'posted_service_revenue', 'posted_sales_revenue', 'journal',
           'issues', 'service_tax_note']


def _line_figures(it):
    gross = money(Decimal(str(it.quantity or 0)) * Decimal(str(it.unit_price or 0)))
    tax, sub = money(it.tax_amount), money(it.subtotal)
    if it.discount_amount is not None:
        disc = money(it.discount_amount) + money(it.bill_discount_share or 0)
        revenue = sub - tax + disc
    else:
        disc = max(gross + tax - sub, ZERO)
        revenue = gross
    return revenue, disc


def expected_figures(inv, items):
    service_rev, discount = ZERO, ZERO
    for it in items:
        revenue, disc = _line_figures(it)
        discount += disc
        if (it.item_type or '').upper() == 'SERVICE':
            service_rev += revenue
    if inv.bill_discount is None:  # bill-level discount only implied on older bills
        discount += max(sum((money(it.subtotal) for it in items), ZERO) - money(inv.net_amount), ZERO)
    return service_rev, discount


def reconcile_tenant(tenant_id, include_all=False):
    Invoice = django_apps.get_model('sales', 'Invoice')
    JournalEntry = django_apps.get_model('financial', 'JournalEntry')
    Service = django_apps.get_model('sales', 'Service')
    rows = []
    with tenancy.use_tenant(tenant_id):
        services = {s.pk: s for s in Service.all_objects.all()}
        journals = {}
        for je in (JournalEntry.objects.filter(source_module='sales', source_event='invoice', status='POSTED',
                                               is_reversal=False).prefetch_related('lines')):
            journals[je.reference_id] = je
        invoices = (Invoice.objects.filter(document_type='INVOICE').exclude(status__in=('DRAFT', 'CANCELLED'))
                    .prefetch_related('items').order_by('invoice_date', 'invoice_number'))
        for inv in invoices:
            items = list(inv.items.all())
            je = journals.get(inv.pk)
            has_service = any((it.item_type or '').upper() == 'SERVICE' for it in items)
            if je is None:
                continue
            posted = {'disc': ZERO, 'svc': ZERO, 'sales': ZERO}
            for ln in je.lines.all():
                memo = (ln.memo or '').lower()
                if memo == 'bill discount':
                    posted['disc'] += money(ln.debit) - money(ln.credit)
                elif memo == 'service revenue':
                    posted['svc'] += money(ln.credit) - money(ln.debit)
                elif memo == 'sales revenue':
                    posted['sales'] += money(ln.credit) - money(ln.debit)
            exp_svc, exp_disc = expected_figures(inv, items)
            issues = []
            if abs(exp_disc - posted['disc']) > TOL:
                issues.append(f"discount {exp_disc} on the bill, {posted['disc']} in the journal")
            if has_service and abs(exp_svc - posted['svc']) > TOL:
                issues.append(f"service revenue {exp_svc} on the bill, {posted['svc']} in the journal")
            notes = []
            for it in items:
                svc = services.get(it.service_id) if it.service_id else None
                if svc is not None and money(it.tax_rate) > 0 and not svc.tax_applicable:
                    notes.append(f"{it.description}: billed at {money(it.tax_rate)}% (kept; service now Tax OFF)")
            if issues or (include_all and has_service):
                rows.append({
                    'tenant': tenant_id, 'invoice_number': inv.invoice_number, 'invoice_date': str(inv.invoice_date),
                    'net_amount': str(money(inv.net_amount)), 'expected_discount': str(exp_disc),
                    'posted_discount': str(posted['disc']), 'expected_service_revenue': str(exp_svc),
                    'posted_service_revenue': str(posted['svc']), 'posted_sales_revenue': str(posted['sales']),
                    'journal': je.entry_number, 'issues': '; '.join(issues), 'service_tax_note': '; '.join(notes),
                })
    return rows


class Command(BaseCommand):
    help = 'Read-only: list retail bills whose posted journal disagrees with their discounts / service revenue.'

    def add_arguments(self, parser):
        parser.add_argument('--tenant', type=int)
        parser.add_argument('--all', action='store_true', help='Also list matching bills that have a service line.')
        parser.add_argument('--csv', help='Write the rows to this CSV file too.')

    def handle(self, *args, **opts):
        tenants = [opts['tenant']] if opts.get('tenant') else tenant_ids(django_apps.get_model)
        rows = []
        for tid in tenants:
            rows.extend(reconcile_tenant(tid, include_all=opts['all']))
        flagged = [r for r in rows if r['issues']]
        for r in rows:
            self.stdout.write(f"[tenant {r['tenant']}] {r['invoice_number']} {r['invoice_date']} net {r['net_amount']} "
                              f"journal {r['journal']}: {r['issues'] or 'OK'}"
                              + (f" | {r['service_tax_note']}" if r['service_tax_note'] else ''))
        if opts.get('csv'):
            with open(opts['csv'], 'w', newline='', encoding='utf-8') as fh:
                writer = csv.DictWriter(fh, fieldnames=COLUMNS)
                writer.writeheader()
                writer.writerows(rows)
        self.stdout.write(f"{len(flagged)} bill(s) need review across {len(tenants)} tenant(s). "
                          "READ-ONLY — nothing was changed.")
