"""CI: one GitHub annotation per failed test: annotate_failures.py <log of manage.py test>."""
import re
import sys

text = open(sys.argv[1], encoding='utf-8', errors='replace').read()
blocks = re.findall(r'^={70}\n((?:FAIL|ERROR): .*?)(?=^={70}\n|^-{70}\nRan )', text, re.M | re.S)
for block in blocks:
    title, _, body = block.partition('\n')
    print(f'::error title={title[:150].replace(",", " ").replace(":", " ")}::' + body.strip()[-700:].replace('%', '%25').replace('\n', '%0A'))
summary = re.findall(r'^(?:Ran \d+ tests.*|OK.*|FAILED \(.*)$', text, re.M)
print(f'::notice::{" ".join(summary) or "the tests did not finish: " + text[-500:]}'.replace('\n', '%0A'))
