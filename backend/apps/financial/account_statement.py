"""Complete account and party statements (Accounts / Financial → Statements).

One engine behind three statements:

  * Chart of Accounts Statement with an account chosen — the account (and its sub-accounts)
    with every posted line in the period, after the summary hierarchy;
  * Ledger Statement — the same table for any account;
  * Party Statement — one supplier, wholesale dealer or retail customer.

Every figure comes from the posted ledger (LedgerEntry of POSTED / REVERSED journals, the same
cut-off as the Trial Balance — reports.posted_lines). Nothing here keeps a second set of books.

Why a party needs more than its own ledger
------------------------------------------
Suppliers and dealers got their own AP-/AR- sub-ledgers on 2026-11-04 (party_ledgers.py). Their
documents booked *before* that — and every retail customer's, who never get a ledger head — sit
on the shared control account (Sundry Creditors / Debtors, Customer advances). So the party's own
ledger only showed part of the history. A party statement therefore also takes the control-account
lines whose journal belongs to that party's documents (purchase entries, payments, returns,
wholesale bills, retail invoices / receipts / returns, bill-to-bill vouchers naming the party,
and Opening Entry lines for the party). Those rows are marked "on control account" and the
summary keeps the ledger's own Trial Balance figure beside the party total, so both reconcile.

A document re-booked onto the sub-ledger by `accounting link-party-ledgers` leaves its original
REVERSED on the control account with a reversal next to it; that pair nets to zero and is left
out of the party's control-account rows (the re-posted entry is already on the sub-ledger).
"""
import datetime
from collections import defaultdict
from decimal import Decimal

from django.db.models import Q, Sum

from .accounting_catalog import SOURCES
from .models import AccountMapping, ChartOfAccount, JournalEntry, LedgerEntry
from .reports import posted_lines
from .services import VOUCHER_TYPE_NAMES, money

ZERO = Decimal('0')
ONE_DAY = datetime.timedelta(days=1)
MAX_ROWS = 20000

# What a journal is, in the words of the statement's "Transaction Type" column.
TXN_TYPES = {
    'sales.invoice': 'Sales Invoice',
    'sales.payment': 'Receipt',
    'sales.eye_test_fee': 'Eye Test Fee',
    'sales.wholesale_invoice': 'Wholesale Sales Invoice',
    'sales.wholesale_collection': 'Wholesale Receipt',
    'sales.wholesale_return': 'Credit Note (Wholesale Return)',
    'sales.sales_return': 'Credit Note (Sales Return)',
    'purchasing.purchase_invoice': 'Purchase Invoice',
    'purchasing.purchase_payment': 'Supplier Payment (at entry)',
    'purchasing.purchase_order': 'Purchase (PO received)',
    'purchasing.purchase_return': 'Debit Note (Purchase Return)',
    'inventory.stock_adjustment': 'Stock Adjustment',
    'inventory.branch_transfer': 'Branch Transfer',
    'inventory.opening_stock': 'Opening Stock',
    'products.opening_stock': 'Opening Stock',
    'financial.opening_entry': 'Opening Entry',
    'financial.opening_balance': 'Opening Balance',
    'financial.party_opening': 'Opening Balance',
}

# Documents that belong to one party: kind -> [(source_module, source_event, model, party filter)].
# The filter is a function of the party id returning a Q on that model.
PARTY_DOCUMENTS = {
    'supplier': [
        ('purchasing', 'purchase_invoice', 'purchasing.PurchaseInvoice', lambda p: Q(supplier_id=p)),
        ('purchasing', 'purchase_payment', 'purchasing.PurchaseInvoice', lambda p: Q(supplier_id=p)),
        ('purchasing', 'purchase_order', 'purchasing.PurchaseOrder', lambda p: Q(supplier_id=p)),
        ('purchasing', 'purchase_return', 'purchasing.PurchaseReturn', lambda p: Q(supplier_id=p)),
    ],
    'dealer': [
        ('sales', 'wholesale_invoice', 'sales.WholesaleInvoice', lambda p: Q(dealer_id=p)),
        ('sales', 'wholesale_collection', 'sales.WholesalePaymentCollection', lambda p: Q(dealer_id=p)),
        ('sales', 'wholesale_return', 'sales.WholesaleReturn', lambda p: Q(dealer_id=p)),
    ],
    'customer': [
        ('sales', 'invoice', 'sales.Invoice', lambda p: Q(customer_id=p)),
        ('sales', 'payment', 'sales.Payment', lambda p: Q(customer_id=p) | Q(customer__isnull=True, invoice__customer_id=p)),
        ('sales', 'sales_return', 'sales.SalesReturn', lambda p: Q(customer_id=p)),
    ],
}
# The shared control accounts a party's older postings can sit on.
PARTY_ROLES = {
    'supplier': ('SUPPLIER_PAYABLE',),
    'dealer': ('WHOLESALE_RECEIVABLE',),
    'customer': ('RETAIL_RECEIVABLE', 'CUSTOMER_ADVANCES'),
}
PARTY_LABELS = {'supplier': 'Supplier', 'dealer': 'Wholesale Dealer', 'customer': 'Customer'}


class AccountStatementError(ValueError):
    pass


def m(value):
    if value is None or value == '':
        return None
    return str(money(Decimal(str(value))))


def nz(value):
    return m(value) if value else None


def txn_type(je):
    """Human transaction type of a journal (the "Transaction Type" column)."""
    code = je.voucher_type.code if je.voucher_type_id else ''
    if je.source_module in ('', 'financial') and je.source_key not in TXN_TYPES:
        label = VOUCHER_TYPE_NAMES.get(code) or (je.voucher_type.name if je.voucher_type_id else 'Journal')
        if (je.metadata or {}).get('credit_adjustment'):
            label = 'Credit Adjustment'
        elif code == 'PV' and (je.metadata or {}).get('bill_allocations'):
            label = 'Payment Voucher (bill-to-bill)'
        elif code == 'RV' and (je.metadata or {}).get('bill_allocations'):
            label = 'Receipt Voucher (bill-to-bill)'
    else:
        label = TXN_TYPES.get(je.source_key) or SOURCES.get(je.source_key, (None,))[0] \
            or VOUCHER_TYPE_NAMES.get(code) or je.source_key or 'Journal'
    return f"Reversal — {label}" if je.is_reversal else label


def reference_of(je):
    meta = je.metadata or {}
    return meta.get('reference') or je.source_number or ''


def ref_of(je):
    return {'entry_id': str(je.pk), 'entry_number': je.entry_number, 'date': je.date.isoformat(),
            'source_module': je.source_module, 'source_event': je.source_event, 'source_number': je.source_number,
            'reference_id': str(je.reference_id) if je.reference_id else None, 'is_reversal': je.is_reversal}


def _scoped(qs, branch_ids):
    return qs.filter(journal_entry__branch_id__in=branch_ids) if branch_ids is not None else qs


# ---------------------------------------------------------------------------
# Parties
# ---------------------------------------------------------------------------

def party_models():
    from apps.purchasing.models import Supplier
    from apps.sales.models import Customer, Dealer
    return {'customer': Customer, 'dealer': Dealer, 'supplier': Supplier}


def get_party(kind, party_id):
    model = party_models().get(kind)
    if model is None:
        raise AccountStatementError('party_kind must be supplier, dealer or customer.')
    party = model.all_objects.filter(pk=party_id).first() if hasattr(model, 'all_objects') \
        else model.objects.filter(pk=party_id).first()
    if party is None:
        raise AccountStatementError(f"{PARTY_LABELS[kind]} not found.")
    return party


def party_info(kind, p):
    """Header details of a party (contact information on the statement)."""
    if kind == 'supplier':
        code, name = p.supplier_code or '', p.name
        extra = {'contact_person': p.contact_person or '', 'city': p.city or '', 'gstin': p.gstin or '',
                 'payment_terms': p.payment_terms or ''}
    elif kind == 'dealer':
        code, name = p.dealer_code or '', p.business_name
        extra = {'contact_person': p.contact_person or p.owner_name or '', 'city': p.city or '',
                 'gstin': p.gstin or ''}
    else:
        code, name = p.patient_code or '', p.name
        extra = {'city': p.place or '', 'gstin': getattr(p, 'gstin', '') or ''}
    ledger = getattr(p, 'ledger_account', None) if kind in ('supplier', 'dealer') else None
    return {'kind': kind, 'kind_label': PARTY_LABELS[kind], 'id': str(p.pk), 'code': code, 'name': name,
            'phone': p.phone or '', 'email': p.email or '', 'address': p.address or '', **extra,
            'ledger_account': ({'id': str(ledger.pk), 'code': ledger.code, 'name': ledger.name}
                               if ledger is not None else None)}


def party_for_account(acc):
    """(kind, party) when the account is a supplier's / dealer's own sub-ledger, else None."""
    if acc is None:
        return None
    from apps.purchasing.models import Supplier
    from apps.sales.models import Dealer
    for kind, model in (('supplier', Supplier), ('dealer', Dealer)):
        p = model.all_objects.filter(ledger_account_id=acc.pk).first()
        if p is not None:
            return kind, p
    return None


def control_account_ids(kind, own_ids=()):
    """Every account a party kind's control role is, or ever was, mapped to (a re-mapping keeps
    older postings on the old account), plus the parent of the party's own ledger."""
    ids = set(AccountMapping.objects.filter(role__in=PARTY_ROLES[kind]).values_list('account_id', flat=True))
    for parent in ChartOfAccount.all_objects.filter(pk__in=list(own_ids)).values_list('parent_account_id', flat=True):
        if parent:
            ids.add(parent)
    return ids - set(own_ids)


def party_journal_ids(kind, party_id):
    """Ids of the journals (any status on the books) that belong to the party's documents or
    name the party in their metadata (bill-to-bill vouchers, opening receipts)."""
    from django.apps import apps as django_apps
    q = Q()
    for module, event, label, flt in PARTY_DOCUMENTS[kind]:
        model = django_apps.get_model(label)
        manager = getattr(model, 'all_objects', model.objects)
        docs = manager.filter(flt(party_id)).values('pk')
        q |= Q(source_module=module, source_event=event, reference_id__in=docs)
    q |= Q(metadata__party__id=str(party_id))
    return set(JournalEntry.objects.filter(q, status__in=JournalEntry.LEDGER_STATUSES, is_deleted=False)
               .values_list('pk', flat=True))


def _cancelling_pairs(journal_ids):
    """The REVERSED journals among these and their reversals: each pair nets to zero."""
    out = set()
    if not journal_ids:
        return out
    reversed_ids = set(JournalEntry.objects.filter(pk__in=journal_ids, status='REVERSED').values_list('pk', flat=True))
    if reversed_ids:
        out |= reversed_ids
        out |= set(JournalEntry.objects.filter(reversed_entry_id__in=reversed_ids, is_reversal=True)
                   .values_list('pk', flat=True))
    return out


def opening_line_ids(kind, party_id, exclude_accounts):
    """Ledger lines of posted Opening Entries that booked this party's opening balance on a shared
    control account (a retail customer always; a supplier / dealer opened before it had a ledger)."""
    from .models import OpeningEntryLine
    from .opening_entries import SOURCE_EVENT, SOURCE_MODULE
    wanted = list(OpeningEntryLine.objects.filter(entry__status='POSTED', party_kind=kind, party_id=str(party_id))
                  .exclude(account_id__in=list(exclude_accounts))
                  .select_related('entry'))
    if not wanted:
        return set()
    journals = {je.reference_id: je.pk for je in JournalEntry.objects.filter(
        source_module=SOURCE_MODULE, source_event=SOURCE_EVENT, status='POSTED', is_reversal=False,
        reference_id__in={l.entry_id for l in wanted})}
    candidates = defaultdict(list)
    for le in LedgerEntry.objects.filter(journal_entry_id__in=set(journals.values())).order_by('id'):
        candidates[le.journal_entry_id].append(le)
    out, used = set(), set()
    for l in wanted:
        jid = journals.get(l.entry_id)
        for le in candidates.get(jid, ()):
            if le.pk in used or le.account_id != l.account_id:
                continue
            if money(le.debit) != money(l.debit) or money(le.credit) != money(l.credit):
                continue
            if l.party_name and l.party_name not in (le.memo or ''):
                continue
            used.add(le.pk)
            out.add(le.pk)
            break
    return out


def party_scope(kind, party, own_ids):
    """Q over LedgerEntry for a party: its own ledger lines plus the control-account lines that are
    its own documents. Also returns the control-line Q alone (to flag and total those rows)."""
    own_ids = set(own_ids)
    controls = control_account_ids(kind, own_ids)
    journals = party_journal_ids(kind, party.pk)
    journals -= _cancelling_pairs(journals)
    control_q = Q(journal_entry_id__in=journals, account_id__in=controls) if journals and controls else Q(pk__in=[])
    opening = opening_line_ids(kind, party.pk, own_ids)
    if opening:
        control_q |= Q(pk__in=opening)
    own_q = Q(account_id__in=own_ids) if own_ids else Q(pk__in=[])
    return own_q | control_q, control_q


# ---------------------------------------------------------------------------
# The statement table
# ---------------------------------------------------------------------------

def _sum(qs):
    agg = qs.aggregate(dr=Sum('debit'), cr=Sum('credit'))
    return agg['dr'] or ZERO, agg['cr'] or ZERO


def statement_table(scope_q, date_from, date_to, branch_ids, *, own_ids=(), control_q=None,
                    show_account=False, party_names=False):
    """The complete statement for the ledger lines `scope_q` selects.

    Returns {opening, debit, credit, closing, count, rows, columns, truncated, control: {...}}.
    Opening = every posted line before date_from; debit / credit / closing are aggregates over the
    whole period (never stopped by the row cap), so summary cards and the table's closing line
    always agree with the Trial Balance."""
    base = posted_lines()
    opening = ZERO
    if date_from:
        dr, cr = _sum(_scoped(posted_lines(date_to=date_from - ONE_DAY), branch_ids).filter(scope_q))
        opening = dr - cr
    period_qs = _scoped(posted_lines(date_from, date_to), branch_ids).filter(scope_q)
    p_dr, p_cr = _sum(period_qs)
    count = period_qs.values('journal_entry_id').distinct().count()

    lines = list(period_qs.select_related('journal_entry', 'journal_entry__voucher_type', 'account')
                 .order_by('journal_entry__date', 'journal_entry__created_at', 'journal_entry__entry_number', 'id')
                 [:MAX_ROWS + 1])
    truncated = len(lines) > MAX_ROWS
    lines = lines[:MAX_ROWS]
    control_ids = set()
    if control_q is not None:
        control_ids = set(period_qs.filter(control_q).values_list('pk', flat=True))
        if control_ids:
            show_account = True

    scope_ids = {l.pk for l in lines}
    counters = defaultdict(list)
    for l in (base.filter(journal_entry_id__in={l.journal_entry_id for l in lines})
              .select_related('account').order_by('-debit', 'id')):
        if l.pk in scope_ids or l.account_id in own_ids:
            continue
        if l.account.name not in counters[l.journal_entry_id]:
            counters[l.journal_entry_id].append(l.account.name)

    rows = [{'cells': {'particulars': 'Opening Balance', 'balance': m(opening)}, 'style': 'opening', 'level': 0,
             'ref': None}]
    running = opening
    for l in lines:
        je = l.journal_entry
        running += l.debit - l.credit
        counter = ', '.join(counters[je.pk]) or '—'
        detail = ' · '.join(x for x in (je.narration, l.memo) if x)
        cells = {
            'date': je.date.isoformat(), 'voucher_no': je.entry_number, 'txn_type': txn_type(je),
            'voucher_type': je.voucher_type.code if je.voucher_type_id else '',
            'particulars': counter + (f" — {detail}" if detail else ''),
            'reference': reference_of(je),
            'debit': nz(l.debit), 'credit': nz(l.credit), 'balance': m(running),
        }
        if show_account:
            cells['account'] = f"{l.account.code} {l.account.name}" + (' (control account)' if l.pk in control_ids else '')
        rows.append({'cells': cells, 'style': 'muted' if je.is_reversal else '', 'level': 0, 'ref': ref_of(je)})
    closing = opening + p_dr - p_cr
    rows.append({'cells': {'particulars': 'Closing Balance', 'balance': m(closing)}, 'style': 'closing', 'level': 0,
                 'ref': None})

    columns = [{'key': 'date', 'label': 'Date', 'format': 'date'},
               {'key': 'voucher_no', 'label': 'Voucher No', 'format': 'voucher'},
               {'key': 'txn_type', 'label': 'Transaction Type', 'format': 'text'},
               *([{'key': 'account', 'label': 'Account', 'format': 'text'}] if show_account else []),
               {'key': 'particulars', 'label': 'Particulars', 'format': 'text'},
               {'key': 'reference', 'label': 'Reference', 'format': 'text'},
               {'key': 'debit', 'label': 'Debit', 'format': 'money'},
               {'key': 'credit', 'label': 'Credit', 'format': 'money'},
               {'key': 'balance', 'label': 'Running Balance', 'format': 'drcr'}]
    footer = [{'cells': {'reference': 'Total', 'debit': m(p_dr), 'credit': m(p_cr), 'balance': m(closing)},
               'style': 'total', 'level': 0, 'ref': None}]

    control = None
    if control_q is not None:
        c_open = ZERO
        if date_from:
            dr, cr = _sum(_scoped(posted_lines(date_to=date_from - ONE_DAY), branch_ids).filter(control_q))
            c_open = dr - cr
        c_dr, c_cr = _sum(period_qs.filter(control_q))
        control = {'opening': c_open, 'debit': c_dr, 'credit': c_cr, 'closing': c_open + c_dr - c_cr,
                   'lines': len(control_ids)}
    return {'opening': opening, 'debit': p_dr, 'credit': p_cr, 'closing': closing, 'count': count,
            'lines': len(lines), 'rows': rows, 'columns': columns, 'footer': footer, 'truncated': truncated,
            'control': control}


def summary_cards(t):
    return [{'label': 'Opening Balance', 'value': m(t['opening']), 'format': 'drcr'},
            {'label': 'Total Debit', 'value': m(t['debit']), 'format': 'money'},
            {'label': 'Total Credit', 'value': m(t['credit']), 'format': 'money'},
            {'label': 'Closing Balance', 'value': m(t['closing']), 'format': 'drcr'},
            {'label': 'Transactions', 'value': t['count'], 'format': 'count'}]


def normal_balance_note(acc_type):
    if acc_type in ('Asset', 'Expense'):
        return 'debit'
    if acc_type in ('Liability', 'Equity', 'Income'):
        return 'credit'
    return ''


def account_meta(acc):
    return {'id': str(acc.pk), 'code': acc.code, 'name': acc.name, 'account_type': acc.account_type,
            'group': acc.account_group.name if acc.account_group_id else '',
            'parent': (f"{acc.parent_account.code} {acc.parent_account.name}" if acc.parent_account_id else ''),
            'normal_balance': normal_balance_note(acc.account_type), 'status': acc.status}


def control_notes(t, party_label, ledger_label):
    """Notes + an extra card when part of a party's history sits on a control account."""
    c = t.get('control')
    if not c or not (c['lines'] or c['opening']):
        return [], []
    own_closing = t['closing'] - c['closing']
    notes = [f"{c['lines']} line(s) of {party_label}'s history were posted on the shared control account "
             f"(before {party_label} had a sub-ledger of its own, or as a retail customer). They are included "
             "here and marked \"control account\" in the Account column, so this is the party's complete statement. "
             + (f"The {ledger_label} ledger on its own (as in the Trial Balance) closes at "
                f"{m(abs(own_closing))} {'Dr' if own_closing >= 0 else 'Cr'}. " if ledger_label else '')
             + "`manage.py accounting link-party-ledgers --commit` moves the older documents onto the sub-ledger."]
    cards = [{'label': 'Of which on control a/c', 'value': m(c['closing']), 'format': 'drcr'}]
    return notes, cards
