"""Customer-specific lens allocation, the reported case end to end.

Nafih's lens is ordered, bought and received; it waits on the shelf for him. Shan picks exactly the
same lens. It must never leave the shop on Shan's invoice: Shan gets an order of his own.
"""
from decimal import Decimal

from django.core.cache import cache

from apps.company.models import BusinessSettings
from apps.financial.tests.helpers import TODAY, make_user
from apps.products.models import Product
from apps.sales.models import Customer, Invoice

from .test_lens_purchase_orders import LensPOBase, RX_A, URL

SALES = '/api/sales/invoices/'
QUEUE = f'{URL}sales-queue/'
RESERVED = f'{URL}reserved-stock/'


class AllocationBase(LensPOBase):
    def setUp(self):
        super().setUp()
        self.owner = make_user('SUPER_ADMIN', 'owner-alloc')
        self.client.force_authenticate(self.owner)
        self.nafih = Customer.objects.create(name='Nafih', patient_code='P-11')
        self.shan = Customer.objects.create(name='Shan', patient_code='P-12')

    def strict_stock(self, allow=False):
        s = BusinessSettings.load()
        s.preferences = {**(s.preferences or {}), 'allow_negative_stock': allow}
        s.save()
        cache.clear()

    def lens_line(self, product=None, qty=1, unit='PAIR', eye='BOTH'):
        product = product or self.hmc
        return {'product': str(product.id), 'item_type': 'LENS', 'description': product.name, 'quantity': qty,
                'unit_price': 1200, 'tax_rate': 0, 'tax_amount': 0, 'subtotal': 1200 * qty, 'selling_unit': unit,
                'lens_eye': eye, 'pricing_unit': unit, 'lens_details': {'rx': RX_A}}

    def plain_line(self, product, qty=1, price=500):
        return {'product': str(product.id), 'description': product.name, 'quantity': qty, 'unit_price': price,
                'tax_rate': 0, 'tax_amount': 0, 'subtotal': price * qty}

    def save_doc(self, customer, lines, doc_type='INVOICE', splits=None, expect=201, **extra):
        total = sum(Decimal(str(l['subtotal'])) for l in lines)
        body = {'document_type': doc_type, 'invoice_date': TODAY.isoformat(), 'status': 'UNPAID',
                'customer': str(customer.id), 'customer_name': customer.name, 'total_amount': str(total),
                'net_amount': str(total), 'items': lines, **extra}
        if splits is not None:
            body['payment_splits'] = splits
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post(SALES, body, format='json')
        self.assertEqual(res.status_code, expect, res.content)
        return Invoice.objects.get(pk=res.data['id']) if expect == 201 else res

    def convert_doc(self, order, target='INVOICE', expect=200):
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post(f'{SALES}{order.pk}/convert/', {'document_type': target}, format='json')
        self.assertEqual(res.status_code, expect, res.content)
        order.refresh_from_db()
        return res

    def buy_and_receive(self, order, product=None):
        """Lens PO for the order's pair -> received -> Purchase Entry (the pair is in stock)."""
        po = self.create([self.item('SINGLE_PAIR', [self.piece(order, 'RE'), self.piece(order, 'LE')], product=product)],
                         status='ORDERED')
        po = self.receive(po, [{'id': p['id'], 'status': 'RECEIVED'} for p in self.pieces_of(po)])
        self.convert(po)
        order.refresh_from_db()
        return po

    def held(self, order):
        return sum(r['units'] for r in self.client.get(RESERVED).data if r['sales_order'] == str(order.pk))

    def queue_row(self, order):
        return next((r for r in self.client.get(QUEUE).data if r['id'] == str(order.pk)), None)


class ReportedCaseTests(AllocationBase):
    def setUp(self):
        super().setUp()
        self.nafih_order = self.pair_order(self.nafih)
        self.buy_and_receive(self.nafih_order)
        self.assertEqual(self.stock(self.hmc), 1)
        self.assertEqual(self.held(self.nafih_order), 1)

    def test_shans_direct_invoice_cannot_take_nafihs_lens(self):
        for allow_negative in (True, False):
            self.strict_stock(allow_negative)
            res = self.save_doc(self.shan, [self.lens_line()], expect=400)
            self.assertEqual(res.data['code'], 'lens_reserved')
            self.assertIn('reserved for another customer', res.data['detail'])
        self.assertFalse(Invoice.objects.filter(customer=self.shan).exists())
        self.assertEqual(self.stock(self.hmc), 1)
        self.assertEqual(self.held(self.nafih_order), 1)

    def test_shans_order_is_separate_and_not_ready_on_nafihs_lens(self):
        shan_order = self.save_doc(self.shan, [self.lens_line()], 'ORDER')
        self.assertNotEqual(shan_order.pk, self.nafih_order.pk)
        self.assertEqual(self.queue_row(shan_order)['queue_status'], 'PENDING_PURCHASE')
        self.assertEqual(self.queue_row(self.nafih_order)['queue_status'], 'READY')

    def test_shans_order_cannot_be_billed_from_nafihs_lens(self):
        shan_order = self.save_doc(self.shan, [self.lens_line()], 'ORDER')
        res = self.convert_doc(shan_order, expect=400)
        self.assertEqual(res.data['code'], 'lens_reserved')
        self.assertEqual(shan_order.document_type, 'ORDER')   # nothing half-saved
        self.assertEqual(self.stock(self.hmc), 1)

    def test_each_customer_gets_his_own_lens_and_his_own_invoice(self):
        self.strict_stock()
        shan_order = self.save_doc(self.shan, [self.lens_line()], 'ORDER')
        self.convert_doc(self.nafih_order)                       # Nafih collects his
        self.assertEqual(self.stock(self.hmc), 0)
        self.convert_doc(shan_order, expect=400)                 # nothing there for Shan yet
        self.buy_and_receive(shan_order)
        self.assertEqual(self.held(shan_order), 1)
        self.assertEqual(self.queue_row(shan_order)['queue_status'], 'READY')
        self.convert_doc(shan_order)
        self.assertEqual(self.stock(self.hmc), 0)
        self.assertEqual({self.nafih_order.document_type, shan_order.document_type}, {'INVOICE'})

    def test_an_unreserved_pair_beside_the_reserved_one_can_be_sold(self):
        self.hmc.refresh_from_db()
        self.hmc.stock = 2
        self.hmc.save(update_fields=['stock'])
        self.save_doc(self.shan, [self.lens_line()])
        self.assertEqual(self.stock(self.hmc), 1)
        self.save_doc(self.ravi, [self.lens_line()], expect=400)
        self.convert_doc(self.nafih_order)
        self.assertEqual(self.stock(self.hmc), 0)

    def test_generic_pos_line_admin_override_and_edit_cannot_take_it_either(self):
        # POS sends a lens as a plain product line; an admin override is for stock counts, not this.
        for extra in ({}, {'override_negative_stock': True}):
            res = self.save_doc(self.shan, [self.plain_line(self.hmc)], expect=400, **extra)
            self.assertEqual(res.data['code'], 'lens_reserved')
        frame = Product.objects.create(name='Frame X', sku='FX', category_name='Frames', stock=5)
        inv = self.save_doc(self.shan, [self.plain_line(frame)])
        res = self.client.patch(f'{SALES}{inv.pk}/', {'items': [self.plain_line(frame), self.lens_line()]}, format='json')
        self.assertEqual((res.status_code, res.data['code']), (400, 'lens_reserved'))
        self.assertEqual(self.stock(self.hmc), 1)
        self.assertEqual(inv.items.count(), 1)                   # edit rolled back

    def test_nafihs_second_invoice_is_sent_to_his_order(self):
        res = self.save_doc(self.nafih, [self.lens_line()], expect=400)
        self.assertIn(self.nafih_order.invoice_number, res.data['detail'])
        self.assertIn('own order', res.data['detail'])

    def test_wholesale_cannot_take_it(self):
        from apps.sales.models import Dealer
        dealer = Dealer.objects.create(business_name='Dealer One')
        res = self.client.post('/api/sales/wholesale/invoices/', {
            'invoice_number': 'WI-LENS-1', 'dealer': str(dealer.pk), 'invoice_date': TODAY.isoformat(),
            'due_date': TODAY.isoformat(), 'grand_total': '500', 'status': 'Unpaid',
            'details': {'items': [{'id': str(self.hmc.pk), 'name': 'HMC', 'qty': 1}]}}, format='json')
        self.assertEqual((res.status_code, res.data.get('code')), (400, 'lens_reserved'), res.content)
        self.assertEqual(self.stock(self.hmc), 1)

    def test_partial_receipt_reserves_only_when_stocked_and_names_the_customer(self):
        order = self.pair_order(self.shan, product=self.blue)
        po = self.create([self.item('SINGLE_PAIR', [self.piece(order, 'RE'), self.piece(order, 'LE')], product=self.blue)],
                         status='ORDERED')
        self.assertEqual((po['summary']['customers'], po['summary']['sales_orders']), (['Shan'], [order.invoice_number]))
        re = next(p for p in self.pieces_of(po) if p['eye'] == 'RE')
        self.receive(po, [{'id': re['id'], 'status': 'RECEIVED'}])
        order.refresh_from_db()
        self.assertEqual(order.order_status, 'PARTIALLY_RECEIVED')
        self.assertEqual(self.queue_row(order)['queue_status'], 'PARTIALLY_RECEIVED')
        self.assertEqual(self.held(order), 0)
        # Lenses still on their way to Shan can't be invoiced to somebody else.
        res = self.save_doc(self.nafih, [self.lens_line(self.blue)], expect=400)
        self.assertEqual(res.data['code'], 'lens_reserved')


class ShelfCommitmentTests(AllocationBase):
    def setUp(self):
        super().setUp()
        self.hmc.stock = 1
        self.hmc.save(update_fields=['stock'])

    def test_first_order_keeps_the_shelf_lens(self):
        first = self.save_doc(self.nafih, [self.lens_line()], 'ORDER')
        second = self.save_doc(self.shan, [self.lens_line()], 'ORDER')
        self.assertEqual(self.queue_row(first)['queue_status'], 'IN_STOCK')
        self.assertEqual(self.queue_row(second)['queue_status'], 'PENDING_PURCHASE')
        self.assertEqual(self.convert_doc(second, expect=400).data['code'], 'lens_committed')
        self.assertEqual(self.save_doc(self.ravi, [self.lens_line()], expect=400).data['code'], 'lens_committed')
        self.convert_doc(first)
        self.assertEqual(self.stock(self.hmc), 0)

    def test_an_administrator_may_override_a_shelf_commitment(self):
        self.save_doc(self.nafih, [self.lens_line()], 'ORDER')
        self.save_doc(self.shan, [self.lens_line()], override_negative_stock=True)
        self.assertEqual(self.stock(self.hmc), 0)

    def test_cancelled_order_frees_the_lens(self):
        order = self.save_doc(self.nafih, [self.lens_line()], 'ORDER')
        Invoice.objects.filter(pk=order.pk).update(status='CANCELLED')
        self.save_doc(self.shan, [self.lens_line()])
        self.assertEqual(self.stock(self.hmc), 0)

    def test_frames_sunglasses_accessories_sell_as_before(self):
        for n, cat in enumerate(('Frames', 'Sunglasses', 'Accessories')):
            p = Product.objects.create(name=cat, sku=f'N{n}', category_name=cat, stock=1)
            self.save_doc(self.nafih, [self.plain_line(p)], 'ORDER')   # an open order only warns for these
            self.save_doc(self.shan, [self.plain_line(p)])
            self.assertEqual(self.stock(p), 0)
