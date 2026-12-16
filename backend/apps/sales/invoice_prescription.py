"""The prescription a retail Order / Invoice prints in its Prescription box.

New Sale saves the Rx grid on the bill (Invoice.prescription). A bill without one — saved before
that column existed, or made from another screen — gets the best prescription on record, first
found wins:

  1. the eye test the bill was dispensed against (its Test No, a lens line's Rx source, or a
     billed eye test fee — the same links the Sales Report uses);
  2. a lens line's own Rx (InvoiceItem.lens_details.rx);
  3. the patient's latest eye test on or before the bill date;
  4. the Rx typed on the Customer record (Customer.prescription).

Nothing on record → {} and the bill prints the box with blank cells.

Resolved for a whole list page in a fixed number of queries (one for the exams), since every
query is a cross-region round trip on the hosted setup; the local Windows edition runs this same
code against its own database.
"""
from django.utils import timezone

from .sales_report import _clean, _exam_history, _link_of, _load_exams

EYE_KEYS = ('sph', 'cyl', 'axis', 'va', 'add', 'pd')
_PLACEHOLDERS = {'-', '—', '–', 'null', 'none', 'undefined', 'n/a', 'na'}


def _val(v):
    s = _clean(v)
    return '' if s.lower() in _PLACEHOLDERS else s


def _has_values(rx):
    if not isinstance(rx, dict):
        return False
    for eye in ('re', 'le'):
        e = rx.get(eye)
        if isinstance(e, dict) and any(_val(e.get(k)) for k in EYE_KEYS):
            return True
    return bool(_val(rx.get('pd')))


def _eye(sph='', cyl='', axis='', va='', add='', pd='', **extra):
    out = {'sph': _val(sph), 'cyl': _val(cyl), 'axis': _val(axis), 'va': _val(va), 'add': _val(add), 'pd': _val(pd)}
    for k in ('prism', 'base'):
        if _val(extra.get(k)):
            out[k] = _val(extra[k])
    return out


def rx_from_exam(exam):
    return {
        're': _eye(exam.sub_sph_od, exam.sub_cyl_od, exam.sub_axis_od, exam.sub_va_od, exam.sub_add_od),
        'le': _eye(exam.sub_sph_os, exam.sub_cyl_os, exam.sub_axis_os, exam.sub_va_os, exam.sub_add_os),
        'pd': _val(exam.distance_pd),
        'source': f'Test No {exam.test_no}' if _clean(exam.test_no) else 'Eye test',
    }


def rx_from_items(items):
    for it in items:
        details = it.lens_details if isinstance(it.lens_details, dict) else {}
        rx = details.get('rx')
        if not isinstance(rx, dict):
            continue
        out = {
            're': _eye(**{k: v for k, v in (rx.get('re') or {}).items() if isinstance(k, str)}),
            'le': _eye(**{k: v for k, v in (rx.get('le') or {}).items() if isinstance(k, str)}),
            'pd': '',
            'source': _clean(details.get('rx_source')) or 'Lens prescription',
        }
        if _has_values(out):
            return out
    return None


def rx_from_customer(customer):
    p = customer.prescription if customer is not None and isinstance(customer.prescription, dict) else {}
    out = {
        're': _eye(p.get('sphRight'), p.get('cylRight'), p.get('axisRight'), add=p.get('addRight')),
        'le': _eye(p.get('sphLeft'), p.get('cylLeft'), p.get('axisLeft'), add=p.get('addLeft')),
        'pd': _val(p.get('distancePD')),
        'source': 'Customer record',
    }
    return out if _has_values(out) else None


def _exam_day(exam):
    return timezone.localtime(exam.examination_date).date() if exam.examination_date else None


def resolve_prescriptions(invoices):
    """{invoice pk: rx dict ({} when nothing is on record)} for bills with no stored prescription.
    `invoices` should come with `customer` joined and `items` prefetched (InvoiceViewSet does)."""
    invoices = [inv for inv in invoices if not _has_values(inv.prescription)]
    out = {inv.pk: {} for inv in invoices}
    if not invoices:
        return out
    items_of = {inv.pk: list(inv.items.all()) for inv in invoices}
    links = {inv.pk: _link_of(inv, items_of[inv.pk]) for inv in invoices}
    exams = _load_exams(invoices, links)
    by_id = {str(e.id): e for e in exams}
    by_test_no = {}
    for e in exams:
        if _clean(e.test_no):
            by_test_no.setdefault(_clean(e.test_no), e)
    history, _ = _exam_history(exams, invoices)

    for inv in invoices:
        test_no, exam_id, _how = links[inv.pk]
        exam = by_id.get(exam_id) if exam_id else by_test_no.get(test_no) if test_no else None
        rx = rx_from_exam(exam) if exam is not None else None
        if not _has_values(rx):
            rx = rx_from_items(items_of[inv.pk])
        if not _has_values(rx) and inv.customer_id:
            key = str(inv.customer_id)
            if key not in history and inv.customer is not None and inv.customer.patient_code:
                key = f'code:{inv.customer.patient_code}'
            for e in reversed(history.get(key, [])):
                day = _exam_day(e)
                if inv.invoice_date and day and day > inv.invoice_date:
                    continue
                candidate = rx_from_exam(e)
                if _has_values(candidate):
                    rx = candidate
                    break
        if not _has_values(rx):
            rx = rx_from_customer(inv.customer if inv.customer_id else None)
        out[inv.pk] = rx or {}
    return out
