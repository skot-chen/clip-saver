/* MP4 -> GIF inside the app window (no extra programs).
 * The browser engine decodes the video; frames are read by seeking, colours are
 * reduced to one shared 255-colour palette (median cut), unchanged pixels become
 * transparent so they cost almost nothing, and frames are LZW-packed as GIF89a.
 * makeGif(src, onProgress(0..1)) -> Promise<Uint8Array>
 */
(function () {
  const MAX_SIDE = 480;     // GIFs get big fast; 480 px is what X itself shows
  const MAX_FRAMES = 300;
  const TRANSPARENT = 255;

  class Bytes {
    constructor() { this.buf = new Uint8Array(1 << 20); this.n = 0; }
    grow(k) { if (this.n + k > this.buf.length) { const b = new Uint8Array(Math.max(this.buf.length * 2, this.n + k)); b.set(this.buf.subarray(0, this.n)); this.buf = b; } }
    byte(v) { this.grow(1); this.buf[this.n++] = v; }
    word(v) { this.byte(v & 255); this.byte((v >> 8) & 255); }
    str(s) { for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i)); }
    bytes(a) { this.grow(a.length); this.buf.set(a, this.n); this.n += a.length; }
    result() { return this.buf.slice(0, this.n); }
  }

  // LZW for GIF (same rules as the GIF89a spec / omggif).
  function lzw(out, idx, minSize) {
    const clear = 1 << minSize, eoi = clear + 1;
    let size = minSize + 1, next = eoi + 1;
    let dict = new Map();
    const block = new Uint8Array(255); let bn = 0;
    let acc = 0, bits = 0;
    const flushBlock = () => { if (bn) { out.byte(bn); out.bytes(block.subarray(0, bn)); bn = 0; } };
    const emit = (code) => {
      acc |= code << bits; bits += size;
      while (bits >= 8) { block[bn++] = acc & 255; if (bn === 255) flushBlock(); acc >>>= 8; bits -= 8; }
    };
    out.byte(minSize);
    emit(clear);
    let cur = idx[0];
    for (let i = 1; i < idx.length; i++) {
      const k = idx[i];
      const key = (cur << 8) | k;
      const hit = dict.get(key);
      if (hit !== undefined) { cur = hit; continue; }
      emit(cur);
      if (next === 4096) { emit(clear); dict = new Map(); size = minSize + 1; next = eoi + 1; }
      else { if (next >= (1 << size)) size++; dict.set(key, next++); }
      cur = k;
    }
    emit(cur);
    emit(eoi);
    if (bits > 0) { block[bn++] = acc & 255; if (bn === 255) flushBlock(); }
    flushBlock();
    out.byte(0);
  }

  // Median cut over 15-bit colour bins -> up to n colours.
  function palette(hist, n) {
    const all = [];
    for (let b = 0; b < 32768; b++) if (hist[b]) all.push(b);
    const ch = [(b) => b >> 10, (b) => (b >> 5) & 31, (b) => b & 31];
    const info = (bins) => {
      let lo = [31, 31, 31], hi = [0, 0, 0], cnt = 0;
      for (const b of bins) { cnt += hist[b]; for (let c = 0; c < 3; c++) { const v = ch[c](b); if (v < lo[c]) lo[c] = v; if (v > hi[c]) hi[c] = v; } }
      const r = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
      const axis = r[1] >= r[0] && r[1] >= r[2] ? 1 : r[0] >= r[2] ? 0 : 2;
      return { bins, cnt, axis, range: r[axis] };
    };
    const boxes = [info(all)];
    while (boxes.length < n) {
      let best = -1, score = 0;
      boxes.forEach((bx, i) => { const s = bx.range * Math.sqrt(bx.cnt); if (bx.bins.length > 1 && s > score) { score = s; best = i; } });
      if (best < 0) break;
      const bx = boxes[best];
      const f = ch[bx.axis];
      bx.bins.sort((a, b) => f(a) - f(b));
      let half = bx.cnt / 2, acc = 0, cut = 1;
      for (let i = 0; i < bx.bins.length - 1; i++) { acc += hist[bx.bins[i]]; if (acc >= half) { cut = i + 1; break; } cut = i + 1; }
      boxes.splice(best, 1, info(bx.bins.slice(0, cut)), info(bx.bins.slice(cut)));
    }
    return boxes.map((bx) => {
      let r = 0, g = 0, b = 0;
      for (const v of bx.bins) { const w = hist[v]; r += ch[0](v) * w; g += ch[1](v) * w; b += ch[2](v) * w; }
      const k = bx.cnt || 1;
      return [Math.round(r / k * 8.226), Math.round(g / k * 8.226), Math.round(b / k * 8.226)];   // 31 -> 255
    });
  }

  function nearestTable(pal, hist) {
    const map = new Uint8Array(32768);
    for (let b = 0; b < 32768; b++) {
      if (!hist[b]) continue;
      const r = (b >> 10) * 8.226, g = ((b >> 5) & 31) * 8.226, bl = (b & 31) * 8.226;
      let best = 0, bd = Infinity;
      for (let i = 0; i < pal.length; i++) {
        const p = pal[i], d = (p[0] - r) ** 2 + (p[1] - g) ** 2 + (p[2] - bl) ** 2;
        if (d < bd) { bd = d; best = i; }
      }
      map[b] = best;
    }
    return map;
  }

  const once = (el, ev) => new Promise((ok, bad) => {
    const done = () => { el.removeEventListener(ev, done); el.removeEventListener('error', fail); ok(); };
    const fail = () => { el.removeEventListener(ev, done); el.removeEventListener('error', fail); bad(new Error('video could not be read')); };
    el.addEventListener(ev, done); el.addEventListener('error', fail);
  });

  async function makeGif(src, onProgress) {
    const blob = await (await fetch(src)).blob();
    const url = URL.createObjectURL(blob);
    const vid = document.createElement('video');
    vid.muted = true; vid.playsInline = true; vid.preload = 'auto';
    try {
      const loaded = once(vid, 'loadeddata');
      vid.src = url;
      await loaded;
      const dur = vid.duration;
      if (!isFinite(dur) || dur <= 0 || !vid.videoWidth) throw new Error('video has no frames');
      const scale = Math.min(1, MAX_SIDE / Math.max(vid.videoWidth, vid.videoHeight));
      const w = Math.max(1, Math.round(vid.videoWidth * scale)), h = Math.max(1, Math.round(vid.videoHeight * scale));
      let delay = 6;                                   // 1/100 s per frame (about 16 fps)
      let count = Math.max(1, Math.round(dur * 100 / delay));
      if (count > MAX_FRAMES) { delay = Math.ceil(dur * 100 / MAX_FRAMES); count = Math.max(1, Math.round(dur * 100 / delay)); }
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const hist = new Uint32Array(32768);
      const frames = [];
      for (let i = 0; i < count; i++) {
        const t = Math.min(i * delay / 100, dur - 0.001);
        if (i === 0 && t === 0 && vid.currentTime === 0) { /* first frame already shown */ }
        else { const seeked = once(vid, 'seeked'); vid.currentTime = t; await seeked; }
        ctx.drawImage(vid, 0, 0, w, h);
        const px = ctx.getImageData(0, 0, w, h).data;
        const f = new Uint16Array(w * h);
        for (let p = 0, q = 0; q < f.length; p += 4, q++) {
          const b = ((px[p] >> 3) << 10) | ((px[p + 1] >> 3) << 5) | (px[p + 2] >> 3);
          f[q] = b; hist[b]++;
        }
        frames.push(f);
        if (onProgress) onProgress(0.8 * (i + 1) / count);
      }
      const pal = palette(hist, 255);
      const map = nearestTable(pal, hist);
      const out = new Bytes();
      out.str('GIF89a'); out.word(w); out.word(h);
      out.byte(0xF7); out.byte(0); out.byte(0);        // global colour table, 256 entries
      for (let i = 0; i < 256; i++) { const c = pal[i] || [0, 0, 0]; out.byte(c[0]); out.byte(c[1]); out.byte(c[2]); }
      out.byte(0x21); out.byte(0xFF); out.byte(11); out.str('NETSCAPE2.0'); out.byte(3); out.byte(1); out.word(0); out.byte(0);   // loop forever
      let prev = null;
      const idx = new Uint8Array(w * h), shown = new Uint8Array(w * h);
      for (let i = 0; i < frames.length; i++) {
        const f = frames[i];
        for (let q = 0; q < f.length; q++) {
          const c = map[f[q]];
          if (prev && shown[q] === c) idx[q] = TRANSPARENT;   // same as what is on screen: keep it
          else { idx[q] = c; shown[q] = c; }
        }
        prev = true;
        out.byte(0x21); out.byte(0xF9); out.byte(4);
        out.byte(i ? (1 << 2) | 1 : (1 << 2));          // keep previous frame; transparency after the first
        out.word(delay); out.byte(TRANSPARENT); out.byte(0);
        out.byte(0x2C); out.word(0); out.word(0); out.word(w); out.word(h); out.byte(0);
        lzw(out, idx, 8);
        frames[i] = null;                               // free memory as we go
        if (onProgress) onProgress(0.8 + 0.2 * (i + 1) / count);
        if (i % 10 === 9) await new Promise((r) => setTimeout(r, 0));   // keep the window responsive
      }
      out.byte(0x3B);
      return out.result();
    } finally {
      vid.removeAttribute('src'); vid.load();
      URL.revokeObjectURL(url);
    }
  }
  window.makeGif = makeGif;
})();
