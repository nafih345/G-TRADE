"""Lens Purchase Order "+ Add Supplier": the supplier is created through the ordinary Supplier
Master API (/api/purchase/suppliers/) and then used on the Lens PO by its database id — for the
whole PO, or for one eye's separate PO. Creating or picking a supplier posts nothing: no invoice,
stock or accounting entry. A deleted (inactive) supplier can't be newly chosen, while a PO that
already belongs to one keeps it.
"""
from apps.financial.models import JournalEntry
from apps.inventory.models import StockLedger
from apps.purchasing.models import LensPurchaseOrder, PurchaseInvoice, Supplier
from apps.purchasing.tests.test_lens_purchase_orders import URL, LensPOBase
from apps.financial.tests.helpers import TODAY

SUPPLIERS = '/api/purchase/suppliers/'


class LensPOSupplierQuickAddTests(LensPOBase):
    def new_supplier(self, name, expect=201, **extra):
        res = self.client.post(SUPPLIERS, {'name': name, 'payment_terms': 'Net 30', **extra}, format='json')
        self.assertEqual(res.status_code, expect, res.content)
        return res.data

    def post_po(self, supplier_id, items, status='PENDING', expect=201):
        res = self.client.post(URL, {'supplier': str(supplier_id), 'order_date': TODAY.isoformat(),
                                     'status': status, 'items': items}, format='json')
        self.assertEqual(res.status_code, expect, res.content)
        return res.data

    def test_created_supplier_is_used_by_its_id_and_posts_nothing(self):
        journals, ledger, invoices = JournalEntry.objects.count(), StockLedger.objects.count(), PurchaseInvoice.objects.count()
        sup = self.new_supplier('Zeiss Lab', contact_person='Anil', phone='9876543210', city='Kochi')
        self.assertTrue(sup['id'] and sup['supplier_code'])
        # Supplier creation alone: no transaction of any kind.
        self.assertEqual((JournalEntry.objects.count(), StockLedger.objects.count(), PurchaseInvoice.objects.count()),
                         (journals, ledger, invoices))
        # The new supplier is in the list every picker reads.
        self.assertIn(sup['id'], [str(s['id']) for s in self.client.get(SUPPLIERS).data])

        order = self.pair_order(self.asha)
        po = self.post_po(sup['id'], [self.item('SINGLE_PAIR', [self.piece(order, 'RE'), self.piece(order, 'LE')])])
        self.assertEqual(str(po['supplier']), str(sup['id']))
        self.assertEqual(po['supplier_name'], 'Zeiss Lab')
        self.assertEqual(str(LensPurchaseOrder.objects.get(pk=po['id']).supplier_id), str(sup['id']))
        # A submitted Lens PO is still only an order.
        self.assertEqual((JournalEntry.objects.count(), StockLedger.objects.count(), PurchaseInvoice.objects.count()),
                         (journals, ledger, invoices))

    def test_one_customer_order_split_across_two_suppliers(self):
        # Main supplier for RE, a newly created supplier for LE only: one PO each, same customer order.
        other = self.new_supplier('Hoya Lab Kochi')
        order = self.pair_order(self.asha)
        re_po = self.post_po(self.lab.pk, [self.item('SINGLE_PIECE', [self.piece(order, 'RE')], pricing_unit='PIECE')])
        le_po = self.post_po(other['id'], [self.item('SINGLE_PIECE', [self.piece(order, 'LE')], pricing_unit='PIECE')])
        self.assertEqual(str(re_po['supplier']), str(self.lab.pk))
        self.assertEqual(str(le_po['supplier']), str(other['id']))
        self.assertEqual([p['eye'] for p in self.pieces_of(re_po)], ['RE'])
        self.assertEqual([p['eye'] for p in self.pieces_of(le_po)], ['LE'])
        self.assertEqual({str(p['sales_order']) for p in self.pieces_of(re_po) + self.pieces_of(le_po)}, {str(order.pk)})
        self.assertNotEqual(re_po['po_number'], le_po['po_number'])

    def test_duplicate_and_blank_names_are_refused(self):
        self.new_supplier('Essilor Lab', expect=400)          # exists from setUp
        err = self.new_supplier('  essilor   LAB ', expect=400)  # any case / spacing
        self.assertIn('name', err)
        self.assertEqual(Supplier.objects.filter(name__iexact='Essilor Lab').count(), 1)
        self.assertIn('name', self.new_supplier('', expect=400))

    def test_deleted_supplier_cannot_be_newly_selected(self):
        gone = Supplier.objects.create(name='Closed Lab', supplier_code='SUP-GONE')
        gone.is_deleted = True
        gone.save(update_fields=['is_deleted'])
        self.assertNotIn(str(gone.pk), [str(s['id']) for s in self.client.get(SUPPLIERS).data])

        order = self.pair_order(self.asha)
        lenses = [self.item('SINGLE_PAIR', [self.piece(order, 'RE'), self.piece(order, 'LE')])]
        err = self.post_po(gone.pk, lenses, expect=400)
        self.assertIn('supplier', err)
        self.assertFalse(LensPurchaseOrder.objects.filter(supplier=gone).exists())

        # Nor as a vendor change on an existing PO.
        po = self.post_po(self.lab.pk, lenses, status='DRAFT')
        res = self.client.patch(f"{URL}{po['id']}/", {'supplier': str(gone.pk)}, format='json')
        self.assertEqual(res.status_code, 400, res.content)
        self.assertIn('supplier', res.data)

    def test_existing_po_keeps_its_supplier_after_the_supplier_is_deleted(self):
        order = self.pair_order(self.asha)
        po = self.post_po(self.lab.pk, [self.item('SINGLE_PAIR', [self.piece(order, 'RE'), self.piece(order, 'LE')])])
        self.lab.is_deleted = True
        self.lab.save(update_fields=['is_deleted'])
        res = self.client.patch(f"{URL}{po['id']}/", {'supplier': str(self.lab.pk), 'remarks': 'Call before dispatch'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(str(res.data['supplier']), str(self.lab.pk))
        self.assertEqual(res.data['supplier_name'], 'Essilor Lab')
