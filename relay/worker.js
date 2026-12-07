// ClipSaver relay — Cloudflare Worker used by the phone pages
//   skot-chen.github.io/clip-saver/m/  and  juzisphina.github.io/juzi-clip/m/
//
// A web page on a phone cannot read X / Threads itself (the browser blocks it),
// so this worker does the two things the desktop app does locally:
//   GET /inspect?url=<post link>          -> list of videos / GIFs / images (same shape as the desktop app)
//   GET /media?url=<file>&name=<filename> -> the file itself, with CORS, so the page can save or convert it
// Nothing is stored. Only X / Threads media hosts are fetched, and only the two
// phone pages (and localhost for tests) may call it from a browser.
// Port of apps/clip-saver/clipsaver/extract.py — keep the two in step.

const ORIGINS = [/^https:\/\/skot-chen\.github\.io$/, /^https:\/\/juzisphina\.github\.io$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];
const MEDIA_HOSTS = /^([\w-]+\.)*(twimg\.com|cdninstagram\.com|fbcdn\.net)$/;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

class Oops extends Error {
  constructor(code, detail = '') { super(code); this.code = code; this.detail = detail; }
}

// ------------------------------------------------------------------ links
const X_RE = /(?:twitter\.com|x\.com)\/(?:[^/?#]+|i(?:\/web)?)\/status(?:es)?\/(\d+)/i;
const THREADS_RE = /threads\.(?:net|com)\/(?:@[^/?#]+\/post|t|post)\/([A-Za-z0-9_-]+)/i;
const THREADS_SHARE_RE = /threads\.(?:net|com)\/share\//i;

export function detect(url) {
  url = (url || '').trim();
  let m = url.match(X_RE);
  if (m) return ['x', m[1]];
  m = url.match(THREADS_RE);
  if (m) return ['threads', m[1]];
  if (THREADS_SHARE_RE.test(url)) return ['threads-share', url];
  return null;
}

async function get(url, headers = {}, opts = {}) {
  let r;
  try {
    r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, redirect: 'follow', ...opts });
  } catch (e) {
    throw new Oops('net', String(e && e.message || e));
  }
  if (!r.ok) throw new Oops('http', `HTTP ${r.status} ${url}`);
  return r;
}

// ------------------------------------------------------------------ X
export function xToken(id) {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

function xVideo(media, source, author) {
  const info = media.video_info || {};
  const variants = [];
  for (const v of info.variants || []) {
    if (v.content_type !== 'video/mp4' || !v.url) continue;
    const m = v.url.match(/\/(\d+)x(\d+)\//);
    variants.push({ url: v.url, bitrate: v.bitrate || 0, width: m ? +m[1] : null, height: m ? +m[2] : null });
  }
  if (!variants.length) return null;
  variants.sort((a, b) => (b.bitrate - a.bitrate) || ((b.width || 0) - (a.width || 0)));
  const size = media.original_info || {};
  return {
    id: String(media.id_str || ''), source, author,
    kind: media.type === 'animated_gif' ? 'gif' : 'video',
    duration: (info.duration_millis || 0) / 1000 || null,
    width: variants[0].width || size.width || null, height: variants[0].height || size.height || null,
    thumb: media.media_url_https || null, variants,
  };
}

function xPhoto(media, source, author) {
  const m = (media.media_url_https || '').match(/^(https:\/\/pbs\.twimg\.com\/media\/[^.?/]+)\.(\w+)/);
  if (!m) return null;
  const size = media.original_info || {};
  return {
    id: String(media.id_str || ''), source, author, kind: 'photo', duration: null,
    width: size.width || null, height: size.height || null,
    thumb: `${m[1]}?format=${m[2]}&name=small`,
    variants: [{ url: `${m[1]}?format=${m[2]}&name=orig`, bitrate: 0, width: size.width || null, height: size.height || null }],
  };
}

export function parseX(data) {
  if (!data || data.__typename === 'TweetTombstone' || !data.id_str) throw new Oops('x_gone');
  const author = (data.user || {}).screen_name || '';
  const videos = [], seen = new Set();
  let photos = 0;
  const add = (list, source, who) => {
    for (const media of list || []) {
      let v;
      if (media.type === 'photo') { photos++; v = xPhoto(media, source, who); } else v = xVideo(media, source, who);
      if (v && !seen.has(v.variants[0].url)) { seen.add(v.variants[0].url); videos.push(v); }
    }
  };
  add(data.mediaDetails, 'main', author);
  const uc = ((((data.card || {}).binding_values || {}).unified_card) || {}).string_value;
  if (uc) { try { add(Object.values(JSON.parse(uc).media_entities || {}), 'card', author); } catch (e) { /* not a media card */ } }
  const quote = data.quoted_tweet || {};
  add(quote.mediaDetails, 'quote', (quote.user || {}).screen_name || '');
  return { site: 'x', id: data.id_str, author, text: data.text || '', photos, videos };
}

async function extractX(id) {
  const url = 'https://cdn.syndication.twimg.com/tweet-result?' + new URLSearchParams({ id, token: xToken(id) });
  let r;
  try { r = await fetch(url, { headers: { 'User-Agent': 'Googlebot' } }); } catch (e) { throw new Oops('net', String(e)); }
  if (r.status === 404) throw new Oops('x_gone');
  if (!r.ok) throw new Oops('http', `HTTP ${r.status} syndication`);
  const text = await r.text();
  let data;
  try { data = JSON.parse(text || '{}'); } catch (e) { throw new Oops('x_gone', 'not JSON'); }
  const result = parseX(data);
  result.id = result.id || id;
  return result;
}

// ------------------------------------------------------------------ Threads
const unescape = (s) => s.replace(/&(amp|lt|gt|quot|#39|#x27);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'" }[e]))
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));

export function parseThreadsEmbed(page, code) {
  const authors = [...page.matchAll(/class="HeaderLink"><span>([^<]+)<\/span>/g)].map((m) => [m.index, unescape(m[1])]);
  const mainAuthor = authors.length ? authors[0][1] : '';
  const qm = page.search(/class="[^"]*QuotePost/);
  const quoteStart = qm >= 0 ? qm : page.length;
  const quoteAuthor = (authors.find(([pos]) => pos > quoteStart) || [0, ''])[1];
  const found = [], seen = new Set();
  for (const m of page.matchAll(/<img\b[^>]*>/g)) {
    const before = [...page.slice(Math.max(0, m.index - 400), m.index).matchAll(/class="([^"]*)"/g)];
    if (!before.length || !/MediaScrollImageContainer|SingleInnerMediaContainer/.test(before[before.length - 1][1])) continue;
    const src = m[0].match(/\bsrc="([^"]+)"/);
    const url = src ? unescape(src[1]) : '';
    if (!url.startsWith('https://') || seen.has(url)) continue;
    seen.add(url);
    const isQuote = m.index >= quoteStart;
    found.push([m.index, { source: isQuote ? 'quote' : 'main', author: isQuote ? quoteAuthor : mainAuthor, kind: 'photo',
      duration: null, width: null, height: null, thumb: url, variants: [{ url, bitrate: 0, width: null, height: null }] }]);
  }
  const photos = found.length;
  for (const m of page.matchAll(/<video\b[^>]*>([\s\S]*?)<\/video>/g)) {
    const src = m[1].match(/<source[^>]+src="([^"]+)"/) || m[0].match(/\bsrc="([^"]+)"/);
    if (!src) continue;
    const url = unescape(src[1]);
    if (url.startsWith('blob:') || seen.has(url)) continue;
    seen.add(url);
    const poster = m[0].match(/poster="([^"]+)"/);
    const isQuote = m.index >= quoteStart;
    found.push([m.index, { source: isQuote ? 'quote' : 'main', author: isQuote ? quoteAuthor : mainAuthor, kind: 'video',
      duration: null, width: null, height: null, thumb: poster ? unescape(poster[1]) : null,
      variants: [{ url, bitrate: 0, width: null, height: null }] }]);
  }
  found.sort((a, b) => a[0] - b[0]);
  const videos = found.map(([, item], i) => ({ id: `${code}_${i + 1}`, ...item }));
  const tm = page.match(/class="[^"]*TextContentContainer[^"]*"[^>]*>([\s\S]*?)<\/span>/);
  const text = tm ? unescape(tm[1]).replace(/<[^>]+>/g, '').trim() : '';
  return { site: 'threads', id: code, author: mainAuthor, text, photos, videos };
}

async function extractThreads(code) {
  // A plain User-Agent gets the server-rendered embed page (a browser one gets the JS app).
  const r = await get(`https://www.threads.com/t/${code}/embed`, { 'User-Agent': 'ClipSaver/1.0' });
  const page = await r.text();
  if (!page.includes('HeaderLink') && !page.includes('<video')) throw new Oops('threads_gone');
  return parseThreadsEmbed(page, code);
}

async function resolveShare(url) {
  const r = await get(url, { 'User-Agent': 'ClipSaver/1.0' }, { method: 'GET' });
  const m = r.url.match(THREADS_RE);
  if (!m) throw new Oops('share_nowhere');
  return m[1];
}

export async function inspect(url) {
  const kind = detect(url);
  if (!kind) throw new Oops('bad_link');
  const [site, value] = kind;
  const result = site === 'x' ? await extractX(value)
    : await extractThreads(site === 'threads-share' ? await resolveShare(value) : value);
  if (!result.videos.length) throw new Oops(site === 'x' ? 'no_media' : 'no_media_threads');
  return result;
}

// ------------------------------------------------------------------ HTTP
function cors(req) {
  const o = req.headers.get('Origin') || '';
  return ORIGINS.some((re) => re.test(o)) ? { 'Access-Control-Allow-Origin': o, Vary: 'Origin',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Type, Content-Disposition' } : { Vary: 'Origin' };
}

function json(req, body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors(req) } });
}

async function media(req, u) {
  let target;
  try { target = new URL(u.searchParams.get('url') || ''); } catch (e) { return json(req, { error: 'bad_media' }, 400); }
  if (target.protocol !== 'https:' || !MEDIA_HOSTS.test(target.hostname)) return json(req, { error: 'bad_media' }, 400);
  const referer = /twimg\.com$/.test(target.hostname) ? 'https://x.com/' : 'https://www.threads.com/';
  const headers = { 'User-Agent': UA, Referer: referer };
  const range = req.headers.get('Range');
  if (range) headers.Range = range;
  let up;
  try { up = await fetch(target.toString(), { headers }); } catch (e) { return json(req, { error: 'net', detail: String(e) }, 502); }
  if (!up.ok && up.status !== 206) return json(req, { error: up.status === 403 || up.status === 410 ? 'expired' : 'http', detail: `HTTP ${up.status}` }, 502);
  const out = new Headers(cors(req));
  for (const h of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'Last-Modified']) {
    const v = up.headers.get(h);
    if (v) out.set(h, v);
  }
  const name = (u.searchParams.get('name') || '').replace(/[^\w.-]+/g, '_').slice(0, 120);
  if (name) out.set('Content-Disposition', `attachment; filename="${name}"`);
  out.set('Cache-Control', 'private, max-age=600');
  return new Response(up.body, { status: up.status, headers: out });
}

export default {
  async fetch(req) {
    const u = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: { ...cors(req), 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': 'Range', 'Access-Control-Max-Age': '86400' } });
    if (req.method !== 'GET') return json(req, { error: 'method' }, 405);
    // Browsers on other sites may not use this relay (no CORS for them, and refused outright).
    const origin = req.headers.get('Origin');
    if (origin && !ORIGINS.some((re) => re.test(origin))) return json(req, { error: 'origin' }, 403);
    if (u.pathname === '/inspect') {
      try { return json(req, await inspect(u.searchParams.get('url'))); }
      catch (e) { return json(req, { error: e.code || 'oops', detail: e.detail || String(e && e.message || e) }); }
    }
    if (u.pathname === '/media') return media(req, u);
    if (u.pathname === '/') return new Response('ClipSaver relay: /inspect?url=… and /media?url=…\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    return json(req, { error: 'not_found' }, 404);
  },
};
