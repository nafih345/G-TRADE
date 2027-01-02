"""Accounts → Opening Entries: a business's starting financial position, booked through the
existing double-entry engine — never a second ledger.

What a posted Opening Entry is, in the books
--------------------------------------------
* ONE journal (voucher type OB, source financial.opening_entry, reference = the entry) made by
  services.create_journal: balanced to the paisa, period-checked, sequentially numbered. Every
  report (General Ledger, Trial Balance, P&L, Balance Sheet, Cash Book, Bank Book, Day Book,
  Statements) reads it like any other posted journal, so opening balances are simply the first
  lines of each ledger.
* Inventory rows move real stock: adjust_branch_stock (BranchStock + Product.stock) with a
  StockLedger IN row (source_type OPENING_STOCK, reference = the entry, unit cost recorded), and
  the same value is debited to the Inventory account — accounting and stock agree line by line.
  "Value existing stock" rows book the value of stock already on hand (e.g. an Excel import,
  which deliberately posted no accounting) without adding quantity.
* Customer / dealer / supplier rows become OPENING BILLS: settlements.open_bills lists them next
  to real invoices, so they appear in Customer / Supplier Outstanding, the party ledger, the
  Receipt / Payment Voucher "Bill to Bill" screens and the party pickers — and an RV / PV settles
  them like any bill (a manual voucher whose metadata.bill_allocations names the line).

Rules
-----
* A draft is edited freely; a posted entry never is. Corrections: reverse it (journal reversal +
  stock out, refused while vouchers have settled its bills or adjustments still stand) or post an
  ADJUSTMENT entry that references it. Every step is written to the Financial audit log.
* Duplicates are refused: one live OPENING entry per branch; a product already opened (Opening
  Stock module, product opening stock, another opening entry); an account whose legacy opening
  balance is already posted from the Chart of Accounts / Bank Master; a party bill reference
  already opened or already on the books as a real invoice.
* Capital is Equity, assets are Assets, prepaid items are Assets — only the Expense category
  reaches the Profit & Loss. Income accounts are refused (opening capital is never revenue).
"""
import datetime
import io
import uuid
from collections import defaultdict
from decimal import Decimal, InvalidOperation

from django.db import IntegrityError, transaction
from django.db.models import Q, Sum
from django.utils import timezone

from .models import ChartOfAccount, AccountGroup, JournalEntry, LedgerEntry, OpeningEntry, OpeningEntryLine
from .services import AccountingError, audit, create_journal, money, reverse_entry, _actor

ZERO = Decimal('0.00')
SOURCE_MODULE, SOURCE_EVENT = 'financial', 'opening_entry'
BILL_KIND = 'opening_balance'
MAX_LINES = 2000

# Standard opening accounts: key -> (preferred code, name, group, account type, subtype).
# Created on first use only (a line naming the key), matched by name first so an existing
# "Owner's Capital" head is reused whatever its code.
TEMPLATE_ACCOUNTS = {
    'OWNER_CAPITAL': ('3010', "Owner's Capital", 'Capital Account', 'Equity', 'EQUITY'),
    'PARTNER_CAPITAL': ('3020', "Partners' Capital", 'Capital Account', 'Equity', 'EQUITY'),
    'RETAINED_EARNINGS': ('3040', 'Retained Earnings', 'Reserves & Surplus', 'Equity', 'EQUITY'),
    'FURNITURE': ('1500', 'Furniture & Fixtures', 'Fixed Assets', 'Asset', 'FIXED_ASSET'),
    'EQUIPMENT': ('1510', 'Optical Equipment', 'Fixed Assets', 'Asset', 'FIXED_ASSET'),
    'COMPUTERS': ('1520', 'Computers & Peripherals', 'Fixed Assets', 'Asset', 'FIXED_ASSET'),
    'MACHINERY': ('1530', 'Machinery', 'Fixed Assets', 'Asset', 'FIXED_ASSET'),
    'VEHICLES': ('1540', 'Vehicles', 'Fixed Assets', 'Asset', 'FIXED_ASSET'),
    'OFFICE_EQUIPMENT': ('1550', 'Office Equipment', 'Fixed Assets', 'Asset', 'FIXED_ASSET'),
    'OTHER_FIXED_ASSETS': ('1560', 'Other Fixed Assets', 'Fixed Assets', 'Asset', 'FIXED_ASSET'),
    'ACCUM_DEPRECIATION': ('1590', 'Accumulated Depreciation', 'Fixed Assets', 'Asset', ''),
    'PETTY_CASH': ('1006', 'Petty Cash', 'Cash Accounts', 'Asset', 'CASH'),
    'PREPAID_RENT': ('1210', 'Prepaid Rent', 'Prepaid Expenses', 'Asset', 'OTHER_ASSET'),
    'PREPAID_INSURANCE': ('1220', 'Prepaid Insurance', 'Prepaid Expenses', 'Asset', 'OTHER_ASSET'),
    'PREPAID_OTHER': ('1230', 'Other Prepaid Expenses', 'Prepaid Expenses', 'Asset', 'OTHER_ASSET'),
    'SHOP_ADVANCE': ('1240', 'Shop Advance & Rent Deposit', 'Advances & Deposits', 'Asset', 'OTHER_ASSET'),
    'OTHER_ADVANCES': ('1250', 'Other Advances & Deposits', 'Advances & Deposits', 'Asset', 'OTHER_ASSET'),
    'LOANS': ('2100', 'Loans & Borrowings', 'Loans (Liability)', 'Liability', 'OTHER_LIABILITY'),
    'OTHER_LIABILITIES': ('2190', 'Other Current Liabilities', 'Current Liabilities', 'Liability', 'OTHER_LIABILITY'),
    'RENT': ('5100', 'Rent', 'Indirect Expenses', 'Expense', 'EXPENSE'),
    'SALARY': ('5110', 'Salaries & Wages', 'Indirect Expenses', 'Expense', 'EXPENSE'),
    'ELECTRICITY': ('5120', 'Electricity & Utilities', 'Indirect Expenses', 'Expense', 'EXPENSE'),
    'GENERAL_EXPENSES': ('5130', 'General Administrative Expenses', 'Indirect Expenses', 'Expense', 'EXPENSE'),
    'INTERNET': ('5140', 'Internet & Telephone', 'Indirect Expenses', 'Expense', 'EXPENSE'),
    'SHOP_SETUP': ('5150', 'Shop Setup Expenses', 'Indirect Expenses', 'Expense', 'EXPENSE'),
    'REGISTRATION': ('5160', 'Registration & Licence Fees', 'Indirect Expenses', 'Expense', 'EXPENSE'),
    'MARKETING': ('5170', 'Marketing & Advertising', 'Indirect Expenses', 'Expense', 'EXPENSE'),
    'INSURANCE': ('5180', 'Insurance', 'Indirect Expenses', 'Expense', 'EXPENSE'),
}

# category -> label, normal side, allowed account types, [(sub type, template key or role)]
# A role (CASH / INVENTORY) resolves through the role mapping; None = pick an account.
CATEGORIES = {
    'CAPITAL': {'label': "Owner's Capital", 'side': 'credit', 'types': ('Equity',), 'subtypes': [
        ('Owner Capital', 'OWNER_CAPITAL'), ('Partner Capital', 'PARTNER_CAPITAL'),
        ('Additional Capital', 'OWNER_CAPITAL'), ('Capital Introduced', 'OWNER_CAPITAL'),
        ('Retained Earnings', 'RETAINED_EARNINGS'), ('Accumulated Profits', 'RETAINED_EARNINGS')]},
    'INVENTORY': {'label': 'Opening Inventory', 'side': 'debit', 'types': ('Asset',), 'subtypes': [
        ('Frames', 'role:INVENTORY'), ('Prescription Lenses', 'role:INVENTORY'), ('Contact Lenses', 'role:INVENTORY'),
        ('Accessories', 'role:INVENTORY'), ('Other Products', 'role:INVENTORY')]},
    'FIXED_ASSET': {'label': 'Fixed Assets', 'side': 'debit', 'types': ('Asset',), 'subtypes': [
        ('Furniture', 'FURNITURE'), ('Computers', 'COMPUTERS'), ('Equipment', 'EQUIPMENT'),
        ('Machinery', 'MACHINERY'), ('Vehicles', 'VEHICLES'), ('Office Equipment', 'OFFICE_EQUIPMENT'),
        ('Other Fixed Assets', 'OTHER_FIXED_ASSETS')]},
    'CASH': {'label': 'Cash', 'side': 'debit', 'types': ('Asset',), 'subtypes': [
        ('Cash in Hand', 'role:CASH'), ('Petty Cash', 'PETTY_CASH'), ('Other Cash Account', None)]},
    'BANK': {'label': 'Bank', 'side': 'debit', 'types': ('Asset',), 'subtypes': [('Bank Account Balance', None)]},
    'RECEIVABLE': {'label': 'Customer Receivables', 'side': 'debit', 'types': ('Asset',), 'subtypes': [
        ('Customer Opening Balance', 'party')]},
    'PAYABLE': {'label': 'Supplier Payables', 'side': 'credit', 'types': ('Liability',), 'subtypes': [
        ('Supplier Opening Balance', 'party')]},
    'EXPENSE': {'label': 'Expenses (P&L)', 'side': 'debit', 'types': ('Expense',), 'subtypes': [
        ('Rent', 'RENT'), ('Salary', 'SALARY'), ('Electricity', 'ELECTRICITY'), ('Internet', 'INTERNET'),
        ('Shop Setup Expenses', 'SHOP_SETUP'), ('Registration Expenses', 'REGISTRATION'),
        ('Marketing Expenses', 'MARKETING'), ('Insurance', 'INSURANCE'), ('Other Expenses', 'GENERAL_EXPENSES')]},
    'PREPAID': {'label': 'Prepaid Expenses', 'side': 'debit', 'types': ('Asset',), 'subtypes': [
        ('Prepaid Rent', 'PREPAID_RENT'), ('Prepaid Insurance', 'PREPAID_INSURANCE'),
        ('Other Prepaid', 'PREPAID_OTHER')]},
    'ADVANCE': {'label': 'Advances & Deposits', 'side': 'debit', 'types': ('Asset',), 'subtypes': [
        ('Shop Advance / Rent Deposit', 'SHOP_ADVANCE'), ('Other Advances & Deposits', 'OTHER_ADVANCES')]},
    'LIABILITY': {'label': 'Loans & Liabilities', 'side': 'credit', 'types': ('Liability',), 'subtypes': [
        ('Loan / Borrowing', 'LOANS'), ('Other Liability', 'OTHER_LIABILITIES')]},
    'OTHER': {'label': 'Other', 'side': None, 'types': ('Asset', 'Liability', 'Equity', 'Expense'), 'subtypes': [
        ('Other', None)]},
}
PARTY_CATEGORIES = {'RECEIVABLE': ('customer', 'dealer'), 'PAYABLE': ('supplier',)}


class OpeningEntryError(AccountingError):
    pass


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

def _dec(value, field, errors, allow_negative=False):
    if value in (None, ''):
        return None
    try:
        d = Decimal(str(value).replace(',', '').replace('₹', '').strip()).quantize(Decimal('0.01'))
    except (InvalidOperation, ValueError):
        errors.append(f"{field} '{value}' is not a number.")
        return None
    if d < 0 and not allow_negative:
        errors.append(f"{field} cannot be negative.")
        return None
    return d


def _int(value, field, errors):
    if value in (None, ''):
        return None
    try:
        d = Decimal(str(value).replace(',', '').strip())
    except (InvalidOperation, ValueError):
        errors.append(f"{field} '{value}' is not a number.")
        return None
    if d != d.to_integral_value():
        errors.append(f"{field} must be a whole number of stock units.")
        return None
    return int(d)


def _date(value, field, errors):
    if value in (None, ''):
        return None
    if isinstance(value, datetime.date):
        return value
    try:
        return datetime.date.fromisoformat(str(value)[:10])
    except ValueError:
        errors.append(f"{field} '{value}' is not a valid date (YYYY-MM-DD).")
        return None


def _uuid(value):
    try:
        return uuid.UUID(str(value))
    except (ValueError, TypeError, AttributeError):
        return None


def financial_year_label(date):
    from .pl_statement import fiscal_year_start_month
    start = fiscal_year_start_month()
    if start == 1:
        return str(date.year)
    first = date.year if date.month >= start else date.year - 1
    return f"{first}-{str(first + 1)[-2:]}"


def _user_name(user):
    user = _actor(user)
    if not user:
        return 'system'
    full = f"{getattr(user, 'first_name', '') or ''} {getattr(user, 'last_name', '') or ''}".strip()
    return (full or user.get_username())[:150]


def _role(role, branch=None):
    from .mapping import resolve_role
    return ChartOfAccount.objects.select_related('account_group').get(pk=resolve_role(role, branch=branch).pk)


class PendingAccount:
    """Stand-in for a standard account that does not exist yet (the /check/ preview, which
    writes nothing). Posting creates the real one."""
    pk = id = account_group_id = None
    status, is_deleted = 'Active', False

    def __init__(self, key):
        self.code, self.name, self.group_name, self.account_type, self.account_subtype = TEMPLATE_ACCOUNTS[key]


def template_account(key, create=False, stub=False):
    """The standard account for a template key: matched by name, then by code (same type);
    created when `create` and missing (a free code is chosen if the preferred one is taken).
    `stub` returns a PendingAccount instead of None when it is missing and not created."""
    code, name, group_name, acc_type, subtype = TEMPLATE_ACCOUNTS[key]
    qs = ChartOfAccount.objects.select_related('account_group').filter(is_deleted=False)
    acc = qs.filter(name__iexact=name).first()
    if acc is None:
        acc = qs.filter(code=code, account_group__account_type=acc_type).first()
    if acc is not None:
        return acc
    if not create:
        return PendingAccount(key) if stub else None
    deleted = ChartOfAccount.all_objects.filter(name__iexact=name, is_deleted=True).first()
    if deleted is not None:  # the name is still taken by a soft-deleted head: bring it back
        ChartOfAccount.all_objects.filter(pk=deleted.pk).update(is_deleted=False, status='Active')
        return ChartOfAccount.objects.select_related('account_group').get(pk=deleted.pk)
    taken = set(ChartOfAccount.all_objects.values_list('code', flat=True))
    free = code
    n = int(code)
    while free in taken:
        n += 1
        free = str(n)
    group = AccountGroup.objects.filter(name=group_name, account_type=acc_type).first() \
        or AccountGroup.objects.create(name=group_name if not AccountGroup.objects.filter(name=group_name).exists()
                                       else f"{group_name} ({acc_type})", account_type=acc_type)
    acc = ChartOfAccount.objects.create(code=free, name=name, account_group=group, account_subtype=subtype,
                                        status='Active', is_system=False,
                                        description='Created for Opening Entries')
    return ChartOfAccount.objects.select_related('account_group').get(pk=acc.pk)


def _account(value):
    pk = _uuid(value)
    if pk is None:
        return None
    return ChartOfAccount.objects.select_related('account_group').filter(pk=pk, is_deleted=False).first()


def _party(kind, pid):
    from .settlements import _party_models
    model = _party_models().get(kind)
    pk = _uuid(pid)
    if model is None or pk is None:
        return None
    qs = model.objects.all()
    if kind in ('dealer', 'supplier'):
        qs = qs.select_related('ledger_account__account_group')
    return qs.filter(pk=pk).first()


def _party_account(kind, party):
    from .settlements import dealer_receivable, supplier_payable
    if kind == 'customer':
        return _role('RETAIL_RECEIVABLE')
    if kind == 'dealer':
        return dealer_receivable(party)
    return supplier_payable(party)


def _product(value):
    from apps.products.models import Product
    pk = _uuid(value)
    return Product.objects.filter(pk=pk).first() if pk else None


def _branch(value):
    from apps.company.models import Branch
    pk = _uuid(value)
    return Branch.objects.filter(pk=pk).first() if pk else None


def _next_number(date):
    from apps.common.sequences import bump_sequence
    from .models import JournalSequence
    while True:
        number = f"OE-{date.year}-{bump_sequence(JournalSequence, {'prefix': 'OE', 'year': date.year}):05d}"
        if not OpeningEntry.all_objects.filter(number=number).exists():
            return number


# ---------------------------------------------------------------------------
# Draft lines: parse what the screen / import sends
# ---------------------------------------------------------------------------

def build_line(raw, position, kind='OPENING', create_accounts=True):
    """(OpeningEntryLine (unsaved, no entry), [errors]) from one raw row. Lenient: a draft keeps
    whatever resolved; entry_problems() decides whether it may be posted."""
    errors = []
    raw = raw if isinstance(raw, dict) else {}
    category = str(raw.get('category') or '').upper().strip()
    if category not in CATEGORIES:
        return None, [f"Unknown category '{raw.get('category')}'."]
    spec = CATEGORIES[category]
    line = OpeningEntryLine(position=position, category=category,
                            sub_type=str(raw.get('sub_type') or '')[:60].strip(),
                            memo=str(raw.get('memo') or '')[:255].strip())
    debit = _dec(raw.get('debit'), 'Debit', errors) or ZERO
    credit = _dec(raw.get('credit'), 'Credit', errors) or ZERO

    # Account: explicit pick, else the sub type's template / role.
    account = _account(raw.get('account')) if raw.get('account') else None
    if raw.get('account') and account is None:
        errors.append('The selected account was not found.')
    if account is None and category not in PARTY_CATEGORIES:
        tmpl = raw.get('account_template') or dict(spec['subtypes']).get(line.sub_type)
        if not tmpl and not raw.get('account') and line.sub_type not in dict(spec['subtypes']):
            tmpl = spec['subtypes'][0][1]  # no / unknown sub type: the category's standard account
        try:
            if tmpl and str(tmpl).startswith('role:'):
                account = _role(str(tmpl)[5:])
            elif tmpl in TEMPLATE_ACCOUNTS:
                account = template_account(tmpl, create=create_accounts, stub=not create_accounts)
        except AccountingError as exc:
            errors.append(str(exc.messages[0] if hasattr(exc, 'messages') else exc))

    if category in PARTY_CATEGORIES:
        kind_ = str(raw.get('party_kind') or PARTY_CATEGORIES[category][0]).lower()
        line.party_kind = kind_
        party = _party(kind_, raw.get('party')) if kind_ in PARTY_CATEGORIES[category] else None
        if party is not None:
            from .settlements import _party_row
            row = _party_row(kind_, party)
            line.party_id, line.party_name, line.party_code = row['id'], row['name'][:200], (row['code'] or '')[:60]
            try:
                account = _party_account(kind_, party)
            except AccountingError as exc:
                errors.append(str(exc.messages[0]))
        elif raw.get('party'):
            errors.append('The selected party was not found.')
        line.bill_reference = str(raw.get('bill_reference') or '')[:80].strip()
        line.bill_date = _date(raw.get('bill_date'), 'Invoice date', errors)
        line.due_date = _date(raw.get('due_date'), 'Due date', errors)
        line.bill_amount = _dec(raw.get('bill_amount'), 'Amount', errors)
        line.paid_amount = _dec(raw.get('paid_amount'), 'Paid amount', errors)
        if line.bill_amount is not None:
            balance = line.bill_amount - (line.paid_amount or ZERO)
            if balance < 0:
                errors.append('Paid amount is more than the invoice amount.')
                balance = ZERO
            if category == 'RECEIVABLE':
                debit, credit = balance, ZERO
            else:
                debit, credit = ZERO, balance

    if category == 'INVENTORY':
        line.product = _product(raw.get('product'))
        if raw.get('product') and line.product is None:
            errors.append('The selected product was not found.')
        line.stock_branch = _branch(raw.get('stock_branch')) if raw.get('stock_branch') else None
        line.quantity = _int(raw.get('quantity'), 'Quantity', errors)
        line.unit_cost = _dec(raw.get('unit_cost'), 'Unit cost', errors)
        line.batch_serial = str(raw.get('batch_serial') or '')[:80].strip()
        mode = str(raw.get('stock_mode') or 'ADD').upper()
        line.stock_mode = mode if mode in ('ADD', 'EXISTING') else 'ADD'
        if line.product is not None and line.unit_cost is None and line.product.cost_price:
            line.unit_cost = money(line.product.cost_price)
        if line.quantity is not None and line.unit_cost is not None:
            value = money(abs(line.quantity) * line.unit_cost)
            debit, credit = (value, ZERO) if line.quantity >= 0 else (ZERO, value)

    if category == 'FIXED_ASSET':
        line.accumulated_depreciation = _dec(raw.get('accumulated_depreciation'), 'Accumulated depreciation', errors)
        contra = _account(raw.get('contra_account')) if raw.get('contra_account') else None
        if line.accumulated_depreciation and contra is None:
            contra = template_account('ACCUM_DEPRECIATION', create=create_accounts, stub=not create_accounts)
        if isinstance(contra, PendingAccount):
            line._pending_contra = contra
        else:
            line.contra_account = contra

    if isinstance(account, PendingAccount):
        line._pending_account = account
    else:
        line.account = account
    line.debit, line.credit = money(debit), money(credit)
    return line, errors


def acct(l):
    """The line's account, or the PendingAccount a /check/ preview stands in for it."""
    return l.account if l.account_id else getattr(l, '_pending_account', None)


def contra_acct(l):
    return l.contra_account if l.contra_account_id else getattr(l, '_pending_contra', None)


def journal_lines(entry_lines):
    """The journal lines an entry books: [{'account', 'debit', 'credit', 'memo'}]."""
    out = []
    for l in entry_lines:
        label = CATEGORIES.get(l.category, {}).get('label', l.category)
        detail = [label, l.sub_type]
        if l.party_name:
            detail.append(l.party_name + (f" ({l.bill_reference})" if l.bill_reference else ''))
        if l.product_id:
            detail.append(f"{l.quantity} × {getattr(l.product, 'name', '')}"
                          + (' (valued, already on hand)' if l.stock_mode == 'EXISTING' else ''))
        if l.memo:
            detail.append(l.memo)
        memo = ' · '.join(d for d in detail if d)[:255]
        if acct(l) is not None and (l.debit or l.credit):
            out.append({'account': acct(l), 'debit': l.debit, 'credit': l.credit, 'memo': memo})
        dep = money(l.accumulated_depreciation or 0)
        if l.category == 'FIXED_ASSET' and dep > 0 and contra_acct(l) is not None:
            out.append({'account': contra_acct(l), 'debit': ZERO, 'credit': dep,
                        'memo': f"Accumulated depreciation · {l.sub_type or label}"[:255]})
    return out


def totals(entry_lines):
    jl = journal_lines(entry_lines)
    dr = sum((money(l['debit']) for l in jl), ZERO)
    cr = sum((money(l['credit']) for l in jl), ZERO)
    return dr, cr


# ---------------------------------------------------------------------------
# Validation (what must hold before posting)
# ---------------------------------------------------------------------------

def _live_entry_ids(exclude=None):
    qs = OpeningEntry.objects.filter(status='POSTED', is_deleted=False)
    if exclude is not None:
        qs = qs.exclude(pk=exclude.pk)
    return qs


def _opening_stock_entry_number(product_id):
    """The Inventory → Opening Stock entry (OS-000001) holding this product's opening units, if any.
    A matched existing product keeps its own stock_source, so the tag alone doesn't tell."""
    from apps.inventory.models import OpeningStockLine
    return (OpeningStockLine.objects.filter(product_id=product_id, batch__status='POSTED', batch__is_deleted=False)
            .values_list('batch__batch_number', flat=True).first())


def _legacy_opening_journal(account_id):
    return JournalEntry.objects.filter(source_module='financial', source_event='opening_balance',
                                       reference_id=account_id, status='POSTED', is_reversal=False).first()


def line_problems(entry, l):
    """Problems of one stored / built line (strings)."""
    p = []
    spec = CATEGORIES.get(l.category)
    if spec is None:
        return [f"Unknown category {l.category}."]
    adj = entry.kind == 'ADJUSTMENT'
    acc = acct(l)
    if l.category in PARTY_CATEGORIES:
        if not l.party_id:
            p.append('Select the ' + ('customer / dealer' if l.category == 'RECEIVABLE' else 'supplier') + '.')
        amount = l.debit if l.category == 'RECEIVABLE' else l.credit
        other = l.credit if l.category == 'RECEIVABLE' else l.debit
        if other:
            p.append('A customer opening balance is a debit (they owe you); a supplier opening balance is a credit.')
        if not amount:
            p.append('Enter the balance due.')
        if l.due_date and l.bill_date and l.due_date < l.bill_date:
            p.append('Due date is before the invoice date.')
        if l.bill_date and l.bill_date > entry.opening_date:
            p.append('An opening bill cannot be dated after the opening date.')
    elif l.category == 'INVENTORY':
        if l.product_id is None:
            p.append('Select the product (opening stock must be linked to an inventory item).')
        if not l.quantity:
            p.append('Enter the quantity.')
        elif l.quantity < 0 and not adj:
            p.append('Quantity must be positive (reduce opening stock with an Opening Adjustment).')
        if l.unit_cost is None or l.unit_cost <= 0:
            p.append('Enter the unit cost (stock is valued at cost).')
        if l.quantity and l.quantity < 0 and l.stock_mode == 'EXISTING':
            p.append('A stock reduction always takes the stock out; use "Add / remove quantity".')
        if acc is None:
            p.append('The Inventory account is not mapped (Financial → Accounting Integration).')
        elif acc.account_subtype != 'INVENTORY':
            p.append(f"{acc.code} {acc.name} is not an Inventory account.")
    else:
        if acc is None:
            p.append('Select the account.')
        if not l.debit and not l.credit:
            p.append('Enter a debit or a credit amount.')
        if l.debit and l.credit:
            p.append('A row takes either a debit or a credit, not both.')
    if acc is not None:
        if acc.status != 'Active':
            p.append(f"{acc.code} {acc.name} is inactive.")
        if getattr(acc, 'is_group', False):
            p.append(f"{acc.code} {acc.name} is a group account; choose one of its sub-accounts.")
        if acc.account_type == 'Income':
            p.append(f"{acc.code} {acc.name} is an Income account: opening capital and balances are never revenue.")
        elif acc.account_type not in spec['types']:
            p.append(f"{acc.code} {acc.name} is a {acc.account_type} account; {spec['label']} needs "
                     f"{' / '.join(spec['types'])}.")
        if l.category == 'CASH' and acc.account_subtype != 'CASH':
            p.append(f"{acc.code} {acc.name} is not a Cash account.")
        if l.category == 'BANK' and acc.account_subtype != 'BANK':
            p.append(f"{acc.code} {acc.name} is not a bank account from the Bank Master.")
        if l.category in ('CASH', 'EXPENSE', 'PREPAID', 'ADVANCE', 'FIXED_ASSET') and l.credit and not adj:
            p.append(f"{spec['label']} is entered on the debit side.")
        if l.category == 'LIABILITY' and l.debit and not adj:
            p.append('A loan / liability is entered on the credit side.')
    if l.category == 'FIXED_ASSET' and l.accumulated_depreciation:
        if l.accumulated_depreciation > l.debit:
            p.append('Accumulated depreciation is more than the asset cost.')
        if contra_acct(l) is None:
            p.append('Select the accumulated depreciation account.')
    return p


def entry_problems(entry, lines=None):
    """{'errors': [...], 'row_errors': {position: [...]}, 'warnings': [...]} for posting."""
    lines = list(lines if lines is not None else entry.lines.select_related(
        'account__account_group', 'contra_account', 'product', 'stock_branch'))
    errors, warnings, row_errors = [], [], {}
    if not lines:
        errors.append('Add at least one row.')
    if entry.kind == 'ADJUSTMENT':
        if entry.adjusts_id is None:
            errors.append('An Opening Adjustment must name the opening entry it corrects.')
        elif entry.adjusts.status != 'POSTED':
            errors.append(f"{entry.adjusts.number} is {entry.adjusts.status}; only a posted opening entry can be adjusted.")
    for l in lines:
        p = line_problems(entry, l)
        if p:
            row_errors[l.position] = p
    dr, cr = totals(lines)
    balanced = dr == cr
    if dr <= 0 and cr <= 0:
        errors.append('The entry moves no amount.')
    # An unequal entry may still be posted, but only after the user confirms it (post_entry):
    # it is a warning here, never silently balanced against capital or a suspense account.
    unbalanced_warning = '' if balanced else unbalanced_message(dr, cr)
    _duplicate_problems(entry, lines, row_errors, errors, warnings)
    if entry.opening_date and entry.kind == 'OPENING':
        earlier = JournalEntry.objects.filter(status='POSTED', date__lt=entry.opening_date) \
            .exclude(voucher_type__code='OB').exclude(source_event__in=('opening_balance', SOURCE_EVENT)).count()
        if earlier:
            warnings.append(f"{earlier} posted journal(s) are dated before the opening date "
                            f"{entry.opening_date:%d %b %Y}; they are part of the books before these opening balances.")
    for l in lines:
        if l.category == 'INVENTORY' and l.product is not None and l.unit_cost and l.product.cost_price \
                and money(l.product.cost_price) != money(l.unit_cost):
            warnings.append(f"{l.product.name}: unit cost ₹{l.unit_cost} differs from the product's cost price "
                            f"₹{money(l.product.cost_price)} — the stock valuation report uses the product cost.")
        if l.category == 'OTHER' and l.account is not None and l.account.account_type == 'Expense':
            warnings.append(f"{l.account.name} is an expense: it reaches this period's Profit & Loss.")
    return {'errors': errors, 'row_errors': {str(k): v for k, v in row_errors.items()}, 'warnings': warnings,
            'total_debit': str(dr), 'total_credit': str(cr), 'difference': str(money(dr - cr)),
            'balanced': balanced, 'balance_status': 'BALANCED' if balanced else 'UNBALANCED',
            'unbalanced_warning': unbalanced_warning,
            'needs_confirmation': not balanced,
            'can_post': not errors and not row_errors}


def unbalanced_message(dr, cr):
    return (f"Debit and Credit amounts are not equal. Difference: ₹{abs(dr - cr):,.2f}. "
            f"You can still post this entry after confirmation.")


class UnbalancedConfirmationRequired(OpeningEntryError):
    """Post was called for an unbalanced entry without confirm_unbalanced."""
    def __init__(self, dr, cr):
        self.total_debit, self.total_credit, self.difference = dr, cr, money(dr - cr)
        super().__init__(f"This Opening Entry is not balanced (Total Debit ₹{dr:,.2f}, Total Credit ₹{cr:,.2f}, "
                         f"Difference ₹{abs(dr - cr):,.2f}). Confirm to post it unbalanced.")


def _duplicate_problems(entry, lines, row_errors, errors, warnings):
    from .party_openings import live_journals
    adj = entry.kind == 'ADJUSTMENT'
    add = lambda pos, msg: row_errors.setdefault(pos, []).append(msg)
    live = _live_entry_ids(exclude=entry)
    branch_key = entry.branch_id

    # One live opening entry per branch.
    if not adj:
        other = live.filter(kind='OPENING', branch_id=branch_key).first()
        if other:
            errors.append(f"{other.number} is already the posted opening entry"
                          f"{' for this branch' if branch_key else ''}. Post an Opening Adjustment against it, "
                          f"or reverse it first.")

    live_lines = OpeningEntryLine.objects.filter(entry__in=live)
    # Inventory: one opening per (product, branch).
    seen = {}
    for l in lines:
        if l.category != 'INVENTORY' or l.product_id is None:
            continue
        sb = l.stock_branch_id or branch_key
        key = (l.product_id, sb)
        if key in seen:
            add(l.position, f"Same product as row {seen[key]}.")
            continue
        seen[key] = l.position
        prod = l.product
        if l.stock_mode == 'EXISTING' and l.quantity:
            from apps.inventory.stock_utils import get_branch_quantity
            from apps.company.models import Branch
            br = l.stock_branch or entry.branch or Branch.get_default()
            on_hand = get_branch_quantity(prod, br) if br else int(prod.stock or 0)
            if br is not None and on_hand == 0 and prod.stock:
                on_hand = int(prod.stock or 0)  # single-row shops keep the figure on Product.stock
            # Units already valued by live opening lines are on hand too: never value them twice.
            valued = sum((x.quantity or 0) for x in live_lines.filter(category='INVENTORY', product_id=prod.pk)
                         .select_related('entry') if (x.stock_branch_id or x.entry.branch_id) == sb)
            if l.quantity > on_hand - valued:
                add(l.position, f"Only {max(on_hand - valued, 0)} of {prod.name} are on hand to value "
                                f"({valued} already valued by opening entries); add the rest as new stock.")
        if adj:
            continue
        held = _opening_stock_entry_number(prod.pk)
        if (prod.stock_source or '') == 'OPENING_STOCK' or held:
            add(l.position, f"{prod.name} was already loaded through Inventory → Opening Stock"
                            f"{f' ({held})' if held else ''}.")
        elif JournalEntry.objects.filter(source_module='products', source_event='opening_stock', reference_id=prod.pk,
                                         status='POSTED', is_reversal=False).exists():
            add(l.position, f"{prod.name} already has opening stock booked when it was created.")
        dup = live_lines.filter(category='INVENTORY', product_id=prod.pk).select_related('entry').first()
        if dup and (dup.stock_branch_id or dup.entry.branch_id) == sb:
            add(l.position, f"{prod.name} is already in opening entry {dup.entry.number}. Use an Opening Adjustment.")
    # Accounts whose legacy opening balance is already posted (COA / Bank Master).
    for l in lines:
        if l.category in PARTY_CATEGORIES or l.category == 'INVENTORY' or l.account_id is None:
            continue
        je = _legacy_opening_journal(l.account_id)
        if je:
            add(l.position, f"{l.account.name} already has an opening balance posted ({je.entry_number}) from the "
                            f"Chart of Accounts / Bank Master. Remove it there or leave this row out.")

    # Party bills.
    seen = {}
    for l in lines:
        if l.category not in PARTY_CATEGORIES or not l.party_id:
            continue
        ref = (l.bill_reference or '').lower()
        key = (l.party_kind, l.party_id, ref)
        if key in seen:
            add(l.position, f"Same {l.party_kind} and reference as row {seen[key]}.")
            continue
        seen[key] = l.position
        if l.account_id:
            je = _legacy_opening_journal(l.account_id)
            if je and l.party_kind != 'customer':
                add(l.position, f"{l.party_name}'s ledger already has an opening balance posted ({je.entry_number}).")
        own = live_journals(l.party_kind, [l.party_id]).first()
        if own:
            add(l.position, f"{l.party_name} already has an opening balance, {own.entry_number}, entered on the "
                            f"{'supplier' if l.party_kind == 'supplier' else 'customer'} itself. Change it there.")
        same = live_lines.filter(party_kind=l.party_kind, party_id=l.party_id).select_related('entry')
        if ref:
            dup = same.filter(bill_reference__iexact=l.bill_reference).first()
            if dup:
                add(l.position, f"{l.party_name} reference {l.bill_reference} is already in {dup.entry.number}.")
            real = _real_bill(l.party_kind, l.party_id, l.bill_reference)
            if real:
                add(l.position, f"{l.bill_reference} is already on the books as {real} for {l.party_name} "
                                f"(it is outstanding there) — leave it out to avoid counting it twice.")
        elif not adj:
            dup = same.filter(bill_reference='', entry__kind='OPENING').first()
            if dup:
                add(l.position, f"{l.party_name} already has an opening balance in {dup.entry.number}.")


def _real_bill(kind, party_id, reference):
    """The number of a real (non-opening) bill of this party with the same reference, or None."""
    if kind == 'customer':
        from apps.sales.models import Invoice
        inv = Invoice.objects.filter(customer_id=party_id, invoice_number__iexact=reference) \
            .exclude(status__in=('DRAFT', 'CANCELLED')).first()
        return f"invoice {inv.invoice_number}" if inv else None
    if kind == 'dealer':
        from apps.sales.models import WholesaleInvoice
        inv = WholesaleInvoice.objects.filter(dealer_id=party_id, invoice_number__iexact=reference).first()
        return f"wholesale invoice {inv.invoice_number}" if inv else None
    from apps.purchasing.models import PurchaseInvoice
    pi = PurchaseInvoice.objects.filter(supplier_id=party_id).filter(
        Q(invoice_number__iexact=reference) | Q(supplier_invoice_number__iexact=reference)) \
        .exclude(status__in=('DRAFT', 'CANCELLED')).first()
    return f"purchase entry {pi.invoice_number}" if pi else None


# ---------------------------------------------------------------------------
# Save (draft) / delete
# ---------------------------------------------------------------------------

def _header(entry, data, errors):
    if 'opening_date' in data or entry.opening_date is None:
        d = _date(data.get('opening_date'), 'Opening date', errors)
        if d is None and not errors:
            errors.append('Opening date is required.')
        entry.opening_date = d or entry.opening_date
    if 'reference' in data:
        entry.reference = str(data.get('reference') or '')[:80].strip()
    if 'narration' in data:
        entry.narration = str(data.get('narration') or '')[:2000].strip()
    if 'branch' in data:
        entry.branch = _branch(data.get('branch')) if data.get('branch') else None
    if data.get('financial_year'):
        entry.financial_year = str(data['financial_year'])[:20].strip()
    elif entry.opening_date:
        entry.financial_year = financial_year_label(entry.opening_date)


def save_draft(data, user=None, entry=None):
    """Create (entry None) or replace a DRAFT's header and rows. Returns (entry, row_messages,
    created). Rows that cannot be read at all (unknown category) refuse the save."""
    data = data or {}
    created = entry is None
    if created:
        token = (str(data.get('client_token') or '').strip() or None)
        if token:
            existing = OpeningEntry.objects.filter(client_token=token).first()
            if existing:
                return existing, {}, False
        kind = str(data.get('kind') or 'OPENING').upper()
        if kind not in ('OPENING', 'ADJUSTMENT'):
            raise OpeningEntryError('kind must be OPENING or ADJUSTMENT.')
        entry = OpeningEntry(kind=kind, client_token=token, created_by=_actor(user),
                             prepared_by_name=_user_name(user))
        if kind == 'ADJUSTMENT':
            target = OpeningEntry.objects.filter(pk=_uuid(data.get('adjusts'))).first() if data.get('adjusts') else None
            if target is None or target.status != 'POSTED' or target.kind != 'OPENING':
                raise OpeningEntryError('Choose the posted opening entry this adjustment corrects.')
            entry.adjusts = target
            entry.branch = target.branch
    elif entry.status != 'DRAFT':
        raise OpeningEntryError(f"{entry.number} is {entry.get_status_display().lower()} and cannot be edited. "
                                f"Reverse it or post an Opening Adjustment.")
    errors = []
    _header(entry, data, errors)
    if errors:
        raise OpeningEntryError(' '.join(errors))

    raw_lines = data.get('lines')
    built, row_messages = None, {}
    if raw_lines is not None:
        if not isinstance(raw_lines, list):
            raise OpeningEntryError('lines must be a list.')
        if len(raw_lines) > MAX_LINES:
            raise OpeningEntryError(f"At most {MAX_LINES} rows per opening entry.")
        built = []
        for i, raw in enumerate(raw_lines, start=1):
            line, msgs = build_line(raw, i, kind=entry.kind)
            if line is None:
                raise OpeningEntryError(f"Row {i}: {' '.join(msgs)}")
            if msgs:
                row_messages[str(i)] = msgs
            built.append(line)

    with transaction.atomic():
        if created:
            entry.number = _next_number(entry.opening_date)
            try:
                with transaction.atomic():
                    entry.save()
            except IntegrityError:
                existing = OpeningEntry.objects.filter(client_token=entry.client_token).first()
                if existing:
                    return existing, {}, False
                raise
        else:
            entry = OpeningEntry.objects.select_for_update().get(pk=entry.pk)
            if entry.status != 'DRAFT':
                raise OpeningEntryError(f"{entry.number} is no longer a draft.")
            _header(entry, data, errors)
        if built is not None:
            entry.lines.all().delete()
            for l in built:
                l.entry = entry
                l.tenant_id = entry.tenant_id
            OpeningEntryLine.objects.bulk_create(built)
        dr, cr = totals(list(entry.lines.select_related('account', 'contra_account', 'product')))
        entry.total_debit, entry.total_credit = dr, cr
        entry.updated_by = _actor(user)
        entry.save()
        audit('OPENING_ENTRY_CREATED' if created else 'OPENING_ENTRY_EDITED', 'opening_entry', entry.pk,
              f"{entry.number} {'created' if created else 'edited'} (draft) Dr ₹{dr} / Cr ₹{cr}",
              after=snapshot(entry), user=user)
    return entry, row_messages, created


def delete_draft(entry, user=None):
    if entry.status != 'DRAFT':
        raise OpeningEntryError(f"{entry.number} is {entry.status}; only drafts can be deleted. Reverse it instead.")
    number = entry.number
    before = snapshot(entry)
    with transaction.atomic():
        entry.lines.all().delete()
        entry.is_deleted = True
        entry.save(update_fields=['is_deleted', 'updated_at'])
    audit('OPENING_ENTRY_DELETED', 'opening_entry', entry.pk, f"Draft {number} deleted", before=before, user=user)


# ---------------------------------------------------------------------------
# Post
# ---------------------------------------------------------------------------

def _stock_branch(entry, line):
    from apps.company.models import Branch
    return line.stock_branch or entry.branch or Branch.get_default()


def post_entry(entry, user=None, confirm_unbalanced=False):
    """Validate, then in ONE transaction: book the journal, move the stock, raise the party
    balances, mark the entry POSTED. Nothing is saved if any step is refused.

    An entry whose debits and credits differ is posted only with confirm_unbalanced=True: the
    amounts are booked exactly as entered (no capital / suspense balancing line), and the
    journal's metadata['unbalanced'] records the totals, the difference and who confirmed it."""
    from apps.inventory.stock_utils import adjust_branch_stock, ensure_warehouse
    with transaction.atomic():
        entry = OpeningEntry.objects.select_for_update().get(pk=entry.pk)
        if entry.status != 'DRAFT':
            raise OpeningEntryError(f"{entry.number} is {entry.status}; only a draft can be posted.")
        lines = list(entry.lines.select_related('account__account_group', 'contra_account__account_group',
                                                'product', 'stock_branch'))
        # Role / party accounts are resolved again now, so a mapping changed since the draft counts.
        for l in lines:
            if l.category in PARTY_CATEGORIES and l.party_id:
                party = _party(l.party_kind, l.party_id)
                if party is not None:
                    l.account = _party_account(l.party_kind, party)
            elif l.category == 'INVENTORY' and (l.account is None or l.account.account_subtype != 'INVENTORY'):
                l.account = _role('INVENTORY', branch=entry.branch)
        problems = entry_problems(entry, lines)
        if not problems['can_post']:
            msgs = problems['errors'] + [f"Row {k}: {'; '.join(v)}" for k, v in problems['row_errors'].items()]
            raise OpeningEntryError(' '.join(msgs[:6]))
        dr, cr = totals(lines)
        unbalanced = None
        if dr != cr:
            if not confirm_unbalanced:
                raise UnbalancedConfirmationRequired(dr, cr)
            unbalanced = {'total_debit': str(dr), 'total_credit': str(cr), 'difference': str(money(dr - cr)),
                          'confirmed_by': _user_name(user), 'confirmed_by_id': str(getattr(_actor(user), 'pk', '') or ''),
                          'confirmed_at': timezone.now().isoformat()}
        OpeningEntryLine.objects.bulk_update(lines, ['account'])

        jlines = journal_lines(lines)
        meta = {'opening_entry': {'id': str(entry.pk), 'number': entry.number, 'kind': entry.kind,
                                  'financial_year': entry.financial_year, 'reference': entry.reference}}
        if unbalanced:
            meta['unbalanced'] = unbalanced
        journal = create_journal(
            lines=jlines, date=entry.opening_date, voucher_type_code='OB',
            narration=(entry.narration or ('Opening Adjustment' if entry.kind == 'ADJUSTMENT' else 'Opening Entry'))
            + f" — {entry.number}" + (f" (adjusts {entry.adjusts.number})" if entry.adjusts_id else ''),
            source_module=SOURCE_MODULE, source_event=SOURCE_EVENT, reference_id=entry.pk, source_number=entry.number,
            reference_type='OPENING_ENTRY', branch=entry.branch, user=user, metadata=meta,
            allow_unbalanced=bool(unbalanced),
        )

        # Stock: real movements, one ledger row per product, at the entry's unit cost.
        for l in lines:
            if l.category != 'INVENTORY' or l.stock_mode == 'EXISTING' or not l.quantity:
                continue
            branch = _stock_branch(entry, l)
            warehouse = l.warehouse or (ensure_warehouse(branch) if branch else None)
            if warehouse is not None and l.warehouse_id is None:
                l.warehouse = warehouse
                OpeningEntryLine.objects.filter(pk=l.pk).update(warehouse=warehouse)
            adjust_branch_stock(l.product, branch, l.quantity, enforce_stock=l.quantity < 0, append=True, ledger={
                'transaction_type': 'IN' if l.quantity > 0 else 'OUT', 'reference_id': entry.pk,
                'reference_number': entry.number, 'source_type': 'OPENING_STOCK', 'unit_cost': l.unit_cost,
                'warehouse': warehouse, 'performed_by': _user_name(user),
                'notes': f"Opening entry {entry.number}" + (f" · batch/serial {l.batch_serial}" if l.batch_serial else ''),
            })
            # A product with no cost yet takes its opening cost, so stock valuation agrees.
            if not l.product.cost_price and l.unit_cost:
                type(l.product).objects.filter(pk=l.product.pk).update(cost_price=l.unit_cost)
        _shift_party_balances(lines, sign=1)

        entry.status = 'POSTED'
        entry.journal = journal
        entry.posted_at = timezone.now()
        entry.approved_by = _actor(user)
        entry.approved_by_name = _user_name(user)
        entry.total_debit, entry.total_credit = totals(lines)
        entry.save()
        if unbalanced:
            audit('OPENING_ENTRY_UNBALANCED_CONFIRMED', 'opening_entry', entry.pk,
                  f"{entry.number}: {unbalanced['confirmed_by']} confirmed posting UNBALANCED — Dr ₹{dr:,.2f}, "
                  f"Cr ₹{cr:,.2f}, difference ₹{abs(dr - cr):,.2f}", after=unbalanced, user=user)
        audit('OPENING_ENTRY_POSTED', 'opening_entry', entry.pk,
              f"{entry.number} posted as {journal.entry_number} "
              + (f"(UNBALANCED: Dr ₹{dr:,.2f} / Cr ₹{cr:,.2f})" if unbalanced else f"(₹{journal.total_amount}, balanced)"),
              after=snapshot(entry), user=user)
    return entry


def _shift_party_balances(lines, sign):
    """Dealer / Supplier keep a running outstanding_balance that receipts / payments lower; an
    opening bill raises it (and a reversal lowers it back)."""
    from django.db.models import F
    from apps.purchasing.models import Supplier
    from apps.sales.models import Dealer
    for l in lines:
        if l.category not in PARTY_CATEGORIES or not l.party_id:
            continue
        amount = (l.debit if l.category == 'RECEIVABLE' else l.credit) * sign
        if l.party_kind == 'dealer':
            Dealer.objects.filter(pk=l.party_id).update(outstanding_balance=F('outstanding_balance') + amount)
        elif l.party_kind == 'supplier':
            Supplier.objects.filter(pk=l.party_id).update(outstanding_balance=F('outstanding_balance') + amount)


# ---------------------------------------------------------------------------
# Reverse
# ---------------------------------------------------------------------------

def reverse_opening_entry(entry, user=None, reason=''):
    from apps.inventory.stock_utils import adjust_branch_stock
    reason = (reason or '').strip()
    if not reason:
        raise OpeningEntryError('Give a reason for reversing the opening entry.')
    with transaction.atomic():
        entry = OpeningEntry.objects.select_for_update().get(pk=entry.pk)
        if entry.status != 'POSTED':
            raise OpeningEntryError(f"{entry.number} is {entry.status}; only a posted entry can be reversed.")
        live_adj = entry.adjustments.filter(status='POSTED', is_deleted=False).first()
        if live_adj:
            raise OpeningEntryError(f"Opening Adjustment {live_adj.number} still stands on this entry; reverse it first.")
        lines = list(entry.lines.select_related('product', 'stock_branch', 'warehouse'))
        settled = settled_amounts([str(l.pk) for l in lines if l.category in PARTY_CATEGORIES])
        if any(settled.values()):
            vouchers = settling_vouchers(list(settled))
            raise OpeningEntryError('Receipts / payments have already settled opening bills of this entry ('
                                    + ', '.join(vouchers[:5]) + '). Reverse those vouchers first.')
        reversal = reverse_entry(entry.journal, user=user, reason=f"Opening entry {entry.number} reversed: {reason}",
                                 date=None) if entry.journal_id else None
        for l in lines:
            if l.category != 'INVENTORY' or l.stock_mode == 'EXISTING' or not l.quantity:
                continue
            branch = _stock_branch(entry, l)
            adjust_branch_stock(l.product, branch, -l.quantity, enforce_stock=l.quantity > 0, append=True, ledger={
                'transaction_type': 'OUT' if l.quantity > 0 else 'IN', 'reference_id': entry.pk,
                'reference_number': f"{entry.number} (reversed)", 'source_type': 'OPENING_STOCK',
                'unit_cost': l.unit_cost, 'warehouse': l.warehouse, 'performed_by': _user_name(user),
                'notes': f"Opening entry {entry.number} reversed: {reason}"[:500],
            })
        _shift_party_balances(lines, sign=-1)
        before = snapshot(entry)
        entry.status = 'REVERSED'
        entry.reversal_journal = reversal
        entry.reversed_at = timezone.now()
        entry.reversed_by_name = _user_name(user)
        entry.reverse_reason = reason[:255]
        entry.save()
        audit('OPENING_ENTRY_REVERSED', 'opening_entry', entry.pk,
              f"{entry.number} reversed{' by ' + reversal.entry_number if reversal else ''}: {reason}",
              before=before, after=snapshot(entry), user=user)
    return entry


# ---------------------------------------------------------------------------
# Opening bills (read by settlements.open_bills and the party ledgers)
# ---------------------------------------------------------------------------

def settled_amounts(line_ids=None):
    """{opening line id: amount settled by live RV / PV vouchers}."""
    from .settlements import vouchers_settled
    return vouchers_settled(BILL_KIND, line_ids)


def settling_vouchers(line_ids):
    wanted = {str(i) for i in line_ids}
    out = []
    for number, meta in (JournalEntry.objects.filter(status='POSTED', is_reversal=False,
                                                     metadata__has_key='bill_allocations')
                         .values_list('entry_number', 'metadata')):
        if any(a.get('kind') == BILL_KIND and a.get('id') in wanted for a in (meta or {}).get('bill_allocations') or []):
            out.append(number)
    return out


def opening_bill_lines(kind, party_ids=None, bill_ids=None, lock=False, date_from=None, date_to=None, branch_ids=None):
    """Posted opening party lines of this party kind (customer / dealer / supplier)."""
    category = 'PAYABLE' if kind == 'supplier' else 'RECEIVABLE'
    qs = OpeningEntryLine.objects.filter(category=category, party_kind=kind, entry__status='POSTED',
                                         entry__is_deleted=False).select_related(
        'entry', 'account__account_group', 'account__parent_account')
    if party_ids is not None:
        qs = qs.filter(party_id__in=[str(p) for p in party_ids])
    if bill_ids is not None:
        ids = [i for i in (_uuid(b) for b in bill_ids) if i]
        qs = qs.filter(pk__in=ids)
    if branch_ids is not None:
        qs = qs.filter(entry__branch_id__in=[str(b) for b in branch_ids])
    if lock:
        qs = qs.select_for_update(of=('self',))
    lines = list(qs.order_by('entry__opening_date', 'position'))
    # Opening balances entered on the customer / supplier itself are open bills too.
    from .party_openings import bill_lines
    lines += bill_lines(kind, party_ids, None if bill_ids is None else ids, lock=lock, branch_ids=branch_ids)

    def bill_date(l):
        return l.bill_date or l.entry.opening_date
    if date_from is not None:
        lines = [l for l in lines if bill_date(l) >= date_from]
    if date_to is not None:
        lines = [l for l in lines if bill_date(l) <= date_to]
    return lines


def opening_bills(kind, **kwargs):
    """[(party pk, bill dict)] in settlements.open_bills' shape, only those still due."""
    from .settlements import _bill
    lines = opening_bill_lines(kind, **kwargs)
    if not lines:
        return []
    settled = settled_amounts([str(l.pk) for l in lines])
    out = []
    for l in lines:
        amount = l.debit if l.category == 'RECEIVABLE' else l.credit
        done = settled.get(str(l.pk), ZERO)
        due = money(amount) - done
        if due <= 0 or l.account is None:
            continue
        total = l.bill_amount if l.bill_amount is not None else amount
        paid = money(total) - due
        out.append((_uuid(l.party_id), _bill(BILL_KIND, l, l.bill_reference or f"{l.entry.number}/{l.position}",
                                             l.bill_date or l.entry.opening_date, l.due_date, total, paid, due,
                                             l.account, ref=l.entry.number)))
    return out


def opening_bill_branches(bill_ids):
    from .party_openings import live_journals
    ids = [i for i in (_uuid(b) for b in bill_ids) if i]
    return {**dict(OpeningEntryLine.objects.filter(pk__in=ids).values_list('pk', 'entry__branch_id')),
            **dict(live_journals(bill_ids=ids).values_list('pk', 'branch_id'))}


# ---------------------------------------------------------------------------
# Read models
# ---------------------------------------------------------------------------

def _s(v):
    return None if v is None else str(money(v))


def line_row(l):
    return {
        'id': str(l.pk), 'position': l.position, 'category': l.category,
        'category_label': CATEGORIES.get(l.category, {}).get('label', l.category), 'sub_type': l.sub_type,
        'account': str(l.account_id) if l.account_id else None,
        'account_code': l.account.code if l.account_id else '', 'account_name': l.account.name if l.account_id else '',
        'debit': _s(l.debit), 'credit': _s(l.credit), 'memo': l.memo,
        'party_kind': l.party_kind, 'party': l.party_id or None, 'party_name': l.party_name, 'party_code': l.party_code,
        'bill_reference': l.bill_reference, 'bill_date': l.bill_date.isoformat() if l.bill_date else None,
        'due_date': l.due_date.isoformat() if l.due_date else None,
        'bill_amount': _s(l.bill_amount), 'paid_amount': _s(l.paid_amount),
        'product': str(l.product_id) if l.product_id else None,
        'product_name': l.product.name if l.product_id else '',
        'product_sku': (l.product.sku or '') if l.product_id else '',
        'product_barcode': (l.product.barcode or '') if l.product_id else '',
        'product_category': (l.product.category_name or '') if l.product_id else '',
        'stock_branch': str(l.stock_branch_id) if l.stock_branch_id else None,
        'warehouse': str(l.warehouse_id) if l.warehouse_id else None,
        'quantity': l.quantity, 'unit_cost': _s(l.unit_cost), 'batch_serial': l.batch_serial, 'stock_mode': l.stock_mode,
        'accumulated_depreciation': _s(l.accumulated_depreciation),
        'contra_account': str(l.contra_account_id) if l.contra_account_id else None,
        'contra_account_name': l.contra_account.name if l.contra_account_id else '',
    }


def entry_row(e):
    return {
        'id': str(e.pk), 'number': e.number, 'kind': e.kind, 'kind_label': e.get_kind_display(),
        'adjusts': str(e.adjusts_id) if e.adjusts_id else None,
        'adjusts_number': e.adjusts.number if e.adjusts_id else '',
        'financial_year': e.financial_year, 'opening_date': e.opening_date.isoformat() if e.opening_date else None,
        'reference': e.reference, 'narration': e.narration, 'status': e.status,
        'branch': str(e.branch_id) if e.branch_id else None, 'branch_name': e.branch.name if e.branch_id else '',
        'total_debit': _s(e.total_debit), 'total_credit': _s(e.total_credit),
        'difference': _s(money(e.total_debit) - money(e.total_credit)),
        'balanced': money(e.total_debit) == money(e.total_credit),
        'balance_status': 'BALANCED' if money(e.total_debit) == money(e.total_credit) else 'UNBALANCED',
        'unbalanced_confirmation': ((e.journal.metadata or {}).get('unbalanced') if e.journal_id else None),
        'prepared_by': e.prepared_by_name, 'approved_by': e.approved_by_name,
        'created_at': e.created_at.isoformat() if e.created_at else None,
        'posted_at': e.posted_at.isoformat() if e.posted_at else None,
        'journal_number': e.journal.entry_number if e.journal_id else '',
        'journal': str(e.journal_id) if e.journal_id else None,
        'reversal_number': e.reversal_journal.entry_number if e.reversal_journal_id else '',
        'reversed_at': e.reversed_at.isoformat() if e.reversed_at else None,
        'reversed_by': e.reversed_by_name, 'reverse_reason': e.reverse_reason,
    }


def snapshot(e):
    row = entry_row(e)
    row['lines'] = [{k: v for k, v in line_row(l).items() if v not in (None, '', [])}
                    for l in e.lines.select_related('account', 'contra_account', 'product')]
    return row


def entry_detail(e):
    lines = list(e.lines.select_related('account__account_group', 'contra_account__account_group', 'product', 'stock_branch'))
    row = entry_row(e)
    row['lines'] = [line_row(l) for l in lines]
    if e.status == 'DRAFT':
        row['problems'] = entry_problems(e, lines)
    else:
        row['problems'] = None
    party_ids = [str(l.pk) for l in lines if l.category in PARTY_CATEGORIES]
    settled = settled_amounts(party_ids) if party_ids else {}
    for r in row['lines']:
        if r['id'] in settled:
            r['settled_amount'] = str(settled[r['id']])
    row['journal_lines'] = []
    if e.journal_id:
        row['journal_lines'] = [
            {'account_code': l.account.code, 'account_name': l.account.name, 'account_type': l.account.account_type,
             'debit': str(l.debit), 'credit': str(l.credit), 'memo': l.memo}
            for l in e.journal.lines.select_related('account').order_by('-debit', 'account__code')]
    row['adjustments'] = [entry_row(a) for a in e.adjustments.filter(is_deleted=False).order_by('created_at')]
    return row


def history(e):
    from .models import FinancialAuditLog
    return [{'action': a.action, 'summary': a.summary, 'actor': a.actor_name, 'at': a.created_at.isoformat(),
             'before': a.before, 'after': a.after}
            for a in FinancialAuditLog.objects.filter(object_type='opening_entry', object_id=str(e.pk)).order_by('created_at')]


def options():
    """Categories, their sub types with the suggested account, and the stock branches."""
    from apps.company.models import Branch
    cats = []
    for key, spec in CATEGORIES.items():
        subs = []
        for label, tmpl in spec['subtypes']:
            sug = None
            if tmpl and str(tmpl).startswith('role:'):
                try:
                    acc = _role(str(tmpl)[5:])
                    sug = {'id': str(acc.pk), 'code': acc.code, 'name': acc.name}
                except AccountingError:
                    sug = None
            elif tmpl in TEMPLATE_ACCOUNTS:
                acc = template_account(tmpl, create=False)
                code, name = TEMPLATE_ACCOUNTS[tmpl][:2]
                sug = ({'id': str(acc.pk), 'code': acc.code, 'name': acc.name} if acc
                       else {'id': None, 'code': code, 'name': name, 'template': tmpl, 'will_create': True})
            subs.append({'label': label, 'template': tmpl, 'suggested': sug})
        cats.append({'key': key, 'label': spec['label'], 'side': spec['side'], 'account_types': list(spec['types']),
                     'subtypes': subs, 'party_kinds': list(PARTY_CATEGORIES.get(key, ()))})
    live = OpeningEntry.objects.filter(status='POSTED', kind='OPENING', is_deleted=False).order_by('-opening_date')
    return {'categories': cats,
            'branches': [{'id': str(b.pk), 'name': b.name} for b in Branch.objects.all().order_by('name')],
            'posted_openings': [{'id': str(e.pk), 'number': e.number, 'opening_date': e.opening_date.isoformat(),
                                 'branch_name': e.branch.name if e.branch_id else ''} for e in live.select_related('branch')],
            'financial_year': financial_year_label(timezone.localdate())}


def list_entries(status=None, kind=None, financial_year=None, search=''):
    qs = OpeningEntry.objects.filter(is_deleted=False).select_related('adjusts', 'branch', 'journal', 'reversal_journal')
    if status:
        qs = qs.filter(status=status.upper())
    if kind:
        qs = qs.filter(kind=kind.upper())
    if financial_year:
        qs = qs.filter(financial_year=financial_year)
    if search:
        qs = qs.filter(Q(number__icontains=search) | Q(reference__icontains=search) | Q(narration__icontains=search))
    return [entry_row(e) for e in qs.order_by('-opening_date', '-created_at')[:500]]


# ---------------------------------------------------------------------------
# Summary / opening trial balance / reconciliation
# ---------------------------------------------------------------------------

def _live_lines():
    return OpeningEntryLine.objects.filter(entry__status='POSTED', entry__is_deleted=False).select_related(
        'entry', 'account__account_group', 'contra_account', 'product')


def opening_differences(as_of=None, branch_ids=None):
    """Live (posted, not reversed) opening journals booked UNBALANCED with the user's confirmation:
    {'entries': [...], 'net_difference': Dr − Cr, 'warning': text or ''}. Reports show this so an
    unbalanced ledger is never presented as a valid balanced Trial Balance / Balance Sheet."""
    qs = JournalEntry.objects.filter(source_module=SOURCE_MODULE, source_event=SOURCE_EVENT, status='POSTED',
                                     is_reversal=False, metadata__has_key='unbalanced')
    if as_of is not None:
        qs = qs.filter(date__lte=as_of)
    if branch_ids is not None:
        qs = qs.filter(branch_id__in=[str(b) for b in branch_ids])
    rows, net = [], ZERO
    for je in qs.order_by('date', 'created_at'):
        u = je.metadata.get('unbalanced') or {}
        diff = money(u.get('difference'))
        net += diff
        rows.append({'entry_number': je.source_number, 'journal_number': je.entry_number, 'journal_id': str(je.pk),
                     'date': je.date.isoformat(), 'total_debit': u.get('total_debit'), 'total_credit': u.get('total_credit'),
                     'difference': str(diff), 'confirmed_by': u.get('confirmed_by', ''), 'confirmed_at': u.get('confirmed_at')})
    warning = ''
    if rows:
        warning = (f"The books include {len(rows)} UNBALANCED opening entr{'y' if len(rows) == 1 else 'ies'} "
                   f"({', '.join(r['entry_number'] for r in rows)}) posted with confirmation. Net opening difference "
                   f"₹{abs(net):,.2f} ({'more debit' if net > 0 else 'more credit'}): debits and credits will not agree "
                   f"by this amount until it is corrected with an Opening Adjustment.")
    return {'entries': rows, 'net_difference': str(money(net)), 'warning': warning}


def summary():
    """Opening position by category from every live opening entry + adjustment, with the
    inventory and party reconciliations the go-live check needs."""
    from .reports import trial_balance
    lines = list(_live_lines())
    by_cat = {}
    for l in lines:
        c = by_cat.setdefault(l.category, {'category': l.category, 'label': CATEGORIES[l.category]['label'],
                                           'debit': ZERO, 'credit': ZERO, 'rows': 0, 'sub_types': {}})
        c['debit'] += l.debit
        c['credit'] += l.credit + money(l.accumulated_depreciation or 0)
        c['rows'] += 1
        st = c['sub_types'].setdefault(l.sub_type or '—', ZERO)
        c['sub_types'][l.sub_type or '—'] = st + l.debit - l.credit - money(l.accumulated_depreciation or 0)
    cats = []
    for key in CATEGORIES:
        if key in by_cat:
            c = by_cat[key]
            cats.append({'category': key, 'label': c['label'], 'rows': c['rows'], 'debit': str(money(c['debit'])),
                         'credit': str(money(c['credit'])), 'net': str(money(c['debit'] - c['credit'])),
                         'sub_types': [{'label': k, 'net': str(money(v))} for k, v in c['sub_types'].items()]})
    dr = sum((money(c['debit']) for c in by_cat.values()), ZERO)
    cr = sum((money(c['credit']) for c in by_cat.values()), ZERO)

    # Inventory: opening value booked vs. the stock it brought in vs. today's books.
    inv_lines = [l for l in lines if l.category == 'INVENTORY']
    booked = sum((l.debit - l.credit for l in inv_lines), ZERO)
    qty_value = sum((money((l.quantity or 0) * (l.unit_cost or 0)) for l in inv_lines), ZERO)
    try:
        inv_acc = _role('INVENTORY')
        agg = LedgerEntry.objects.filter(account=inv_acc, journal_entry__status__in=JournalEntry.LEDGER_STATUSES,
                                         journal_entry__is_deleted=False).aggregate(dr=Sum('debit'), cr=Sum('credit'))
        inventory_ledger = (agg['dr'] or ZERO) - (agg['cr'] or ZERO)
    except AccountingError:
        inventory_ledger = None
    from apps.products.models import Product
    valuation = ZERO
    for stock, cost in Product.objects.filter(stock__gt=0).values_list('stock', 'cost_price'):
        valuation += money((stock or 0) * (cost or 0))

    # Parties: opened vs still outstanding.
    from .party_openings import bill_lines
    party = {}
    for side, kinds in (('receivable', ('customer', 'dealer')), ('payable', ('supplier',))):
        own = [l for k in kinds for l in bill_lines(k)]  # entered on the customer / supplier itself
        opened = sum(((l.debit if side == 'receivable' else l.credit) for l in [*lines, *own]
                      if l.category in PARTY_CATEGORIES and l.party_kind in kinds), ZERO)
        due = ZERO
        for k in kinds:
            due += sum((b['due'] for _p, b in opening_bills(k)), ZERO)
        party[side] = {'opened': str(money(opened)), 'outstanding': str(money(due)),
                       'settled': str(money(opened - due)),
                       'parties': len({l.party_id for l in [*lines, *own] if l.party_kind in kinds})}

    capital = sum((l.credit - l.debit for l in lines if l.category == 'CAPITAL'), ZERO)
    entries = OpeningEntry.objects.filter(status='POSTED', is_deleted=False)
    first = entries.order_by('opening_date').first()
    tb = trial_balance(as_of=first.opening_date) if first else None
    return {
        'entries': entries.count(), 'drafts': OpeningEntry.objects.filter(status='DRAFT', is_deleted=False).count(),
        'opening_date': first.opening_date.isoformat() if first else None,
        'categories': cats, 'total_debit': str(money(dr)), 'total_credit': str(money(cr)),
        'balanced': money(dr) == money(cr), 'capital': str(money(capital)),
        'inventory': {
            'opening_value_booked': str(money(booked)), 'opening_qty_value': str(money(qty_value)),
            'reconciled': money(booked) == money(qty_value),
            'inventory_ledger_now': str(money(inventory_ledger)) if inventory_ledger is not None else None,
            'stock_valuation_now': str(money(valuation)),
            'products': len({l.product_id for l in inv_lines}), 'units': sum((l.quantity or 0) for l in inv_lines),
        },
        'parties': party,
        'unbalanced': opening_differences(),
        'trial_balance_at_opening': {'as_of': tb['as_of'], 'total_debit': tb['total_debit'],
                                     'total_credit': tb['total_credit'], 'balanced': tb['balanced']} if tb else None,
    }


def opening_trial_balance(entry_id=None):
    """Account-wise Dr / Cr of the live opening journals (all, or one entry), plus totals."""
    qs = LedgerEntry.objects.filter(journal_entry__source_module=SOURCE_MODULE, journal_entry__source_event=SOURCE_EVENT,
                                    journal_entry__status='POSTED', journal_entry__is_reversal=False,
                                    journal_entry__is_deleted=False)
    if entry_id:
        qs = qs.filter(journal_entry__reference_id=entry_id)
    sums = defaultdict(lambda: [ZERO, ZERO])
    for acc_id, dr, cr in qs.values_list('account_id').annotate(dr=Sum('debit'), cr=Sum('credit')).values_list(
            'account_id', 'dr', 'cr'):
        sums[acc_id][0] += dr or ZERO
        sums[acc_id][1] += cr or ZERO
    order = ['Asset', 'Liability', 'Equity', 'Income', 'Expense']
    rows, tdr, tcr = [], ZERO, ZERO
    for acc in ChartOfAccount.all_objects.filter(pk__in=list(sums)).select_related('account_group'):
        dr, cr = sums[acc.pk]
        net = dr - cr
        d, c = (net, ZERO) if net > 0 else (ZERO, -net)
        tdr += d
        tcr += c
        rows.append({'account_id': str(acc.pk), 'code': acc.code, 'name': acc.name, 'account_type': acc.account_type,
                     'group': acc.account_group.name if acc.account_group_id else '',
                     'debit': str(money(d)), 'credit': str(money(c))})
    rows.sort(key=lambda r: (order.index(r['account_type']) if r['account_type'] in order else 9, r['code']))
    diffs = opening_differences()
    if entry_id:
        diffs['entries'] = [r for r in diffs['entries'] if r['journal_id'] in
                            {str(j) for j in JournalEntry.objects.filter(reference_id=entry_id).values_list('pk', flat=True)}]
    return {'rows': rows, 'total_debit': str(money(tdr)), 'total_credit': str(money(tcr)),
            'balanced': money(tdr) == money(tcr), 'difference': str(money(tdr - tcr)),
            'balance_status': 'BALANCED' if money(tdr) == money(tcr) else 'UNBALANCED',
            'unbalanced_entries': diffs['entries'], 'warning': diffs['warning'] if diffs['entries'] else ''}


# ---------------------------------------------------------------------------
# Import / export
# ---------------------------------------------------------------------------

IMPORT_COLUMNS = ['category', 'sub_type', 'account_code', 'party_type', 'party_code', 'bill_reference', 'bill_date',
                  'due_date', 'bill_amount', 'paid_amount', 'sku_or_barcode', 'quantity', 'unit_cost', 'batch_serial',
                  'stock_mode', 'accumulated_depreciation', 'debit', 'credit', 'memo']
CATEGORY_ALIASES = {
    'capital': 'CAPITAL', "owner's capital": 'CAPITAL', 'owner capital': 'CAPITAL', 'inventory': 'INVENTORY',
    'stock': 'INVENTORY', 'opening stock': 'INVENTORY', 'fixed asset': 'FIXED_ASSET', 'fixed assets': 'FIXED_ASSET',
    'asset': 'FIXED_ASSET', 'cash': 'CASH', 'bank': 'BANK', 'receivable': 'RECEIVABLE', 'customer': 'RECEIVABLE',
    'receivables': 'RECEIVABLE', 'payable': 'PAYABLE', 'supplier': 'PAYABLE', 'payables': 'PAYABLE',
    'expense': 'EXPENSE', 'expenses': 'EXPENSE', 'prepaid': 'PREPAID', 'advance': 'ADVANCE', 'deposit': 'ADVANCE',
    'loan': 'LIABILITY', 'liability': 'LIABILITY', 'other': 'OTHER',
}


def _read_rows(upload):
    name = (getattr(upload, 'name', '') or '').lower()
    data = upload.read()
    if len(data) > 5 * 1024 * 1024:
        raise OpeningEntryError('The file is larger than 5 MB.')
    if name.endswith('.csv'):
        import csv
        text = data.decode('utf-8-sig', errors='replace')
        rows = list(csv.reader(io.StringIO(text)))
    elif name.endswith(('.xlsx', '.xlsm')):
        from openpyxl import load_workbook
        wb = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        ws = wb.worksheets[0]
        rows = [['' if v is None else v for v in r] for r in ws.iter_rows(values_only=True)]
    else:
        raise OpeningEntryError('Upload a .csv or .xlsx file (use the template).')
    rows = [r for r in rows if any(str(c).strip() for c in r)]
    if not rows:
        raise OpeningEntryError('The file is empty.')
    header = [str(h or '').strip().lower().replace(' ', '_').replace('/', '_') for h in rows[0]]
    return [dict(zip(header, r)) for r in rows[1:]]


def _cell(r, key):
    v = r.get(key)
    if isinstance(v, (datetime.date, datetime.datetime)):
        return v.date().isoformat() if isinstance(v, datetime.datetime) else v.isoformat()
    return str(v).strip() if v not in (None,) else ''


def parse_import(upload):
    """Rows of a template file → {'lines': raw lines the editor loads, 'errors': [...]} (nothing saved)."""
    from apps.products.models import Product
    from .settlements import _party_models
    rows = _read_rows(upload)
    if len(rows) > MAX_LINES:
        raise OpeningEntryError(f"At most {MAX_LINES} rows per import.")
    out, errors = [], []
    for n, r in enumerate(rows, start=2):
        cat_raw = _cell(r, 'category')
        cat = CATEGORY_ALIASES.get(cat_raw.lower(), cat_raw.upper().replace(' ', '_'))
        if cat not in CATEGORIES:
            errors.append(f"Row {n}: unknown category '{cat_raw}'.")
            continue
        line = {k: _cell(r, k) for k in ('sub_type', 'bill_reference', 'bill_date', 'due_date', 'bill_amount',
                                          'paid_amount', 'quantity', 'unit_cost', 'batch_serial', 'stock_mode',
                                          'accumulated_depreciation', 'debit', 'credit', 'memo')}
        line['category'] = cat
        code = _cell(r, 'account_code')
        if code:
            acc = ChartOfAccount.objects.filter(is_deleted=False).filter(Q(code__iexact=code) | Q(name__iexact=code)).first()
            if acc is None:
                errors.append(f"Row {n}: account '{code}' is not in the Chart of Accounts.")
            else:
                line['account'] = str(acc.pk)
                line['account_label'] = f"{acc.code} - {acc.name}"
        if cat in PARTY_CATEGORIES:
            kind = (_cell(r, 'party_type') or PARTY_CATEGORIES[cat][0]).lower()
            pcode = _cell(r, 'party_code')
            model = _party_models().get(kind)
            if kind not in PARTY_CATEGORIES[cat] or model is None:
                errors.append(f"Row {n}: party type must be {' or '.join(PARTY_CATEGORIES[cat])}.")
                continue
            fields = {'customer': ('patient_code', 'name', 'phone'), 'dealer': ('dealer_code', 'business_name', 'phone'),
                      'supplier': ('supplier_code', 'name', 'phone')}[kind]
            q = Q()
            for f in fields:
                q |= Q(**{f'{f}__iexact': pcode})
            matches = list(model.objects.filter(q)[:2]) if pcode else []
            if len(matches) != 1:
                errors.append(f"Row {n}: {kind} '{pcode}' {'matches more than one party' if matches else 'was not found'}.")
                continue
            from .settlements import _party_row
            prow = _party_row(kind, matches[0])
            line['party_kind'] = kind
            line['party'] = str(matches[0].pk)
            line['party_name'] = prow['name']
            line['party_code'] = prow['code'] or ''
        if cat == 'INVENTORY':
            key = _cell(r, 'sku_or_barcode')
            prods = list(Product.objects.filter(Q(sku__iexact=key) | Q(barcode__iexact=key)
                                                | Q(secondary_barcode__iexact=key))[:2]) if key else []
            if len(prods) != 1:
                errors.append(f"Row {n}: product '{key}' {'matches more than one product' if prods else 'was not found'}.")
                continue
            line['product'] = str(prods[0].pk)
            line['product_name'] = prods[0].name
        out.append(line)
    return {'lines': out, 'errors': errors, 'rows': len(rows)}


def export_xlsx(entries, company_name=''):
    from openpyxl import Workbook
    from openpyxl.styles import Font
    wb = Workbook()
    ws = wb.active
    ws.title = 'Opening Entries'
    if company_name:
        ws.append([company_name])
        ws['A1'].font = Font(bold=True, size=13)
    ws.append(['Entry No', 'Type', 'Financial Year', 'Opening Date', 'Reference', 'Status', 'Journal', 'Row',
               'Category', 'Sub Type', 'Account Code', 'Account', 'Party', 'Bill Ref', 'Product', 'SKU', 'Qty',
               'Unit Cost', 'Accum. Depreciation', 'Debit', 'Credit', 'Memo'])
    for c in ws[ws.max_row]:
        c.font = Font(bold=True)
    for e in entries:
        head = [e.number, e.get_kind_display(), e.financial_year, e.opening_date, e.reference, e.status,
                e.journal.entry_number if e.journal_id else '']
        for l in e.lines.select_related('account', 'product').order_by('position'):
            ws.append(head + [l.position, CATEGORIES.get(l.category, {}).get('label', l.category), l.sub_type,
                              l.account.code if l.account_id else '', l.account.name if l.account_id else '',
                              l.party_name, l.bill_reference, l.product.name if l.product_id else '',
                              (l.product.sku or '') if l.product_id else '', l.quantity,
                              float(l.unit_cost) if l.unit_cost is not None else None,
                              float(l.accumulated_depreciation) if l.accumulated_depreciation else None,
                              float(l.debit), float(l.credit), l.memo])
    for col, width in zip('ABCDEFGHIJKLMNOPQRSTUV', (16, 12, 10, 12, 14, 10, 18, 5, 18, 18, 10, 28, 24, 14, 28,
                                                     14, 7, 11, 12, 13, 13, 30)):
        ws.column_dimensions[col].width = width
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()
