"""Supplier.outstanding_balance across Purchase Entry create / edit / cancel / supplier change.

Found in the 2026-11-25 Windows upgrade rehearsal: editing an entry from 2,000 to 3,000 left the
supplier at 5,000, and an identical re-save at 8,000 — every save added the new balance to a
supplier object loaded (select_related / serializer validation) before the old balance had been
taken off, and saving that object overwrote the reversal. The books (AP sub-ledger, journals)
were right; only the supplier's Outstanding figure drifted.

Critical assertion throughout: the supplier's Outstanding equals its AP sub-ledger balance.
"""
import io
import json
from decimal import Decimal
from unittest import mock

from django.core.management import call_command
from rest_framework.test import APITestCase

from apps.financial.models import JournalEntry
from apps.financial.tests.helpers import TODAY, balance, make_product, make_warehouse
from apps.purchasing.models import PurchaseInvoice, Supplier
from apps.purchasing.views import PurchaseInvoiceViewSet

D = Decimal
URL = '/api/purchase/invoices/'


class SupplierOutstandingTests(APITestCase):
    def setUp(self):
        make_warehouse()
        self.a = Supplier.objects.create(name='Hoya', supplier_code='SUP-61')
        self.b = Supplier.objects.create(name='Zeiss', supplier_code='SUP-62')
        self.p1 = make_product(name='1001', stock=0)
        self.p2 = make_product(name='1002', stock=0)

    # ---- helpers ---------------------------------------------------------------------------
    def body(self, lines, supplier=None, number='PE-SUP-1', **kw):
        total = sum(q * 100 for _, q in lines)
        data = {'invoice_number': number, 'supplier': str((supplier or self.a).pk),
                'purchase_date': TODAY.isoformat(), 'purchase_type': 'CREDIT', 'payment_method': 'CREDIT',
                'status': 'CONFIRMED', 'grand_total': total, 'balance_amount': total,
                'items': [{'product': str(p.pk), 'quantity': q, 'free_quantity': 0, 'purchase_rate': 100,
                           'selling_price': 200, 'line_total': q * 100} for p, q in lines]}
        data.update(kw)
        return data

    def save(self, method, path, data, expect):
        with self.captureOnCommitCallbacks(execute=True):
            res = getattr(self.client, method)(path, data, format='json')
        self.assertEqual(res.status_code, expect, res.content)
        return res

    def create(self, lines, **kw):
        return self.save('post', URL, self.body(lines, **kw), 201).data['id']

    def edit(self, inv_id, lines, **kw):
        return self.save('put', f'{URL}{inv_id}/', self.body(lines, **kw), 200)

    def outstanding(self, supplier):
        supplier.refresh_from_db()
        return supplier.outstanding_balance

    def ap(self, supplier):
        supplier.refresh_from_db()
        return balance(supplier.ledger_account.code)

    def assert_balances(self, **expected):
        """Each supplier's Outstanding == the expected figure == its AP sub-ledger balance."""
        for name, amount in expected.items():
            s = getattr(self, name)
            self.assertEqual((self.outstanding(s), self.ap(s)), (D(amount), D(amount)), f'supplier {name}')

    # ---- 1-4: create, edit, unchanged, repeated ----------------------------------------------
    def test_rehearsal_case_edit_then_identical_resave(self):
        inv = self.create([(self.p1, 10), (self.p2, 10)])
        self.assert_balances(a='2000')
        self.edit(inv, [(self.p1, 10), (self.p2, 20)])
        self.assert_balances(a='3000')
        self.edit(inv, [(self.p1, 10), (self.p2, 20)])
        self.assert_balances(a='3000')

    def test_create_adds_exactly_once(self):
        self.create([(self.p1, 7)])
        self.assert_balances(a='700', b='0')

    def test_edit_without_changes_moves_nothing(self):
        inv = self.create([(self.p1, 10)])
        self.edit(inv, [(self.p1, 10)])
        self.assert_balances(a='1000')

    def test_repeated_identical_edits_are_idempotent(self):
        inv = self.create([(self.p1, 10), (self.p2, 5)])
        for _ in range(4):
            self.edit(inv, [(self.p1, 10), (self.p2, 5)])
            self.assert_balances(a='1500')

    # ---- 5: decrease -------------------------------------------------------------------------
    def test_decrease(self):
        inv = self.create([(self.p1, 10), (self.p2, 10)])
        self.edit(inv, [(self.p1, 4)])
        self.assert_balances(a='400')

    # ---- 6: supplier change --------------------------------------------------------------------
    def test_change_supplier_moves_the_balance(self):
        inv = self.create([(self.p1, 10)])
        self.edit(inv, [(self.p1, 12)], supplier=self.b)
        self.assert_balances(a='0', b='1200')
        self.edit(inv, [(self.p1, 12)], supplier=self.b)
        self.assert_balances(a='0', b='1200')
        self.edit(inv, [(self.p1, 3)], supplier=self.a)
        self.assert_balances(a='300', b='0')

    def test_other_entries_of_the_supplier_are_untouched(self):
        self.create([(self.p1, 5)], number='PE-SUP-A')
        inv = self.create([(self.p2, 10)], number='PE-SUP-B')
        self.edit(inv, [(self.p2, 11)], number='PE-SUP-B')
        self.assert_balances(a='1600')

    # ---- 7: cancel / draft -----------------------------------------------------------------------
    def test_cancel_reverses_and_reconfirm_restores(self):
        inv = self.create([(self.p1, 10)])
        self.edit(inv, [(self.p1, 10)], status='CANCELLED')
        self.assert_balances(a='0')
        self.edit(inv, [(self.p1, 10)], status='CANCELLED')
        self.assert_balances(a='0')
        self.edit(inv, [(self.p1, 10)], status='CONFIRMED')
        self.assert_balances(a='1000')

    def test_draft_owes_nothing_until_confirmed(self):
        inv = self.create([(self.p1, 10)], status='DRAFT')
        self.assert_balances(a='0')
        self.edit(inv, [(self.p1, 10)])
        self.assert_balances(a='1000')

    # ---- payment terms follow the books ------------------------------------------------------------
    def test_cash_unpaid_then_paid(self):
        inv = self.create([(self.p1, 10)], purchase_type='CASH', payment_method='CASH', payment_status='UNPAID',
                          paid_amount=0, balance_amount=1000)
        self.assert_balances(a='1000')
        self.edit(inv, [(self.p1, 10)], purchase_type='CASH', payment_method='CASH', payment_status='PAID',
                  paid_amount=1000, balance_amount=0)
        self.assert_balances(a='0')

    def test_part_paid_cash_purchase_owes_the_rest(self):
        inv = self.create([(self.p1, 10)], purchase_type='CASH', payment_method='CASH', payment_status='PAID',
                          paid_amount=300, balance_amount=700)
        self.assert_balances(a='700')
        self.edit(inv, [(self.p1, 10)], purchase_type='CASH', payment_method='CASH', payment_status='PAID',
                  paid_amount=600, balance_amount=400)
        self.assert_balances(a='400')

    # ---- 9: what the supplier screens read -------------------------------------------------------
    def test_supplier_api_shows_the_ledger_figure_and_edits_cannot_overwrite_it(self):
        inv = self.create([(self.p1, 10), (self.p2, 10)])
        self.edit(inv, [(self.p1, 10), (self.p2, 20)])
        res = self.client.get(f'/api/purchase/suppliers/{self.a.pk}/')
        self.assertEqual(D(res.data['outstanding_balance']), self.ap(self.a))
        listed = self.client.get('/api/purchase/suppliers/').data
        rows = listed['results'] if isinstance(listed, dict) else listed
        self.assertEqual(D(next(r for r in rows if r['id'] == str(self.a.pk))['outstanding_balance']), D('3000'))
        # A supplier edit (the Suppliers form) never overwrites the figure.
        res = self.client.patch(f'/api/purchase/suppliers/{self.a.pk}/', {'city': 'Kochi', 'outstanding_balance': '1'},
                                format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assert_balances(a='3000')

    def test_opening_due_typed_on_create_is_kept(self):
        s = Supplier.objects.create(name='Essilor', supplier_code='SUP-63', outstanding_balance=D('500'))
        self.create([(self.p1, 10)], supplier=s)
        self.assertEqual(self.outstanding(s), D('1500'))  # typed opening + the entry
        self.assertEqual(self.ap(s), D('1000'))            # opening not posted to the books yet

    # ---- 10: rollback ----------------------------------------------------------------------------
    def test_failed_save_rolls_everything_back(self):
        inv = self.create([(self.p1, 10)])
        journals = JournalEntry.objects.filter(reference_id=inv).count()
        with mock.patch.object(PurchaseInvoiceViewSet, '_reload_for_response', side_effect=RuntimeError('boom')):
            with self.assertRaises(RuntimeError):
                with self.captureOnCommitCallbacks(execute=True):
                    self.client.put(f'{URL}{inv}/', self.body([(self.p1, 30)], supplier=self.b), format='json')
        self.assert_balances(a='1000', b='0')
        self.assertEqual(PurchaseInvoice.objects.get(pk=inv).grand_total, D('1000'))
        self.assertEqual(JournalEntry.objects.filter(reference_id=inv).count(), journals)
        self.p1.refresh_from_db()
        self.assertEqual(self.p1.stock, 10)

    # ---- repair tool for figures inflated before the fix ---------------------------------------------
    def run_reconcile(self, *args):
        out = io.StringIO()
        call_command('accounting', 'supplier-balances', *args, stdout=out)
        text = out.getvalue()
        return json.loads(text[:text.rindex(']') + 1])

    def test_reconcile_realigns_an_inflated_figure_only_with_commit(self):
        inv = self.create([(self.p1, 10), (self.p2, 10)])
        self.edit(inv, [(self.p1, 10), (self.p2, 20)])
        Supplier.objects.filter(pk=self.a.pk).update(outstanding_balance=D('8000'))  # as the old code left it
        rows = self.run_reconcile()
        self.assertEqual([(r['supplier'], r['outstanding'], r['ledger'], r['action']) for r in rows],
                         [('SUP-61', '8000.00', '3000.00', 'set')])
        self.assertEqual(self.outstanding(self.a), D('8000'), 'dry run changes nothing')
        rows = self.run_reconcile('--commit')
        self.assertTrue(rows[0]['applied'])
        self.assert_balances(a='3000', b='0')
        self.assertEqual(self.run_reconcile(), [])

    def test_reconcile_skips_suppliers_whose_ledger_is_incomplete(self):
        opening = Supplier.objects.create(name='Essilor', supplier_code='SUP-63', outstanding_balance=D('500'))
        unbooked = Supplier.objects.create(name='Rodenstock', supplier_code='SUP-64')
        Supplier.objects.filter(pk=unbooked.pk).update(outstanding_balance=D('900'))
        PurchaseInvoice.objects.create(invoice_number='PE-OLD-1', supplier=unbooked, purchase_date=TODAY,
                                       purchase_type='CREDIT', payment_method='CREDIT', status='CONFIRMED',
                                       grand_total=D('900'), balance_amount=D('900'))  # never booked (no commit hook)
        rows = {r['supplier']: r for r in self.run_reconcile('--commit')}
        self.assertEqual(rows['SUP-63']['action'], 'skip')
        self.assertIn('opening balance', rows['SUP-63']['reasons'][0])
        self.assertEqual(rows['SUP-64']['action'], 'skip')
        self.assertIn('not on the books', rows['SUP-64']['reasons'][0])
        self.assertEqual((self.outstanding(opening), self.outstanding(unbooked)), (D('500'), D('900')))
