"""Retail customer advances applied to later bills."""
import uuid

from apps.financial.models import JournalEntry
from apps.products.models import Product
from apps.sales.models import Customer, Invoice, InvoiceItem, Payment, SalesReturn

from .helpers import D, TODAY, balance, ledger_is_balanced, lines_of, make_user
from .test_settlements import API, SettlementApiBase

INV, PAY = '/api/sales/invoices/', '/api/sales/payments/'


class CustomerAdvanceBase(SettlementApiBase):
    def setUp(self):
        super().setUp()
        self.boss = make_user('ADMINISTRATOR', username='boss')
        self.asha = Customer.objects.create(name='Asha Menon', phone='9847012345')

    def tearDown(self):
        self.assertTrue(ledger_is_balanced())

    def bill(self, number='INV-A1', net='1000', customer=None, **extra):
        with self.captureOnCommitCallbacks(execute=True):
            return Invoice.objects.create(**{
                'invoice_number': number, 'invoice_date': TODAY, 'customer': customer or self.asha, 'customer_name': 'Asha Menon',
                'total_amount': D(net), 'net_amount': D(net), 'status': 'UNPAID', 'document_type': 'INVOICE', **extra})

    def advance(self, amount='600'):
        res = self.post('receipt', {
            'party_kind': 'customer', 'party': str(self.asha.pk), 'date': str(TODAY), 'idempotency_key': uuid.uuid4().hex,
            'on_account': amount, 'allocations': [], 'payments': [{'method': 'Cash', 'amount': amount}]})
        self.assertEqual(res.status_code, 201, res.data)
        return Payment.objects.get(receipt_no__startswith=res.data['number'])

    def screen(self):
        res = self.client.get(f'{API}/supplier-credits/', {'party_kind': 'customer', 'party': str(self.asha.pk)})
        self.assertEqual(res.status_code, 200, res.data)
        return res.data

    def apply(self, pay, bill, amount, ok=True, key=None):
        res = self.post('adjust', {
            'party_kind': 'customer', 'party': str(self.asha.pk), 'date': str(TODAY), 'idempotency_key': key or uuid.uuid4().hex,
            'credits': [{'kind': 'receipt' if isinstance(pay, Payment) else 'sales_return', 'id': str(pay.pk), 'amount': amount}],
            'allocations': [{'bill': str(bill.pk), 'amount': amount}]})
        self.assertEqual(res.status_code, 201 if ok else 400, res.data)
        return res.data

    def reverse(self, number, status=200, **extra):
        je = JournalEntry.objects.get(entry_number=number)
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post(f'/api/financial/journals/{je.pk}/reverse/', {'reason': 'Undo', **extra}, format='json')
        self.assertEqual(res.status_code, status, res.data)
        return res.data

    def send(self, method, url, body=None, status=None):
        self.client.force_authenticate(self.boss)
        with self.captureOnCommitCallbacks(execute=True):
            res = getattr(self.client, method)(url, body, format='json')
        self.client.force_authenticate(self.user)
        if status:
            self.assertEqual(res.status_code, status, getattr(res, 'data', ''))
        return res


class CustomerAdvanceTests(CustomerAdvanceBase):
    def test_advance_moves_from_customer_advances_to_the_bill(self):
        pay, inv = self.advance(), self.bill()
        self.assertEqual((balance('2030'), balance('1004')), (D('600'), D('1000')))
        got = self.screen()
        self.assertEqual((got['available_credit'], got['total_due'], got['credits'][0]['kind']), ('600.00', '1000.00', 'receipt'))
        self.assertEqual(self.bills('customer', self.asha)['available_credit'], '600.00')
        je = self.apply(pay, inv, '400')
        inv.refresh_from_db()
        self.assertEqual((inv.paid_amount, inv.status), (D('400'), 'PARTIAL'))
        entry = JournalEntry.objects.get(pk=je['id'])
        self.assertEqual(lines_of(entry), {'2030': D('400'), '1004': D('-400')})
        self.assertEqual((balance('2030'), balance('1004'), balance('1001')), (D('200'), D('600'), D('600')))
        self.assertEqual(self.screen()['available_credit'], '200.00')
        ledger = self.client.get(f'{API}/party-ledger/', {'party_kind': 'customer', 'party': str(self.asha.pk)}).data
        self.assertEqual((ledger['closing_balance'], ledger['outstanding_bills']), ('400.00', '600.00'))
        row = next(r for r in ledger['rows'] if r.get('bill_id') == str(inv.pk))
        self.assertEqual([(s['kind'], s['amount']) for s in row['settled_by']], [('advance', '400.00')])
        history = self.send('get', f'{INV}{inv.pk}/payment-history/', status=200)
        self.assertEqual((history.data['summary']['advance_applied'], history.data['summary']['without_receipt']), ('400.00', '0.00'))
        report = self.send('get', f'{INV}report/?date_from={TODAY}&date_to={TODAY}', status=200).data['results']
        self.assertEqual(report[0]['payment']['mode'], 'Advance / Credit')

        self.reverse(je['entry_number'])
        inv.refresh_from_db()
        self.assertEqual((inv.paid_amount, inv.status), (D('0'), 'UNPAID'))
        self.assertEqual((balance('2030'), balance('1004')), (D('600'), D('1000')))

    def test_limits_and_repeat(self):
        pay, inv = self.advance(), self.bill(net='500')
        self.apply(pay, inv, '501', ok=False)
        ravi = Customer.objects.create(name='Ravi', phone='9000000000')
        self.apply(pay, self.bill('INV-R', customer=ravi), '100', ok=False)
        self.apply(pay, self.bill('ORD-1', document_type='ORDER'), '100', ok=False)
        self.apply(pay, inv, '500', key='k')
        res = self.post('adjust', {
            'party_kind': 'customer', 'party': str(self.asha.pk), 'date': str(TODAY), 'idempotency_key': 'k',
            'credits': [{'kind': 'receipt', 'id': str(pay.pk), 'amount': '500'}],
            'allocations': [{'bill': str(inv.pk), 'amount': '500'}]})
        self.assertEqual((res.status_code, res.data['duplicate']), (200, True))
        inv.refresh_from_db()
        self.assertEqual((inv.paid_amount, inv.status), (D('500'), 'PAID'))
        self.apply(pay, self.bill('INV-A2'), '101', ok=False)

    def test_order_advance_and_unbooked_receipt_are_not_offered(self):
        order = self.bill('ORD-2', document_type='ORDER')
        with self.captureOnCommitCallbacks(execute=True):
            Payment.objects.create(receipt_no='R-O', invoice=order, customer=self.asha, amount=D('200'), method='Cash', payment_date=TODAY)
        Payment.objects.create(receipt_no='R-X', customer=self.asha, amount=D('200'), method='Cash', payment_date=TODAY)
        self.assertEqual(self.screen()['credits'], [])

    def test_refund_uses_the_advance_up(self):
        self.advance()
        with self.captureOnCommitCallbacks(execute=True):
            Payment.objects.create(receipt_no='RF-1', customer=self.asha, amount=D('-150'), method='Cash', payment_date=TODAY)
        self.assertEqual(self.screen()['available_credit'], '450.00')

    def test_an_applied_advance_cannot_be_refunded(self):
        pay = self.advance()
        self.apply(pay, self.bill(), '400')
        body = {'customer': str(self.asha.pk), 'method': 'Cash', 'payment_date': str(TODAY)}
        self.send('post', PAY, {**body, 'amount': '-300'}, status=400)
        self.assertEqual(Payment.objects.count(), 1)
        self.send('post', PAY, {**body, 'amount': '-200'}, status=201)
        self.assertEqual(self.screen()['available_credit'], '0.00')

    def test_applied_receipt_is_locked(self):
        pay, inv = self.advance(), self.bill()
        je = self.apply(pay, inv, '400')
        for method, url, body in (('patch', f'{PAY}{pay.pk}/', {'amount': '300'}), ('patch', f'{PAY}{pay.pk}/', {'status': 'CANCELLED'}),
                                  ('patch', f'{PAY}{pay.pk}/', {'invoice': str(self.bill('INV-Z').pk)}), ('delete', f'{PAY}{pay.pk}/', None)):
            res = self.send(method, url, body)
            self.assertGreaterEqual(res.status_code, 400, (method, body))
        from apps.deletions.policies import POSTED, SalesReceiptPolicy
        self.assertIn(je['entry_number'], str(SalesReceiptPolicy().dependencies(pay, POSTED)))
        receipt_journal = JournalEntry.objects.get(source_event='payment', reference_id=str(pay.pk))
        self.assertIn(je['entry_number'], str(self.reverse(receipt_journal.entry_number, status=400, confirm_automated=True)))
        pay.refresh_from_db()
        self.assertEqual((pay.amount, pay.invoice_id), (D('600'), None))

    def test_bill_is_locked_until_the_adjustment_is_reversed(self):
        pay, inv = self.advance(), self.bill()
        je = self.apply(pay, inv, '400')
        url = f'{INV}{inv.pk}/'
        other = Customer.objects.create(name='Ravi', phone='9000000000')
        for change in ({'status': 'CANCELLED'}, {'net_amount': '300'}, {'customer': str(other.pk)}):
            res = self.send('patch', url, change, status=400)
            self.assertIn(je['entry_number'], str(res.data), change)
        from apps.sales.invoice_reversal import blockers
        self.assertIn('advance_applied', [b['code'] for b in blockers(Invoice.objects.get(pk=inv.pk))])
        from apps.deletions.policies import POSTED, RetailDocumentPolicy
        self.assertIn(je['entry_number'], str(RetailDocumentPolicy().dependencies(inv, POSTED)))
        self.reverse(je['entry_number'])
        self.send('patch', url, {'status': 'CANCELLED'}, status=200)

    def test_editing_the_bill_in_new_sale_keeps_the_advance_once(self):
        res = self.send('post', INV, {
            'invoice_number': 'INV-E1', 'invoice_date': str(TODAY), 'document_type': 'INVOICE', 'net_amount': 1000, 'total_amount': 1000,
            'customer': str(self.asha.pk), 'customer_name': 'Asha Menon', 'items': [], 'payment_splits': {'cash': 100}}, status=201)
        inv = Invoice.objects.get(pk=res.data['id'])
        pay = self.advance()
        self.apply(pay, inv, '400')
        self.send('post', f'{INV}{inv.pk}/add-payments/', {'payments': [{'method': 'Cash', 'amount': 50}]}, status=201)
        later = '450.00'
        detail = self.send('get', f'{INV}{inv.pk}/').data
        self.assertEqual((detail['collected_later'], detail['payment_splits']['cash']), (later, '100.00'))
        self.send('patch', f'{INV}{inv.pk}/', {'items': [], 'payment_splits': {'cash': 100}}, status=200)
        inv.refresh_from_db()
        self.assertEqual(inv.paid_amount, D('100') + D(later))
        # A screen that loaded the bill before the advance and sends its own paid figure.
        self.send('patch', f'{INV}{inv.pk}/', {'paid_amount': '100'}, status=200)
        inv.refresh_from_db()
        self.assertEqual(inv.paid_amount, D('400'))   # never below the advance

    def test_receipt_of_a_cancelled_bill_is_an_advance(self):
        first = self.bill('INV-C1', paid_amount=D('300'), status='PARTIAL')
        with self.captureOnCommitCallbacks(execute=True):
            pay = Payment.objects.create(receipt_no='R-C1', invoice=first, customer=self.asha, amount=D('300'), method='Cash', payment_date=TODAY)
        self.assertEqual(self.screen()['credits'], [])
        self.send('patch', f'{INV}{first.pk}/', {'status': 'CANCELLED'}, status=200)
        self.assertEqual([c['number'] for c in self.screen()['credits']], ['R-C1'])
        je = self.apply(pay, self.bill('INV-C2'), '300')
        res = self.send('patch', f'{INV}{first.pk}/', {'status': 'PARTIAL'}, status=400)
        self.assertIn(je['entry_number'], str(res.data))


class RetailCreditNoteTests(CustomerAdvanceBase):
    """The Credit part of a Sales Return, applied to bills."""
    def note(self, amount='300', cash='0', bill=None, **extra):
        product = Product.objects.create(name=f'Frame {uuid.uuid4().hex[:5]}', stock=5, cost_price=D('0'), retail_price=D('1'))
        total = D(amount) + D(cash)
        bill = bill or self.bill(f'INV-S{uuid.uuid4().hex[:4]}', str(total), paid_amount=total, status='PAID')
        item = InvoiceItem.objects.create(invoice=bill, product=product, quantity=1, unit_price=total, subtotal=total)
        rows = [{'mode': 'CREDIT', 'amount': amount}] + ([{'mode': 'CASH', 'amount': cash}] if D(cash) else [])
        res = self.send('post', '/api/sales/returns/', {
            'original_document': str(bill.pk), 'settlements': rows,
            'items': [{'original_item': str(item.pk), 'return_qty': 1, 'return_reason_category': 'DAMAGED'}]}, status=201)
        return SalesReturn.objects.get(pk=res.data['id'])

    def test_credit_note_pays_a_later_bill(self):
        cn = self.note('300', cash='200')   # only the Credit part is the customer's to use
        later, before = self.bill('INV-L'), balance('1004')
        got = self.screen()
        self.assertEqual([(c['kind'], c['number'], c['available']) for c in got['credits']],
                         [('sales_return', cn.return_number, '300.00')])
        je = self.apply(cn, later, '300')
        later.refresh_from_db()
        self.assertEqual((later.paid_amount, later.status), (D('300'), 'PARTIAL'))
        self.assertEqual(balance('1004'), before)           # receivable to receivable
        entry = JournalEntry.objects.get(pk=je['id'])
        self.assertEqual({(l.account.code, l.debit, l.credit) for l in entry.lines.all()},
                         {('1004', D('300'), D('0')), ('1004', D('0'), D('300'))})
        self.apply(cn, later, '1', ok=False)
        self.reverse(je['entry_number'])
        later.refresh_from_db()
        self.assertEqual((later.paid_amount, self.screen()['available_credit']), (D('0'), '300.00'))

    def test_it_can_go_on_its_own_bill_and_the_statement_agrees(self):
        own = self.bill('INV-OWN', '400')
        cn = self.note('400', bill=own)
        ledger = lambda: self.client.get(f'{API}/party-ledger/', {'party_kind': 'customer', 'party': str(self.asha.pk)}).data
        self.assertEqual((ledger()['closing_balance'], ledger()['outstanding_bills']), ('0.00', '400.00'))
        self.assertEqual(balance('1004'), D('0'))
        self.apply(cn, own, '400')
        own.refresh_from_db()
        self.assertEqual((own.status, ledger()['closing_balance'], ledger()['outstanding_bills']), ('PAID', '0.00', '0.00'))

    def test_applied_credit_note_is_locked(self):
        cn, later = self.note(), self.bill('INV-L')
        je = self.apply(cn, later, '300')
        stock = [i.product.stock for i in cn.items.select_related('product')]
        res = self.send('post', f'/api/sales/returns/{cn.pk}/cancel/', {'reason': 'Twice'}, status=400)
        self.assertIn(je['entry_number'], str(res.data))
        cn.refresh_from_db()
        self.assertEqual((cn.status, [i.product.stock for i in cn.items.select_related('product')]), ('COMPLETED', stock))
        from apps.deletions.policies import POSTED, SalesReturnPolicy
        self.assertIn(je['entry_number'], str(SalesReturnPolicy().dependencies(cn, POSTED)))
        journal = JournalEntry.objects.get(source_event='sales_return', reference_id=str(cn.pk))
        self.assertIn(je['entry_number'], str(self.reverse(journal.entry_number, status=400, confirm_automated=True)))
        self.send('post', PAY, {'customer': str(self.asha.pk), 'method': 'Cash', 'payment_date': str(TODAY), 'amount': '-50'}, status=400)
        self.reverse(je['entry_number'])
        self.send('post', f'/api/sales/returns/{cn.pk}/cancel/', {'reason': 'Twice'}, status=200)
        self.assertEqual(self.screen()['credits'], [])

    def test_advance_and_credit_note_together(self):
        pay, cn, later = self.advance('200'), self.note('300'), self.bill('INV-L')
        res = self.post('adjust', {
            'party_kind': 'customer', 'party': str(self.asha.pk), 'date': str(TODAY), 'idempotency_key': 'both',
            'credits': [{'kind': 'receipt', 'id': str(pay.pk), 'amount': '200'}, {'kind': 'sales_return', 'id': str(cn.pk), 'amount': '300'}],
            'allocations': [{'bill': str(later.pk), 'amount': '500'}]})
        self.assertEqual(res.status_code, 201, res.data)
        later.refresh_from_db()
        self.assertEqual((later.paid_amount, balance('2030'), balance('1004')), (D('500'), D('0'), D('800')))   # 1000 + 300 billed - 300 note - 200 advance

    def test_cash_refund_leaves_no_credit(self):
        bill = self.bill('INV-C', '300')
        product = Product.objects.create(name='F', stock=5, cost_price=D('0'), retail_price=D('1'))
        item = InvoiceItem.objects.create(invoice=bill, product=product, quantity=1, unit_price=300, subtotal=300)
        self.send('post', '/api/sales/returns/', {
            'original_document': str(bill.pk), 'settlements': [{'mode': 'CASH', 'amount': '300'}],
            'items': [{'original_item': str(item.pk), 'return_qty': 1, 'return_reason_category': 'DAMAGED'}]}, status=201)
        self.assertEqual(self.screen()['credits'], [])
