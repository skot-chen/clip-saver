// Tests for the relay. Run: node relay/test.mjs [--live]
//  1. offline: the JS port must give the same result as the desktop Python code
//     (relay/expected.json is written by relay/make_expected.py from tests/fixtures)
//  2. --live: run the worker's fetch() against real posts and media
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import worker, { parseX, parseThreadsEmbed, xToken } from './worker.js';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const FIX = here('../tests/fixtures/');
let fails = 0;
const check = (ok, what, extra = '') => { console.log(ok ? 'OK  ' : 'FAIL', what, extra); if (!ok) fails++; };

const expected = JSON.parse(readFileSync(here('expected.json'), 'utf8'));
for (const [name, want] of Object.entries(expected)) {
  if (name === '_tokens') continue;
  const raw = readFileSync(FIX + name, 'utf8');
  let got;
  try { got = name.endsWith('.json') ? parseX(JSON.parse(raw)) : parseThreadsEmbed(raw, 'CODE'); }
  catch (e) { got = { error: e.code }; }
  check(JSON.stringify(got) === JSON.stringify(want), 'same as desktop:', name);
  if (JSON.stringify(got) !== JSON.stringify(want)) { console.log(' got ', JSON.stringify(got).slice(0, 400)); console.log(' want', JSON.stringify(want).slice(0, 400)); }
}
for (const [id, tok] of Object.entries(expected._tokens)) check(xToken(id) === tok, 'x token', id);

if (process.argv.includes('--live')) {
  const call = (path, origin = 'https://skot-chen.github.io') =>
    worker.fetch(new Request('https://relay.test' + path, { headers: origin ? { Origin: origin } : {} }));
  const CASES = [
    ['https://x.com/TheEllenShow/status/440322224407314432', ['photo']],
    ['https://x.com/primevideouk/status/1578401165338976258', ['video', 'video']],
    ['https://x.com/DavidToons_/status/1578353380363501568', ['video', 'video']],
    ['https://www.threads.com/t/Cywjyrdv9T6', ['photo', 'photo']],
    ['https://www.threads.com/@natgeo/post/DgI5S-xHSVS', ['video', 'video', 'video', 'video']],
  ];
  for (const [link, kinds] of CASES) {
    const r = await call('/inspect?url=' + encodeURIComponent(link));
    const d = await r.json();
    const got = (d.videos || []).map((v) => v.kind);
    check(JSON.stringify(got) === JSON.stringify(kinds), 'live inspect', `${link} -> ${d.error || got.join(',')}`);
    if (!d.videos) continue;
    const v = d.videos[d.videos.length - 1];
    const m = await call('/media?name=test.bin&url=' + encodeURIComponent(v.variants[v.variants.length - 1].url));
    const buf = new Uint8Array(await m.arrayBuffer());
    const isImg = buf[0] === 0xff && buf[1] === 0xd8;
    const isMp4 = String.fromCharCode(...buf.slice(4, 8)) === 'ftyp';
    check(m.status === 200 && (v.kind === 'photo' ? isImg : isMp4) && m.headers.get('Access-Control-Allow-Origin') === 'https://skot-chen.github.io',
      'live media', `${m.status} ${m.headers.get('Content-Type')} ${buf.length} bytes`);
  }
  const bad = await call('/inspect?url=' + encodeURIComponent('https://example.com/x'));
  check((await bad.json()).error === 'bad_link', 'unknown link -> bad_link');
  const evil = await call('/media?url=' + encodeURIComponent('https://example.com/a.mp4'));
  check(evil.status === 400, 'media from other sites refused');
  const other = await call('/inspect?url=x', 'https://evil.example');
  check(other.status === 403, 'other websites refused');
}
console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
