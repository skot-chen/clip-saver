"""Write relay/expected.json: what the desktop Python code makes of each test fixture,
so relay/test.mjs can check that the JS port in worker.js gives the same result."""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from clipsaver import extract  # noqa: E402

out = {}
for f in sorted((ROOT / 'tests' / 'fixtures').iterdir()):
    raw = f.read_text(encoding='utf-8')
    try:
        out[f.name] = (extract.parse_x(json.loads(raw)) if f.suffix == '.json'
                       else extract.parse_threads_embed(raw, 'CODE'))
    except extract.ExtractError:
        out[f.name] = {'error': 'x_gone'}
out['_tokens'] = {i: extract.x_token(i) for i in ('440322224407314432', '1578401165338976258', '20', '1578353380363501568')}
(Path(__file__).parent / 'expected.json').write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding='utf-8')
print('wrote', len(out) - 1, 'fixtures')
