"""Convert Invoice to Order: invoice, stock, receipts and books are reversed together, the order is
restored, and the invoice stays on record."""
import threading
from decimal import Decimal as D

from django.db import close_old_connections, connection
from django.test import TransactionTestCase, skipUnlessDBFeature

from apps.financial.models import FiscalPeriod, JournalEntry
from apps.financial.tests.helpers import TODAY, balance, ledger_is_balanced, live, make_user, make_warehouse
from apps.inventory.models import StockLedger
from apps.products.models import Product
from apps.purchasing.models import LensPurchaseOrderPiece
from apps.purchasing.tests.test_customer_lens_allocation import AllocationBase, SALES
from apps.sales.models import Customer, Invoice, InvoiceOrderReversal, Payment


class ReversalBase(AllocationBase):
    def url(self, inv):
        return f'{SALES}{inv.pk}/convert-to-order/'

    def undo(self, inv, expect=200, **body):
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post(self.url(inv), {'reason': 'Incorrect customer-specific lens allocation', **body},
                                   format='json')
        self.assertEqual(res.status_code, expect, res.content)
        return Invoice.objects.get(pk=res.data['order']['id']) if expect == 200 else res

    def codes(self, inv):
        return [b['code'] for b in self.client.get(self.url(inv)).data['blockers']]

    def books(self):
        return {c: balance(c) for c in self.CODES}

    def setUp(self):
        super().setUp()
        from apps.financial.mapping import resolve_role
        self.CODES = {r: resolve_role(r).code for r in (
            'CASH', 'RETAIL_RECEIVABLE', 'CUSTOMER_ADVANCES', 'RETAIL_SALES', 'COGS', 'INVENTORY')}

    def bal(self, role):
        return balance(self.CODES[role])


class WrongShanInvoiceTests(ReversalBase):
    """The state the bug left behind: Nafih's reserved lens went out on Shan's invoice."""

    def setUp(self):
        super().setUp()
        self.nafih_order = self.save_doc(self.nafih, [self.lens_line()], 'ORDER')
        self.buy_and_receive(self.nafih_order)
        self.inventory_before = self.bal('INVENTORY')
        from unittest import mock
        with mock.patch('apps.purchasing.lens_allocation.StockGuard.__call__'):   # the old behaviour
            self.inv = self.save_doc(self.shan, [self.lens_line()], splits={'cash': 500}, test_no='',
                                     fulfillment_notes='call first')
        self.assertEqual(self.stock(self.hmc), 0)
        self.assertEqual(self.bal('RETAIL_RECEIVABLE'), D('700'))

    def test_full_reversal(self):
        receipt = Payment.objects.get(invoice=self.inv)
        pre = self.client.get(self.url(self.inv)).data
        self.assertTrue(pre['eligible'], pre)
        self.assertIn('500', pre['payment_note'])
        order = self.undo(self.inv)

        # invoice kept, clearly reversed
        self.inv.refresh_from_db()
        self.assertEqual((self.inv.status, self.inv.document_type, self.inv.net_amount), ('CANCELLED', 'INVOICE', D('1200')))
        self.assertEqual(self.inv.items.count(), 1)
        row = self.client.get(f'{SALES}{self.inv.pk}/').data
        self.assertEqual((row['reversal']['label'], row['reversal']['restored_order_number']),
                         ('Converted Back to Order', order.invoice_number))

        # order restored for Shan with everything on it
        line, old = order.items.get(), self.inv.items.get()
        self.assertEqual((order.document_type, order.customer_id, order.net_amount, order.paid_amount, order.status),
                         ('ORDER', self.shan.pk, D('1200'), D('500'), 'PARTIAL'))
        self.assertEqual((line.product_id, line.quantity, line.selling_unit, line.lens_eye, line.lens_details),
                         (old.product_id, old.quantity, old.selling_unit, old.lens_eye, old.lens_details))
        self.assertEqual(order.fulfillment_notes, 'call first')
        self.assertEqual(order.fulfillment_status, 'Pending Supplier Purchase')
        self.assertEqual(self.queue_row(order)['queue_status'], 'PENDING_PURCHASE')

        # the lens is Nafih's again, once
        self.assertEqual(self.stock(self.hmc), 1)
        self.assertEqual((self.held(self.nafih_order), self.held(order)), (1, 0))
        self.assertEqual(self.queue_row(self.nafih_order)['queue_status'], 'READY')
        self.assertEqual(sum(StockLedger.objects.filter(reference_id=self.inv.pk).values_list('quantity', flat=True)), 0)

        # same receipt, now the order's advance; books back to where they were
        receipt.refresh_from_db()
        self.assertEqual((receipt.invoice_id, receipt.amount, receipt.status), (order.pk, D('500'), 'Completed'))
        self.assertEqual(Payment.all_objects.count(), 1)
        self.assertEqual([self.bal(r) for r in ('CASH', 'CUSTOMER_ADVANCES', 'RETAIL_RECEIVABLE', 'RETAIL_SALES', 'COGS')],
                         [D('500'), D('500'), 0, 0, 0])
        self.assertEqual(self.bal('INVENTORY'), self.inventory_before)
        self.assertTrue(ledger_is_balanced())
        self.assertFalse(live('sales', 'invoice', self.inv.pk).exists())
        self.assertEqual(JournalEntry.objects.filter(source_event='invoice', reference_id=self.inv.pk).count(), 2)

        # audit
        rev = InvoiceOrderReversal.objects.get()
        self.assertEqual((rev.invoice_number, rev.invoice_amount, rev.converted_by_name, rev.statuses_before['status']),
                         (self.inv.invoice_number, D('1200'), 'owner-alloc', 'PARTIAL'))
        self.assertEqual(rev.stock_restored[0]['quantity'], 1)
        self.assertTrue(rev.accounting['reversal'] and rev.payments[0]['new_entry'])
        hist = self.client.get(f'{SALES}{order.pk}/order-history/').data
        self.assertEqual(hist['reversals'][0]['text'],
                         'Invoice converted back to Order – Reason: Incorrect customer-specific lens allocation')
        self.assertIn('Incorrect customer-specific', hist['events'][0]['note'])

        # Shan's order goes the normal way to his own lens and invoice; Nafih bills his
        self.convert_doc(order, expect=400)
        self.buy_and_receive(order)
        self.convert_doc(order)
        self.convert_doc(self.nafih_order)
        self.assertEqual(self.stock(self.hmc), 0)
        self.assertEqual((self.bal('CUSTOMER_ADVANCES'), self.bal('RETAIL_RECEIVABLE')), (0, D('1900')))
        self.assertTrue(ledger_is_balanced())

    def test_only_once_and_locked_afterwards(self):
        order = self.undo(self.inv)
        self.assertEqual(self.undo(self.inv, expect=409).data['code'], 'already_reversed')
        self.assertEqual(self.codes(self.inv), ['already_reversed'])
        for method, url, body in (
                ('patch', f'{SALES}{self.inv.pk}/', {'status': 'PAID', 'items': [self.lens_line()]}),
                ('patch', f'{SALES}{self.inv.pk}/', {'fulfillment_status': 'Delivered'}),
                ('post', f'{SALES}{self.inv.pk}/convert/', {'document_type': 'ORDER'}),
                ('post', f'{SALES}{self.inv.pk}/add-payments/', {'payments': [{'method': 'Cash', 'amount': 1}]})):
            res = getattr(self.client, method)(url, body, format='json')
            self.assertEqual(res.status_code, 409, (url, res.content))
        self.assertIn(self.client.delete(f'{SALES}{self.inv.pk}/').status_code, (400, 409))
        self.assertTrue(Invoice.objects.filter(pk=self.inv.pk, status='CANCELLED').exists())
        self.assertEqual(self.stock(self.hmc), 1)
        self.assertEqual(Invoice.objects.filter(document_type='ORDER', customer=self.shan).get(), order)

    def test_reason_permission_and_sign_in(self):
        self.undo(self.inv, expect=400, reason=' ')
        self.client.force_authenticate(make_user('CASHIER', 'till'))
        pre = self.client.get(self.url(self.inv)).data
        self.assertFalse(pre['eligible'])
        self.assertIn('permission', pre['permission'])
        self.undo(self.inv, expect=403)
        self.client.force_authenticate(None)
        self.assertIn(self.client.post(self.url(self.inv), {'reason': 'abc'}, format='json').status_code, (401, 403))
        self.inv.refresh_from_db()
        self.assertEqual(self.inv.status, 'PARTIAL')

    def test_locked_period_return_refund_and_wrong_customer_are_refused(self):
        period = FiscalPeriod.objects.create(name='Closed', start_date=TODAY, end_date=TODAY, status='CLOSED')
        self.assertIn('period_closed', self.codes(self.inv))
        self.undo(self.inv, expect=409)
        period.delete() if not hasattr(period, 'hard_delete') else period.hard_delete()
        refund = Payment.objects.create(invoice=self.inv, amount=D('-100'), method='Cash', payment_date=TODAY)
        self.assertEqual(self.codes(self.inv), ['refunded'])
        Payment.all_objects.filter(pk=refund.pk).update(amount=100, notes='Receipt Voucher RV-1')
        self.assertEqual(self.codes(self.inv), ['voucher'])
        Payment.all_objects.filter(pk=refund.pk).update(notes='', method='Cheque')
        self.assertEqual(self.codes(self.inv), ['cheque'])
        Payment.all_objects.filter(pk=refund.pk).update(is_deleted=True)
        LensPurchaseOrderPiece.objects.update(sales_order=self.inv)   # Nafih's lens tied to Shan's bill
        self.assertEqual(self.codes(self.inv), ['customer_mismatch'])
        self.undo(self.inv, expect=409)
        self.assertEqual(self.stock(self.hmc), 0)

    def test_a_posting_failure_changes_nothing(self):
        from unittest import mock
        from apps.financial.services import AccountingError
        with mock.patch('apps.financial.integration.book_source', side_effect=AccountingError('no account')):
            res = self.undo(self.inv, expect=409)
        self.assertEqual(res.data['code'], 'posting_failed')
        self.inv.refresh_from_db()
        self.assertEqual((self.inv.status, self.inv.paid_amount), ('PARTIAL', D('500')))
        self.assertEqual(self.stock(self.hmc), 0)
        self.assertFalse(InvoiceOrderReversal.objects.exists())
        self.assertFalse(Invoice.objects.filter(document_type='ORDER', customer=self.shan).exists())

    def test_relabelling_a_posted_invoice_is_refused(self):
        for res in (self.client.post(f'{SALES}{self.inv.pk}/convert/', {'document_type': 'ORDER'}, format='json'),
                    self.client.patch(f'{SALES}{self.inv.pk}/', {'document_type': 'ORDER'}, format='json')):
            self.assertEqual((res.status_code, res.data['code']), (409, 'use_convert_to_order'))


class BilledOrderTests(ReversalBase):
    def test_a_billed_order_gets_its_lens_number_and_reservation_back(self):
        order = self.save_doc(self.nafih, [self.lens_line()], 'ORDER', splits={'cash': 300})
        self.buy_and_receive(order)
        number = order.invoice_number
        with self.captureOnCommitCallbacks(execute=True):   # New Sale's settlement: new number, balance, delivered
            res = self.client.patch(f'{SALES}{order.pk}/', {
                'document_type': 'INVOICE', 'invoice_number': 'INV-SETTLED-1', 'fulfillment_status': 'Delivered',
                'delivered_at': TODAY.isoformat(), 'balance_receipts': {'cash': 900}}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        order.refresh_from_db()
        self.assertEqual((order.invoice_number, order.source_order_number, order.status), ('INV-SETTLED-1', number, 'PAID'))
        self.assertEqual(self.stock(self.hmc), 0)

        # Delivered: never put back without somebody saying the goods are in the shop.
        self.assertEqual(self.undo(order, expect=409).data['code'], 'delivered')
        restored = self.undo(order, goods_in_shop=True)
        self.assertEqual((restored.invoice_number, restored.order_status, restored.fulfillment_status, restored.delivered_at),
                         (number, 'READY_FOR_DELIVERY', 'Ready for Delivery', None))
        self.assertEqual((self.stock(self.hmc), self.held(restored)), (1, 1))
        self.assertEqual(LensPurchaseOrderPiece.objects.filter(
            sales_order=restored, sales_order_item=restored.items.get()).count(), 2)
        self.assertEqual((restored.paid_amount, self.bal('CUSTOMER_ADVANCES'), self.bal('CASH')), (D('1200'),) * 3)
        self.save_doc(self.shan, [self.lens_line()], expect=400)

        # Edit it as an ordinary order, bill it again, and undo that too.
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.patch(f'{SALES}{restored.pk}/', {'fulfillment_notes': 'edited', 'items': [self.lens_line()]}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.convert_doc(restored)
        self.assertEqual((self.stock(self.hmc), self.bal('CUSTOMER_ADVANCES')), (0, 0))
        again = self.undo(restored)
        self.assertNotIn(again.invoice_number, ('', restored.invoice_number))
        self.assertEqual((self.stock(self.hmc), self.held(again)), (1, 1))
        self.assertTrue(ledger_is_balanced())

    def test_unpaid_frame_invoice(self):
        frame = Product.objects.create(name='F', sku='F1', category_name='Frames', stock=3, cost_price=100)
        inv = self.save_doc(self.shan, [self.plain_line(frame, 2)])
        order = self.undo(inv)
        self.assertEqual((self.stock(frame), order.status, order.fulfillment_status), (3, 'UNPAID', 'Order Received'))
        self.assertEqual((self.bal('RETAIL_RECEIVABLE'), self.bal('RETAIL_SALES')), (0, 0))

    def test_edited_invoice_restores_what_it_still_holds(self):
        frame = Product.objects.create(name='F', sku='F2', category_name='Frames', stock=5, cost_price=100)
        inv = self.save_doc(self.shan, [self.plain_line(frame, 3)])
        for qty in (1, 4, 2):
            with self.captureOnCommitCallbacks(execute=True):
                self.client.patch(f'{SALES}{inv.pk}/', {'items': [self.plain_line(frame, qty)], 'net_amount': 500 * qty,
                                                        'total_amount': 500 * qty}, format='json')
            self.assertEqual(self.stock(frame), 5 - qty)
            self.assertEqual(sum(StockLedger.objects.filter(reference_id=inv.pk).values_list('quantity', flat=True)), -qty)
        self.undo(inv)
        self.assertEqual(self.stock(frame), 5)
        self.assertTrue(ledger_is_balanced())

    def test_card_upi_and_bank_receipts_keep_their_own_accounts(self):
        from apps.financial.tests.test_payment_banks import make_bank
        bank = make_bank()
        frame = Product.objects.create(name='F', sku='F3', category_name='Frames', stock=3, cost_price=100)
        ids = {k: str(bank.pk) for k in ('card', 'upi', 'bank')}
        inv = self.save_doc(self.shan, [self.plain_line(frame, 2)], splits={'cash': 100, 'card': 200, 'upi': 300, 'bank': 150},
                            payment_banks=ids)
        before = sorted(Payment.objects.filter(invoice=inv).values_list('pk', 'receipt_no', 'method', 'amount', 'bank_account_id'))
        self.assertEqual((len(before), self.bal('RETAIL_RECEIVABLE'), balance(bank.code)), (4, D('250'), D('650')))
        order = self.undo(inv)
        self.assertEqual(sorted(Payment.objects.filter(invoice=order).values_list('pk', 'receipt_no', 'method', 'amount', 'bank_account_id')), before)
        self.assertEqual((self.bal('CASH'), balance(bank.code), self.bal('CUSTOMER_ADVANCES'), self.bal('RETAIL_RECEIVABLE')),
                         (D('100'), D('650'), D('750'), 0))
        self.assertTrue(ledger_is_balanced())

    def test_reconciled_returned_and_unnamed_invoices_are_refused(self):
        from apps.financial.models import PendingBankSettlement
        from apps.financial.tests.test_payment_banks import make_bank
        from apps.sales.models import SalesReturn
        bank = make_bank()
        frame = Product.objects.create(name='F', sku='F4', category_name='Frames', stock=3, cost_price=100)
        inv = self.save_doc(self.shan, [self.plain_line(frame, 1)], splits={'bank': 500}, payment_banks={'bank': str(bank.pk)})
        entry = live('sales', 'payment', Payment.objects.get(invoice=inv).pk).get()
        row = PendingBankSettlement.objects.create(number='BS-1', direction='RECEIVE', party_name='Shan', amount=500, agreed_date=TODAY,
                                                   expected_date=TODAY, status='SETTLED', journal_entry=entry)
        self.assertEqual(self.codes(inv), ['reconciled'])
        self.undo(inv, expect=409)
        PendingBankSettlement.objects.filter(pk=row.pk).update(status='CANCELLED')
        ret = SalesReturn.objects.create(return_number='SR-1', original_invoice=inv, return_date=TODAY)
        self.assertEqual(self.codes(inv), ['has_return'])
        self.undo(inv, expect=409)
        SalesReturn.objects.filter(pk=ret.pk).update(status='CANCELLED')
        Invoice.objects.filter(pk=inv.pk).update(customer=None, customer_name='')
        self.assertEqual(self.codes(inv), ['customer_unknown'])
        self.undo(inv, expect=409)
        self.assertEqual((self.stock(frame), balance(bank.code)), (2, D('500')))


@skipUnlessDBFeature('has_select_for_update')
class ConcurrencyTests(TransactionTestCase):
    def setUp(self):
        make_warehouse()
        self.user = make_user('SUPER_ADMIN', 'owner-conc')
        self.lens = Product.objects.create(name='L', sku='L1', category_name='Prescription Lenses', stock=1, cost_price=10)
        self.people = [Customer.objects.create(name=f'Cust {c}', patient_code=f'C-{c}') for c in 'ABCD']

    def race(self, calls):
        from rest_framework.test import APIClient
        gate, out = threading.Barrier(len(calls)), []

        def run(method, url, body):
            try:
                client = APIClient(raise_request_exception=False)
                client.force_authenticate(self.user)
                gate.wait()
                out.append(getattr(client, method)(url, body, format='json').status_code)
            finally:
                close_old_connections()
                connection.close()
        threads = [threading.Thread(target=run, args=c) for c in calls]
        [t.start() for t in threads]
        [t.join(60) for t in threads]
        self.lens.refresh_from_db()
        return sorted(out)

    def body(self, customer, kind='INVOICE'):
        return {'document_type': kind, 'invoice_date': TODAY.isoformat(), 'status': 'UNPAID', 'customer': str(customer.pk),
                'customer_name': customer.name, 'total_amount': 10, 'net_amount': 10, 'items': [{
                    'product': str(self.lens.pk), 'item_type': 'LENS', 'description': 'L', 'quantity': 1, 'unit_price': 10,
                    'subtotal': 10, 'selling_unit': 'PAIR', 'lens_eye': 'BOTH',
                    'lens_details': {'rx': {'re': {'sph': '-1.00'}, 'le': {'sph': '-1.00'}}}}]}

    def test_two_tills_one_lens(self):
        from apps.company.models import BusinessSettings
        from django.core.cache import cache
        s = BusinessSettings.load()
        s.preferences = {**(s.preferences or {}), 'allow_negative_stock': False}
        s.save()
        cache.clear()
        self.assertEqual(self.race([('post', SALES, self.body(c)) for c in self.people]), [201, 400, 400, 400])
        self.assertEqual(self.lens.stock, 0)

    def test_an_order_and_strangers_race_for_its_lens(self):
        from rest_framework.test import APIClient
        client = APIClient()
        client.force_authenticate(self.user)
        order = client.post(SALES, self.body(self.people[0], 'ORDER'), format='json').data['id']
        got = self.race([('post', f'{SALES}{order}/convert/', {'document_type': 'INVOICE'})]
                        + [('post', SALES, self.body(c)) for c in self.people[1:3]])
        self.assertEqual(got[0], 200, got)
        self.assertEqual(Invoice.objects.get(pk=order).document_type, 'INVOICE')

    def test_double_click_reverses_once(self):
        from rest_framework.test import APIClient
        client = APIClient()
        client.force_authenticate(self.user)
        inv = client.post(SALES, self.body(self.people[0]), format='json').data['id']
        url = f'{SALES}{inv}/convert-to-order/'
        self.assertEqual(self.race([('post', url, {'reason': 'double click'})] * 3), [200, 409, 409])
        self.assertEqual(self.lens.stock, 1)
        self.assertEqual(InvoiceOrderReversal.objects.count(), 1)
