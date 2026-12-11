import json, os, sys
sys.path.insert(0, os.getcwd())
os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings')
import django
django.setup()
from apps.billing.bill_presets import VISUAL_PRESETS, visual_preset
out = []
for p in VISUAL_PRESETS:
    s = visual_preset(p['preset_key'])
    s['id'] = p['preset_key']
    out.append(s)
json.dump(out, open(sys.argv[1], 'w'), indent=1, default=str)
print(len(out))
