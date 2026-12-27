'use strict';
const { Chess, Chessground } = Vendor;
const $ = id => document.getElementById(id);
const PHONE = matchMedia('(pointer: coarse)').matches;
const store = {
  get(k, d) { try { const v = localStorage.getItem('chess-' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('chess-' + k, JSON.stringify(v)); } catch (e) { /* private mode */ } }
};

/* ---------- game state ---------- */
const game = new Chess();
let hist = [];            // verbose moves
let me = 'w';             // the person's colour
let flipped = false;
let view = null;          // null = live position, otherwise number of moves shown
let resigned = false;
let thinking = false;
let tick = 0;             // rises whenever the position changes, so late engine answers are dropped
let live = null;          // latest evaluation of the live position
let hintWanted = false, hintMove = null;
let review = null;        // { running, evals[], notes[] }
let engine = null, pending = null;
const prefs = Object.assign({ think: 5, showEval: true, sound: true }, store.get('prefs', {}));

const uci = m => m.from + m.to + (m.promotion || '');
const moves = n => hist.slice(0, n === undefined ? hist.length : n).map(uci);
const shown = () => view === null ? hist.length : view;
const fenAt = n => n === 0 ? new Chess().fen() : hist[n - 1].after;
const over = () => resigned || game.isGameOver();
const other = c => c === 'w' ? 'b' : 'w';
const long = c => c === 'w' ? 'white' : 'black';

function save() { store.set('game', { moves: moves(), me, resigned }); }

/* ---------- board ---------- */
const cg = Chessground($('board'), {
  animation: { duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 180 },
  premovable: { enabled: false }, highlight: { lastMove: true, check: true },
  movable: { free: false, showDests: true, events: { after: onUserMove } },
  draggable: { showGhost: true }, drawable: { enabled: !PHONE }
});

function drawBoard() {
  const n = shown(), pos = new Chess(fenAt(n)), last = hist[n - 1];
  const can = view === null && !over() && !thinking && engine && pos.turn() === me;
  const dests = new Map();
  if (can) for (const m of pos.moves({ verbose: true })) dests.set(m.from, (dests.get(m.from) || []).concat(m.to));
  cg.set({
    fen: pos.fen(), turnColor: long(pos.turn()), orientation: long(flipped ? other(me) : me),
    lastMove: last ? [last.from, last.to] : [], check: pos.inCheck(),
    movable: { color: can ? long(me) : undefined, dests }
  });
  let shapes = [];
  if (review && review.notes[n]) {
    const b = review.notes[n].best;
    if (b) shapes = [{ orig: b.slice(0, 2), dest: b.slice(2, 4), brush: 'green' }];
  } else if (hintMove && view === null) shapes = [{ orig: hintMove.slice(0, 2), dest: hintMove.slice(2, 4), brush: 'green' }];
  cg.setAutoShapes(shapes);
}

function onUserMove(from, to) {
  const piece = game.get(from);
  if (piece && piece.type === 'p' && /[18]/.test(to[1])) return askPromotion(from, to);
  play({ from, to }); afterUser();
}
function askPromotion(from, to) {
  const box = $('promo'); box.innerHTML = ''; box.hidden = false;
  for (const [k, name] of [['q', 'queen'], ['r', 'rook'], ['b', 'bishop'], ['n', 'knight']]) {
    const b = document.createElement('button'); b.setAttribute('aria-label', name);
    b.innerHTML = `<span class="cg-wrap mini"><piece class="${name} ${long(me)}"></piece></span>`;
    b.onclick = e => { e.stopPropagation(); box.hidden = true; play({ from, to, promotion: k }); afterUser(); };
    box.append(b);
  }
  box.onclick = () => { box.hidden = true; draw(); };
  box.firstChild.focus();
}

function play(m) {
  const done = game.move(m); hist.push(done);
  tick++; live = null; hintMove = null; hintWanted = false; view = null;
  knock(done.captured); save(); return done;
}
function afterUser() { draw(); if (!over()) botMove(); else endGame(); }

/* ---------- bot ---------- */
async function botMove() {
  adopt();
  const id = ++tick; thinking = true; draw();
  const only = game.moves().length === 1;
  const res = await engine.search(moves(), 'movetime ' + (only ? 300 : prefs.think * 1000), info => {
    if (id !== tick) return;
    live = info; drawEval(); drawStatus();
    if (info.mate !== null && info.depth > 30) engine.send('stop');   // forced mate found, no need to wait
  });
  if (!res || id !== tick) return;
  thinking = false;
  const evalNow = res.info, b = res.best;
  play({ from: b.slice(0, 2), to: b.slice(2, 4), promotion: b[4] });
  live = evalNow; adopt(); draw();
  if (over()) endGame(); else watch();
}

/* While it is your turn the engine keeps analysing: this feeds the evaluation bar and hints,
   and what it finds stays in memory for its next move. */
async function watch() {
  if (!engine || over() || thinking || review || game.turn() !== me) return;
  const id = tick;
  const res = await engine.search(moves(), PHONE ? 'movetime 2500' : 'movetime 120000', info => {
    if (id !== tick) return;
    if (info.depth >= 8 || info.mate !== null) { live = info; live.forTick = id; drawEval(); }
    if (hintWanted && info.depth >= 16) showHint(info.pv[0]);
  });
  if (res && id === tick && hintWanted) showHint(res.best);
}
function showHint(m) { hintWanted = false; hintMove = m; drawBoard(); drawStatus(); drawButtons(); }

function endGame() { tick++; thinking = false; if (engine) engine.stop(); draw(); }

/* swap the light engine for the full one between searches */
function adopt() {
  if (!pending || thinking || (review && review.running)) return false;
  const old = engine; engine = pending; pending = null; if (old) old.quit(); engine.ondeath = fullDied; drawEngine(); return true;
}

/* if the full engine crashes (usually a phone out of memory), carry on with the light one */
async function fullDied() {
  tick++; thinking = false; hintWanted = false; if (review && review.running) { review = null; view = null; }
  const dead = engine; engine = null; dead.quit(); draw();
  fullState = 'The full engine ran out of memory, so the light one is playing.';
  engine = await startLite(); drawEngine(); draw(); resume();
}

/* ---------- review ---------- */
const winPct = e => e.mate !== null ? (e.mate > 0 ? 100 : 0) : 100 / (1 + Math.exp(-0.00368208 * e.cp));
const sayEval = e => !e ? '' : e.mate !== null ? (e.mate === 0 ? '#' : 'M' + Math.abs(e.mate)) : (e.cp > 0 ? '+' : e.cp < 0 ? '−' : '') + (Math.abs(e.cp) / 100).toFixed(1);

async function startReview() {
  await engine.stop(); adopt();
  const run = review = { running: true, evals: [], notes: [], marks: [] };
  tick++; view = 0; draw();
  const total = hist.length;
  for (let n = 0; n <= total; n++) {
    let e;
    const pos = new Chess(fenAt(n));
    if (pos.isCheckmate()) e = { mate: pos.turn() === 'w' ? -0.5 : 0.5, cp: null, pv: [] };
    else if (n === total && !resigned) e = { mate: null, cp: 0, pv: [] };        // any other finish is a draw
    else { const r = await engine.search(moves(n), 'movetime ' + (PHONE ? 350 : 500)); if (review !== run) return; if (!r) return; e = r.info || { cp: 0, mate: null, pv: [] }; e.best = r.best; }
    run.evals[n] = e;
    if (n) judge(run, n);
    view = n; draw();
  }
  run.running = false;
  const worst = run.marks.map((m, i) => m && m.loss >= 10 ? { i, loss: m.loss } : null).filter(Boolean).sort((a, b) => b.loss - a.loss)[0];
  view = worst ? worst.i : total;
  adopt(); draw();
}
function judge(run, n) {
  const mv = hist[n - 1]; if (mv.color !== me) return;
  const a = winPct(run.evals[n - 1]), b = winPct(run.evals[n]);
  const same = run.evals[n - 1].best === uci(mv);
  const loss = same ? 0 : Math.max(0, me === 'w' ? a - b : b - a);
  const mark = loss >= 30 ? '??' : loss >= 20 ? '?' : loss >= 10 ? '?!' : '';
  run.marks[n] = { loss, mark, acc: Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669)) };
  if (mark) {
    const p = new Chess(fenAt(n - 1)), u = run.evals[n - 1].best;
    // shown on the position before the mistake
    const san = p.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }).san;
    run.notes[n - 1] = Object.assign({}, run.notes[n - 1], { best: u });
    run.marks[n].better = san;
  }
}

/* ---------- drawing the page ---------- */
function draw() { drawBoard(); drawEval(); drawStatus(); drawMoves(); drawButtons(); drawPlayers(); drawReview(); }

function currentEval() {
  if (review) return review.evals[shown()] || null;
  return over() ? null : live;
}
function drawEval() {
  $('app').classList.toggle('noeval', !(prefs.showEval || review));
  const e = currentEval(), whiteUp = (flipped ? other(me) : me) === 'b';
  $('evalbar').classList.toggle('turned', whiteUp);
  if (!e) { if (over() && !review) { const r = result(); setBar(r === '1-0' ? 100 : r === '0-1' ? 0 : 50, r === '1/2-1/2' ? '½' : r); } else if (!hist.length) setBar(52, ''); return; }
  setBar(winPct(e), e.mate !== null && Math.abs(e.mate) < 1 ? '#' : sayEval(e));
}
function setBar(p, text) {
  p = Math.max(3, Math.min(97, p));
  $('evalfill').style.setProperty('--p', p + '%');
  const num = $('evalnum'); num.textContent = text; num.className = p >= 50 ? 'onwhite' : 'onblack';
  $('evalbar').setAttribute('aria-label', 'Evaluation ' + text);
}

function result() {
  if (resigned) return me === 'w' ? '0-1' : '1-0';
  if (game.isCheckmate()) return game.turn() === 'w' ? '0-1' : '1-0';
  return game.isGameOver() ? '1/2-1/2' : '*';
}
function drawStatus() {
  let t;
  $('status').classList.toggle('busy', thinking);
  if (review && review.running) t = `Checking move ${Math.ceil(shown() / 2)} of ${Math.ceil(hist.length / 2)}`;
  else if (review) {
    const mine = review.marks.filter(Boolean), acc = mine.length ? mine.reduce((s, m) => s + m.acc, 0) / mine.length : 0;
    const c = k => mine.filter(m => m.mark === k).length, w = (n, s) => `${n} ${s}${n === 1 ? '' : s === 'inaccuracy' ? '' : 's'}`;
    t = `Your accuracy: ${acc.toFixed(0)}%. ${w(c('??'), 'blunder')}, ${w(c('?'), 'mistake')}, ${c('?!')} ${c('?!') === 1 ? 'inaccuracy' : 'inaccuracies'}.`;
  }
  else if (resigned) t = 'You resigned. The bot wins.';
  else if (game.isCheckmate()) t = game.turn() === me ? 'Checkmate. The bot wins.' : 'Checkmate. You beat the bot!';
  else if (game.isStalemate()) t = 'Draw: no legal moves (stalemate).';
  else if (game.isThreefoldRepetition()) t = 'Draw: the same position came up three times.';
  else if (game.isInsufficientMaterial()) t = 'Draw: not enough pieces left to checkmate.';
  else if (game.isGameOver()) t = 'Draw: 50 moves without a capture or pawn move.';
  else if (!engine) t = 'Starting the bot';
  else if (thinking) t = 'Bot is thinking' + (live ? `, ${live.depth} half-moves deep` : '');
  else if (hintWanted) t = 'Looking for your best move';
  else if (hintMove) t = 'Try ' + new Chess(game.fen()).move({ from: hintMove.slice(0, 2), to: hintMove.slice(2, 4), promotion: hintMove[4] }).san + '.';
  else t = (game.inCheck() ? 'Check! ' : '') + `Your move. You have ${long(me)}.`;
  if ($('status').textContent !== t) $('status').textContent = t;
}

function drawMoves() {
  const ol = $('moves'), n = shown(); let h = '';
  for (let i = 0; i < hist.length; i += 2) {
    h += '<li>';
    for (const j of [i, i + 1]) if (hist[j]) {
      const k = review && review.marks[j + 1], mark = k && k.mark || '';
      const cls = { '??': 'bad', '?': 'poor', '?!': 'soso' }[mark] || '';
      h += `<button data-ply="${j + 1}" class="${cls}${j + 1 === n ? ' now' : ''}"${j + 1 === n ? ' aria-current="true"' : ''}>${hist[j].san}${mark ? `<em>${mark}</em>` : ''}</button>`;
    } else h += '<span></span>';
    h += '</li>';
  }
  ol.innerHTML = h || '<li class="empty">Moves will be written here.</li>';
  const now = ol.querySelector('.now');
  if (now) { const li = now.parentElement; if (ol.scrollWidth > ol.clientWidth + 4) ol.scrollLeft = li.offsetLeft - ol.clientWidth / 2; else if (li.offsetTop < ol.scrollTop || li.offsetTop + li.offsetHeight > ol.scrollTop + ol.clientHeight) ol.scrollTop = li.offsetTop - ol.clientHeight / 2; }
}

function drawButtons() {
  const o = over(), myTurn = !thinking && game.turn() === me;
  $('hint').hidden = $('undo').hidden = $('resign').hidden = o;
  $('hint').disabled = !engine || !myTurn || hintWanted || view !== null;
  $('undo').disabled = !undoCount();
  $('resign').disabled = !hist.length;
  $('review').hidden = !o || !!review; $('review').disabled = hist.length < 2;
  $('copy').hidden = !o;
  const n = shown();
  for (const b of $('nav').children) b.disabled = (review && review.running) || (/first|prev/.test(b.dataset.nav) ? n === 0 : n === hist.length);
}

const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9 };
function drawPlayers() {
  const pos = new Chess(fenAt(shown())), left = { w: {}, b: {} }; let bal = 0;
  for (const row of pos.board()) for (const s of row) if (s) { left[s.color][s.type] = (left[s.color][s.type] || 0) + 1; if (VAL[s.type]) bal += VAL[s.type] * (s.color === 'w' ? 1 : -1); }
  const start = { p: 8, n: 2, b: 2, r: 2, q: 1 }, names = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen' };
  const row = c => {
    const opp = other(c); let h = '';
    for (const t of ['q', 'r', 'b', 'n', 'p']) for (let i = left[opp][t] || 0; i < start[t]; i++) h += `<piece class="${names[t]} ${long(opp)}"></piece>`;
    const up = c === 'w' ? bal : -bal;
    return `<strong>${c === me ? 'You' : 'Stockfish 19'}</strong><span class="cg-wrap taken">${h}</span>${up > 0 ? `<span class="up">+${up}</span>` : ''}`;
  };
  const bottom = flipped ? other(me) : me;
  $('top-player').innerHTML = row(other(bottom)); $('bottom-player').innerHTML = row(bottom);
}

function drawReview() {
  const g = $('graph'), note = $('reviewnote');
  g.hidden = !review; note.hidden = !review || review.running;
  if (!review) return;
  const N = Math.max(1, hist.length), n = shown(), x = i => i / N * 300;
  const pts = review.evals.map((e, i) => `${x(i).toFixed(1)},${(60 - winPct(e) * 0.6).toFixed(1)}`);
  const dots = review.marks.map((m, i) => m && m.loss >= 20 ? `<line x1="${x(i)}" x2="${x(i)}" y1="0" y2="60" class="slip"/>` : '').join('');
  g.innerHTML = `<svg viewBox="0 0 300 60" preserveAspectRatio="none" role="img" aria-label="Who was winning, move by move. White on the bottom."><rect width="300" height="60" class="blk"/><polygon class="wht" points="0,60 ${pts.join(' ')} ${x(review.evals.length - 1)},60"/><line x1="0" x2="300" y1="30" y2="30" class="mid"/>${dots}<line x1="${x(n)}" x2="${x(n)}" y1="0" y2="60" class="cur"/></svg>`;
  const mk = review.marks[n], num = i => `${Math.ceil(i / 2)}${i % 2 ? '.' : '…'} `;
  if (mk && mk.mark) {
    note.innerHTML = `<span><b>${num(n)}${hist[n - 1].san}</b> was ${{ '??': 'a blunder', '?': 'a mistake', '?!': 'an inaccuracy' }[mk.mark]}. Better was <b>${mk.better}</b>.</span> <button id="showbest">Show on board</button>`;
    $('showbest').onclick = () => go(n - 1);
  } else if (review.notes[n]) note.textContent = `The green arrow shows the move you missed here: ${review.marks[n + 1].better}.`;
  else note.textContent = review.marks.some(m => m && m.mark) ? 'Coloured moves are the ones that cost you. Tap one to see it.' : 'No mistakes found. Well played.';
}

let fullState = '';
function drawEngine() {
  const el = $('engine'); el.textContent = '';
  if (engine && engine.kind === 'full') { el.textContent = `Full strength, using ${engine.threads} CPU core${engine.threads === 1 ? '' : 's'}.`; return; }
  if (fullState === 'offer') {
    el.append('Playing with the light engine. '); const b = document.createElement('button');
    b.textContent = 'Get full strength (79 MB)'; b.onclick = loadFull; el.append(b); return;
  }
  el.textContent = fullState || 'Playing with the light engine.';
}

/* ---------- actions ---------- */
function go(n) {
  if (review && review.running) return;
  n = Math.max(0, Math.min(hist.length, n)); view = n === hist.length && !review ? null : n; draw();
}
function undoCount() { if (over() || review) return 0; const k = thinking ? 1 : 2; return hist.length >= k && hist.length - k >= (me === 'b' ? 1 : 0) ? k : 0; }
$('undo').onclick = async () => {
  const k = undoCount(); if (!k) return;
  tick++; thinking = false; live = null; hintMove = null; hintWanted = false; view = null;
  for (let i = 0; i < k; i++) { game.undo(); hist.pop(); }
  save(); draw(); watch();
};
$('hint').onclick = () => { if (live && live.depth >= 16 && !thinking && live.pv && live.forTick === tick) return showHint(live.pv[0]); hintWanted = true; draw(); watch(); };
$('flip').onclick = () => { flipped = !flipped; draw(); };
$('resign').onclick = () => { resigned = true; save(); endGame(); };
$('review').onclick = startReview;
$('copy').onclick = async () => {
  const c = new Chess(); hist.forEach(m => c.move(m.san));
  c.setHeader('White', me === 'w' ? 'You' : 'Stockfish 19'); c.setHeader('Black', me === 'b' ? 'You' : 'Stockfish 19'); c.setHeader('Result', result());
  const text = c.pgn(); let ok = true;
  try { await navigator.clipboard.writeText(text); } catch (e) { ok = false; prompt('Copy the moves:', text); }
  if (ok) { $('copy').textContent = 'Copied'; setTimeout(() => { $('copy').textContent = 'Copy moves'; }, 1500); }
};
$('new').onclick = () => openNew();
function openNew() { $('newcancel').hidden = !hist.length || over(); $('newdlg').returnValue = ''; $('newdlg').showModal(); }
$('newdlg').addEventListener('close', () => {
  const v = $('newdlg').returnValue; if (!v) return;
  newGame(v === 'r' ? (Math.random() < 0.5 ? 'w' : 'b') : v);
});
async function newGame(color) {
  tick++; const id = tick; thinking = false; review = null; resigned = false; view = null; live = null; hintMove = null; hintWanted = false;
  game.reset(); hist = []; me = color; flipped = false; save(); draw();
  if (!engine) return;
  await engine.stop(); if (id !== tick) return;
  adopt(); engine.newGame(); resume();
}
function resume() { if (over() || review) return; if (game.turn() === me) watch(); else if (!thinking) botMove(); draw(); }

$('moves').onclick = e => { const b = e.target.closest('[data-ply]'); if (b) go(+b.dataset.ply); };
$('nav').onclick = e => { const k = e.target.dataset.nav; if (k) go({ first: 0, prev: shown() - 1, next: shown() + 1, last: hist.length }[k]); };
$('graph').onclick = e => { const r = $('graph').getBoundingClientRect(); go(Math.round((e.clientX - r.left) / r.width * hist.length)); };
addEventListener('keydown', e => {
  if ($('newdlg').open || /INPUT/.test(e.target.tagName)) return;
  const k = { ArrowLeft: -1, ArrowRight: 1 }[e.key]; if (k) { e.preventDefault(); go(shown() + k); }
  if (e.key === 'Escape' && !$('promo').hidden) { $('promo').hidden = true; draw(); }
});
for (const r of document.querySelectorAll('#think input')) { r.checked = +r.value === prefs.think; r.onchange = () => { prefs.think = +r.value; store.set('prefs', prefs); }; }
$('showeval').checked = prefs.showEval; $('showeval').onchange = e => { prefs.showEval = e.target.checked; store.set('prefs', prefs); drawEval(); cg.redrawAll(); };
$('sound').checked = prefs.sound; $('sound').onchange = e => { prefs.sound = e.target.checked; store.set('prefs', prefs); };

/* a short wooden knock */
let ac = null;
function knock(capture) {
  if (!prefs.sound) return;
  try {
    ac = ac || new AudioContext(); if (ac.state === 'suspended') ac.resume();
    const t = ac.currentTime, len = 0.07, buf = ac.createBuffer(1, ac.sampleRate * len, ac.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / d.length * 9);
    const s = ac.createBufferSource(), f = ac.createBiquadFilter(), g = ac.createGain();
    s.buffer = buf; f.type = 'bandpass'; f.frequency.value = capture ? 1500 : 850; f.Q.value = 1.2; g.gain.value = capture ? 1.1 : 0.8;
    s.connect(f).connect(g).connect(ac.destination); s.start(t);
  } catch (e) { /* no audio */ }
}

/* ---------- start ---------- */
async function loadFull() {
  fullState = 'Getting the full engine…'; drawEngine(); let lastPct = -1;
  try {
    pending = await startFull(p => {
      const pct = Math.floor(p * 100); if (pct === lastPct) return; lastPct = pct;
      fullState = pct >= 100 ? 'Starting the full engine…' : `Loading full strength: ${pct}%. You can play meanwhile.`; drawEngine();
    }, PHONE);
    if (!thinking && !(review && review.running)) { await engine.stop(); if (adopt()) resume(); }
  } catch (e) {
    console.error(e); fullState = 'The full engine did not load, so the light one is playing. Reload the page to try again.'; drawEngine();
  }
}
(async function () {
  const s = store.get('game', null);
  if (s && Array.isArray(s.moves)) {
    try { for (const u of s.moves) hist.push(game.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] })); me = s.me === 'b' ? 'b' : 'w'; resigned = !!s.resigned; }
    catch (e) { game.reset(); hist = []; }
  }
  draw(); drawEngine();
  if (window.crossOriginIsolated) try { sessionStorage.removeItem('chess-isolating'); } catch (e) {}
  try { engine = await startLite(); } catch (e) { console.error(e); $('status').textContent = 'The bot could not start. Update your browser and reload the page.'; return; }
  drawEngine();
  if (!hist.length || over()) { draw(); if (!hist.length) openNew(); } else resume();
  if (!fullSupported()) {
    fullState = location.protocol === 'file:' ? 'Playing with the light engine. Full strength works once this folder is on your website.' : 'This browser can only run the light engine.';
    drawEngine(); return;
  }
  const cached = await fullIsCached(), saving = navigator.connection && navigator.connection.saveData;
  if (cached || (!PHONE && !saving)) loadFull(); else { fullState = 'offer'; drawEngine(); }
})();
