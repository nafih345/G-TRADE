"""Bill lines come back in the order they were entered, whatever the database's own row order is."""
import importlib
from datetime import timedelta
from types import SimpleNamespace

from django.apps import apps as global_apps
from django.db import connection
from django.utils import timezone
from rest_framework.test import APITestCase

from apps.sales.models import InvoiceItem

migration = importlib.import_module('apps.sales.migrations.0051_invoiceitem_line_no')
URL = '/api/sales/invoices/'
NAMES = [f'Line {n}' for n in (3, 1, 12, 7, 5, 9, 2, 8)]  # neither alphabetical nor reversed
Lines = InvoiceItem._base_manager


class InvoiceLineOrderTests(APITestCase):
    def body(self, names):
        return {'document_type': 'INVOICE', 'invoice_date': '2026-12-31', 'status': 'PAID', 'customer_name': 'Order Test',
                'total_amount': 100 * len(names), 'net_amount': 100 * len(names), 'paid_amount': 100 * len(names),
                'items': [{'item_type': 'PRODUCT', 'description': name, 'quantity': 1, 'unit_price': 100,
                           'subtotal': 100} for name in names]}

    def sell(self, names=NAMES):
        res = self.client.post(URL, self.body(names), format='json')
        self.assertEqual(res.status_code, 201, res.content)
        self.assertEqual([i['description'] for i in res.data['items']], names)
        return res.data['id']

    def shown(self, pk):
        res = self.client.get(f'{URL}{pk}/')
        self.assertEqual(res.status_code, 200, res.content)
        return [i['description'] for i in res.data['items']]

    def disturb(self, pk):
        """Same time on every line, then rewrite the rows last to first (PostgreSQL moves a rewritten row)."""
        Lines.filter(invoice_id=pk).update(created_at=timezone.now())
        for line in reversed(list(Lines.filter(invoice_id=pk))):
            Lines.filter(pk=line.pk).update(updated_at=timezone.now())

    def number(self):
        migration.number_existing_lines(global_apps, SimpleNamespace(
            connection=connection, quote_name=connection.ops.quote_name))

    def test_order_survives_rewritten_rows_and_equal_times(self):
        pk = self.sell()
        self.disturb(pk)
        self.assertEqual(self.shown(pk), NAMES)
        listed = self.client.get(URL).data
        rows = listed['results'] if isinstance(listed, dict) else listed
        self.assertEqual([i['description'] for r in rows if r['id'] == pk for i in r['items']], NAMES)

    def test_editing_the_bill_saves_the_new_order(self):
        pk = self.sell()
        new = NAMES[::-1] + ['Added']
        res = self.client.patch(f'{URL}{pk}/', self.body(new), format='json')
        self.assertEqual(res.status_code, 200, res.content)
        self.disturb(pk)
        self.assertEqual(self.shown(pk), new)

    def test_existing_lines_are_numbered_as_saved(self):
        first, second = self.sell(), self.sell(NAMES[:3])
        Lines.update(line_no=0, created_at=timezone.now())   # as an old release on Windows left them
        before = Lines.order_by('pk').values('pk', 'subtotal', 'quantity', 'created_at', 'updated_at')
        was = list(before)
        self.number()
        self.assertEqual(list(before.all()), was)            # nothing but the number is written
        self.assertEqual((self.shown(first), self.shown(second)), (NAMES, NAMES[:3]))
        self.assertEqual(list(Lines.filter(invoice_id=second).values_list('line_no', flat=True)), [1, 2, 3])

    def test_time_saved_comes_first_and_numbered_lines_are_left_alone(self):
        old, new = self.sell(NAMES[:3]), self.sell(NAMES[:3])
        for days, line in enumerate(Lines.filter(invoice_id=old)):
            Lines.filter(pk=line.pk).update(line_no=0, created_at=timezone.now() - timedelta(days=days))
        Lines.filter(invoice_id=new).update(created_at=timezone.now())
        self.number()
        self.assertEqual(self.shown(old), NAMES[:3][::-1])
        self.assertEqual(self.shown(new), NAMES[:3])
