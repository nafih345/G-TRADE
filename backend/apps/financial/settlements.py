"""Bill-to-bill settlement: the Receipt / Payment Voucher's "Bill to Bill" mode.

A bill's outstanding amount lives where the existing posting rules already read it from, so a
settlement never books anything the source documents don't also know about:

  customer (sales.Customer)  -> retail Invoices: net_amount - paid_amount. Settled by creating
                                ordinary sales.Payment receipts (one per bill and pay mode) and
                                raising each bill's paid_amount, exactly like the Payments tab.
                                The engine books each receipt (Dr Cash/Bank, Cr Receivable).
  dealer   (sales.Dealer)    -> WholesaleInvoices: grand_total - paid_amount - credit notes.
                                Settled by WholesalePaymentCollection rows (booked by the
                                engine) plus the invoice's paid / due figures and the dealer's
                                outstanding balance.
  supplier (purchasing)      -> PurchaseInvoices: grand_total - what its own purchase_payment
                                rule books - earlier settlement vouchers. There is no supplier
                                payment document, so the settlement is ONE manual Payment Voucher
                                (Dr supplier payable per bill / Cr Cash/Bank) whose metadata
                                ['bill_allocations'] is the allocation record. Reversing that
                                voucher re-opens the bills, since only live vouchers count.

Every save runs in one transaction with the bills row-locked and their dues recomputed, and is
keyed by the screen's idempotency key so a retried / double-clicked save posts once.

Money received / paid beyond the ticked bills can be kept On Account (an advance): a customer
receipt with no bill (books to Customer Advances, like an order advance), a dealer collection with
no bill ("On account" against the dealer ledger) or an extra supplier-ledger debit on the PV.

Each save also writes a BillSettlement (+ BillAllocation rows: due before / after, Closed / Partial)
in the same transaction: the record the Bill-to-Bill Settlement Statement reads
(settlement_statement.py). It never drives a balance.
"""
from decimal import Decimal

from django.db import IntegrityError, transaction
from django.db.models import F, Q
from django.utils import timezone
from rest_framework import serializers

from .accounting_catalog import payment_role
from .cheques import CHEQUE_METHOD, ChequeBook, ChequeInputSerializer
from .mapping import resolve_role
from .models import BillAllocation, BillSettlement, ChartOfAccount, JournalEntry, JournalSequence, PostingFailure
from .party_ledgers import party_account
from .services import AccountingError, audit, create_journal, money

ZERO = Decimal('0.00')
OPENING_BILL_KIND = 'opening_balance'
PARTY_KINDS = {'RV': ('customer', 'dealer'), 'PV': ('supplier',)}
PAY_METHODS = ('Cash', 'Bank Transfer', 'Cheque', 'UPI', 'Card')
CLAIM_DOC_TYPE = 'BILL_RECEIPT'
MAX_PAGE = 100


# ---------------------------------------------------------------------------
# Parties
# ---------------------------------------------------------------------------

def _party_models():
    from apps.purchasing.models import Supplier
    from apps.sales.models import Customer, Dealer
    return {'customer': Customer, 'dealer': Dealer, 'supplier': Supplier}


def _party_row(kind, p):
    # Only what the picker shows — no addresses, IDs or medical-aid details.
    if kind == 'customer':
        return {'kind': kind, 'id': str(p.pk), 'code': p.patient_code or '', 'name': p.name,
                'mobile': p.phone or '', 'area': p.place or ''}
    if kind == 'dealer':
        return {'kind': kind, 'id': str(p.pk), 'code': p.dealer_code, 'name': p.business_name,
                'mobile': p.phone or '', 'area': p.city or ''}
    return {'kind': kind, 'id': str(p.pk), 'code': p.supplier_code or '', 'name': p.name,
            'mobile': p.phone or '', 'area': p.city or ''}


_SEARCH_FIELDS = {
    'customer': ('patient_code', 'name', 'phone', 'place'),
    'dealer': ('dealer_code', 'business_name', 'phone', 'city', 'owner_name'),
    'supplier': ('supplier_code', 'name', 'phone', 'city', 'company_name'),
}
_ORDER = {'customer': 'name', 'dealer': 'business_name', 'supplier': 'name'}


def search_parties(voucher, search='', kind=None, only_due=False, limit=50, date_from=None, date_to=None,
                   branch_ids=None):
    """Parties for the F1 picker with their outstanding (from open_bills, so the figure always
    equals the sum of the bills Load Due Bills will show). At most `limit` per party kind.
    A bill-date range keeps only parties with open bills dated in it, and counts only those bills."""
    kinds = [k for k in PARTY_KINDS[voucher] if not kind or k == kind]
    limit = max(1, min(int(limit or 50), MAX_PAGE))
    text = (search or '').strip()
    rows, has_more = [], False
    for k in kinds:
        model = _party_models()[k]
        qs = model.objects.all()
        if text:
            q = Q()
            for f in _SEARCH_FIELDS[k]:
                q |= Q(**{f'{f}__icontains': text})
            qs = qs.filter(q)
        if only_due or date_from is not None or date_to is not None:
            due_ids = list(open_bills(k, date_from=date_from, date_to=date_to, branch_ids=branch_ids).keys())
            qs = qs.filter(pk__in=due_ids)
        parties = list(qs.order_by(_ORDER[k])[:limit + 1])
        has_more = has_more or len(parties) > limit
        parties = parties[:limit]
        bills = open_bills(k, party_ids=[p.pk for p in parties], date_from=date_from, date_to=date_to,
                           branch_ids=branch_ids) if parties else {}
        for p in parties:
            row = _party_row(k, p)
            mine = bills.get(p.pk, [])
            row['outstanding'] = str(sum((b['due'] for b in mine), ZERO))
            row['open_bills'] = len(mine)
            rows.append(row)
    rows.sort(key=lambda r: r['name'].lower())
    return {'results': rows, 'has_more': has_more}


# ---------------------------------------------------------------------------
# Open bills
# ---------------------------------------------------------------------------

def _account_info(acc):
    return {'account_id': str(acc.pk), 'account_code': acc.code, 'account_name': acc.name,
            'main_account': acc.parent_account.name if acc.parent_account_id else
            (acc.account_group.name if acc.account_group_id else '')}


class _Accounts:
    """Resolves (and caches) the receivable / payable each bill settles against."""
    def __init__(self):
        self.cache = {}

    def role(self, role):
        if role not in self.cache:
            self.cache[role] = ChartOfAccount.objects.select_related('account_group', 'parent_account') \
                .get(pk=resolve_role(role).pk)
        return self.cache[role]


def _bill(kind, doc, number, date, due_date, total, paid, due, account, ref=''):
    row = {'kind': kind, 'id': str(doc.pk), 'number': number, 'ref': ref or '', 'date': date, 'due_date': due_date,
           'total': money(total), 'paid': money(paid), 'due': money(due)}
    row.update(_account_info(account))
    return row


def vouchers_settled(kind, bill_ids=None):
    """{bill id: amount} settled by live bill-to-bill vouchers (manual RV / PV journals whose
    metadata['bill_allocations'] name the bill) for one bill kind."""
    settled = {}
    wanted = {str(b) for b in bill_ids} if bill_ids is not None else None
    if wanted is not None and not wanted:
        return settled
    for meta in (JournalEntry.objects.filter(status='POSTED', is_reversal=False, source_module='financial',
                                             metadata__has_key='bill_allocations')
                 .values_list('metadata', flat=True)):
        for a in (meta or {}).get('bill_allocations') or []:
            if a.get('kind') != kind or (wanted is not None and a.get('id') not in wanted):
                continue
            settled[a['id']] = settled.get(a['id'], ZERO) + money(a.get('amount'))
    return settled


def supplier_settled_by_vouchers(bill_ids=None):
    """{purchase_invoice_id: amount} settled by live bill-to-bill Payment Vouchers."""
    return vouchers_settled('purchase_invoice', bill_ids)


def _with_opening_bills(kind, out, **kwargs):
    """Add the posted Opening Entry bills of this party kind (opening_entries.py), oldest first."""
    from .opening_entries import opening_bills
    added = opening_bills(kind, **kwargs)
    if not added:
        return out
    for party, bill in added:
        out.setdefault(party, []).append(bill)
    for bills in out.values():
        bills.sort(key=lambda b: (b['date'] or timezone.localdate(), 0 if b['kind'] == 'opening_balance' else 1))
    return out


def open_bills(kind, party_ids=None, bill_ids=None, lock=False, date_from=None, date_to=None, branch_ids=None):
    """Real bills (_open_document_bills) + posted Opening Entry bills: {party_id: [bill, ...]}."""
    out = _open_document_bills(kind, party_ids=party_ids, bill_ids=bill_ids, lock=lock, date_from=date_from,
                               date_to=date_to, branch_ids=branch_ids)
    return _with_opening_bills(kind, out, party_ids=party_ids, bill_ids=bill_ids, lock=lock, date_from=date_from,
                               date_to=date_to, branch_ids=branch_ids)


def _open_document_bills(kind, party_ids=None, bill_ids=None, lock=False, date_from=None, date_to=None, branch_ids=None):
    """{party_id: [bill, ...]} of bills with something still due, oldest first. Party ids are
    the model's pk values. `lock` row-locks the bills (call inside a transaction). date_from /
    date_to narrow by bill date (invoice / purchase date), inclusive. `branch_ids` (a list) keeps
    only bills of those branches — a branch-restricted caller's permitted branches (P1 Task 1);
    bills with no branch never match it. None = every branch."""
    accounts = _Accounts()
    out = {}

    if kind == 'customer':
        from apps.sales.models import Invoice
        from .posting_rules import invoice_is_wholesale
        qs = Invoice.objects.filter(customer__isnull=False, net_amount__gt=F('paid_amount')) \
            .filter(Q(document_type='INVOICE') | Q(document_type='') | Q(document_type__isnull=True)) \
            .exclude(status__in=('DRAFT', 'CANCELLED'))
        if party_ids is not None:
            qs = qs.filter(customer_id__in=party_ids)
        if bill_ids is not None:
            qs = qs.filter(pk__in=bill_ids)
        qs = _branch_filtered(qs, branch_ids)
        qs = _dated(qs, 'invoice_date', date_from, date_to)
        if lock:
            qs = qs.select_for_update(of=('self',))
        for inv in qs.order_by('invoice_date', 'created_at'):
            due = money(inv.net_amount) - money(inv.paid_amount)
            if due <= 0:
                continue
            acc = accounts.role('WHOLESALE_RECEIVABLE' if invoice_is_wholesale(inv) else 'RETAIL_RECEIVABLE')
            out.setdefault(inv.customer_id, []).append(
                _bill('invoice', inv, inv.invoice_number, inv.invoice_date, None, inv.net_amount, inv.paid_amount, due, acc))
        return out

    if kind == 'dealer':
        from apps.sales.models import WholesaleInvoice, WholesaleReturn
        from .dealer_credits import note_credits
        qs = WholesaleInvoice.objects.select_related('dealer__ledger_account__account_group',
                                                     'dealer__ledger_account__parent_account')
        if party_ids is not None:
            qs = qs.filter(dealer_id__in=party_ids)
        if bill_ids is not None:
            qs = qs.filter(pk__in=bill_ids)
        qs = _branch_filtered(qs, branch_ids)
        qs = _dated(qs, 'invoice_date', date_from, date_to)
        if lock:
            qs = qs.select_for_update(of=('self',))
        invoices = [inv for inv in qs.order_by('invoice_date', 'created_at')
                    if (inv.status or '').strip().lower() not in ('cancelled', 'canceled', 'draft', 'void')
                    and money(inv.grand_total) > 0]
        credited = {}
        if invoices:
            # Credit notes / returns credit the receivable against the invoice (build_wholesale_return).
            for r in WholesaleReturn.objects.filter(invoice_number__in=[i.invoice_number for i in invoices]):
                if note_credits(r):
                    credited[r.invoice_number] = credited.get(r.invoice_number, ZERO) + money(r.return_amount)
        for inv in invoices:
            paid = money(inv.paid_amount) + credited.get(inv.invoice_number, ZERO)
            due = money(inv.grand_total) - paid
            if due <= 0:
                continue
            out.setdefault(inv.dealer_id, []).append(
                _bill('wholesale_invoice', inv, inv.invoice_number, inv.invoice_date, inv.due_date,
                      inv.grand_total, paid, due, dealer_receivable(inv.dealer, accounts)))
        return out

    if kind == 'supplier':
        from apps.purchasing.models import PurchaseInvoice
        from .posting_rules import purchase_invoice_is_live
        from .supplier_credits import bill_dues
        qs = PurchaseInvoice.objects.filter(grand_total__gt=0).exclude(status__in=('DRAFT', 'CANCELLED'))
        if party_ids is not None:
            qs = qs.filter(supplier_id__in=party_ids)
        if bill_ids is not None:
            qs = qs.filter(pk__in=bill_ids)
        qs = _branch_filtered(qs, branch_ids)
        qs = _dated(qs, 'purchase_date', date_from, date_to)
        if lock:
            qs = qs.select_for_update(of=('self',))
        invoices = [pi for pi in qs.select_related('supplier__ledger_account__account_group',
                                                   'supplier__ledger_account__parent_account', 'bank_account')
                    .order_by('purchase_date', 'created_at') if purchase_invoice_is_live(pi)]
        # Paid at entry (exactly what the purchase_payment rule books) + PV allocations + credit
        # adjustments + Credit-settled purchase returns against the bill: each of them is a
        # debit on the supplier's payable, so the due always equals what the payable still
        # carries for this bill (supplier_credits.bill_dues — shared with the Purchase Report).
        dues = bill_dues(invoices)
        for pi in invoices:
            d = dues[pi.pk]
            if d['due'] <= 0:
                continue
            acc = supplier_payable(pi.supplier, accounts)
            bill = _bill('purchase_invoice', pi, pi.invoice_number, pi.purchase_date, pi.due_date, pi.grand_total,
                         d['paid'], d['due'], acc, ref=pi.supplier_invoice_number)
            bill['returned'] = d['returned_applied']
            bill['adjusted'] = d['adjusted']
            out.setdefault(pi.supplier_id, []).append(bill)
        return out

    raise AccountingError(f"Unknown party type '{kind}'.")


def _branch_filtered(qs, branch_ids):
    if branch_ids is None:
        return qs
    return qs.filter(branch_id__in=[str(b) for b in branch_ids])


def _dated(qs, field, date_from, date_to):
    if date_from is not None:
        qs = qs.filter(**{f'{field}__gte': date_from})
    if date_to is not None:
        qs = qs.filter(**{f'{field}__lte': date_to})
    return qs


def supplier_payable(supplier, accounts=None):
    return party_account(supplier) or (accounts or _Accounts()).role('SUPPLIER_PAYABLE')


def dealer_receivable(dealer, accounts=None):
    return party_account(dealer) or (accounts or _Accounts()).role('WHOLESALE_RECEIVABLE')


# ---------------------------------------------------------------------------
# Input
# ---------------------------------------------------------------------------

class AllocationSerializer(serializers.Serializer):
    bill = serializers.UUIDField()
    amount = serializers.DecimalField(max_digits=14, decimal_places=2, min_value=Decimal('0.01'))
    narration = serializers.CharField(required=False, allow_blank=True, default='', max_length=120)


class PayLineSerializer(serializers.Serializer):
    method = serializers.ChoiceField(choices=PAY_METHODS)
    amount = serializers.DecimalField(max_digits=14, decimal_places=2, min_value=Decimal('0.01'))
    bank_account = serializers.UUIDField(required=False, allow_null=True)
    ref_no = serializers.CharField(required=False, allow_blank=True, default='', max_length=60)
    ref_date = serializers.DateField(required=False, allow_null=True)
    cheque = ChequeInputSerializer(required=False, allow_null=True, default=None)

    def validate(self, attrs):
        if attrs['method'] == CHEQUE_METHOD and not attrs.get('cheque'):
            raise serializers.ValidationError('Enter the cheque details for the Cheque payment.')
        if attrs['method'] != CHEQUE_METHOD and attrs.get('cheque'):
            raise serializers.ValidationError('Cheque details belong on a Cheque payment only.')
        # UPI / Bank Transfer / Card / Cheque money moves through a specific bank ledger.
        if attrs['method'] != 'Cash' and not attrs.get('bank_account'):
            raise serializers.ValidationError(f"Select the bank account for the {attrs['method']} payment.")
        return attrs


class SettlementInputSerializer(serializers.Serializer):
    party_kind = serializers.ChoiceField(choices=('customer', 'dealer', 'supplier'))
    party = serializers.UUIDField()
    date = serializers.DateField()
    narration = serializers.CharField(required=False, allow_blank=True, default='', max_length=500)
    idempotency_key = serializers.CharField(max_length=100)
    allocations = AllocationSerializer(many=True, required=False)
    # Received / paid beyond the bills, kept on the party's account as an advance.
    on_account = serializers.DecimalField(max_digits=14, decimal_places=2, min_value=ZERO, required=False, default=ZERO)
    payments = PayLineSerializer(many=True)

    def validate(self, attrs):
        attrs['allocations'] = attrs.get('allocations') or []
        on_account = money(attrs.get('on_account') or ZERO)
        attrs['on_account'] = on_account
        if not attrs['allocations'] and on_account <= 0:
            raise serializers.ValidationError('Select at least one bill and enter the amount against it.')
        if not attrs['payments']:
            raise serializers.ValidationError('Enter at least one payment (Cash / Bank).')
        ids = [str(a['bill']) for a in attrs['allocations']]
        if len(ids) != len(set(ids)):
            raise serializers.ValidationError('A bill appears more than once in this voucher.')
        allocated = sum((a['amount'] for a in attrs['allocations']), ZERO)
        paid = sum((p['amount'] for p in attrs['payments']), ZERO)
        if allocated + on_account != paid:
            extra = f" + ₹{on_account:,.2f} on account" if on_account else ''
            raise serializers.ValidationError(
                f"The bills total ₹{allocated:,.2f}{extra} but the payment modes total ₹{paid:,.2f}. They must match.")
        return attrs


def _bank(pay):
    """The chosen bank ledger, or None (= the pay mode's role mapping). Cash never takes one."""
    from .banks import validate_bank_account
    if pay['method'] == 'Cash' or not pay.get('bank_account'):
        return None
    acc = ChartOfAccount.objects.select_related('account_group').filter(pk=pay['bank_account']).first()
    if acc is None:
        raise AccountingError('The selected bank account was not found.')
    try:
        return validate_bank_account(acc)
    except serializers.ValidationError as exc:
        raise AccountingError(' '.join(str(d) for d in exc.detail))


def _pay_note(pay):
    parts = [pay.get('ref_no') or '', pay['ref_date'].isoformat() if pay.get('ref_date') else '']
    return ' '.join(p for p in parts if p)


def _checked_bills(kind, party_id, data, branch_ids=None):
    """Lock the bills, recompute their dues and refuse any allocation above what is due. With
    `branch_ids`, a bill outside those branches counts as not outstanding (never settled)."""
    ids = [a['bill'] for a in data['allocations']]
    bills = {b['id']: b for b in open_bills(kind, bill_ids=ids, lock=True, branch_ids=branch_ids).get(party_id, [])}
    for a in data['allocations']:
        bill = bills.get(str(a['bill']))
        if bill is None:
            raise AccountingError('One of the selected bills is no longer outstanding for this party '
                                  '(already settled, cancelled, or belongs to someone else). Reload the due bills.')
        if a['amount'] > bill['due']:
            raise AccountingError(f"₹{a['amount']:,.2f} against {bill['number']} is more than its due "
                                  f"₹{bill['due']:,.2f}.")
    return bills


def _pair(allocations, payments, on_account=ZERO):
    """Spread the pay-mode lines over the bills in order: [(allocation, payment, amount)]. The
    on-account remainder comes last, as an allocation whose bill is None."""
    pairs, pays = [], [[p, p['amount']] for p in payments]
    if on_account and on_account > 0:
        allocations = list(allocations) + [{'bill': None, 'amount': on_account, 'narration': 'On account'}]
    i = 0
    for a in allocations:
        left = a['amount']
        while left > 0:
            pay = pays[i]
            take = min(left, pay[1])
            pairs.append((a, pay[0], take))
            left -= take
            pay[1] -= take
            if pay[1] <= 0:
                i += 1
    return pairs


def _next_number(prefix, date):
    from apps.common.sequences import bump_sequence
    return f"{prefix}-{date.year}-{bump_sequence(JournalSequence, {'prefix': prefix, 'year': date.year}):05d}"


# ---------------------------------------------------------------------------
# Settlement record (read by the Settlement Statement)
# ---------------------------------------------------------------------------

def _pay_record(pay, bank_account=None):
    cheque = pay.get('cheque') or {}
    return {'method': pay['method'], 'amount': str(money(pay['amount'])),
            'bank_account': str(bank_account.pk) if bank_account is not None else None,
            'bank_name': bank_account.name if bank_account is not None else '',
            'ref_no': pay.get('ref_no') or '', 'ref_date': pay['ref_date'].isoformat() if pay.get('ref_date') else None,
            'cheque_number': cheque.get('cheque_number') or '',
            'cheque_date': cheque['cheque_date'].isoformat() if cheque.get('cheque_date') else None,
            'cheque_bank': cheque.get('bank_name') or ''}


def _record_settlement(voucher, number, data, party_kind, party, bills, pay_records, *, journal=None,
                       receipts=None, branch=None, user=None):
    """Write the BillSettlement + its allocations (due before / after each bill)."""
    row = _party_row(party_kind, party)
    allocated = sum((a['amount'] for a in data['allocations']), ZERO)
    on_account = data.get('on_account') or ZERO
    settlement = BillSettlement.objects.create(
        number=number, voucher_type=voucher, date=data['date'], party_kind=party_kind, party_id=str(party.pk),
        party_name=row['name'][:200], party_code=(row['code'] or '')[:60], total_amount=allocated + on_account,
        allocated_amount=allocated, on_account_amount=on_account, payments=pay_records,
        narration=(data.get('narration') or '').strip()[:500], journal_entry=journal, branch=branch,
        created_by=user if getattr(user, 'pk', None) else None)
    receipts = receipts or {}
    rows = []
    for n, a in enumerate(data['allocations'], start=1):
        bill = bills[str(a['bill'])]
        new_due = bill['due'] - a['amount']
        rows.append(BillAllocation(
            tenant_id=settlement.tenant_id, settlement=settlement, position=n,
            bill_kind=bill['kind'], bill_id=bill['id'], bill_number=bill['number'][:60], bill_ref=(bill['ref'] or '')[:80],
            bill_date=bill['date'], bill_total=bill['total'], previous_paid=bill['paid'], previous_due=bill['due'],
            allocated_amount=a['amount'], new_due=max(new_due, ZERO),
            settlement_status='CLOSED' if new_due <= 0 else 'PARTIAL',
            receipt_numbers=receipts.get(bill['id'], []), narration=(a.get('narration') or '')[:120]))
    BillAllocation.objects.bulk_create(rows)
    return settlement


# ---------------------------------------------------------------------------
# Receipt (customer / dealer)
# ---------------------------------------------------------------------------

def _receipt_result(number):
    from apps.sales.models import Payment, WholesalePaymentCollection
    prefix = f"{number}/"
    rows = [{'receipt_no': p.receipt_no, 'bill': p.invoice.invoice_number if p.invoice_id else '', 'amount': str(p.amount),
             'method': p.method, 'source': ('sales', 'payment', p.pk)}
            for p in Payment.objects.filter(receipt_no__startswith=prefix).select_related('invoice').order_by('receipt_no')]
    rows += [{'receipt_no': c.receipt_number, 'bill': c.invoice_number or '', 'amount': str(c.amount_paid),
              'method': c.payment_method, 'source': ('sales', 'wholesale_collection', c.pk)}
             for c in WholesalePaymentCollection.objects.filter(receipt_number__startswith=prefix).order_by('receipt_number')]
    journals, failed = [], []
    for je in JournalEntry.objects.filter(status='POSTED', is_reversal=False, metadata__settlement_number=number):
        journals.append(je.entry_number)
        rows.append({'receipt_no': je.entry_number, 'bill': ', '.join(a.get('number', '') for a in
                                                                      (je.metadata or {}).get('bill_allocations') or []),
                     'amount': str(je.total_amount), 'method': 'Opening balance receipt', 'journal': je.entry_number})
    rows_docs = [r for r in rows if 'source' in r]
    for r in rows_docs:
        module, event, pk = r.pop('source')
        e = JournalEntry.objects.filter(source_module=module, source_event=event, reference_id=pk,
                                        status='POSTED', is_reversal=False).first()
        if e:
            journals.append(e.entry_number)
            r['journal'] = e.entry_number
        f = PostingFailure.objects.filter(source_module=module, source_event=event, reference_id=pk, status='OPEN').first()
        if f:
            failed.append({'receipt_no': r['receipt_no'], 'error': f.error})
    return {'number': number, 'receipts': rows, 'journals': journals, 'failed': failed,
            'total': str(sum((Decimal(r['amount']) for r in rows), ZERO))}


def post_bill_receipt(data, user=None, branch=None, branch_ids=None):
    """Settle customer / dealer bills. Returns (result, created)."""
    number, created = _settle_receipt(data, user, branch=branch, branch_ids=branch_ids)
    # The receipts are booked on commit; read back what the books did.
    return _receipt_result(number), created


def _settle_receipt(data, user=None, book=None, branch=None, branch_ids=None):
    """The receipt settlement itself -> (settlement number, created). Books on commit. A batch
    passes its own `book` so a cheque split over several parties is saved once, at the end."""
    from apps.company.models import DocumentNumberClaim
    kind = data['party_kind']
    if kind not in PARTY_KINDS['RV']:
        raise AccountingError('A Receipt Voucher settles customer or dealer bills.')
    key = data['idempotency_key'].strip()[:100]
    claimed = DocumentNumberClaim.objects.filter(doc_type=CLAIM_DOC_TYPE, client_token=key).first()
    if claimed:
        return claimed.number, False

    model = _party_models()[kind]
    party = model.objects.filter(pk=data['party']).first()
    if party is None:
        raise AccountingError('That customer / dealer was not found.')

    with transaction.atomic():
        number = _next_number('BR', data['date'])
        try:
            with transaction.atomic():
                DocumentNumberClaim.objects.create(doc_type=CLAIM_DOC_TYPE, client_token=key, number=number)
        except IntegrityError:  # the same voucher is being saved by a concurrent request
            claimed = DocumentNumberClaim.objects.get(doc_type=CLAIM_DOC_TYPE, client_token=key)
            return claimed.number, False

        bills = _checked_bills(kind, party.pk, data, branch_ids)
        banks = [_bank(p) for p in data['payments']]
        bank_of = {id(p): b for p, b in zip(data['payments'], banks)}
        narration = data['narration'].strip()
        own_book = book is None
        book = book if book is not None else ChequeBook('RV', user=user, branch=branch)
        for pay in data['payments']:
            if pay.get('cheque'):
                book.add(pay['cheque'], pay['amount'], voucher_number=number,
                         bank_account=bank_of[id(pay)] or resolve_role(payment_role(pay['method'])),
                         party_kind=kind, party_id=party.pk, party_name=_party_row(kind, party)['name'])

        on_account = data.get('on_account') or ZERO
        receipts = {}   # bill id -> [receipt numbers made for it]
        # Opening Entry bills have no sales document: they are settled by one manual RV journal.
        opening_ids = {bid for bid, b in bills.items() if b['kind'] == OPENING_BILL_KIND}
        opening_pairs = []
        if kind == 'customer':
            from apps.sales.models import Invoice, Payment
            from apps.sales.views import _shift_invoice_paid
            invoices = {str(i.pk): i for i in Invoice.objects.filter(
                pk__in=[a['bill'] for a in data['allocations'] if str(a['bill']) not in opening_ids])}
            n = 0
            for a, pay, amount in _pair(data['allocations'], data['payments'], on_account):
                if a['bill'] is not None and str(a['bill']) in opening_ids:
                    opening_pairs.append((a, pay, amount))
                    continue
                n += 1
                inv = invoices[str(a['bill'])] if a['bill'] is not None else None
                # No bill = on account: an unattached receipt books to Customer Advances.
                Payment.objects.create(
                    receipt_no=f"{number}/{n}", branch=inv.branch if inv else branch, invoice=inv, customer=party,
                    customer_name=(inv.customer_name if inv else '') or party.name, amount=amount, method=pay['method'],
                    payment_date=data['date'], status='Completed', bank_account=bank_of[id(pay)],
                    notes=' · '.join(x for x in (f"Receipt Voucher {number}", _pay_note(pay), a['narration'], narration) if x),
                )
                if inv is not None:
                    _shift_invoice_paid(inv.pk, amount)
                    receipts.setdefault(str(inv.pk), []).append(f"{number}/{n}")
        else:
            from apps.sales.models import Dealer, WholesaleInvoice, WholesalePaymentCollection
            from .dealer_credits import shift_wholesale_paid
            n = 0
            for a, pay, amount in _pair(data['allocations'], data['payments'], on_account):
                if a['bill'] is not None and str(a['bill']) in opening_ids:
                    opening_pairs.append((a, pay, amount))
                    continue
                n += 1
                on_bill = a['bill'] is not None
                WholesalePaymentCollection.objects.create(
                    receipt_number=f"{number}/{n}", dealer=party,
                    invoice_number=bills[str(a['bill'])]['number'] if on_bill else '',
                    payment_date=data['date'], payment_method=pay['method'], amount_paid=amount,
                    bank_account=bank_of[id(pay)],
                    reference_note=' · '.join(x for x in (f"RV {number}", _pay_note(pay), a['narration'], narration) if x)[:200],
                    # P1 Task 5: a collection belongs to the branch of the bill it settles.
                    branch_id=(WholesaleInvoice.all_objects.filter(pk=a['bill']).values_list('branch_id', flat=True).first()
                               if on_bill else getattr(branch, 'pk', None)),
                )
                if on_bill:
                    receipts.setdefault(str(a['bill']), []).append(f"{number}/{n}")
            for a in data['allocations']:
                if str(a['bill']) not in opening_ids:
                    shift_wholesale_paid(a['bill'], a['amount'])
            total = sum((a['amount'] for a in data['allocations']), ZERO) + on_account
            Dealer.objects.filter(pk=party.pk).update(outstanding_balance=F('outstanding_balance') - total)

        opening_journal = None
        if opening_pairs:
            opening_journal = _opening_receipt_journal(number, key, kind, party, bills, opening_pairs, bank_of,
                                                       narration, data['date'], user=user, branch=branch)
            for a, _pay, _amount in opening_pairs:
                receipts.setdefault(str(a['bill']), [])
                if opening_journal.entry_number not in receipts[str(a['bill'])]:
                    receipts[str(a['bill'])].append(opening_journal.entry_number)
        total = sum((a['amount'] for a in data['allocations']), ZERO) + on_account
        _record_settlement('RV', number, data, kind, party, bills,
                           [_pay_record(p, bank_of[id(p)]) for p in data['payments']],
                           journal=opening_journal, receipts=receipts, branch=branch, user=user)
        audit('BILL_RECEIPT', 'settlement', number,
              f"Bill-to-bill receipt {number} ₹{total} from {_party_row(kind, party)['name']}",
              after={'party_kind': kind, 'party': str(party.pk), 'on_account': str(on_account),
                     'allocations': [{'bill': bills[str(a['bill'])]['number'], 'amount': str(a['amount'])}
                                     for a in data['allocations']]},
              user=user)
        if own_book:
            book.save()
    return number, True


def _opening_receipt_journal(number, key, kind, party, bills, pairs, bank_of, narration, date, user=None, branch=None):
    """One Receipt Voucher (Dr Cash / Bank per pay mode, Cr the opening bill's receivable) for the
    Opening Entry bills of a bill-to-bill receipt. Its metadata['bill_allocations'] is what makes
    open_bills count them as settled; reversing it re-opens them."""
    accounts = _Accounts()
    lines, allocations = [], {}
    for a, pay, amount in pairs:
        bill = bills[str(a['bill'])]
        acc = bank_of[id(pay)] or accounts.role(payment_role(pay['method']))
        lines.append({'account': acc, 'debit': amount, 'credit': ZERO,
                      'memo': ' '.join(x for x in (pay['method'], _pay_note(pay)) if x)})
        lines.append({'account': bill['account_id'], 'debit': ZERO, 'credit': amount,
                      'memo': ' · '.join(x for x in (f"Settles opening balance {bill['number']}", a['narration']) if x)})
        al = allocations.setdefault(bill['id'], {'kind': OPENING_BILL_KIND, 'id': bill['id'], 'number': bill['number'],
                                                 'amount': ZERO})
        al['amount'] += amount
    row = _party_row(kind, party)
    return create_journal(
        lines=lines, date=date, voucher_type_code='RV',
        narration=narration or f"Receipt Voucher — {row['name']} (opening balance, {number})",
        source_module='financial', source_event='voucher', source_number=row['name'][:80],
        reference_type='RECEIPT_VOUCHER', user=user, branch=branch, idempotency_key=f"{key}:opening"[:120],
        metadata={'bill_allocations': [dict(v, amount=str(v['amount'])) for v in allocations.values()],
                  'party': {'kind': kind, 'id': str(party.pk), 'name': row['name'], 'code': row['code'] or ''},
                  'settlement_number': number})


# ---------------------------------------------------------------------------
# Payment (supplier)
# ---------------------------------------------------------------------------

def post_bill_payment(data, user=None, book=None, branch=None, branch_ids=None):
    """Settle supplier bills with one Payment Voucher. Returns (journal, created)."""
    from apps.purchasing.models import Supplier
    if data['party_kind'] != 'supplier':
        raise AccountingError('A Payment Voucher settles supplier bills.')
    key = data['idempotency_key'].strip()[:100]
    existing = JournalEntry.all_objects.filter(idempotency_key=key).first()
    if existing:
        return existing, False
    supplier = Supplier.objects.select_related('ledger_account').filter(pk=data['party']).first()
    if supplier is None:
        raise AccountingError('That supplier was not found.')

    with transaction.atomic():
        Supplier.objects.select_for_update().filter(pk=supplier.pk).first()
        bills = _checked_bills('supplier', supplier.pk, data, branch_ids)
        accounts = _Accounts()
        lines, allocations, cheque_pays, pay_records = [], [], [], []
        on_account = data.get('on_account') or ZERO
        for a in data['allocations']:
            bill = bills[str(a['bill'])]
            lines.append({'account': bill['account_id'], 'debit': a['amount'], 'credit': ZERO,
                          'memo': ' · '.join(x for x in (f"Settles {bill['number']}" + (f" (bill {bill['ref']})" if bill['ref'] else ''),
                                                         a['narration']) if x)})
            allocations.append({'kind': bill['kind'], 'id': bill['id'], 'number': bill['number'],
                                'amount': str(a['amount'])})
        if on_account > 0:
            lines.append({'account': supplier_payable(supplier, accounts), 'debit': on_account, 'credit': ZERO,
                          'memo': 'On account (advance to supplier)'})
        for pay in data['payments']:
            bank = _bank(pay)
            acc = bank or accounts.role(payment_role(pay['method']))
            pay_records.append(_pay_record(pay, acc))
            lines.append({'account': acc, 'debit': ZERO, 'credit': pay['amount'],
                          'memo': ' '.join(x for x in (pay['method'], _pay_note(pay)) if x)})
            if pay.get('cheque'):
                cheque_pays.append((pay, acc))
        total = sum((a['amount'] for a in data['allocations']), ZERO) + on_account
        try:
            entry = create_journal(
                lines=lines, date=data['date'], voucher_type_code='PV',
                narration=data['narration'].strip() or f"Payment Voucher — {supplier.name} (Bill to Bill)",
                source_module='financial', source_event='voucher', source_number=supplier.name[:80],
                reference_type='PAYMENT_VOUCHER', user=user, idempotency_key=key,
                metadata={'bill_allocations': allocations, 'on_account': str(on_account),
                          'party': {'kind': 'supplier', 'id': str(supplier.pk), 'name': supplier.name,
                                    'code': supplier.supplier_code or ''}},
            )
        except IntegrityError:  # same key saved concurrently
            return JournalEntry.all_objects.get(idempotency_key=key), False
        Supplier.objects.filter(pk=supplier.pk).update(outstanding_balance=F('outstanding_balance') - total)
        own_book = book is None
        book = book if book is not None else ChequeBook('PV', user=user, branch=branch)
        for pay, acc in cheque_pays:
            book.add(pay['cheque'], pay['amount'], voucher_number=entry.entry_number, journal=entry,
                     bank_account=acc, party_kind='supplier', party_id=supplier.pk, party_name=supplier.name)
        if own_book:
            book.save()
        _record_settlement('PV', entry.entry_number, data, 'supplier', supplier, bills, pay_records,
                           journal=entry, branch=branch or entry.branch, user=user)
    audit('VOUCHER_CREATED', 'journal', entry.pk, f"{entry.entry_number} bill-to-bill ₹{entry.total_amount}", user=user)
    return entry, True


def _check_credit_parties(entry):
    """After a manual journal is reversed: the credit adjustments of its suppliers and wholesale
    customers must still be covered."""
    from .dealer_credits import check_dealer_credits
    from .supplier_credits import check_supplier_credits
    from .supplier_credits import credit_usage_of
    # A receipt's own journal: reversing it would leave the advance it holds without its money.
    kind = {'sales.payment': 'receipt', 'sales.wholesale_collection': 'collection',
            'sales.wholesale_return': 'credit_note', 'sales.sales_return': 'sales_return'}.get(entry.source_key)
    users = credit_usage_of(kind, entry.reference_id) if kind else []
    if users:
        raise AccountingError(f"Reversing {entry.entry_number} would undo an advance or credit that {users[0][0]} has already "
                              f"applied to bills. Reverse that adjustment first.")
    party = (entry.metadata or {}).get('party') or {}
    for kind, check in (('supplier', check_supplier_credits), ('dealer', check_dealer_credits)):
        model = _party_models()[kind]
        ids = set(model.all_objects.filter(ledger_account_id__in=entry.lines.values('account_id')).values_list('pk', flat=True))
        if party.get('kind') == kind and party.get('id'):
            ids.add(party['id'])
        for p in model.all_objects.filter(pk__in=list(ids)).order_by('pk'):
            check(p, f"Reversing {entry.entry_number}")


def on_voucher_reversed(entry):
    """A reversed bill-to-bill Payment Voucher re-opens its bills (open_bills counts live vouchers
    only); put the supplier's outstanding balance back to match."""
    from apps.purchasing.models import Supplier
    meta = entry.metadata or {}
    party = meta.get('party') or {}
    # A voucher whose credit (advance / plain payment or receipt) an adjustment has used — or whose
    # reversal shrinks a credit an adjustment relies on — cannot be undone underneath it.
    _check_credit_parties(entry)
    if 'bill_allocations' not in meta or meta.get('credit_adjustment'):
        # A credit adjustment moves nothing on the party's balance (net zero on its ledger):
        # reversing it simply re-opens its bills and frees its credits.
        if meta.get('credit_adjustment'):
            from .dealer_credits import move_bills_paid
            move_bills_paid(meta.get('bill_allocations'), -1)
            # Its bills owe more again, so a credit note on one of them has less to spare.
            _check_credit_parties(entry)
        return
    if party.get('kind') in ('customer', 'dealer'):
        # An Opening Entry receipt (RV journal): its bills re-open by themselves; the settlement
        # record is marked reversed when the journal was all it booked.
        from apps.sales.models import Dealer
        settlement = BillSettlement.objects.filter(journal_entry=entry).first()
        if settlement and not settlement.on_account_amount and not settlement.allocations.exclude(
                bill_kind=OPENING_BILL_KIND).exists():
            BillSettlement.objects.filter(pk=settlement.pk).update(status='REVERSED', updated_at=timezone.now())
        if party.get('kind') == 'dealer':
            total = sum((money(a.get('amount')) for a in meta['bill_allocations']), ZERO)
            Dealer.objects.filter(pk=party.get('id')).update(outstanding_balance=F('outstanding_balance') + total)
        return
    if party.get('kind') != 'supplier':
        return
    BillSettlement.objects.filter(journal_entry=entry).update(status='REVERSED', updated_at=timezone.now())
    total = sum((money(a.get('amount')) for a in meta['bill_allocations']), ZERO) + money(meta.get('on_account'))
    Supplier.objects.filter(pk=party.get('id')).update(outstanding_balance=F('outstanding_balance') + total)


def post_bill_batch(voucher, items, user=None, branch=None, branch_ids=None):
    """Several parties' settlements (each its own number / voucher) in ONE transaction: if any
    of them is refused, none is saved. Returns ([result, ...], all_were_duplicates)."""
    book = ChequeBook(voucher, user=user, branch=branch)
    with transaction.atomic():
        if voucher == 'RV':
            done = [_settle_receipt(d, user, book=book, branch=branch, branch_ids=branch_ids) for d in items]
        else:
            done = [post_bill_payment(d, user, book=book, branch=branch, branch_ids=branch_ids) for d in items]
        book.save()
    duplicate = not any(created for _, created in done)
    # After commit: the receipts' journals now exist.
    if voucher == 'RV':
        return [_receipt_result(number) for number, _ in done], duplicate
    return [entry for entry, _ in done], duplicate


class BatchInputSerializer(serializers.Serializer):
    settlements = SettlementInputSerializer(many=True)

    def validate_settlements(self, value):
        if not value:
            raise serializers.ValidationError('Nothing to save.')
        if len(value) > 100:
            raise serializers.ValidationError('At most 100 parties per voucher.')
        parties = [(v['party_kind'], str(v['party'])) for v in value]
        if len(parties) != len(set(parties)):
            raise serializers.ValidationError('A party appears more than once.')
        keys = [v['idempotency_key'] for v in value]
        if len(keys) != len(set(keys)):
            raise serializers.ValidationError('Each party needs its own idempotency key.')
        return value
