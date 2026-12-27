/* Talks to Stockfish. One search runs at a time; starting a new one stops the old one. */
'use strict';

const FULL = {
  js: 'engine/stockfish-19.js',
  parts: [['engine/full-0.bin', 20000000], ['engine/full-1.bin', 20000000], ['engine/full-2.bin', 20000000], ['engine/full-3.bin', 19092940]],
  download: 79092940,
  size: 99076105,
  cache: 'stockfish-19-full'
};

class Engine {
  constructor(worker, kind) {
    this.worker = worker; this.kind = kind; this.token = 0; this.cur = null; this.waiters = []; this.threads = 1;
    worker.onmessage = e => { if (typeof e.data === 'string') e.data.split('\n').forEach(l => this.line(l)); };
  }
  send(s) { this.worker.postMessage(s); }
  waitFor(word, ms) {
    return new Promise((ok, bad) => {
      const t = setTimeout(() => bad(new Error('engine timeout: ' + word)), ms);
      this.waiters.push({ word, ok: () => { clearTimeout(t); ok(); }, bad: err => { clearTimeout(t); bad(err); } });
    });
  }
  async init({ threads, hash }) {
    this.worker.onerror = e => { this.waiters.splice(0).forEach(w => w.bad(new Error(e.message || 'engine failed'))); const c = this.cur; this.cur = null; this.token++; if (c) c.done({ best: null }); if (this.ondeath) this.ondeath(); };
    let p = this.waitFor('uciok', 60000); this.send('uci'); await p;
    if (threads > 1) this.send('setoption name Threads value ' + threads);
    this.send('setoption name Hash value ' + hash);
    this.threads = threads;
    p = this.waitFor('readyok', 60000); this.send('isready'); await p;
    return this;
  }
  line(l) {
    const i = this.waiters.findIndex(w => l.startsWith(w.word));
    if (i >= 0) { this.waiters.splice(i, 1)[0].ok(); return; }
    const c = this.cur; if (!c) return;
    if (l.startsWith('info ') && l.includes(' pv ') && !/ (lower|upper)bound /.test(l)) {
      const m = l.match(/ depth (\d+).* score (cp|mate) (-?\d+).* pv (.+)$/); if (!m) return;
      const v = +m[3] * (c.black ? -1 : 1);
      c.info = { depth: +m[1], cp: m[2] === 'cp' ? v : null, mate: m[2] === 'mate' ? v : null, pv: m[4].trim().split(' ') };
      if (c.onInfo && c.token === this.token) c.onInfo(c.info);
    } else if (l.startsWith('bestmove')) {
      this.cur = null; c.done({ best: l.split(' ')[1], info: c.info });
    }
  }
  /* moves: list of UCI moves from the start. Scores come back from White's side.
     Resolves to null if another search replaced this one. */
  async search(moves, go, onInfo) {
    const token = ++this.token;
    while (this.cur) { this.send('stop'); await this.cur.promise; if (token !== this.token) return null; }
    const c = this.cur = { token, onInfo, black: moves.length % 2 === 1, info: null };
    c.promise = new Promise(r => { c.done = r; });
    this.send('position startpos' + (moves.length ? ' moves ' + moves.join(' ') : ''));
    this.send('go ' + go);
    const res = await c.promise;
    return token === this.token ? res : null;
  }
  async stop() { this.token++; if (this.cur) { this.send('stop'); await this.cur.promise; } }
  newGame() { this.send('ucinewgame'); }
  quit() { this.token++; this.ondeath = null; this.worker.terminate(); }
}

const b64 = s => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };

/* The light engine is unpacked from lite.js. Its .wasm is handed over directly instead of being
   fetched, so the page also works when it is opened by double-clicking index.html. */
function startLite() {
  const shim = `{const s=${JSON.stringify(LITE_ENGINE.wasm)},b=atob(s),u=new Uint8Array(b.length);for(let i=0;i<b.length;i++)u[i]=b.charCodeAt(i);
self.fetch=()=>Promise.resolve(new Response(u,{headers:{'Content-Type':'application/wasm'}}));}\n`;
  const js = URL.createObjectURL(new Blob([shim, b64(LITE_ENGINE.js)], { type: 'text/javascript' }));
  return new Engine(new Worker(js + '#engine.wasm'), 'lite').init({ threads: 1, hash: 64 });
}

function fullSupported() {
  return !!(window.crossOriginIsolated && window.SharedArrayBuffer && window.DecompressionStream);
}
async function openCache() { try { return await caches.open(FULL.cache); } catch (e) { return null; } }
async function fullIsCached() {
  const c = await openCache(); if (!c) return false;
  for (const [u] of FULL.parts) if (!(await c.match(u))) return false;
  return true;
}

async function startFull(onProgress, phone) {
  const cache = await openCache();
  let got = 0;
  const buffers = [];
  for (const [url, size] of FULL.parts) {
    let res = cache && await cache.match(url), fromCache = !!res;
    if (!res) res = await fetch(url);
    if (!res.ok) throw new Error(url + ' ' + res.status);
    const reader = res.body.getReader(), chunks = []; let n = 0;
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      chunks.push(value); n += value.length; got += value.length; onProgress(got / FULL.download);
    }
    if (n !== size) { if (fromCache) await cache.delete(url); throw new Error(url + ' is incomplete'); }
    const blob = new Blob(chunks); buffers.push(blob);
    if (cache && !fromCache) { try { await cache.put(url, new Response(blob)); } catch (e) { /* storage full: works, just downloads again next time */ } }
  }
  const stream = new Blob(buffers).stream().pipeThrough(new DecompressionStream('gzip'));
  const wasm = await new Response(stream, { headers: { 'Content-Type': 'application/wasm' } }).blob();
  if (wasm.size !== FULL.size) throw new Error('engine file is damaged');
  const src = URL.createObjectURL(wasm);
  const cores = navigator.hardwareConcurrency || 2;
  const threads = phone ? Math.max(1, Math.min(4, cores - 2)) : Math.max(1, Math.min(16, cores - 1));
  const e = new Engine(new Worker(FULL.js + '#' + encodeURIComponent(src)), 'full');
  try { await e.init({ threads, hash: phone ? 64 : 256 }); } catch (err) { e.quit(); throw err; }
  finally { URL.revokeObjectURL(src); }
  return e;
}
