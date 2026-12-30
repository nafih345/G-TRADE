"""Read-only check of every saved Wholesale Order, for "my order is missing" questions.

    manage.py audit_wholesale_orders [--tenant ID]

Lists orders a user cannot see or that disagree with their bill, and says why. It never changes a
record: what to do about each one is the owner's decision."""
from django.core.management.base import BaseCommand

from apps.common import tenancy


def problems(order, multi_branch):
    from apps.sales.wholesale_orders import (
        ORDER_BILLED, ORDER_CONFIRMED, OTHER_VIEW, _invoice_bills, canonical_status, order_view,
    )
    status, inv = canonical_status(order.status), order.invoice
    out = []
    if order.is_deleted:
        out.append('deleted (Delete Management): hidden from every list')
    if order_view(order.status) == OTHER_VIEW:
        out.append(f'unknown status "{order.status}": listed under Other')
    elif status != order.status:
        out.append(f'old spelling "{order.status}": read as {status}')
    if status == ORDER_BILLED and inv is None:
        out.append('BILLED but no invoice is linked')
    if status == ORDER_BILLED and inv is not None and not _invoice_bills(inv):
        out.append(f'BILLED but invoice {inv.invoice_number} is cancelled, draft or deleted')
    if status == ORDER_CONFIRMED and inv is not None:
        out.append(f'still pending although invoice {inv.invoice_number} is linked')
    if order.dealer.is_deleted:
        out.append(f'dealer "{order.dealer.business_name}" is deleted')
    if order.dealer.tenant_id != order.tenant_id:
        out.append('dealer belongs to another company')
    if inv is not None and inv.dealer_id != order.dealer_id:
        out.append(f'invoice {inv.invoice_number} is for another dealer')
    if multi_branch and order.branch_id is None:
        out.append('no branch: hidden from users limited to a branch')
    return out


class Command(BaseCommand):
    help = 'Read-only: list wholesale orders that are hidden from users or disagree with their bill.'

    def add_arguments(self, parser):
        parser.add_argument('--tenant', type=int, help='only this company')

    def handle(self, *args, **options):
        from apps.common.models import Tenant
        from apps.company.models import BusinessSettings
        from apps.sales.models import WholesaleOrder
        tenants = Tenant.objects.order_by('pk')
        if options['tenant']:
            tenants = tenants.filter(pk=options['tenant'])
        checked = flagged = 0
        for tenant in tenants:
            with tenancy.use_tenant(tenant.pk):
                multi = BusinessSettings.objects.filter(multi_branch_enabled=True).exists()
                for order in (WholesaleOrder.all_objects.select_related('dealer', 'invoice')
                              .order_by('order_date', 'order_number')):
                    checked += 1
                    found = problems(order, multi)
                    if found:
                        flagged += 1
                        self.stdout.write(f'company {tenant.pk} | {order.order_number} | {order.order_date} | '
                                          f'{order.status or "(blank)"} | {"; ".join(found)}')
        self.stdout.write(f'{checked} order(s) checked, {flagged} need a look. Nothing was changed.')
