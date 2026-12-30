"""Every saved Wholesale Order stays findable: list views, Order Status, business-day dates,
status history and the Wholesale Order report."""
import datetime
from decimal import Decimal
from unittest import mock
from zoneinfo import ZoneInfo

from rest_framework.test import APITestCase

from apps.financial.tests.helpers import make_product, make_warehouse
from apps.sales.models import Dealer, WholesaleOrder

from .test_wholesale_order_status import staff_user, switch_feature

ORDERS = '/api/sales/wholesale/orders/'
INVOICES = '/api/sales/wholesale/invoices/'
STATUS = '/api/sales/wholesale/order-status/'
REPORT = f'{ORDERS}report/'
UTC = datetime.timezone.utc


def at(moment):
    """Freeze "now" (an aware UTC datetime) for the document dates."""
    class _Now(datetime.datetime):
        @classmethod
        def now(cls, tz=None):
            return moment.astimezone(tz) if tz else moment.astimezone(ZoneInfo('Asia/Kolkata')).replace(tzinfo=None)
    p1 = mock.patch('django.utils.timezone.now', return_value=moment)
    p2 = mock.patch('apps.company.localization.datetime.datetime', _Now)

    class _Both:
        def __enter__(self):
            p1.start(); p2.start()

        def __exit__(self, *exc):
            p2.stop(); p1.stop()
    return _Both()


class Base(APITestCase):
    def setUp(self):
        switch_feature(True)
        self.user = staff_user('ov_staff')
        self.client.force_authenticate(self.user)
        make_warehouse()
        self.dealer = Dealer.objects.create(dealer_code='DL-V1', business_name='Visible Optics', phone='9000000011')
        self.other = Dealer.objects.create(dealer_code='DL-V2', business_name='Second Shop', phone='9000000012')
        self.product = make_product('Frame V', cost='40.00', stock=1000)

    def items(self, qty=2):
        return [{'id': str(self.product.id), 'name': 'Frame V', 'code': 'FV', 'qty': qty, 'rate': 100,
                 'discount': 10, 'gst': 5}]

    def order(self, dealer=None, qty=2, **extra):
        net = Decimal(qty) * 90 * Decimal('1.05')
        res = self.client.post(ORDERS, {
            'dealer': str((dealer or self.dealer).id), 'total_amount': str(net),
            'details': {'items': self.items(qty), 'summary': {
                'subtotal': qty * 100, 'totalDiscount': qty * 10, 'totalGst': qty * 4.5, 'grandTotal': float(net)}},
            **extra}, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        return res.data

    def bill(self, order, number, paid=0, qty=2, status='Unpaid'):
        net = Decimal(qty) * 90 * Decimal('1.05')
        res = self.client.post(INVOICES, {
            'invoice_number': number, 'dealer': order['dealer'], 'invoice_date': str(order['order_date']),
            'due_date': str(order['order_date']), 'grand_total': str(net), 'paid_amount': str(paid),
            'due_amount': str(net - paid), 'status': status,
            'details': {'items': self.items(qty), 'orderStatus': 'Confirmed',
                        'linkedOrder': {'id': order['id'], 'orderNumber': order['order_number']}}}, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        return res.data

    def cancel(self, order):
        res = self.client.post(f"{ORDERS}{order['id']}/cancel/")
        self.assertEqual(res.status_code, 200, res.content)
        return res.data

    def numbers(self, **params):
        out, page = [], 1
        while True:
            data = self.client.get(ORDERS, {**params, 'page': page}).data
            out += [r['order_number'] for r in data['results']]
            if not data['next']:
                self.assertEqual(data['count'], len(out))
                return out
            page += 1

    def legacy(self, number, status, dealer=None):
        return WholesaleOrder.objects.create(order_number=number, dealer=dealer or self.dealer, status=status,
                                             order_date=datetime.date(2026, 10, 1), total_amount=50)


class OrderViewTests(Base):
    def test_every_order_is_in_all_and_in_exactly_one_view(self):
        pending, billed, cancelled = self.order(), self.order(), self.order(self.other)
        self.bill(billed, 'WINV-V1')
        self.cancel(cancelled)
        for i, status in enumerate(['Draft', '', 'pending', 'Cancelled ', 'Billed', 'HOLD']):
            self.legacy(f'OLD-{i}', status)
        views = {v: self.numbers(view=v) for v in ('pending', 'billed', 'cancelled', 'other')}
        self.assertCountEqual(views['pending'], [pending['order_number'], 'OLD-2'])
        self.assertCountEqual(views['billed'], [billed['order_number'], 'OLD-4'])
        self.assertCountEqual(views['cancelled'], [cancelled['order_number'], 'OLD-3'])
        self.assertCountEqual(views['other'], ['OLD-0', 'OLD-1', 'OLD-5'])
        self.assertCountEqual(self.numbers(), sum(views.values(), []))
        s = self.client.get(f'{ORDERS}summary/', {'view': 'pending'}).data
        self.assertEqual(s['counts'], {'all': 9, 'pending': 2, 'billed': 2, 'cancelled': 2, 'other': 3})
        self.assertEqual((s['totals']['count'], s['totals']['units']), (2, 2))

    def test_status_filter_ignores_case_and_spaces(self):
        self.legacy('OLD-1', 'Cancelled ')
        self.assertEqual(self.numbers(status='CANCELLED,UNDELIVERED'), ['OLD-1'])

    def test_bad_filters_are_refused_not_crashed(self):
        for params in ({'date_from': 'soon'}, {'dealer': 'nope'}, {'view': 'nope'}):
            self.assertEqual(self.client.get(ORDERS, params).status_code, 400, params)

    def test_pages_and_counts_cover_a_large_list(self):
        WholesaleOrder.objects.bulk_create([
            WholesaleOrder(order_number=f'BULK-{i:04d}', dealer=self.dealer, status='CONFIRMED',
                           order_date=datetime.date(2026, 10, 1)) for i in range(1105)])
        got = self.numbers(view='pending', page_size=100)
        self.assertEqual((len(got), len(set(got))), (1105, 1105))
        seen, page = [], 1
        while page:
            data = self.client.get(f'{STATUS}orders/', {'page': page, 'page_size': 100}).data
            seen += [r['order_number'] for r in data['results']]
            page = page + 1 if data['next'] else 0
        self.assertEqual(len(set(seen)), 1105)

    def test_search_finds_number_dealer_bill_and_date(self):
        a, b = self.order(), self.order(self.other)
        self.bill(b, 'WINV-FIND9')
        day = datetime.date.fromisoformat(str(b['order_date']))
        self.assertEqual(self.numbers(search='second shop'), [b['order_number']])
        self.assertEqual(self.numbers(search=a['order_number']), [a['order_number']])
        self.assertEqual(self.numbers(search='find9'), [b['order_number']])
        self.assertEqual(len(self.numbers(search=f'{day:%d %b}')), 2)
        self.assertEqual(len(self.numbers(search=f'{day:%d-%m-%Y}')), 2)

    def test_legacy_pending_order_can_be_edited_and_becomes_confirmed(self):
        row = self.legacy('OLD-P', 'Pending')
        res = self.client.patch(f'{ORDERS}{row.pk}/', {'details': {'items': self.items(3)}}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        row.refresh_from_db()
        self.assertEqual((row.status, row.reserved_items), ('CONFIRMED', {str(self.product.pk): 3}))


class BusinessDayTests(Base):
    CASES = [  # UTC moment -> business day in Asia/Kolkata (UTC+5:30)
        (datetime.datetime(2026, 12, 14, 18, 31, tzinfo=UTC), '2026-12-15'),  # 00:01
        (datetime.datetime(2026, 12, 14, 23, 45, tzinfo=UTC), '2026-12-15'),  # 05:15 early morning
        (datetime.datetime(2026, 12, 15, 8, 0, tzinfo=UTC), '2026-12-15'),    # 13:30
        (datetime.datetime(2026, 12, 15, 18, 29, tzinfo=UTC), '2026-12-15'),  # 23:59
        (datetime.datetime(2026, 11, 30, 20, 0, tzinfo=UTC), '2026-12-01'),   # month end
        (datetime.datetime(2026, 12, 31, 20, 0, tzinfo=UTC), '2027-01-01'),   # year end
    ]

    def test_order_date_is_the_business_day(self):
        for moment, day in self.CASES:
            with self.subTest(moment=moment), at(moment):
                order = self.order()
                self.assertEqual(str(order['order_date']), day)
                self.assertIn(order['order_number'], self.numbers(date_from=day, date_to=day))

    def test_order_can_be_delivered_on_the_business_day_before_utc_midnight(self):
        with at(self.CASES[0][0]):
            order = self.order()
            self.bill(order, 'WINV-NIGHT')
            res = self.client.post(f"{STATUS}{order['id']}/deliver/", {'delivery_date': '2026-12-15'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)


class OrderStatusScreenTests(Base):
    def test_same_orders_as_the_list_without_picking_a_dealer(self):
        a, b, c = self.order(), self.order(self.other), self.order(self.other)
        self.bill(b, 'WINV-S1')
        self.cancel(c)
        self.legacy('OLD-X', 'HOLD')
        rows = self.client.get(f'{STATUS}orders/', {'page': 1}).data['results']
        self.assertEqual({r['id']: r['stage'] for r in rows if r['order_number'] != 'OLD-X'}, {
            a['id']: 'CONFIRMED', b['id']: 'INVOICED_PENDING_DELIVERY', c['id']: 'CANCELLED'})
        self.assertCountEqual([r['order_number'] for r in rows], self.numbers())
        cancelled = self.client.get(f'{STATUS}orders/', {'stage': 'CANCELLED,UNDELIVERED'}).data
        self.assertEqual([r['id'] for r in cancelled], [c['id']])
        self.assertEqual([r['order_number'] for r in self.client.get(f'{STATUS}orders/', {'stage': 'OTHER'}).data], ['OLD-X'])
        for d in self.client.get(f'{STATUS}dealers/', {'scope': 'all'}).data:
            self.assertEqual(d['total_orders'], sum(d[k] for k in (
                'confirmed', 'pending_delivery', 'delivered', 'billed', 'undelivered', 'cancelled', 'other')))


class StatusHistoryTests(Base):
    def history(self, order):
        return [(h['from'], h['to']) for h in WholesaleOrder.objects.get(pk=order['id']).details['statusHistory']]

    def test_history_follows_the_order_and_survives_edits(self):
        order = self.order()
        self.client.patch(f"{ORDERS}{order['id']}/", {'details': {'items': self.items(4), 'statusHistory': []}}, format='json')
        inv = self.bill(order, 'WINV-H1', qty=4)
        self.client.patch(f"{INVOICES}{inv['id']}/", {'status': 'Cancelled'}, format='json')
        self.cancel(order)
        self.cancel(order)  # again: nothing new to record
        self.assertEqual(self.history(order), [
            ('', 'CONFIRMED'), ('CONFIRMED', 'BILLED'), ('BILLED', 'CONFIRMED'), ('CONFIRMED', 'CANCELLED')])
        last = WholesaleOrder.objects.get(pk=order['id']).details['statusHistory'][-1]
        self.assertEqual(last['by'], 'ov_staff')

    def test_client_cannot_write_history(self):
        res = self.client.post(ORDERS, {'dealer': str(self.dealer.id), 'details': {
            'items': self.items(), 'statusHistory': [{'to': 'BILLED'}]}}, format='json')
        self.assertEqual(self.history(res.data), [('', 'CONFIRMED')])


class OrderReportTests(Base):
    NET = Decimal('189.00')  # 2 x 100 - 10% + 5%

    def setUp(self):
        super().setUp()
        self.p, self.b, self.c = self.order(), self.order(self.other), self.order()
        self.bill(self.b, 'WINV-R1', paid=50)
        self.cancel(self.c)

    def report(self, **params):
        res = self.client.get(REPORT, params)
        self.assertEqual(res.status_code, 200, res.content)
        return res.data

    def test_totals_keep_order_billed_paid_and_outstanding_apart(self):
        t = self.report()['totals']
        self.assertEqual({k: Decimal(str(t[k])) for k in ('order_value', 'cancelled_value', 'billed_value', 'paid', 'outstanding', 'unposted_value')},
                         {'order_value': self.NET * 2, 'cancelled_value': self.NET, 'billed_value': self.NET,
                          'paid': Decimal('50'), 'outstanding': self.NET - 50, 'unposted_value': self.NET})
        self.assertEqual((t['orders'], t['units']), (3, 6))

    def test_status_views_and_row_details(self):
        for view, order in (('pending', self.p), ('billed', self.b), ('cancelled', self.c)):
            rows = self.report(view=view)['results']
            self.assertEqual([r['order_number'] for r in rows], [order['order_number']], view)
        billed = self.report(view='billed')['results'][0]
        self.assertEqual([Decimal(str(billed[k])) for k in ('gross', 'discount', 'tax', 'net')],
                         [Decimal('200'), Decimal('20'), Decimal('9'), self.NET])
        self.assertEqual((billed['invoice_number'], billed['dealer_name'], billed['items'][0]['name']),
                         ('WINV-R1', 'Second Shop', 'Frame V'))
        gone = self.report(view='cancelled')['results'][0]
        self.assertTrue(gone['cancelled_at'])
        self.assertEqual(gone['cancelled_by'], 'ov_staff')

    def test_groups_reconcile_with_the_totals(self):
        data = self.report()
        for group in ('by_customer', 'by_date', 'by_status'):
            for key in ('orders', 'units', 'order_value', 'billed_value', 'paid', 'outstanding'):
                self.assertEqual(sum(Decimal(str(g[key])) for g in data[group]), Decimal(str(data['totals'][key])), (group, key))
        product = data['by_product'][0]
        self.assertEqual((product['orders'], product['units'], Decimal(str(product['order_value']))), (2, 4, self.NET * 2))

    def test_an_invoice_shared_by_two_orders_is_counted_once(self):
        inv = WholesaleOrder.objects.get(pk=self.b['id']).invoice
        WholesaleOrder.objects.filter(pk=self.p['id']).update(status='BILLED', invoice=inv)
        t = self.report()['totals']
        self.assertEqual((Decimal(str(t['billed_value'])), Decimal(str(t['paid']))), (self.NET, Decimal('50')))

    def test_date_customer_and_product_filters(self):
        self.assertEqual(self.report(date_from='2020-01-01', date_to='2020-01-02')['totals']['orders'], 0)
        self.assertEqual(self.report(dealer=str(self.other.id))['totals']['orders'], 1)
        self.assertEqual(self.report(product='frame v')['totals']['orders'], 3)
        self.assertEqual(self.report(product='nothing')['totals']['orders'], 0)


class AuditCommandTests(Base):
    def test_reports_hidden_and_inconsistent_orders_and_changes_nothing(self):
        from io import StringIO

        from django.core.management import call_command
        ok, deleted, broken = self.order(), self.order(), self.order()
        WholesaleOrder.objects.filter(pk=deleted['id']).update(is_deleted=True)
        WholesaleOrder.objects.filter(pk=broken['id']).update(status='BILLED')
        self.legacy('OLD-A', 'HOLD')
        before = list(WholesaleOrder.all_objects.order_by('pk').values())
        out = StringIO()
        call_command('audit_wholesale_orders', stdout=out)
        text = out.getvalue()
        self.assertRegex(text, rf"{deleted['order_number']}.*deleted")
        self.assertRegex(text, rf"{broken['order_number']}.*no invoice")
        self.assertRegex(text, r'OLD-A.*unknown status')
        self.assertNotIn(ok['order_number'], text)
        self.assertIn('4 order(s) checked, 3 need a look', text)
        self.assertEqual(before, list(WholesaleOrder.all_objects.order_by('pk').values()))
