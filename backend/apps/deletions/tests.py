"""Delete Management (apps.deletions): state rules, dependencies, permissions, audit, bulk,
requests, saved reports and tenant isolation.

Journals post on commit, so saves that must reach the books run inside `with self.booked():`.
"""
from decimal import Decimal
from unittest import skipIf

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.core.exceptions import ValidationError
from rest_framework.test import APIClient, APITestCase

from apps.common import tenancy
from apps.common.models import Tenant
from apps.deletions.models import DeletePermission, DeletionAuditLog, DeletionRequest, SavedReport
from apps.financial.models import JournalEntry
from apps.inventory.models import StockAdjustment, StockLedger, WarehouseTransfer
from apps.inventory.stock_lifecycle import lifecycle_for
from apps.products.models import Product
from apps.purchasing.models import PurchaseInvoice, PurchaseOrder, Supplier
from apps.sales.models import Dealer, Invoice, Payment, WholesaleOrder

D = Decimal
PREVIEW, EXECUTE = '/api/deletions/preview/', '/api/deletions/execute/'
INVOICES = '/api/sales/invoices/'


def make_user(role, username=None, **kw):
    return get_user_model().objects.create_user(username=username or f'u_{role.lower()}', password='x', role=role, **kw)


class DeleteTestBase(APITestCase):
    def setUp(self):
        cache.clear()
        self.addCleanup(cache.clear)
        self.owner = make_user('SUPER_ADMIN', 'owner')
        self.manager = make_user('MANAGER', 'manager')
        self.cashier = make_user('CASHIER', 'cashier')
        self.accountant = make_user('ACCOUNTANT', 'accountant')
        self.frame = Product.objects.create(name='Delete Test Frame', sku='DEL-FRM-1', stock=10)
        self.as_user(self.owner)

    def as_user(self, user):
        self.client.force_authenticate(user)
        self.user = user

    def booked(self):
        return self.captureOnCommitCallbacks(execute=True)

    def line(self, qty=2, price=100, product=None):
        product = product or self.frame
        return {'product': str(product.id), 'item_type': 'PRODUCT', 'description': product.name,
                'quantity': qty, 'unit_price': price, 'tax_rate': 0, 'tax_amount': 0, 'subtotal': qty * price}

    def sale(self, doc_type='INVOICE', status='PAID', qty=2, paid=200, **extra):
        body = {'document_type': doc_type, 'invoice_date': '2026-12-01', 'status': status,
                'total_amount': qty * 100, 'net_amount': qty * 100, 'paid_amount': paid,
                'customer_name': 'Delete Test Patient', 'items': [self.line(qty)], **extra}
        with self.booked():
            res = self.client.post(INVOICES, body, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        return Invoice.all_objects.get(pk=res.data['id'])

    def preview(self, doc_type, pk, expect=200):
        res = self.client.get(PREVIEW, {'doc_type': doc_type, 'id': str(pk)})
        self.assertEqual(res.status_code, expect, res.content)
        return res.data

    def execute(self, doc_type, pk, action='delete', expect=200, **reason):
        with self.booked():
            res = self.client.post(EXECUTE, {'doc_type': doc_type, 'id': str(pk), 'action': action, **reason},
                                   format='json')
        self.assertEqual(res.status_code, expect, res.content)
        return res.data

    def stock(self, product=None):
        product = product or self.frame
        product.refresh_from_db()
        return product.stock

    def audit(self, **filters):
        return DeletionAuditLog.objects.filter(**filters)


class SalesDocumentTests(DeleteTestBase):
    def test_draft_invoice_is_deleted_after_confirmation(self):            # 1, 10
        inv = self.sale(status='DRAFT', paid=0)
        self.assertEqual(self.stock(), 10)   # a draft holds no stock
        snap = self.preview('sales.document', inv.pk)
        self.assertEqual((snap['state'], snap['doc_label']), ('DRAFT', 'Sales Invoice'))
        self.assertEqual(snap['document_number'], inv.invoice_number)
        self.assertEqual(snap['party'], 'Delete Test Patient')
        self.assertEqual([a['action'] for a in snap['actions']], ['delete'])
        res = self.execute('sales.document', inv.pk)
        self.assertTrue(res['removed'])
        inv.refresh_from_db()
        self.assertTrue(inv.is_deleted)
        log = self.audit(record_id=str(inv.pk), result='SUCCESS').get()
        self.assertEqual((log.action, log.classification, log.confirmed_by_name), ('DELETE', 'DRAFT', 'owner'))

    def test_preview_alone_changes_nothing(self):                           # 9 (cancel = no execute)
        inv = self.sale()
        self.preview('sales.document', inv.pk)
        inv.refresh_from_db()
        self.assertFalse(inv.is_deleted)
        self.assertEqual(inv.status, 'PAID')
        self.assertEqual(self.stock(), 8)
        self.assertFalse(DeletionAuditLog.objects.exists())

    def test_eligible_sales_order_and_quotation_are_deleted(self):          # 2, 3
        order = self.sale('ORDER', status='UNPAID', paid=0)
        quote = self.sale('QUOTATION', status='UNPAID', paid=0)
        self.assertEqual(self.preview('sales.document', order.pk)['state'], 'UNPOSTED')
        self.assertEqual(self.preview('sales.document', quote.pk)['doc_label'], 'Quotation')
        self.execute('sales.document', order.pk)
        self.execute('sales.document', quote.pk)
        self.assertFalse(Invoice.objects.filter(pk__in=[order.pk, quote.pk]).exists())
        self.assertEqual(self.stock(), 10)

    def test_posted_invoice_is_never_silently_deleted(self):               # 12
        inv = self.sale()
        res = self.client.delete(f'{INVOICES}{inv.pk}/')
        self.assertEqual(res.status_code, 400, res.content)
        self.assertEqual(res.data['code'], 'action_not_allowed')
        self.execute('sales.document', inv.pk, 'delete', expect=400)
        inv.refresh_from_db()
        self.assertFalse(inv.is_deleted)
        self.assertEqual(self.stock(), 8)
        self.assertTrue(self.audit(record_id=str(inv.pk), result='BLOCKED').exists())

    def test_void_posted_invoice_restores_stock_receipts_and_books(self):  # 14, 15
        inv = self.sale(payment_splits={'cash': 200})
        self.assertEqual(self.stock(), 8)
        receipts = list(Payment.objects.filter(invoice=inv))
        self.assertTrue(receipts)
        self.assertEqual(JournalEntry.objects.filter(source_module='sales', source_event='invoice', reference_id=inv.pk,
                                                     status='POSTED', is_reversal=False).count(), 1)
        self.execute('sales.document', inv.pk, 'void', expect=400)   # posted: a reason is mandatory
        res = self.execute('sales.document', inv.pk, 'void', reason_code='INCORRECT', reason_text='Wrong frame')
        self.assertFalse(res['removed'])
        inv.refresh_from_db()
        self.assertEqual((inv.status, inv.is_deleted), ('CANCELLED', False))     # number and record kept
        self.assertEqual(self.stock(), 10)
        self.assertTrue(StockLedger.objects.filter(reference_id=inv.pk, transaction_type='IN', quantity=2).exists())
        # Receipts cancelled; no live journal left for the bill or its receipts; ledger balanced.
        self.assertFalse(Payment.objects.filter(invoice=inv).exists())
        self.assertFalse(JournalEntry.objects.filter(reference_id=inv.pk, status='POSTED', is_reversal=False,
                                                     source_event='invoice').exists())
        for p in receipts:
            self.assertFalse(JournalEntry.objects.filter(reference_id=p.pk, status='POSTED', is_reversal=False).exists())
        from apps.financial.tests.helpers import ledger_is_balanced
        self.assertTrue(ledger_is_balanced())
        # Voided: may now be cleared from the lists (still audited).
        self.assertEqual(self.preview('sales.document', inv.pk)['state'], 'VOIDED')
        self.execute('sales.document', inv.pk, 'delete', reason_code='DUPLICATE')
        log = self.audit(record_id=str(inv.pk), action='VOID', result='SUCCESS').get()
        self.assertEqual((log.reason_code, log.reason_text, log.previous_status, log.new_status),
                         ('INCORRECT', 'Wrong frame', 'PAID', 'CANCELLED'))

    def test_order_with_advance_must_be_voided_not_deleted(self):
        order = self.sale('ORDER', status='PARTIAL', paid=50, payment_splits={'cash': 50})
        snap = self.preview('sales.document', order.pk)
        self.assertEqual((snap['state'], [a['action'] for a in snap['actions']]), ('POSTED', ['void']))
        self.assertTrue(any(d['kind'] == 'Receipts' and not d['blocking'] for d in snap['dependencies']))
        self.execute('sales.document', order.pk, 'void', reason_code='MISTAKE')
        self.assertFalse(Payment.objects.filter(invoice=order).exists())

    def test_voucher_settled_bill_is_blocked_with_its_dependency(self):
        inv = self.sale(status='UNPAID', paid=0)
        Payment.objects.create(invoice=inv, amount=D('50'), payment_date='2026-12-02', status='Completed',
                               receipt_no='RV-0001/1', notes='Receipt Voucher RV-0001 · Cash')
        snap = self.preview('sales.document', inv.pk)
        self.assertTrue(snap['blocked'])
        self.assertIn('Receipt Voucher', snap['block_reasons'][0])
        res = self.execute('sales.document', inv.pk, 'void', expect=409, reason_code='INCORRECT')
        self.assertEqual(res['code'], 'has_dependencies')
        inv.refresh_from_db()
        self.assertEqual(inv.status, 'UNPAID')


class PermissionTests(DeleteTestBase):
    def test_unauthorized_users_cannot_delete(self):                       # 11
        inv = self.sale()
        self.as_user(self.cashier)
        snap = self.preview('sales.document', inv.pk)
        self.assertFalse(snap['actions'][0]['permitted'])
        self.assertTrue(snap['can_request'])
        res = self.execute('sales.document', inv.pk, 'void', expect=403, reason_code='MISTAKE')
        self.assertEqual(res['code'], 'delete_permission_required')
        inv.refresh_from_db()
        self.assertEqual(inv.status, 'PAID')
        self.assertTrue(self.audit(record_id=str(inv.pk), result='DENIED').exists())
        # An admin can switch even draft deletion off for a user.
        draft = self.sale(status='DRAFT', paid=0)
        self.as_user(self.owner)
        res = self.client.patch(f'/api/deletions/permissions/{self.cashier.pk}/', {'delete_draft': False}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertFalse(res.data['effective']['delete_draft'])
        self.as_user(self.cashier)
        self.execute('sales.document', draft.pk, expect=403)
        self.assertEqual(self.client.patch(f'/api/deletions/permissions/{self.manager.pk}/', {'delete_draft': False},
                                           format='json').status_code, 403)

    def test_signed_out_callers_are_refused(self):
        inv = self.sale(status='DRAFT', paid=0)
        self.client.force_authenticate(None)
        self.assertEqual(self.client.get(PREVIEW, {'doc_type': 'sales.document', 'id': str(inv.pk)}).status_code, 401)
        self.assertEqual(self.client.delete(f'{INVOICES}{inv.pk}/').status_code, 401)
        inv.refresh_from_db()
        self.assertFalse(inv.is_deleted)

    def test_request_and_approval_flow(self):
        inv = self.sale()
        self.as_user(self.cashier)
        req = self.client.post('/api/deletions/requests/', {'doc_type': 'sales.document', 'id': str(inv.pk),
                                                             'action': 'void', 'reason_code': 'WRONG_PARTY',
                                                             'reason_text': 'Billed to the wrong patient'}, format='json')
        self.assertEqual(req.status_code, 201, req.content)
        self.assertEqual(self.client.post(f"/api/deletions/requests/{req.data['id']}/approve/").status_code, 403)
        self.as_user(self.manager)
        self.assertEqual(self.client.get('/api/deletions/requests/pending-count/').data['count'], 1)
        with self.booked():
            res = self.client.post(f"/api/deletions/requests/{req.data['id']}/approve/", {'note': 'ok'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        inv.refresh_from_db()
        self.assertEqual(inv.status, 'CANCELLED')
        self.assertEqual(DeletionRequest.objects.get(pk=req.data['id']).status, 'COMPLETED')
        log = self.audit(record_id=str(inv.pk), action='VOID', result='SUCCESS').get()
        self.assertEqual((log.requested_by_name, log.confirmed_by_name), ('cashier', 'manager'))


class PurchaseAndInventoryTests(DeleteTestBase):
    def setUp(self):
        super().setUp()
        self.supplier = Supplier.objects.create(name='Lens Lab')

    def test_purchase_order_draft_and_sent_are_deleted_received_is_blocked(self):  # 4
        draft = PurchaseOrder.objects.create(order_number='PO-D1', supplier=self.supplier, order_date='2026-12-01')
        sent = PurchaseOrder.objects.create(order_number='PO-S1', supplier=self.supplier, order_date='2026-12-01',
                                            status='SENT')
        received = PurchaseOrder.objects.create(order_number='PO-R1', supplier=self.supplier,
                                                order_date='2026-12-01', status='RECEIVED')
        self.execute('purchase.order', draft.pk)
        self.assertEqual(self.client.delete(f'/api/purchase/orders/{sent.pk}/').status_code, 204)
        snap = self.preview('purchase.order', received.pk)
        self.assertEqual((snap['actions'], snap['blocked']), ([], True))
        self.assertEqual(set(PurchaseOrder.objects.values_list('order_number', flat=True)), {'PO-R1'})

    def _entry(self, status='CONFIRMED', qty=5):
        body = {'invoice_number': f'PE-{status}', 'supplier': str(self.supplier.id), 'purchase_date': '2026-12-01',
                'purchase_type': 'CREDIT', 'status': status, 'grand_total': qty * 50,
                'items': [{'product': str(self.frame.id), 'quantity': qty, 'free_quantity': 0, 'purchase_rate': 50,
                           'unit_price': 50, 'gst_percentage': 0, 'total_amount': qty * 50}]}
        with self.booked():
            res = self.client.post('/api/purchase/invoices/', body, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        return PurchaseInvoice.all_objects.get(pk=res.data['id'])

    def test_purchase_entry_draft_delete_and_posted_void(self):             # 5
        draft = self._entry('DRAFT')
        self.assertEqual(self.stock(), 10)
        self.execute('purchase.invoice', draft.pk)
        self.assertFalse(PurchaseInvoice.objects.filter(pk=draft.pk).exists())

        posted = self._entry('CONFIRMED')
        self.assertEqual(self.stock(), 15)
        self.execute('purchase.invoice', posted.pk, 'delete', expect=400)
        self.execute('purchase.invoice', posted.pk, 'void', reason_code='DUPLICATE')
        posted.refresh_from_db()
        self.assertEqual(posted.status, 'CANCELLED')
        self.assertEqual(self.stock(), 10)
        self.assertFalse(JournalEntry.objects.filter(reference_id=posted.pk, status='POSTED', is_reversal=False,
                                                     source_event='purchase_invoice').exists())

    def test_inventory_draft_transfer_delete_and_adjustment_reverse(self):  # 8
        from apps.company.models import Warehouse
        from apps.financial.tests.helpers import make_warehouse
        wh1 = make_warehouse()
        wh2 = Warehouse.objects.create(branch=wh1.branch, name='Back WH', code='WH-DEL-2')
        transfer = WarehouseTransfer.objects.create(product=self.frame, from_warehouse=wh1, to_warehouse=wh2,
                                                    quantity=1)
        self.execute('inventory.transfer', transfer.pk)
        self.assertFalse(WarehouseTransfer.objects.filter(pk=transfer.pk).exists())

        res = self.client.post('/api/inventory/adjustments/', {'product': str(self.frame.id), 'warehouse': str(wh1.id),
                                                               'quantity': 3, 'adjustment_type': 'ADD',
                                                               'reason': 'Count correction'}, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        self.assertEqual(self.stock(), 13)
        self.assertEqual(self.client.delete(f"/api/inventory/adjustments/{res.data['id']}/").status_code, 400)
        self.execute('inventory.adjustment', res.data['id'], 'reverse', reason_code='INCORRECT')
        self.assertEqual(self.stock(), 10)
        self.assertFalse(StockAdjustment.objects.filter(pk=res.data['id']).exists())

    def test_wholesale_order_delete_releases_reservation(self):            # 14
        dealer = Dealer.objects.create(dealer_code='DL-DEL', business_name='Delete Optics', phone='9000011111')
        res = self.client.post('/api/sales/wholesale/orders/', {
            'dealer': str(dealer.id), 'total_amount': 400,
            'details': {'items': [{'id': str(self.frame.id), 'name': 'Frame', 'qty': 4, 'rate': 100}]}}, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        self.frame.refresh_from_db()
        self.assertEqual(lifecycle_for([self.frame])[self.frame.pk]['ordered'], 4)
        snap = self.preview('wholesale.order', res.data['id'])
        self.assertEqual(snap['state'], 'UNPOSTED')
        self.execute('wholesale.order', res.data['id'])
        self.frame.refresh_from_db()
        self.assertEqual(lifecycle_for([self.frame])[self.frame.pk]['ordered'], 0)
        self.assertFalse(WholesaleOrder.objects.filter(pk=res.data['id']).exists())


class JournalTests(DeleteTestBase):
    def voucher(self, status='POSTED'):
        from apps.financial.tests.helpers import account
        self.as_user(self.accountant)
        res = self.client.post('/api/financial/journals/', {
            'voucher_type_code': 'PV', 'date': '2026-12-01', 'narration': 'Shop rent', 'status': status,
            'lines': [{'account': account('5100').pk.hex, 'debit': '1500'}, {'account': '1002', 'credit': '1500'}]},
            format='json')
        self.assertEqual(res.status_code, 201, res.content)
        return res.data['id']

    def test_draft_voucher_delete_and_posted_voucher_reversal(self):       # 13
        from apps.financial.tests.helpers import balance
        draft = self.voucher('DRAFT')
        snap = self.preview('financial.journal', draft)
        self.assertEqual((snap['doc_label'], snap['state']), ('Payment Voucher', 'DRAFT'))
        self.execute('financial.journal', draft)
        self.assertFalse(JournalEntry.objects.filter(pk=draft).exists())

        posted = self.voucher()
        self.assertEqual(balance('5100'), D('1500'))
        self.execute('financial.journal', posted, 'delete', expect=400)
        res = self.execute('financial.journal', posted, 'reverse', reason_code='INCORRECT', reason_text='Wrong head')
        self.assertTrue(res['reversal_entry_number'])
        self.assertEqual(JournalEntry.objects.get(pk=posted).status, 'REVERSED')
        self.assertEqual(balance('5100'), 0)
        again = self.preview('financial.journal', posted)
        self.assertEqual((again['state'], again['actions']), ('VOIDED', []))


class BulkAuditAndReportTests(DeleteTestBase):
    def test_multi_select_only_removes_eligible_records(self):             # 17
        drafts = [self.sale(status='DRAFT', paid=0) for _ in range(2)]
        posted = self.sale()
        items = [{'doc_type': 'sales.document', 'id': str(i.pk)} for i in [*drafts, posted]]
        pre = self.client.post('/api/deletions/bulk-preview/', {'items': items}, format='json')
        self.assertEqual(pre.status_code, 200, pre.content)
        self.assertEqual((pre.data['total'], pre.data['eligible'], pre.data['blocked']), (3, 2, 1))
        blocked = next(r for r in pre.data['rows'] if not r['eligible'])
        self.assertEqual(blocked['document_number'], posted.invoice_number)
        with self.booked():
            res = self.client.post('/api/deletions/bulk-execute/', {'items': items, 'reason_code': 'DUPLICATE'},
                                   format='json')
        self.assertEqual((res.data['deleted'], res.data['failed']), (2, 1))
        self.assertFalse(Invoice.objects.filter(pk__in=[d.pk for d in drafts]).exists())
        self.assertTrue(Invoice.objects.filter(pk=posted.pk, status='PAID').exists())
        batch = res.data['batch_id']
        self.assertEqual(self.audit(batch_id=batch, result='SUCCESS').count(), 2)

    def test_audit_history_is_immutable_and_admin_only(self):              # 16
        inv = self.sale(status='DRAFT', paid=0)
        self.execute('sales.document', inv.pk, reason_code='MISTAKE')
        log = self.audit(record_id=str(inv.pk)).get()
        with self.assertRaises(ValidationError):
            log.reason_text = 'edited'
            log.save()
        with self.assertRaises(ValidationError):
            log.delete()
        res = self.client.get('/api/deletions/audit/', {'q': inv.invoice_number})
        self.assertEqual(res.status_code, 200)
        row = res.data['results'][0]
        self.assertEqual((row['document_number'], row['action'], row['reason_label']),
                         (inv.invoice_number, 'DELETE', 'Created by Mistake'))
        self.as_user(self.cashier)
        self.assertEqual(self.client.get('/api/deletions/audit/').status_code, 403)
        for method in ('post', 'put', 'patch', 'delete'):
            self.assertEqual(getattr(self.client, method)('/api/deletions/audit/').status_code, 405)

    def test_saved_sales_and_purchase_reports_delete_without_touching_data(self):  # 6, 7
        inv = self.sale()
        sales = self.client.post('/api/saved-reports/', {'report_key': 'sales_report', 'name': 'December sales',
                                                         'params': {'date_from': '2026-12-01'}}, format='json')
        purchase = self.client.post('/api/saved-reports/', {'report_key': 'purchase_report', 'name': 'Lens Lab',
                                                            'params': {'supplier': 'x'}}, format='json')
        self.assertEqual((sales.status_code, purchase.status_code), (201, 201))
        snap = self.preview('reports.saved_report', sales.data['id'])
        self.assertIn('not touched', snap['actions'][0]['effects'][0])
        self.execute('reports.saved_report', sales.data['id'])
        self.assertEqual(self.client.delete(f"/api/saved-reports/{purchase.data['id']}/").status_code, 200)
        self.assertFalse(SavedReport.objects.exists())
        inv.refresh_from_db()
        self.assertEqual((inv.status, inv.is_deleted), ('PAID', False))
        self.assertEqual(self.audit(doc_type='reports.saved_report', result='SUCCESS').count(), 2)

    def test_someone_elses_shared_report_needs_its_owner_or_an_admin(self):
        mine = SavedReport.objects.create(report_key='sales_report', name='Shared', owner=self.owner,
                                          owner_name='owner', is_shared=True)
        self.as_user(self.cashier)
        self.assertTrue(self.preview('reports.saved_report', mine.pk)['blocked'])
        self.execute('reports.saved_report', mine.pk, expect=409)
        self.assertTrue(SavedReport.objects.filter(pk=mine.pk).exists())


@skipIf(getattr(settings, 'GTRADE_EDITION', 'cloud') == 'local',
        'Cloud multi-tenancy: the Windows edition creates extra clients only through Client Management.')
class TenantIsolationTests(APITestCase):                                  # 18
    PASSWORD = 'Str0ng-pass-123'

    def setUp(self):
        cache.clear()
        self.addCleanup(cache.clear)
        self.shop = Tenant.objects.create(name='City Opticals', code='city-del', max_users=10)
        self.rival = Tenant.objects.create(name='Rival Opticals', code='rival-del', max_users=10)
        User = get_user_model()
        User.objects.create_user('cityowner', password=self.PASSWORD, role='SUPER_ADMIN', tenant=self.shop)
        with tenancy.use_tenant(self.rival.pk):
            self.rival_invoice = Invoice.objects.create(invoice_number='RIV-1', invoice_date='2026-12-01',
                                                        status='DRAFT', customer_name='Rival patient')
            self.rival_report = SavedReport.objects.create(report_key='sales_report', name='Rival', is_shared=True)

    def test_other_tenants_records_are_invisible_and_untouchable(self):
        client = APIClient()
        res = client.post('/api/auth/login/', {'username': 'cityowner', 'password': self.PASSWORD}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {res.data['access']}")
        for doc_type, pk in (('sales.document', self.rival_invoice.pk), ('reports.saved_report', self.rival_report.pk)):
            self.assertEqual(client.get(PREVIEW, {'doc_type': doc_type, 'id': str(pk)}).status_code, 404)
            self.assertEqual(client.post(EXECUTE, {'doc_type': doc_type, 'id': str(pk), 'action': 'delete'},
                                         format='json').status_code, 404)
        self.assertEqual(client.get('/api/saved-reports/').data['results'], [])
        with tenancy.use_tenant(self.rival.pk):
            self.assertTrue(Invoice.objects.filter(pk=self.rival_invoice.pk).exists())
            self.assertTrue(SavedReport.objects.filter(pk=self.rival_report.pk).exists())
            self.assertFalse(DeletionAuditLog.objects.exists())
