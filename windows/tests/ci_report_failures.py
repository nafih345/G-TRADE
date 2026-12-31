"""Show failed tests on the CI run page as error annotations (readable without downloading the evidence).

    python -m tests.ci_report_failures <unittest or self-test log> [--known <file with expected failures>]

Prints GitHub's ``::error::`` lines: at most 9 failures with the end of their traceback, then a list of
the remaining names. With --known, only failures that are not in the list are shown, plus a total.
Exit 0 always: the calling step decides whether the job fails."""
import argparse
import re
from pathlib import Path

MAX_DETAIL, TAIL = 9, 1800


def annotation(level, title, text):
    esc = lambda s: s.replace('%', '%25').replace('\r', '').replace('\n', '%0A')  # noqa: E731
    return f'::{level} title={esc(title).replace(":", "%3A").replace(",", "%2C")}::{esc(text)}'


def failures(text):
    """[(heading, detail)] from a unittest log (ERROR:/FAIL: blocks) or a self-test log (FAIL lines)."""
    text = text.replace('\r\n', '\n')
    blocks = re.findall(r'^={70}\n((?:ERROR|FAIL): [^\n]+)\n(.*?)(?=^={70}\n|^-{70}\nRan )', text, re.S | re.M)
    if blocks:
        return [(h.strip(), d.strip('-\n ')) for h, d in blocks]
    return [(line[:200], line) for line in text.split('\n') if re.match(r'\s*(FAIL\b|not ok\b|\u2716)', line)]


def report(text, known=()):
    found = failures(text)
    known = {k.strip() for k in known if k.strip()}
    new = [f for f in found if f[0] not in known]
    out = [annotation('error', h, d[-TAIL:]) for h, d in new[:MAX_DETAIL]]
    if len(new) > MAX_DETAIL:
        out.append(annotation('error', f'{len(new) - MAX_DETAIL} more failures', '\n'.join(h for h, _ in new[MAX_DETAIL:])[:60000]))
    ran = re.findall(r'^Ran \d+ tests.*$|^\d+/\d+ checks passed', text, re.M)
    out.append(annotation('notice', 'Test totals', f'{"; ".join(ran) or "no totals line"}; failures {len(found)}, not expected {len(new)}'))
    return out


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('log')
    ap.add_argument('--known')
    a = ap.parse_args()
    raw = Path(a.log).read_bytes() if Path(a.log).exists() else b''
    log = raw.decode('utf-16' if raw[:2] in (b'\xff\xfe', b'\xfe\xff') else 'utf-8', 'replace')
    print('\n'.join(report(log, Path(a.known).read_text(encoding='utf-8-sig').splitlines() if a.known else ())))
