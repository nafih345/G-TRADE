"""Which lenses on the shelf belong to which customer order, and the rule that enforces it.

    Available unreserved = physical stock - reserved for customer orders - other commitments

Three kinds of claim on a lens product, always worked out from the documents themselves (there is
no counter that could drift):

  RESERVED  lenses received on a Lens PO *for* an un-billed customer order and brought into stock
            by its Purchase Entry. They are that order's lenses. No other sale may take them.
  SHELF     an open customer order for a lens the shelf already covered (no Lens PO needed). First
            come, first served by the time the order was made; a later sale may not take it unless
            an administrator overrides (same role check as the negative-stock override). CONFIRMED
            wholesale orders count here too.
  ON ORDER  lenses bought for other orders that are not in stock yet. They hold nothing, but they
            show the lens is being sold to order: with no free stock left, the next customer needs
            an order of their own instead of an invoice against a lens that isn't there.

`StockGuard` is called by inventory.stock_utils while the product's stock row is locked, so two
tills selling the same lens at once are checked one after the other against committed figures.
Products with no lens claim (every frame, sunglass and accessory) are never affected.
"""
from collections import defaultdict

from django.db.models import Q
from rest_framework.exceptions import ValidationError

from apps.sales.lens_units import PAIR, PIECE

RESERVED, SHELF = 'RESERVED', 'SHELF'
RESERVED_MESSAGE = ("This lens is reserved for another customer's order. "
                    'A separate customer order is required.')
SHELF_MESSAGE = ('This lens is already committed to an earlier order. '
                 'A separate customer order is required.')
ON_ORDER_MESSAGE = ('This lens is not in stock: the ones on order are for other customers. '
                    'A separate customer order is required.')


def open_orders():
    """Customer orders that still hold their goods: not billed, delivered, cancelled or draft."""
    from apps.sales.models import Invoice
    return Invoice.objects.filter(document_type__iexact='ORDER', delivered_at__isnull=True) \
        .exclude(status__in=('CANCELLED', 'DRAFT')) \
        .exclude(fulfillment_status__istartswith='delivered') \
        .exclude(fulfillment_status__istartswith='cancel') \
        .exclude(order_status='CANCELLED')


def _piece_in_branch(piece, branch_id):
    if branch_id is None:
        return True
    at = piece.item.order.purchase_invoice.branch_id or piece.item.order.branch_id
    return at is None or at == branch_id


def _pieces(product_ids, order_filter):
    from .lens_orders import live_pieces
    qs = live_pieces().filter(order_filter)
    if product_ids is not None:
        qs = qs.filter(item__product_id__in=product_ids)
    return qs.select_related('item__product', 'item__order__purchase_invoice', 'sales_order')


def reserved_claims(product_ids=None, branch_id=None, pieces=None):
    """{product_id: {order_id: {'order', 'units', 'pieces', 'product'}}} - lenses in stock for
    un-billed orders. `pieces`: already loaded pieces of open orders, instead of a query."""
    from .lens_orders import po_stocked, stock_units
    count, meta = defaultdict(int), {}
    if pieces is None:
        pieces = _pieces(product_ids, Q(receiving_status='RECEIVED', sales_order__in=open_orders()))
    for p in pieces:
        if p.receiving_status == 'RECEIVED' and po_stocked(p.item.order) and _piece_in_branch(p, branch_id):
            key = (p.item.product_id, p.sales_order_id)
            count[key] += 1
            meta[key] = (p.item.product, p.sales_order)
    out = defaultdict(dict)
    for (pid, oid), n in count.items():
        product, order = meta[(pid, oid)]
        out[pid][oid] = {'order': order, 'units': stock_units(product, n), 'pieces': n, 'product': product}
    return out


def shelf_claims(free_by_product, branch_id=None):
    """{product_id: [{'order', 'units', 'pieces', 'product'}]} oldest order first: open orders whose lens has no
    Lens PO and is covered by the shelf. `free_by_product` = physical stock minus RESERVED."""
    from apps.sales.models import InvoiceItem
    from .lens_orders import line_eyes, live_pieces, stock_units
    lines = InvoiceItem.objects.filter(product_id__in=list(free_by_product), invoice__in=open_orders()) \
        .filter(Q(selling_unit__in=(PAIR, PIECE)) | Q(item_type__iexact='LENS')) \
        .select_related('invoice', 'product')
    if branch_id is not None:
        lines = lines.filter(Q(invoice__branch_id=branch_id) | Q(invoice__branch_id__isnull=True))
    need, meta = defaultdict(int), {}
    for it in lines:
        key = (it.invoice_id, it.product_id)
        need[key] += max(1, int(it.quantity or 1)) * len(line_eyes(it))
        meta[key] = (it.invoice, it.product)
    if not need:
        return {}
    bought = defaultdict(int)
    for oid, pid in live_pieces().filter(sales_order_id__in={k[0] for k in need}) \
            .values_list('sales_order_id', 'item__product_id'):
        bought[(oid, pid)] += 1
    free, out = dict(free_by_product), defaultdict(list)
    for key in sorted(need, key=lambda k: (meta[k][0].created_at, str(k[0]))):
        order, product = meta[key]
        pieces = need[key] - bought[key]
        units = stock_units(product, pieces) if pieces > 0 else 0
        if units and free[key[1]] >= units:
            free[key[1]] -= units
            out[key[1]].append({'order': order, 'units': units, 'pieces': pieces, 'product': product})
    return out


def free_for_orders(product_ids, on_hand=None):
    """{(order_id, product_id): units} the shelf has free for each open order, i.e. physical stock
    less what is RESERVED for the others and what older orders already claim - plus {product_id:
    units} free for a brand-new sale. Company-wide, for the queue and New Sale screens."""
    from apps.products.models import Product
    ids = {p for p in product_ids if p}
    if not ids:
        return {}, {}
    stock = on_hand or dict(Product.all_objects.filter(pk__in=ids).values_list('pk', 'stock'))
    stock = {pk: int(stock.get(pk) or 0) for pk in ids}
    reserved = reserved_claims(ids)
    base = {pk: stock[pk] - sum(c['units'] for c in reserved.get(pk, {}).values()) for pk in ids}
    shelf = shelf_claims(base)
    per_order, new_sale = {}, {}
    for pk in ids:
        left = base[pk]
        for claim in shelf.get(pk, []):
            per_order[(claim['order'].pk, pk)] = left
            left -= claim['units']
        new_sale[pk] = left
    return per_order, new_sale


def claim_row(claim, basis):
    order = claim['order']
    return {
        'kind': 'LENS', 'basis': basis, 'product': str(claim['product'].pk), 'product_name': claim['product'].name,
        'pieces': claim['pieces'], 'units': claim['units'], 'sales_order': str(order.pk),
        'sales_order_number': order.invoice_number,
        'customer': str(order.customer_id) if order.customer_id else None,
        'customer_name': order.customer_name or '',
    }


def shelf_rows(exclude_order=None):
    """GET reserved-stock/ rows for SHELF claims (the RESERVED ones come from reserved_stock())."""
    from apps.products.models import Product
    from apps.sales.models import InvoiceItem
    ids = set(InvoiceItem.objects.filter(invoice__in=open_orders(), product_id__isnull=False)
              .filter(Q(selling_unit__in=(PAIR, PIECE)) | Q(item_type__iexact='LENS'))
              .values_list('product_id', flat=True))
    if not ids:
        return []
    reserved = reserved_claims(ids)
    base = {pk: int(stock or 0) - sum(c['units'] for c in reserved.get(pk, {}).values())
            for pk, stock in Product.all_objects.filter(pk__in=ids).values_list('pk', 'stock')}
    return [claim_row(c, SHELF) for claims in shelf_claims(base).values() for c in claims
            if str(c['order'].pk) != str(exclude_order or '')]


class StockGuard:
    """Refuses stock leaving on `document` when the lenses belong to somebody else's order.

    Called as guard({product: (on_hand, units going out)}, branch) with the stock rows locked.
      before    {product_id: units} the document already holds out of stock (an edit)
      lens_ids  products this document sells as lenses: they also respect wholesale reservations
      override  an administrator accepted a SHELF shortfall; RESERVED can never be overridden
      reserved_only   wholesale bills: only RESERVED lenses are refused"""

    def __init__(self, document, *, before=None, lens_ids=(), override=False, reserved_only=False):
        self.document, self.before = document, {str(k): int(v) for k, v in (before or {}).items()}
        self.lens_ids = {str(p) for p in lens_ids}
        self.override, self.reserved_only = override, reserved_only

    def __call__(self, moves, branch=None):
        from .lens_orders import po_stocked, stock_units
        moves = {p: (int(have), int(out)) for p, (have, out) in moves.items() if out > 0}
        if not moves:
            return
        ids = [p.pk for p in moves]
        branch_id = getattr(branch, 'pk', None)
        doc_id = getattr(self.document, 'pk', None)
        pieces = list(_pieces(ids, Q(sales_order_id=doc_id) | Q(sales_order__in=open_orders())))
        reserved = reserved_claims(branch_id=branch_id, pieces=[p for p in pieces if p.sales_order_id != doc_id])

        # This document's own lenses, and lenses other open orders are still waiting for.
        own, own_coming, others_coming = defaultdict(int), defaultdict(int), set()
        products = {p.pk: p for p in moves}
        for p in pieces:
            stocked = p.receiving_status == 'RECEIVED' and po_stocked(p.item.order)
            if p.sales_order_id == doc_id:
                if not stocked:
                    own_coming[p.item.product_id] += 1
                elif _piece_in_branch(p, branch_id):
                    own[p.item.product_id] += 1
            elif not stocked:
                others_coming.add(p.item.product_id)

        base, plan = {}, {}
        for product, (have, out) in moves.items():
            pid = product.pk
            held_before = self.before.get(str(pid), 0)
            own_units = stock_units(products[pid], own[pid])
            own_left = max(own_units - held_before, 0)         # its own lenses still on the shelf
            beyond = out - own_left                            # units it needs that aren't its own
            others = reserved.get(pid, {})
            base[pid] = have - own_left - sum(c['units'] for c in others.values())
            plan[pid] = (product, have, out, beyond, others)

        blocked, committed = [], []
        shelf = {} if self.reserved_only else shelf_claims(
            {pid: base[pid] for pid in base if plan[pid][3] > 0}, branch_id)
        wholesale = {}
        if not self.reserved_only and self.lens_ids:
            from apps.sales.wholesale_orders import reserved_by_product
            wholesale = reserved_by_product([p for p in map(str, ids) if p in self.lens_ids],
                                            branch_ids=[branch_id] if branch_id else None)
        born = getattr(self.document, 'created_at', None)
        for pid, (product, have, out, beyond, others) in plan.items():
            if beyond <= 0:
                continue
            free = base[pid]
            info = {'product': str(pid), 'name': product.name, 'on_hand': have, 'requested': out,
                    'reserved': sum(c['units'] for c in others.values()), 'available': max(free, 0)}
            if free < beyond and others:
                blocked.append((RESERVED_MESSAGE, info, [c['order'] for c in others.values()]))
                continue
            if self.reserved_only:
                continue
            if free < beyond:
                coming = stock_units(product, own_coming[pid])
                if pid in others_coming and coming < beyond:
                    blocked.append((ON_ORDER_MESSAGE, info, []))
                continue      # otherwise the negative-stock setting decides, as for any product
            # An order being billed only yields to orders made before it.
            ahead = [c for c in shelf.get(pid, []) if c['order'].pk != doc_id
                     and (born is None or c['order'].created_at < born)]
            taken = sum(c['units'] for c in ahead)
            taken += min(max(free - taken, 0), wholesale.get(str(pid), 0))
            if free - taken < beyond:
                committed.append((SHELF_MESSAGE, {**info, 'available': max(free - taken, 0)},
                                  [c['order'] for c in ahead]))
        if blocked:
            self._refuse('lens_reserved', blocked)
        if committed and not self.override:
            self._refuse('lens_committed', committed)

    def _refuse(self, code, rows):
        same_customer = getattr(self.document, 'customer_id', None)
        parts, items = [], []
        for message, info, orders in rows:
            mine = [o for o in orders if same_customer and o.customer_id == same_customer]
            if orders and len(mine) == len(orders):
                message = (f"This lens is held for this customer's own order {mine[0].invoice_number}. "
                           'Bill that order (Orders → Convert to Invoice) instead of making a new invoice.')
            parts.append(f"{info['name']}: {message} "
                         f"({info['on_hand']} in stock, {info['available']} free, {info['requested']} needed)")
            items.append({**info, 'orders': [o.invoice_number for o in orders]})
        raise ValidationError({'detail': ' '.join(parts), 'code': code, 'items': items})


def guard_for_invoice(invoice, *, before=None, override=False):
    """The guard for a retail bill (its lines must already be saved)."""
    from .lens_orders import is_lens_line
    return StockGuard(invoice, before=before, override=override,
                      lens_ids=[it.product_id for it in invoice.items.all() if it.product_id and is_lens_line(it)])
