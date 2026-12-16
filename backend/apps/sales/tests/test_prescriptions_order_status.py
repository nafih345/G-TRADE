"""Customer prescription history (CustomerPrescription) and the Sales / Lens Order lifecycle
status (Invoice.order_status + OrderStatusEvent).

* A sale / order saved with an Rx gets ONE prescription record (re-saves and retries correct it,
  never duplicate it); a later sale is a NEW record and the older one is left untouched.
* The history lists records + eye tests newest first and flags the latest.
* Orders start as Draft, Confirm / Update Order Status is recorded with who / when / note, and
  lens ordering / receipt / stocking, billing and cancelling move it on their own.
"""
import importlib
from datetime import date, timedelta

from django.apps import apps as django_apps
from rest_framework.test import APITestCase

from apps.purchasing.tests.test_lens_purchase_orders import LensPOBase
from apps.sales.models import Customer, CustomerPrescription, EyeExamination, Invoice, OrderStatusEvent

TODAY = date.today()
INV = '/api/sales/invoices/'
RX = '/api/sales/prescriptions/'


def rx_payload(sph_r='-1.25', sph_l='-1.00', **extra):
    return {
        're': {'sph': sph_r, 'cyl': '-0.50', 'axis': '180', 'add': '+1.50', 'prism': '1', 'base': 'UP', 'pd': '31.5', 'va': '6/6'},
        'le': {'sph': sph_l, 'cyl': '', 'axis': '', 'add': '+1.50', 'prism': '', 'base': '', 'pd': '31.5', 'va': '6/6'},
        'source': 'Prescription grid', **extra,
    }


class PrescriptionAndStatusBase(APITestCase):
    def setUp(self):
        self.asha = Customer.objects.create(name='Asha', patient_code='P-1', phone='9000000001')

    def save_doc(self, doc_type='ORDER', rx=None, customer=None, day=TODAY, pk=None, **extra):
        customer = customer or self.asha
        body = {
            'document_type': doc_type, 'invoice_date': day.isoformat(), 'status': 'DRAFT' if doc_type == 'QUOTATION' else 'UNPAID',
            'customer': str(customer.id), 'customer_name': customer.name, 'total_amount': 1000, 'net_amount': 1000,
            'paid_amount': 400, 'fulfillment_status': 'Order Received' if doc_type == 'ORDER' else None,
            'items': [{'item_type': 'PRODUCT', 'description': 'Frame', 'quantity': 1, 'unit_price': 1000,
                       'tax_rate': 0, 'tax_amount': 0, 'subtotal': 1000}],
            'prescription': rx if rx is not None else {}, **extra,
        }
        if pk:
            res = self.client.put(f'{INV}{pk}/', body, format='json')
            self.assertEqual(res.status_code, 200, res.content)
        else:
            res = self.client.post(INV, body, format='json')
            self.assertEqual(res.status_code, 201, res.content)
        return res.data

    def status_of(self, inv_id):
        return Invoice.all_objects.get(pk=inv_id).order_status


class SalesPrescriptionTests(PrescriptionAndStatusBase):
    def test_order_rx_saved_once_with_details_and_corrected_in_place(self):
        data = self.save_doc(rx=rx_payload(doctor_name='Opt. Kumar', near_pd='60', distance_pd='63',
                                          next_review_date='2027-06-01', notes='Computer use',
                                          prescription_date=(TODAY - timedelta(days=2)).isoformat()))
        recs = CustomerPrescription.objects.filter(invoice_id=data['id'])
        self.assertEqual(recs.count(), 1)
        r = recs.get()
        self.assertEqual((r.customer_id, r.source, r.doctor_name), (self.asha.pk, 'ORDER', 'Opt. Kumar'))
        self.assertEqual((r.re['sph'], r.re['prism'], r.re['base'], r.le['sph']), ('-1.25', '1', 'UP', '-1.00'))
        self.assertEqual((r.near_pd, r.distance_pd, r.notes), ('60', '63', 'Computer use'))
        self.assertEqual(r.next_review_date, date(2027, 6, 1))
        self.assertEqual(r.prescription_date, TODAY - timedelta(days=2))

        # Re-saving the same order (edit / retry) corrects that order's own record — no duplicate.
        self.save_doc(rx=rx_payload(sph_r='-1.50'), pk=data['id'])
        self.save_doc(rx=rx_payload(sph_r='-1.50'), pk=data['id'])
        self.assertEqual(CustomerPrescription.objects.filter(invoice_id=data['id']).count(), 1)
        r.refresh_from_db()
        self.assertEqual(r.re['sph'], '-1.50')
        # Clearing the Rx on the order never deletes the record.
        self.save_doc(rx={}, pk=data['id'])
        self.assertEqual(CustomerPrescription.objects.filter(invoice_id=data['id']).count(), 1)

    def test_new_sale_is_a_new_record_older_untouched_history_latest(self):
        old = self.save_doc(doc_type='INVOICE', rx=rx_payload(sph_r='-0.75'), day=TODAY - timedelta(days=200))
        old_rec = CustomerPrescription.objects.get(invoice_id=old['id'])
        before = (old_rec.re, old_rec.updated_at)
        new = self.save_doc(rx=rx_payload(sph_r='-1.25'))
        old_rec.refresh_from_db()
        self.assertEqual((old_rec.re, old_rec.updated_at), before)
        self.assertEqual(CustomerPrescription.objects.filter(customer=self.asha).count(), 2)
        EyeExamination.objects.create(customer=self.asha, patient_id='P-1', patient_name='Asha', test_no='77',
                                      sub_sph_od='-1.00', sub_sph_os='-0.75', optometrist='Opt. Rao')

        res = self.client.get(f'{RX}history/', {'customer': str(self.asha.pk)})
        self.assertEqual(res.status_code, 200, res.content)
        rows = res.data['results']
        self.assertEqual(len(rows), 3)
        self.assertEqual(sum(1 for r in rows if r['is_latest']), 1)
        self.assertTrue(rows[0]['is_latest'])
        kinds = {r['source'] for r in rows}
        self.assertEqual(kinds, {'SALE', 'ORDER', 'EYE_TEST'})
        sale = next(r for r in rows if r['source'] == 'SALE')
        self.assertEqual(sale['invoice_number'], old['invoice_number'])
        self.assertEqual(res.data['customer']['patient_code'], 'P-1')
        order_row = next(r for r in rows if r['source'] == 'ORDER')
        self.assertEqual(order_row['order_status'], 'DRAFT')

    def test_quotation_has_no_record_until_it_becomes_an_order(self):
        q = self.save_doc(doc_type='QUOTATION', rx=rx_payload())
        self.assertFalse(CustomerPrescription.objects.filter(invoice_id=q['id']).exists())
        self.assertEqual(self.status_of(q['id']), '')
        res = self.client.post(f"{INV}{q['id']}/convert/", {'document_type': 'ORDER'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(CustomerPrescription.objects.filter(invoice_id=q['id']).count(), 1)
        self.assertEqual(res.data['order_status'], 'ORDER_CONFIRMED')

    def test_no_rx_no_record(self):
        data = self.save_doc(doc_type='INVOICE', rx={})
        self.assertFalse(CustomerPrescription.objects.filter(invoice_id=data['id']).exists())

    def test_manual_prescription_api_and_no_delete(self):
        res = self.client.post(RX, {'customer': str(self.asha.pk), 're': {'sph': '+1.00'}, 'le': {'sph': '+1.25'},
                                    'doctor_name': 'Dr. Rao', 'near_pd': '60'}, format='json')
        self.assertEqual(res.status_code, 201, res.content)
        self.assertEqual((res.data['source'], res.data['prescription_date']), ('MANUAL', TODAY.isoformat()))
        rid = res.data['id']
        self.assertEqual(self.client.delete(f'{RX}{rid}/').status_code, 405)
        self.assertTrue(CustomerPrescription.objects.filter(pk=rid).exists())
        # Nothing entered / no customer: refused.
        self.assertEqual(self.client.post(RX, {'customer': str(self.asha.pk), 're': {}, 'le': {}}, format='json').status_code, 400)
        self.assertEqual(self.client.post(RX, {'re': {'sph': '+1'}, 'le': {}}, format='json').status_code, 400)
        # A record that came with an order is corrected from the order, not here.
        order = self.save_doc(rx=rx_payload())
        linked = CustomerPrescription.objects.get(invoice_id=order['id'])
        res = self.client.patch(f'{RX}{linked.pk}/', {'notes': 'x'}, format='json')
        self.assertEqual(res.status_code, 400)
        self.assertEqual(self.client.get(RX, {'invoice': order['id']}).status_code, 200)

    def test_converting_to_invoice_keeps_the_one_record(self):
        order = self.save_doc(rx=rx_payload())
        res = self.client.post(f"{INV}{order['id']}/convert/", {'document_type': 'INVOICE'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(CustomerPrescription.objects.filter(customer=self.asha).count(), 1)


class OrderStatusTests(PrescriptionAndStatusBase):
    def test_new_order_is_draft_then_confirmed_with_history(self):
        order = self.save_doc()
        self.assertEqual(order['order_status'], 'DRAFT')
        self.assertEqual(order['order_status_label'], 'Draft')
        res = self.client.post(f"{INV}{order['id']}/order-status/", {'status': 'ORDER_CONFIRMED', 'note': 'Customer agreed'},
                               format='json', HTTP_X_USER_NAME='desk1')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(res.data['order_status'], 'ORDER_CONFIRMED')
        hist = self.client.get(f"{INV}{order['id']}/order-history/").data
        self.assertEqual([(e['from_status'], e['to_status'], e['source']) for e in hist['events']],
                         [('', 'DRAFT', 'CREATED'), ('DRAFT', 'ORDER_CONFIRMED', 'MANUAL')])
        self.assertEqual(hist['events'][1]['note'], 'Customer agreed')
        self.assertEqual(hist['events'][1]['actor'], 'desk1')
        self.assertEqual(len(hist['statuses']), 8)

    def test_status_endpoint_validation(self):
        order = self.save_doc()
        url = f"{INV}{order['id']}/order-status/"
        self.assertEqual(self.client.post(url, {'status': 'NOPE'}, format='json').status_code, 400)
        self.assertEqual(self.client.post(url, {'status': 'Completed'}, format='json').status_code, 200)
        # Reopening a completed order needs a reason.
        self.assertEqual(self.client.post(url, {'status': 'ORDER_CONFIRMED'}, format='json').status_code, 400)
        self.assertEqual(self.client.post(url, {'status': 'ORDER_CONFIRMED', 'note': 'Remake'}, format='json').status_code, 200)
        # A direct sale has no order lifecycle.
        sale = self.save_doc(doc_type='INVOICE')
        self.assertEqual(sale['order_status'], '')
        self.assertEqual(self.client.post(f"{INV}{sale['id']}/order-status/", {'status': 'DRAFT'}, format='json').status_code, 400)

    def test_bill_save_cannot_write_the_status(self):
        order = self.save_doc(order_status='COMPLETED')
        self.assertEqual(self.status_of(order['id']), 'DRAFT')

    def test_billing_completes_and_cancel_cancels(self):
        a = self.save_doc()
        self.client.post(f"{INV}{a['id']}/convert/", {'document_type': 'INVOICE'}, format='json')
        self.assertEqual(self.status_of(a['id']), 'COMPLETED')
        b = self.save_doc()
        res = self.client.patch(f"{INV}{b['id']}/", {'status': 'CANCELLED'}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(self.status_of(b['id']), 'CANCELLED')
        c = self.save_doc()
        self.client.patch(f"{INV}{c['id']}/", {'fulfillment_status': 'Ready for Delivery'}, format='json')
        self.assertEqual(self.status_of(c['id']), 'READY_FOR_DELIVERY')
        self.client.patch(f"{INV}{c['id']}/", {'fulfillment_status': 'Delivered', 'delivered_at': TODAY.isoformat()}, format='json')
        self.assertEqual(self.status_of(c['id']), 'COMPLETED')
        # Automatic moves never go backwards.
        self.client.patch(f"{INV}{c['id']}/", {'fulfillment_status': 'Ready for Delivery'}, format='json')
        self.assertEqual(self.status_of(c['id']), 'COMPLETED')


class LensOrderLifecycleTests(LensPOBase):
    """Create lens order -> supplier PO -> receive -> stock in -> bill: the order's lifecycle status
    follows on its own and every step is in its history."""

    def status(self, order):
        return Invoice.all_objects.get(pk=order.pk).order_status

    def test_supplier_order_receipt_stock_and_billing(self):
        order = self.pair_order(self.asha)
        self.assertEqual(self.status(order), 'DRAFT')
        self.client.post(f'/api/sales/invoices/{order.pk}/order-status/', {'status': 'ORDER_CONFIRMED'}, format='json')
        po = self.create([self.item('SINGLE_PAIR', [self.piece(order, 'RE'), self.piece(order, 'LE')])], status='ORDERED')
        self.assertEqual(self.status(order), 'STOCK_ORDERED')
        pieces = self.pieces_of(po)
        self.receive(po, [{'id': pieces[0]['id'], 'status': 'RECEIVED'}])
        self.assertEqual(self.status(order), 'PARTIALLY_RECEIVED')
        po = self.receive(po, [{'id': pieces[1]['id'], 'status': 'RECEIVED'}])
        self.assertEqual(self.status(order), 'FULLY_RECEIVED')
        self.convert(po)
        self.assertEqual(self.status(order), 'READY_FOR_DELIVERY')
        row = next(r for r in self.client.get('/api/purchase/lens-orders/sales-queue/').data if r['id'] == str(order.pk))
        self.assertEqual((row['order_status'], row['order_status_label']), ('READY_FOR_DELIVERY', 'Ready for Delivery'))
        res = self.client.post(f'/api/sales/invoices/{order.pk}/convert/', {'document_type': 'INVOICE'}, format='json')
        self.assertIn(res.status_code, (200, 201), res.content)
        self.assertEqual(self.status(order), 'COMPLETED')
        trail = list(OrderStatusEvent.objects.filter(invoice=order).values_list('to_status', 'source'))
        self.assertEqual(trail, [('DRAFT', 'CREATED'), ('ORDER_CONFIRMED', 'MANUAL'), ('STOCK_ORDERED', 'AUTO'),
                                 ('PARTIALLY_RECEIVED', 'AUTO'), ('FULLY_RECEIVED', 'AUTO'),
                                 ('READY_FOR_DELIVERY', 'AUTO'), ('COMPLETED', 'AUTO')])


class BackfillMigrationTests(APITestCase):
    """sales 0045: existing orders get a status, existing Rx a history — additive and re-runnable."""

    def test_backfill_is_additive_and_idempotent(self):
        asha = Customer.objects.create(name='Asha', patient_code='P-9',
                                       prescription={'sphRight': '-1.00', 'sphLeft': '-0.50', 'distancePD': '62'})
        ravi = Customer.objects.create(name='Ravi', patient_code='P-10')
        delivered = Invoice.objects.create(invoice_number='BF-1', customer=ravi, customer_name='Ravi', invoice_date=TODAY, document_type='ORDER',
                                           fulfillment_status='Delivered', prescription=rx_payload())
        open_order = Invoice.objects.create(invoice_number='BF-2', customer=ravi, customer_name='Ravi', invoice_date=TODAY, document_type='ORDER',
                                            fulfillment_status='Lens Arrived')
        sale = Invoice.objects.create(invoice_number='BF-3', customer=ravi, customer_name='Ravi', invoice_date=TODAY, document_type='INVOICE',
                                      prescription=rx_payload())
        # Pretend these were saved before 0044 (no status, no records).
        Invoice.all_objects.filter(pk__in=[delivered.pk, open_order.pk, sale.pk]).update(order_status='')
        CustomerPrescription.all_objects.all().delete()
        OrderStatusEvent.all_objects.all().delete()

        mig = importlib.import_module('apps.sales.migrations.0045_backfill_order_status_prescriptions')
        mig.forward(django_apps, None)
        mig.forward(django_apps, None)  # re-run adds nothing

        self.assertEqual(Invoice.all_objects.get(pk=delivered.pk).order_status, 'COMPLETED')
        self.assertEqual(Invoice.all_objects.get(pk=open_order.pk).order_status, 'FULLY_RECEIVED')
        self.assertEqual(Invoice.all_objects.get(pk=sale.pk).order_status, '')
        self.assertEqual(OrderStatusEvent.all_objects.count(), 2)
        self.assertEqual(CustomerPrescription.all_objects.filter(invoice__isnull=False).count(), 2)
        reg = CustomerPrescription.all_objects.get(customer=asha)
        self.assertEqual((reg.source, reg.re['sph'], reg.distance_pd), ('REGISTER', '-1.00', '62'))
        # Customer data and bills untouched.
        asha.refresh_from_db()
        self.assertEqual(asha.prescription['sphRight'], '-1.00')
        self.assertEqual(Invoice.all_objects.get(pk=sale.pk).prescription['re']['sph'], '-1.25')
