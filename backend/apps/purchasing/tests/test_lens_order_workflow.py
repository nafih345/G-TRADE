"""Out-of-stock lens special order, end to end: New Sale books a customer Order at
'Pending Supplier Purchase' -> Sales > Orders > Lenses queue -> Lens PO from the order -> receive ->
Purchase Entry brings the stock in (order 'Ready for Delivery', lenses held for that customer) ->
the order is billed in place and the held stock goes out on its invoice.
"""
from rest_framework.test import APITestCase  # noqa: F401  (LensPOBase is an APITestCase)

from .test_lens_purchase_orders import LensPOBase, RX_A, URL  # noqa: F401

QUEUE = f'{URL}sales-queue/'
RESERVED = f'{URL}reserved-stock/'


class LensOrderWorkflowTests(LensPOBase):
    def queue_row(self, order, **params):
        rows = self.client.get(QUEUE, params).data
        return next((r for r in rows if r['id'] == str(order.pk)), None)

    def test_full_cycle_pair_order(self):
        order = self.pair_order(self.asha)
        order.fulfillment_status = 'Pending Supplier Purchase'
        order.save(update_fields=['fulfillment_status'])

        row = self.queue_row(order)
        self.assertEqual(row['queue_status'], 'PENDING_PURCHASE')
        self.assertEqual(row['customer_name'], 'Asha')
        self.assertEqual(row['patient_code'], 'P-1')
        re = next(l for l in row['lenses'] if l['eye'] == 'RE')
        self.assertEqual((re['rx']['sph'], re['rx']['cyl'], re['rx']['axis']), ('-2.50', '-0.75', '90'))
        self.assertEqual((re['required'], re['ordered']), (1, 0))

        po = self.create([self.item('SINGLE_PAIR', [self.piece(order, 'RE'), self.piece(order, 'LE')])], status='ORDERED')
        self.assertEqual(self.stage(order), 'In Lab Processing')  # moves on from Pending Supplier Purchase
        row = self.queue_row(order)
        self.assertEqual(row['queue_status'], 'PURCHASE_PLACED')
        self.assertEqual([p['po_number'] for p in row['purchase_orders']], [po['po_number']])

        po = self.receive(po, [{'id': p['id'], 'status': 'RECEIVED'} for p in self.pieces_of(po)])
        self.assertEqual(self.stage(order), 'Lens Arrived')
        self.assertEqual(self.queue_row(order)['queue_status'], 'RECEIVED_NOT_STOCKED')
        self.assertEqual(self.client.get(RESERVED).data, [])  # not in stock yet, nothing held

        _, res = self.convert(po)
        self.assertEqual(self.stock(self.hmc), 1)
        self.assertEqual(self.stage(order), 'Ready for Delivery')
        row = self.queue_row(order)
        self.assertEqual((row['queue_status'], row['queue_status_label']), ('READY', 'Received / Ready for Delivery'))
        self.assertEqual(row['purchase_orders'][0]['purchase_invoice'], res.data['id'])

        held = self.client.get(RESERVED).data
        self.assertEqual([(h['sales_order'], h['units'], h['customer_name']) for h in held], [(str(order.pk), 1, 'Asha')])
        self.assertEqual(self.client.get(RESERVED, {'exclude_order': str(order.pk)}).data, [])

        # Billing the order in place takes the held pair out of stock and ends the hold.
        res = self.client.post(f'/api/sales/invoices/{order.pk}/convert/', {'document_type': 'INVOICE'}, format='json')
        self.assertIn(res.status_code, (200, 201), res.content)
        self.assertEqual(self.stock(self.hmc), 0)
        self.assertEqual(self.client.get(RESERVED).data, [])
        row = self.queue_row(order)  # still listed until handed over
        self.assertTrue(row['billed'])
        self.assertEqual(row['queue_status'], 'READY')

        order.refresh_from_db()
        order.fulfillment_status = 'Delivered'
        order.save(update_fields=['fulfillment_status'])
        self.assertIsNone(self.queue_row(order))
        self.assertEqual(self.queue_row(order, include_delivered=1)['queue_status'], 'DELIVERED')

    def test_single_lens_order_and_partial_receipt(self):
        a = self.piece_order(self.asha, 'LE')
        b = self.pair_order(self.ravi)
        po = self.create([self.item('SINGLE_PIECE', [self.piece(a, 'LE')]),
                          self.item('SINGLE_PAIR', [self.piece(b, 'RE'), self.piece(b, 'LE')])], status='ORDERED')
        row = self.queue_row(a)
        self.assertEqual([l['eye'] for l in row['lenses']], ['LE'])
        self.assertEqual(row['queue_status'], 'PURCHASE_PLACED')
        b_re = next(p for p in self.pieces_of(po) if str(p['sales_order']) == str(b.pk) and p['eye'] == 'RE')
        self.receive(po, [{'id': b_re['id'], 'status': 'RECEIVED'}])
        self.assertEqual(self.queue_row(b)['queue_status'], 'PARTIALLY_RECEIVED')
        self.assertEqual(self.queue_row(a)['queue_status'], 'PURCHASE_PLACED')

    def test_in_stock_lens_order_needs_no_purchase(self):
        self.hmc.stock = 3
        self.hmc.save(update_fields=['stock'])
        order = self.pair_order(self.asha)
        self.assertEqual(self.queue_row(order)['queue_status'], 'IN_STOCK')
        self.hmc.stock = 0
        self.hmc.save(update_fields=['stock'])
        self.assertEqual(self.queue_row(order)['queue_status'], 'PENDING_PURCHASE')

    def test_queue_filters(self):
        a = self.pair_order(self.asha)
        b = self.pair_order(self.ravi)
        self.assertEqual({r['id'] for r in self.client.get(QUEUE, {'customer': str(self.ravi.pk)}).data}, {str(b.pk)})
        self.assertEqual({r['id'] for r in self.client.get(QUEUE, {'search': 'P-1'}).data}, {str(a.pk)})
        self.assertEqual(self.client.get(QUEUE, {'status': 'READY'}).data, [])
        # A plain invoice with a lens from stock (never on a lens PO) is not a lens order.
        inv = self.sales_order(self.asha, [(self.blue, 'PAIR', 'BOTH', RX_A)], doc_type='INVOICE')
        self.assertIsNone(self.queue_row(inv))


class MixedSpectacleOrderTests(LensPOBase):
    """One spectacle Order with an in-stock frame and a lens to order: only the lens goes to the
    lab; the frame is held (not deducted) until the order is billed; billing the order converts
    frame + lens into the one invoice, deducts both and keeps the advance."""

    def setUp(self):
        super().setUp()
        from decimal import Decimal
        from apps.products.models import Product
        self.frame = Product.objects.create(name='Aviator Frame', sku='MIX-FRM', category_name='Frames',
                                            stock=3, cost_price=Decimal('500'), retail_price=Decimal('2000'))

    def queue_row(self, order, **params):
        rows = self.client.get(QUEUE, params).data
        return next((r for r in rows if r['id'] == str(order.pk)), None)

    def lines(self):
        return [
            {'product': str(self.frame.id), 'item_type': 'PRODUCT', 'description': 'Aviator Frame', 'quantity': 1,
             'unit_price': 2000, 'tax_rate': 0, 'tax_amount': 0, 'subtotal': 2000},
            {'product': str(self.hmc.id), 'item_type': 'LENS', 'description': 'HMC 1.56', 'quantity': 1,
             'unit_price': 1200, 'tax_rate': 0, 'tax_amount': 0, 'subtotal': 1200, 'selling_unit': 'PAIR',
             'lens_eye': 'BOTH', 'pricing_unit': 'PAIR', 'lens_details': {'rx': RX_A}},
        ]

    def mixed_order(self):
        from apps.financial.tests.helpers import TODAY
        from apps.sales.models import Invoice
        res = self.client.post('/api/sales/invoices/', {
            'document_type': 'ORDER', 'invoice_date': TODAY.isoformat(), 'status': 'PARTIAL',
            'customer': str(self.asha.id), 'customer_name': 'Asha', 'total_amount': 3200, 'net_amount': 3200,
            'paid_amount': 1000, 'payment_splits': {'cash': 1000}, 'items': self.lines(),
            'fulfillment_status': 'Pending Supplier Purchase',
        }, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        return Invoice.objects.get(pk=res.data['id'])

    def test_frame_held_lens_queued_then_one_invoice(self):
        from decimal import Decimal
        order = self.mixed_order()
        self.assertEqual(self.stock(self.frame), 3)  # an Order never deducts

        row = self.queue_row(order)
        self.assertEqual(row['queue_status'], 'PENDING_PURCHASE')
        self.assertEqual([l['product'] for l in row['lenses']].count(str(self.frame.pk)), 0)  # frame never goes to the lab
        self.assertEqual(row['frame_status'], 'READY')
        self.assertEqual([(f['product_name'], f['quantity'], f['ready']) for f in row['frames']], [('Aviator Frame', 1, True)])

        pending = self.client.get(f'{URL}pending-requirements/').data
        flat = pending if isinstance(pending, list) else pending.get('results', pending)
        self.assertNotIn(str(self.frame.pk), str(flat))

        # The frame is held for this order (New Sale warns before selling the last one elsewhere).
        held = [h for h in self.client.get(RESERVED).data if h['kind'] == 'FRAME']
        self.assertEqual([(h['product'], h['units'], h['sales_order']) for h in held], [(str(self.frame.pk), 1, str(order.pk))])
        self.assertEqual([h for h in self.client.get(RESERVED, {'exclude_order': str(order.pk)}).data if h['kind'] == 'FRAME'], [])

        # Lens arrives: PO -> receive -> Purchase Entry.
        po = self.create([self.item('SINGLE_PAIR', [self.piece(order, 'RE'), self.piece(order, 'LE')])], status='ORDERED')
        po = self.receive(po, [{'id': p['id'], 'status': 'RECEIVED'} for p in self.pieces_of(po)])
        self.convert(po)
        self.assertEqual(self.queue_row(order)['queue_status'], 'READY')

        # Convert to Invoice (New Sale settlement): same lines, balance collected now.
        res = self.client.patch(f'/api/sales/invoices/{order.pk}/', {
            'document_type': 'INVOICE', 'net_amount': 3200, 'total_amount': 3200, 'items': self.lines(),
            'fulfillment_status': 'Delivered', 'balance_receipts': {'cash': 2200},
        }, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(res.data['document_type'], 'INVOICE')
        self.assertEqual(len(res.data['items']), 2)  # one invoice, both lines
        self.assertEqual(Decimal(res.data['paid_amount']), Decimal('3200'))  # advance 1000 + balance 2200
        self.assertEqual(res.data['status'], 'PAID')
        self.assertEqual(self.stock(self.frame), 2)   # frame deducted once, on the invoice
        self.assertEqual(self.stock(self.hmc), 0)     # the received pair went out on the same invoice
        self.assertEqual([h for h in self.client.get(RESERVED).data if h['kind'] == 'FRAME'], [])

    def test_last_frame_goes_to_the_earlier_order(self):
        """Two open orders hold the only frame: the older one reads READY, the newer one SHORT."""
        self.frame.stock = 1
        self.frame.save(update_fields=['stock'])
        first, second = self.mixed_order(), self.mixed_order()
        self.assertEqual(self.queue_row(first)['frame_status'], 'READY')
        row = self.queue_row(second)
        self.assertEqual(row['frame_status'], 'SHORT')
        self.assertEqual((row['frames'][0]['stock_on_hand'], row['frames'][0]['stock_available']), (1.0, 0.0))
        held = [h for h in self.client.get(RESERVED, {'exclude_order': str(second.pk)}).data if h['kind'] == 'FRAME']
        self.assertEqual([(h['sales_order'], h['units']) for h in held], [(str(first.pk), 1)])

    def test_convert_keeps_advance_and_never_deducts_twice(self):
        from decimal import Decimal
        order = self.mixed_order()
        res = self.client.patch(f'/api/sales/invoices/{order.pk}/', {
            'document_type': 'INVOICE', 'net_amount': 3200, 'total_amount': 3200, 'items': self.lines(),
        }, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(Decimal(res.data['paid_amount']), Decimal('1000'))  # the advance is kept
        self.assertEqual(res.data['status'], 'PARTIAL')                      # balance 2200 still due
        self.assertEqual(self.stock(self.frame), 2)
        # Saving the invoice again (same lines) must not take the frame out a second time.
        res = self.client.patch(f'/api/sales/invoices/{order.pk}/', {
            'document_type': 'INVOICE', 'net_amount': 3200, 'total_amount': 3200, 'items': self.lines(),
        }, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(self.stock(self.frame), 2)
        self.assertEqual(Decimal(res.data['paid_amount']), Decimal('1000'))
        self.assertEqual([h for h in self.client.get(RESERVED).data if h['kind'] == 'FRAME'], [])

    def test_out_of_stock_frame_is_flagged_short(self):
        self.frame.stock = 0
        self.frame.save(update_fields=['stock'])
        row = self.queue_row(self.mixed_order())
        self.assertEqual(row['frame_status'], 'SHORT')
        self.assertFalse(row['frames'][0]['ready'])
