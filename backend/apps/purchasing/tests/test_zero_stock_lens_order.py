"""Zero-stock lens, end to end, with negative stock switched OFF (the strict setting):

existing lens "MM" (stock 0) -> renamed "MOM" (same id) -> found by search -> customer Order saved
(no stock needed, lens to order) -> supplier Lens PO -> received -> Purchase Entry brings the pair in
-> the Order is billed in place: the pair goes out once, the advance is kept.

Frames and accessories keep their rule: a zero-stock one can't be invoiced. A lens can't be
invoiced from an empty shelf either — it is ordered, received, then billed.
"""
from decimal import Decimal

from django.contrib.auth import get_user_model
from django.core.cache import cache

from apps.company.models import BusinessSettings
from apps.products.models import Product
from apps.sales.models import Invoice

from .test_lens_purchase_orders import LensPOBase, RX_A, TODAY

SALES = '/api/sales/invoices/'


class ZeroStockLensOrderTests(LensPOBase):
    def setUp(self):
        super().setUp()
        owner = get_user_model().objects.create_user(username='owner-zl', password='x', role='SUPER_ADMIN')
        self.client.force_authenticate(owner)
        s = BusinessSettings.load()
        s.preferences = {**(s.preferences or {}), 'allow_negative_stock': False}
        s.save()
        cache.clear()
        self.lens = Product.objects.create(
            name='MM', sku='LENS-MM', category_name='Single Vision', stock=0,
            cost_price=Decimal('500'), retail_price=Decimal('1500'),
            extra_data={'product_mode': 'LENS', 'lens_design': 'Progressive', 'refractive_index': '1.67',
                        'coating': 'Blue Cut', 'lens_unit_selection': True})
        self.frame = Product.objects.create(name='Rimless Titan', sku='FR-1', category_name='Frames', stock=0,
                                            cost_price=Decimal('900'), retail_price=Decimal('2500'))
        self.case = Product.objects.create(name='Hard Case', sku='AC-1', category_name='Accessories', stock=0,
                                           cost_price=Decimal('50'), retail_price=Decimal('150'))

    def doc(self, doc_type, lines, paid=0, expect=201, **extra):
        total = sum(Decimal(str(l['subtotal'])) for l in lines)
        res = self.client.post(SALES, {
            'document_type': doc_type, 'invoice_date': TODAY.isoformat(),
            'status': 'UNPAID' if not paid else 'PARTIAL', 'customer': str(self.asha.id), 'customer_name': 'Asha',
            'total_amount': str(total), 'net_amount': str(total), 'paid_amount': paid, 'items': lines, **extra,
        }, format='json')
        self.assertEqual(res.status_code, expect, res.content)
        return res

    def lens_line(self):
        return {'product': str(self.lens.id), 'item_type': 'LENS', 'description': self.lens.name, 'quantity': 1,
                'unit_price': 1500, 'tax_rate': 0, 'tax_amount': 0, 'subtotal': 1500, 'selling_unit': 'PAIR',
                'lens_eye': 'BOTH', 'pricing_unit': 'PAIR', 'lens_details': {'rx': RX_A}}

    def plain_line(self, product, price):
        return {'product': str(product.id), 'description': product.name, 'quantity': 1, 'unit_price': price,
                'tax_rate': 0, 'tax_amount': 0, 'subtotal': price}

    def test_edited_zero_stock_lens_is_searchable_and_orderable_to_invoice(self):
        # Edit MM -> MOM: same product row, new name everywhere.
        res = self.client.patch(f'/api/products/products/{self.lens.id}/', {'name': 'MOM'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(res.data['id'], str(self.lens.id))
        self.lens.refresh_from_db()
        self.assertEqual((self.lens.name, self.lens.stock), ('MOM', 0))
        self.assertEqual(Product.objects.filter(sku='LENS-MM').count(), 1)  # no duplicate

        # Search finds it by the new name and by its lens specs, stock 0 included.
        for q in ('MOM', 'Progressive', '1.67', 'Blue Cut', 'LENS-MM'):
            ids = [r['id'] for r in self.client.get('/api/products/products/', {'search': q}).data]
            self.assertIn(str(self.lens.id), ids, q)

        # A customer Order for the zero-stock lens saves (advance 500), linked to the same product.
        res = self.doc('ORDER', [self.lens_line()], paid=500, fulfillment_status='Pending Supplier Purchase')
        order = Invoice.objects.get(pk=res.data['id'])
        self.assertEqual(order.items.get().product_id, self.lens.id)
        self.assertEqual(order.items.get().description, 'MOM')
        self.assertEqual(self.stock(self.lens), 0)  # an order moves no stock

        # Supplier order placed: still no stock (ordering is not receiving).
        po = self.create([self.item('SINGLE_PAIR', [self.piece(order, 'RE'), self.piece(order, 'LE')], product=self.lens)],
                         status='ORDERED')
        self.assertEqual(self.stock(self.lens), 0)
        self.assertEqual(self.stage(order), 'In Lab Processing')

        # Received, then the Purchase Entry brings the pair into stock.
        po = self.receive(po, [{'id': p['id'], 'status': 'RECEIVED'} for p in self.pieces_of(po)])
        self.assertEqual(self.stock(self.lens), 0)
        _, pe = self.convert(po)
        self.assertEqual(self.stock(self.lens), 1)
        self.assertEqual(self.stage(order), 'Ready for Delivery')

        # Billed in place: the pair goes out once; the advance is kept; balance is the rest.
        res = self.client.post(f'{SALES}{order.pk}/convert/', {'document_type': 'INVOICE'}, format='json')
        self.assertIn(res.status_code, (200, 201), res.content)
        order.refresh_from_db()
        self.assertEqual(order.document_type, 'INVOICE')
        self.assertEqual(self.stock(self.lens), 0)
        self.assertEqual(order.paid_amount, Decimal('500'))
        self.assertEqual(order.net_amount - order.paid_amount, Decimal('1000'))
        self.assertEqual(order.items.get().product_id, self.lens.id)

        # Converting again changes nothing (no second deduction).
        again = self.client.post(f'{SALES}{order.pk}/convert/', {'document_type': 'INVOICE'}, format='json')
        self.assertNotIn(again.status_code, (500,))
        self.assertEqual(self.stock(self.lens), 0)

    def test_lens_in_stock_is_sold_directly(self):
        self.lens.stock = 2
        self.lens.save(update_fields=['stock'])
        self.doc('INVOICE', [self.lens_line()])
        self.assertEqual(self.stock(self.lens), 1)

    def test_zero_stock_frame_and_accessory_rules_unchanged(self):
        for product, price in ((self.frame, 2500), (self.case, 150)):
            res = self.doc('INVOICE', [self.plain_line(product, price)], expect=400)
            self.assertIn('stock', str(res.content).lower())
            self.assertEqual(self.stock(product), 0)
        self.assertFalse(Invoice.objects.filter(document_type='INVOICE').exists())

    def test_zero_stock_lens_cannot_be_invoiced_from_an_empty_shelf(self):
        # The strict setting still applies to a lens *sale*: it is ordered first, then billed.
        self.doc('INVOICE', [self.lens_line()], expect=400)
        self.assertEqual(self.stock(self.lens), 0)
        self.doc('ORDER', [self.lens_line()], fulfillment_status='Pending Supplier Purchase')
        self.assertEqual(self.stock(self.lens), 0)
