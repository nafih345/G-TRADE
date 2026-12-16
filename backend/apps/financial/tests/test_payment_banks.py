"""Bank / UPI payments land in the bank the user picked; Cash can be marked Unpaid."""
from rest_framework.test import APITestCase

from apps.financial.models import AccountGroup, ChartOfAccount
from apps.purchasing.models import PurchaseInvoice, Supplier
from apps.sales.models import Dealer, EyeExamination, Invoice, Payment, WholesalePaymentCollection

from .helpers import D, TODAY, balance, ledger_is_balanced, live, make_user
from .test_sources import Booked


def make_bank(name='HDFC Current', code='100201'):
    group = AccountGroup.objects.get(name='Bank Accounts')
    return ChartOfAccount.objects.create(code=code, name=name, account_group=group, account_subtype='BANK')


class PaymentBankPostingTests(Booked):
    def setUp(self):
        self.hdfc = make_bank()

    def test_upi_and_bank_receipts_debit_the_chosen_bank(self):
        with self.booked():
            inv = Invoice.objects.create(invoice_number='INV-B1', invoice_date=TODAY, customer_name='Asha',
                                         total_amount=D('1000'), net_amount=D('1000'))
            Payment.objects.create(invoice=inv, amount=D('300'), method='UPI', payment_date=TODAY, bank_account=self.hdfc)
            Payment.objects.create(invoice=inv, amount=D('200'), method='Bank Transfer', payment_date=TODAY)
        self.assertEqual(balance('100201'), D('300'))
        self.assertEqual(balance('1002'), D('200'))  # no bank picked -> the default Bank mapping
        self.assertTrue(ledger_is_balanced())

    def test_wholesale_collection_uses_the_chosen_bank(self):
        dealer = Dealer.objects.create(dealer_code='DL-9', business_name='Metro', phone='1')
        with self.booked():
            WholesalePaymentCollection.objects.create(receipt_number='R-9', dealer=dealer, payment_date=TODAY,
                                                      payment_method='Bank Transfer', amount_paid=D('500'),
                                                      bank_account=self.hdfc)
        self.assertEqual(balance('100201'), D('500'))
        self.assertEqual(balance('1002'), 0)

    def test_gpay_eye_test_fee_debits_the_linked_bank(self):
        with self.booked():
            EyeExamination.objects.create(patient_name='Asha', test_no='T-1', fee_status='PAID', fee_amount=D('250'),
                                          fee_paid_amount=D('250'), fee_payment_mode='UPI', fee_bank_account=self.hdfc)
        self.assertEqual(balance('100201'), D('250'))
        self.assertTrue(ledger_is_balanced())


class EyeTestFeeBankApiTests(APITestCase):
    url = '/api/sales/eye-examinations/'

    def setUp(self):
        self.hdfc = make_bank()

    def _post(self, **fee):
        body = {'patient_id': 'P-1', 'patient_name': 'Asha', 'procedure_charge': 250, 'fee_paid_amount': 250}
        body.update(fee)
        return self.client.post(self.url, body, format='json')

    def test_gpay_keeps_the_bank_and_cash_drops_it(self):
        res = self._post(fee_payment_mode='UPI', fee_bank_account=str(self.hdfc.pk))
        self.assertEqual(res.status_code, 201, res.content)
        self.assertEqual(str(res.data['fee_bank_account']), str(self.hdfc.pk))
        self.assertEqual(res.data['fee_bank_account_name'], 'HDFC Current')
        res = self.client.patch(f"{self.url}{res.data['id']}/", {'fee_payment_mode': 'CASH'}, format='json')
        self.assertIsNone(res.data['fee_bank_account'])

    def test_non_bank_account_is_rejected(self):
        cash = ChartOfAccount.objects.get(code='1001')
        res = self._post(fee_payment_mode='UPI', fee_bank_account=str(cash.pk))
        self.assertEqual(res.status_code, 400)
        self.assertIn('fee_bank_account', res.data)


class PurchaseEntryPaymentTests(Booked):
    def setUp(self):
        from apps.purchasing.supplier_utils import get_or_create_supplier_ledger_account
        self.supplier = Supplier.objects.create(name='Essilor', supplier_code='SUP-9')
        self.supplier.ledger_account = get_or_create_supplier_ledger_account(self.supplier)
        self.supplier.save()
        self.ap_code = self.supplier.ledger_account.code

    def purchase(self, **kw):
        fields = dict(invoice_number='PE-9', supplier=self.supplier, purchase_date=TODAY, purchase_type='CASH',
                      tax_amount=D('0'), grand_total=D('1000'))
        fields.update(kw)
        return PurchaseInvoice.objects.create(**fields)

    def test_unpaid_cash_purchase_leaves_the_payable_open(self):
        with self.booked():
            pi = self.purchase(payment_method='CASH', payment_status='UNPAID', paid_amount=0)
        self.assertFalse(live('purchasing', 'purchase_payment', pi.pk).exists())
        self.assertEqual(balance(self.ap_code), D('1000'))
        self.assertEqual(balance('1001'), 0)

    def test_paid_cash_purchase_settles_from_cash(self):
        with self.booked():
            self.purchase(payment_method='CASH', payment_status='PAID', paid_amount=D('1000'))
        self.assertEqual(balance(self.ap_code), 0)
        self.assertEqual(balance('1001'), D('-1000'))

    def test_upi_purchase_credits_the_linked_bank(self):
        bank = make_bank('SBI Savings', '100202')
        with self.booked():
            self.purchase(payment_method='UPI', paid_amount=D('1000'), bank_account=bank)
        self.assertEqual(balance('100202'), D('-1000'))
        self.assertEqual(balance('1002'), 0)
        self.assertTrue(ledger_is_balanced())


class BankApiTests(APITestCase):
    def test_list_and_quick_add(self):
        self.assertEqual([b['code'] for b in self.client.get('/api/financial/bank-accounts/').data], ['1002'])
        res = self.client.post('/api/financial/bank-accounts/', {'name': 'ICICI'}, format='json')
        self.assertEqual(res.status_code, 403)
        self.client.force_authenticate(make_user())
        res = self.client.post('/api/financial/bank-accounts/',
                               {'name': 'ICICI Current', 'account_holder': 'GreenSol Solutions',
                                'account_number': '004200001234', 'ifsc': 'icic0000001'}, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        self.assertEqual(res.data['code'], '100201')
        self.assertEqual(res.data['description'], 'GreenSol Solutions · A/c XXXX XXXX 1234 · ICIC0000001')
        self.assertEqual(res.data['account_number'], 'XXXX XXXX 1234')  # never the full number
        dup = self.client.post('/api/financial/bank-accounts/', {'name': 'icici current'}, format='json')
        self.assertEqual(dup.status_code, 400)

    def test_sale_split_records_the_bank_per_mode_and_rejects_non_banks(self):
        bank = make_bank()
        body = {'document_type': 'INVOICE', 'invoice_date': TODAY.isoformat(), 'status': 'PARTIAL',
                'total_amount': 1000, 'net_amount': 1000, 'items': [], 'customer_name': 'Ravi',
                'payment_splits': {'cash': 300, 'upi': 200}, 'payment_banks': {'upi': str(bank.pk)}}
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post('/api/sales/invoices/', body, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        again = self.client.get(f"/api/sales/invoices/{res.data['id']}/").data
        self.assertEqual(again['payment_banks'], {'card': None, 'upi': str(bank.pk), 'bank': None})
        self.assertEqual(balance('100201'), D('200'))

        cash = ChartOfAccount.objects.get(code='1001')
        bad = self.client.post('/api/sales/invoices/', {**body, 'payment_banks': {'upi': str(cash.pk)}}, format='json')
        self.assertEqual(bad.status_code, 400)

    def test_card_upi_bank_need_a_bank_and_keep_their_utr(self):
        hdfc, sbi = make_bank(), make_bank('SBI Savings', '100202')
        body = {'document_type': 'INVOICE', 'invoice_date': TODAY.isoformat(), 'status': 'PAID',
                'total_amount': 1000, 'net_amount': 1000, 'items': [], 'customer_name': 'Ravi',
                'payment_splits': {'cash': 100, 'card': 400, 'upi': 300, 'bank': 200},
                'payment_banks': {'card': str(hdfc.pk), 'upi': str(sbi.pk), 'bank': None},
                'payment_references': {'card': 'APPR-77', 'upi': 'UTR123456', 'bank': ''}}
        # A digital amount without its bank is refused, and nothing is saved.
        missing = self.client.post('/api/sales/invoices/', body, format='json')
        self.assertEqual(missing.status_code, 400)
        self.assertIn('Bank Transfer', str(missing.data['payment_banks']))
        self.assertFalse(Invoice.objects.filter(customer_name='Ravi').exists())

        body['payment_banks']['bank'] = str(sbi.pk)
        with self.captureOnCommitCallbacks(execute=True):
            res = self.client.post('/api/sales/invoices/', body, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        self.assertEqual(res.data['payment_banks'], {'card': str(hdfc.pk), 'upi': str(sbi.pk), 'bank': str(sbi.pk)})
        self.assertEqual(res.data['payment_references'], {'card': 'APPR-77', 'upi': 'UTR123456', 'bank': ''})
        self.assertEqual(balance('100201'), D('400'))   # card settles into HDFC
        self.assertEqual(balance('100202'), D('500'))   # UPI + transfer into SBI
        self.assertEqual(balance('1002'), 0)
        upi = Payment.objects.get(invoice_id=res.data['id'], method='UPI')
        self.assertEqual(upi.reference_no, 'UTR123456')

        # A bank-less request (older client, no payment_banks) still falls back to the mapping.
        legacy = {k: v for k, v in body.items() if k not in ('payment_banks', 'payment_references')}
        legacy['customer_name'] = 'Legacy'
        self.assertEqual(self.client.post('/api/sales/invoices/', legacy, format='json').status_code, 201)
        self.client.force_authenticate(make_user('ACCOUNTANT'))
        book = self.client.get('/api/financial/reports/bankbook/', {'account': str(sbi.pk)}).data
        self.assertIn('UTR123456', [r['reference'] for r in book['rows']])

    def test_purchase_serializer_drops_stale_bank_and_zeroes_unpaid_cash(self):
        supplier = Supplier.objects.create(name='Hoya', supplier_code='SUP-10')
        bank = make_bank()
        body = {'invoice_number': 'PE-API', 'supplier': str(supplier.pk), 'purchase_date': TODAY.isoformat(),
                'purchase_type': 'CASH', 'payment_method': 'CASH', 'payment_status': 'UNPAID',
                'paid_amount': 500, 'grand_total': 500, 'bank_account': str(bank.pk), 'items': []}
        res = self.client.post('/api/purchase/invoices/', body, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        self.assertIsNone(res.data['bank_account'])
        self.assertEqual(D(res.data['paid_amount']), 0)


def bank_body(bank_name, number, ifsc='SBIN0001234', holder='GreenSol Solutions', **extra):
    return {'bank_name': bank_name, 'account_holder': holder, 'account_number': number, 'ifsc_code': ifsc, **extra}


class BankMasterApiTests(APITestCase):
    URL = '/api/financial/banks/'

    def setUp(self):
        self.client.force_authenticate(make_user())

    def test_create_edit_default_card_and_deactivate(self):
        res = self.client.post(self.URL, {
            'bank_name': 'SBI', 'account_name': 'SBI ABDU', 'branch_name': 'Kozhikode', 'address': 'Main Rd',
            'account_number': '37287309223', 'account_holder': 'Abdu', 'ifsc_code': 'sbin0001234',
            'is_default_card': True}, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        bank = res.data
        self.assertEqual((bank['code'], bank['sl_no'], bank['ifsc_code']), ('100201', 1, 'SBIN0001234'))
        self.assertTrue(bank['is_default_card'])
        from apps.financial.mapping import resolve_role
        self.assertEqual(str(resolve_role('PAYMENT_CARD').pk), bank['id'])

        # Same A/c number twice and a malformed IFSC are refused.
        dup = self.client.post(self.URL, bank_body('SBI 2', '37287309223'), format='json')
        self.assertEqual(dup.status_code, 400)
        self.assertIn('account_number', dup.data)
        self.assertIn('ifsc_code', self.client.post(self.URL, bank_body('X', '123456789012', ifsc='BAD'), format='json').data)

        res = self.client.patch(f"{self.URL}{bank['id']}/", {'account_name': 'SBI Current', 'sl_no': 5}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual((res.data['name'], res.data['sl_no'], res.data['branch_name']), ('SBI Current', 5, 'Kozhikode'))

        # The card-default bank can't be deactivated; once another bank takes cards, it can.
        self.assertEqual(self.client.delete(f"{self.URL}{bank['id']}/").status_code, 400)
        esaf = self.client.post(self.URL, bank_body('ESAF PRECIUS', '500100200300', ifsc='ESMF0001234',
                                                    is_default_card=True), format='json').data
        self.assertTrue(esaf['is_default_card'])
        res = self.client.delete(f"{self.URL}{bank['id']}/")
        self.assertEqual(res.data['status'], 'Inactive')
        picker = [b['name'] for b in self.client.get('/api/financial/bank-accounts/').data]
        self.assertNotIn('SBI Current', picker)
        self.assertIn('SBI Current', [b['name'] for b in self.client.get(self.URL).data])

    def test_default_bank_is_the_bank_role_and_pre_selected_in_pickers(self):
        # Out of the box the system 1002 account is the default bank.
        picker = self.client.get('/api/financial/bank-accounts/').data
        self.assertEqual([b['code'] for b in picker if b['is_default_bank']], ['1002'])

        hdfc = self.client.post(self.URL, bank_body('HDFC', '501002003004', ifsc='HDFC0001234', is_default_bank=True),
                                format='json').data
        self.assertTrue(hdfc['is_default_bank'])
        from apps.financial.mapping import resolve_role
        self.assertEqual(str(resolve_role('BANK').pk), hdfc['id'])  # blank bank posts here too
        picker = self.client.get('/api/financial/bank-accounts/').data
        self.assertEqual([b['name'] for b in picker if b['is_default_bank']], ['HDFC'])

        # The default can't be deactivated until another bank takes over (one-click PATCH).
        self.assertEqual(self.client.delete(f"{self.URL}{hdfc['id']}/").status_code, 400)
        icici = self.client.post(self.URL, bank_body('ICICI', '601002003004', ifsc='ICIC0001234'), format='json').data
        self.assertFalse(icici['is_default_bank'])
        res = self.client.patch(f"{self.URL}{icici['id']}/", {'is_default_bank': True}, format='json')
        self.assertTrue(res.data['is_default_bank'])
        self.assertEqual(self.client.delete(f"{self.URL}{hdfc['id']}/").data['status'], 'Inactive')

    def test_system_bank_cannot_be_deactivated_and_staff_cannot_write(self):
        sys_bank = ChartOfAccount.objects.get(code='1002')
        self.assertEqual(self.client.delete(f"{self.URL}{sys_bank.pk}/").status_code, 400)
        self.client.force_authenticate(make_user('MANAGER', 'mgr'))
        self.assertEqual(self.client.post(self.URL, {'bank_name': 'Y'}, format='json').status_code, 403)
