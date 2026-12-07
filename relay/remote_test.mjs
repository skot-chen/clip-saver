// Same live cases as test.mjs --live, but against the deployed relay. Run: node relay/remote_test.mjs <relay-url>
const BASE = process.argv[2];
const O = { Origin: 'https://skot-chen.github.io' };
let fails = 0;
const check = (ok, what, extra = '') => { console.log(ok ? 'OK  ' : 'FAIL', what, extra); if (!ok) fails++; };
const CASES = [
  ['https://x.com/TheEllenShow/status/440322224407314432', ['photo']],
  ['https://x.com/primevideouk/status/1578401165338976258', ['video', 'video']],
  ['https://x.com/DavidToons_/status/1578353380363501568', ['video', 'video']],
  ['https://www.threads.com/t/Cywjyrdv9T6', ['photo', 'photo']],
  ['https://www.threads.com/@natgeo/post/DgI5S-xHSVS', ['video', 'video', 'video', 'video']],
];
for (const [link, kinds] of CASES) {
  const t = Date.now();
  const d = await (await fetch(BASE + '/inspect?url=' + encodeURIComponent(link), { headers: O })).json();
  const got = (d.videos || []).map((v) => v.kind);
  check(JSON.stringify(got) === JSON.stringify(kinds), 'inspect', `${link} -> ${d.error || got.join(',')} ${Date.now() - t}ms ${d.detail || ''}`);
  if (!d.videos) continue;
  const v = d.videos[d.videos.length - 1];
  const m = await fetch(BASE + '/media?name=t.bin&url=' + encodeURIComponent(v.variants[v.variants.length - 1].url), { headers: O });
  const buf = new Uint8Array(await m.arrayBuffer());
  const ok = v.kind === 'photo' ? buf[0] === 0xff && buf[1] === 0xd8 : String.fromCharCode(...buf.slice(4, 8)) === 'ftyp';
  check(m.status === 200 && ok && m.headers.get('access-control-allow-origin') === O.Origin, 'media', `${m.status} ${buf.length} bytes`);
}
check((await fetch(BASE + '/inspect?url=x', { headers: { Origin: 'https://evil.example' } })).status === 403, 'other websites refused');
console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
