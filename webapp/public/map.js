// SOL flow map: a Sankey-style river map.
// Left hub = SOL coming in (buys), middle = coins, right hub = SOL going out (sells).
// River width = SOL moved in the selected window. Each live trade is a glowing dot on its river.

const $ = (id) => document.getElementById(id);
const cv = $("map");
const ctx = cv.getContext("2d");
const wrap = $("wrap");
const tip = $("tip");

const BUY = [61, 155, 255];
const BUY_CORE = [200, 230, 255];
const SELL = [255, 90, 95];
const SELL_CORE = [255, 205, 205];
const HUB_W = 10;
const TICK_MS = 500; // server push interval, used to spread a batch of trades over time
const MAX_PARTICLES = 900;

let windowKey = "60";
let sortBy = "gross";
let topN = 25;
let scaleMode = "linear";
let realMode = false; // rivers carry only real flow (server-side real-flow classifier)

// The selected window, with in/out swapped for real in/out when "Real flow only" is on.
function curWin() {
  const w = flows?.windows?.[windowKey];
  if (!w || !realMode) return w;
  return {
    ...w, in: w.rin, out: w.rout, coins: w.realCoins,
    rows: w.rows.map((r) => ({ ...r, in: r.rin, out: r.rout, rawIn: r.in, rawOut: r.out })).filter((r) => r.in + r.out > 1e-6),
  };
}
let paused = false;

let flows = null; // last flow snapshot from the server
const metaCache = {};
const imgs = new Map(); // mint -> Image
const nodes = new Map(); // mint -> animated node state
const hub = { inTop: 0, inH: 0, outTop: 0, outH: 0, t: { inTop: 0, inH: 0, outTop: 0, outH: 0 } };
let L = null; // layout constants
let particles = [];
let hover = null; // { mint, part: "node" | "in" | "out" }
let dpr = 1;
let cssW = 0, cssH = 0;

// ---------------------------------------------------------------- rank tracking
// The coin order is re-sorted on every server push. To make that readable:
//  - every coin shows its rank and how far it moved over the last DELTA_MS,
//  - the order is held still while the pointer is on a coin (so it can be clicked),
//  - clicked coins are "tracked": outlined in their own colour, with a rank-history line.
const SNAP_MS = 1000; // one rank snapshot per second
const HIST_MS = 5 * 60e3; // kept for 5 minutes
const DELTA_MS = 30e3; // ▲/▼ compares with the rank this long ago
const MAX_RANK = 40; // the server sends about the top 40 per ordering; deeper ranks are not known
const HOLD_GRACE_MS = 700; // keep holding briefly after the pointer leaves a coin
const UP = "#5fd68a", DOWN = "#e8875b";
const TRACK_COLORS = ["#ffd166", "#c792ea", "#5ee7ff", "#f78fb3", "#b8e986"];

let ranks = new Map(); // mint -> current rank (1-based) in the selected ordering
let order = []; // mints laid out on the map, top to bottom
let snaps = []; // [{ t, r: Map(mint -> rank) }]
let holdUntil = 0;
const tracked = new Map(); // mint -> colour
try { for (const m of JSON.parse(localStorage.getItem("flowmap.tracked") || "[]")) addTrack(m); } catch {}

const holding = () => !paused && (hover !== null || performance.now() < holdUntil);

function recordRanks() {
  const now = Date.now();
  if (snaps.length && now - snaps[snaps.length - 1].t < SNAP_MS) return;
  snaps.push({ t: now, r: new Map(ranks) });
  while (snaps.length && now - snaps[0].t > HIST_MS) snaps.shift();
}

// The snapshot ~DELTA_MS ago (or the oldest one, once there are at least 5s of history).
function refSnap() {
  if (snaps.length < 2) return null;
  const target = Date.now() - DELTA_MS;
  let ref = snaps[0];
  for (const s of snaps) { if (s.t <= target) ref = s; else break; }
  return Date.now() - ref.t < 5000 ? null : ref;
}

// +n = moved up n places, -n = down, "new" = entered the ranking, null = unknown / unchanged
function rankDelta(mint, ref) {
  const now = ranks.get(mint);
  if (!ref || !now) return null;
  const was = ref.r.get(mint);
  if (!was) return "new";
  return was - now || null;
}
function deltaText(d) { return d === "new" ? "NEW" : d > 0 ? `▲${d}` : `▼${-d}`; }
function deltaColor(d) { return d === "new" || d > 0 ? UP : DOWN; }

function addTrack(mint) {
  if (tracked.has(mint)) return;
  if (tracked.size >= TRACK_COLORS.length) tracked.delete(tracked.keys().next().value);
  const used = new Set(tracked.values());
  tracked.set(mint, TRACK_COLORS.find((c) => !used.has(c)));
}
function toggleTrack(mint) {
  if (tracked.has(mint)) tracked.delete(mint); else addTrack(mint);
  localStorage.setItem("flowmap.tracked", JSON.stringify([...tracked.keys()]));
  renderTracked();
}

// ---------------------------------------------------------------- controls
function radio(groupId, attr, onPick, resetsRanks) {
  $(groupId).addEventListener("click", (e) => {
    const b = e.target.closest(`button[${attr}]`);
    if (!b) return;
    for (const x of $(groupId).children) x.setAttribute("aria-checked", String(x === b));
    onPick(b.getAttribute(attr));
    if (resetsRanks) snaps = []; // a different ordering: old ranks don't compare
    relayout();
    recordRanks();
    renderSide();
  });
}
radio("windows", "data-w", (v) => (windowKey = v), true);
radio("sort", "data-v", (v) => (sortBy = v), true);
radio("topn", "data-v", (v) => (topN = Number(v)));
radio("scale", "data-v", (v) => (scaleMode = v));
radio("real", "data-v", (v) => (realMode = v === "real"), true);
// only coins created on pump.fun: the server filters, so reconnect (shared with the board)
let pumpOnly = localStorage.getItem("originFilter") === "pump";
for (const x of $("origin").children) x.setAttribute("aria-checked", String((x.dataset.v === "pump") === pumpOnly));
radio("origin", "data-v", (v) => {
  if ((v === "pump") === pumpOnly) return;
  pumpOnly = v === "pump";
  localStorage.setItem("originFilter", v);
  connect();
}, true);
const togglePause = () => {
  paused = !paused;
  $("pause").setAttribute("aria-pressed", String(paused));
  $("pause").textContent = paused ? "Paused — resume" : "Pause";
  if (!paused) { relayout(); renderSide(); }
};
$("pause").addEventListener("click", togglePause);
document.addEventListener("keydown", (e) => {
  if (e.code === "Space" && e.target === document.body) { e.preventDefault(); togglePause(); }
});

let lastW = 0;
new ResizeObserver(() => {
  if (wrap.clientWidth !== lastW) { lastW = wrap.clientWidth; relayout(); }
}).observe(wrap);

// ---------------------------------------------------------------- stream
let es;
function connect() {
  es?.close();
  es = new EventSource(pumpOnly ? "/flow-stream?origin=pump" : "/flow-stream");
  es.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.windows && !!msg.pumpOnly !== pumpOnly) return; // from before the switch
    Object.assign(metaCache, msg.meta || {});
    if (msg.status) renderStatus(msg.status);
    if (msg.windows && !paused) {
      flows = msg;
      relayout();
      recordRanks();
      renderSide();
    }
    if (!paused) spawnAll(msg.trades || []);
  };
  es.onerror = () => renderStatus({ connected: false, error: "lost connection to local server" });
}
connect();

function renderStatus(s) {
  const el = $("status");
  el.className = "status " + (s.connected ? "ok" : s.error ? "bad" : "");
  $("statusText").textContent = s.connected
    ? `live · ${/helius/.test(s.upstream) ? "Helius" : new URL(s.upstream).host} · ${s.msgRate} msgs/s`
    : s.error ? `disconnected: ${s.error}` : "connecting…";
}

// ---------------------------------------------------------------- layout
const sortKey = {
  gross: (r) => r.in + r.out,
  netin: (r) => r.in - r.out,
  netout: (r) => r.out - r.in,
};

function relayout() {
  const W = wrap.clientWidth;
  if (!W) return;
  const w = curWin();
  const all = w ? [...w.rows].sort((a, b) => sortKey[sortBy](b) - sortKey[sortBy](a) || b.in + b.out - (a.in + a.out)) : [];
  ranks = new Map(all.slice(0, MAX_RANK).map((r, i) => [r.mint, i + 1]));
  let rows;
  if (holding() && order.length) {
    // keep every coin where it is; only the numbers update
    const byMint = new Map(all.map((r) => [r.mint, r]));
    rows = order.map((m) => byMint.get(m) || nodes.get(m)?.row).filter(Boolean);
  } else {
    rows = all.slice(0, topN);
  }
  order = rows.map((r) => r.mint);
  const N = rows.length;
  const slot = topN <= 15 ? 42 : topN <= 25 ? 34 : 28;
  const padT = 58, padB = 24;
  const minSlots = Math.min(topN, 10);
  const H = padT + Math.max(N, minSlots) * slot + padB;
  resizeCanvas(W, H);

  const nodeW = Math.round(Math.min(260, Math.max(180, W * 0.2)));
  const colTop = padT + ((Math.max(N, minSlots) - N) * slot) / 2;
  const colH = N * slot;
  L = {
    W, H, slot, padT, nodeW,
    nodeH: slot - 8,
    nodeL: Math.round(W / 2 - nodeW / 2),
    nodeR: Math.round(W / 2 + nodeW / 2),
    hubInX: Math.max(40, Math.round(W * 0.06)),
    hubOutX: W - Math.max(40, Math.round(W * 0.06)),
    shownIn: rows.reduce((s, r) => s + r.in, 0),
    shownOut: rows.reduce((s, r) => s + r.out, 0),
  };

  const maxFlow = Math.max(1e-9, ...rows.map((r) => Math.max(r.in, r.out)));
  const maxT = slot - 8;
  const width = (v) => (v <= 0 ? 0 : Math.max(1, (scaleMode === "sqrt" ? Math.sqrt(v / maxFlow) : v / maxFlow) * maxT));
  const ins = rows.map((r) => width(r.in));
  const outs = rows.map((r) => width(r.out));
  const GAP = 1.5;
  const stack = (ws) => ws.reduce((s, v) => s + v, 0) + GAP * Math.max(0, ws.filter((v) => v > 0).length - 1);
  const inTotal = stack(ins), outTotal = stack(outs);
  const mid = colTop + colH / 2 || padT + (minSlots * slot) / 2;
  hub.t = { inTop: mid - inTotal / 2, inH: inTotal, outTop: mid - outTotal / 2, outH: outTotal };

  // copycats often share a symbol: add the mint's last 4 characters when names collide
  const symCount = {};
  rows.forEach((r) => { const n = name(r.mint); symCount[n] = (symCount[n] || 0) + 1; });
  const label = (mint) => (symCount[name(mint)] > 1 ? `${name(mint)} ·${mint.slice(-4)}` : name(mint));

  const live = new Set();
  let yi = hub.t.inTop, yo = hub.t.outTop;
  rows.forEach((r, i) => {
    live.add(r.mint);
    const t = {
      y: colTop + i * slot + slot / 2,
      inW: ins[i],
      outW: outs[i],
      hubInY: yi + ins[i] / 2,
      hubOutY: yo + outs[i] / 2,
      a: 1,
    };
    if (ins[i] > 0) yi += ins[i] + GAP;
    if (outs[i] > 0) yo += outs[i] + GAP;
    let s = nodes.get(r.mint);
    if (!s) {
      s = { mint: r.mint, ...t, inW: 0, outW: 0, a: 0 };
      nodes.set(r.mint, s);
    }
    s.t = t;
    s.row = r;
    s.label = label(r.mint);
  });
  for (const s of nodes.values()) if (!live.has(s.mint)) s.t = { ...s.t, a: 0, inW: 0, outW: 0 };
}

function resizeCanvas(W, H) {
  dpr = window.devicePixelRatio || 1;
  if (W === cssW && H === cssH && cv.width === Math.round(W * dpr)) return;
  cssW = W; cssH = H;
  cv.width = Math.round(W * dpr);
  cv.height = Math.round(H * dpr);
  cv.style.height = `${H}px`;
}

// ---------------------------------------------------------------- particles (one per live trade)
function spawnAll(trades) {
  const now = performance.now();
  for (const tr of trades) {
    if (realMode && tr.sol < RealFlow.RULES.dustSol) continue;
    const s = nodes.get(tr.mint);
    if (!s || s.t.a === 0) continue;
    if ((tr.buy ? s.t.inW : s.t.outW) <= 0) continue;
    particles.push({
      mint: tr.mint,
      buy: tr.buy,
      r: Math.min(8, 1.3 + Math.sqrt(tr.sol) * 1.6),
      off: (Math.random() * 2 - 1) * 0.6,
      start: now + Math.random() * TICK_MS,
      dur: 1100 + Math.random() * 500,
    });
  }
  if (particles.length > MAX_PARTICLES) particles = particles.slice(-MAX_PARTICLES);
}

// ---------------------------------------------------------------- geometry
function inEnds(s) { return [L.hubInX + HUB_W / 2, s.hubInY, L.nodeL, s.y]; }
function outEnds(s) { return [L.nodeR, s.y, L.hubOutX - HUB_W / 2, s.hubOutY]; }
function riverPath([x0, y0, x1, y1]) {
  const p = new Path2D();
  const xm = (x0 + x1) / 2;
  p.moveTo(x0, y0);
  p.bezierCurveTo(xm, y0, xm, y1, x1, y1);
  return p;
}
function bezAt([x0, y0, x1, y1], t) {
  const u = 1 - t, xm = (x0 + x1) / 2;
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return [a * x0 + (b + c) * xm + d * x1, (a + b) * y0 + (c + d) * y1];
}

// ---------------------------------------------------------------- draw loop
let lastTs = performance.now();
function frame(ts) {
  const dt = Math.min(100, ts - lastTs);
  lastTs = ts;
  const k = 1 - Math.exp(-dt / 160);
  for (const [mint, s] of nodes) {
    for (const key in s.t) s[key] += (s.t[key] - s[key]) * k;
    if (s.t.a === 0 && s.a < 0.02) nodes.delete(mint);
  }
  for (const key in hub.t) hub[key] += (hub.t[key] - hub[key]) * k;
  if (L) draw(ts);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

function draw(now) {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, L.W, L.H);
  const focus = hover?.mint;
  const dim = (s) => (focus && s.mint !== focus ? 0.22 : 1) * s.a;

  // column headers
  ctx.font = "600 12px ui-sans-serif, system-ui, -apple-system, sans-serif";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = rgba(BUY, 0.95);
  ctx.textAlign = "left";
  ctx.fillText("SOL IN · buys", L.hubInX - HUB_W / 2, 22);
  ctx.fillStyle = rgba(SELL, 0.95);
  ctx.textAlign = "right";
  ctx.fillText("SOL OUT · sells", L.hubOutX + HUB_W / 2, 22);
  ctx.fillStyle = "#8d93a1";
  ctx.textAlign = "center";
  ctx.fillText("COIN · net SOL", L.W / 2, 22);
  ctx.font = "12px ui-sans-serif, system-ui, -apple-system, sans-serif";
  ctx.textAlign = "left";
  ctx.fillText(`${fmtSol(L.shownIn)} SOL to these coins`, L.hubInX - HUB_W / 2, 40);
  ctx.textAlign = "right";
  ctx.fillText(`${fmtSol(L.shownOut)} SOL out of them`, L.hubOutX + HUB_W / 2, 40);
  ctx.textAlign = "center";
  if (holding()) {
    ctx.fillStyle = "#fbb315";
    ctx.fillText("order held while the pointer is on a coin", L.W / 2, 40);
  } else {
    ctx.fillStyle = "#6b7180";
    ctx.fillText(`#rank · ▲▼ places moved in ${DELTA_MS / 1000}s · click to track`, L.W / 2, 40);
  }

  if (nodes.size === 0) {
    ctx.textAlign = "center";
    ctx.font = "14px ui-sans-serif, system-ui, sans-serif";
    ctx.fillText(flows ? "No SOL flow in this window yet…" : "Waiting for trades…", L.W / 2, L.H / 2 + 10);
  }

  // rivers: halo + body + bright core
  ctx.lineCap = "butt";
  for (const s of nodes.values()) {
    const a = dim(s);
    if (a < 0.01) continue;
    strokeRiver(riverPath(inEnds(s)), s.inW, BUY, BUY_CORE, a, hover?.mint === s.mint && hover.part === "in");
    strokeRiver(riverPath(outEnds(s)), s.outW, SELL, SELL_CORE, a, hover?.mint === s.mint && hover.part === "out");
  }

  // hubs
  drawHub(L.hubInX, hub.inTop, hub.inH, BUY);
  drawHub(L.hubOutX, hub.outTop, hub.outH, SELL);

  // trade particles
  ctx.globalCompositeOperation = "lighter";
  const alive = [];
  for (const p of particles) {
    const t = (now - p.start) / p.dur;
    if (t > 1) continue;
    alive.push(p);
    if (t < 0) continue;
    const s = nodes.get(p.mint);
    if (!s) continue;
    const w = p.buy ? s.inW : s.outW;
    if (w <= 0) continue;
    const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; // ease in-out
    const [x, y0] = bezAt(p.buy ? inEnds(s) : outEnds(s), e);
    const y = y0 + p.off * (w / 2);
    const col = p.buy ? BUY : SELL;
    const a = dim(s) * Math.min(1, t * 8, (1 - t) * 8);
    ctx.fillStyle = rgba(col, 0.18 * a);
    ctx.beginPath(); ctx.arc(x, y, p.r * 3, 0, 7); ctx.fill();
    ctx.fillStyle = rgba(p.buy ? BUY_CORE : SELL_CORE, 0.95 * a);
    ctx.beginPath(); ctx.arc(x, y, p.r, 0, 7); ctx.fill();
  }
  particles = alive;
  ctx.globalCompositeOperation = "source-over";

  // coin nodes
  const ref = refSnap();
  for (const s of nodes.values()) drawNode(s, dim(s), ref);
}

function strokeRiver(path, w, col, core, a, hot) {
  if (w < 0.25) return;
  ctx.globalCompositeOperation = "lighter";
  ctx.lineWidth = w + 14; ctx.strokeStyle = rgba(col, (hot ? 0.12 : 0.05) * a); ctx.stroke(path);
  ctx.lineWidth = w + 5; ctx.strokeStyle = rgba(col, (hot ? 0.2 : 0.11) * a); ctx.stroke(path);
  ctx.globalCompositeOperation = "source-over";
  ctx.lineWidth = w; ctx.strokeStyle = rgba(col, (hot ? 0.8 : 0.55) * a); ctx.stroke(path);
  ctx.lineWidth = Math.max(0.7, w * 0.2); ctx.strokeStyle = rgba(core, 0.55 * a); ctx.stroke(path);
}

function drawHub(x, top, h, col) {
  h = Math.max(2, h);
  ctx.globalCompositeOperation = "lighter";
  ctx.fillStyle = rgba(col, 0.12);
  roundRect(x - HUB_W / 2 - 6, top - 6, HUB_W + 12, h + 12, 8); ctx.fill();
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = rgba(col, 0.9);
  roundRect(x - HUB_W / 2, top, HUB_W, h, 4); ctx.fill();
  ctx.fillStyle = "#eef0f4";
  ctx.font = "700 11px ui-sans-serif, system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.save();
  ctx.translate(x, top + h / 2);
  ctx.rotate(-Math.PI / 2);
  if (h > 34) ctx.fillText("SOL", 0, 4);
  ctx.restore();
}

function drawNode(s, a, ref) {
  const tcol = tracked.get(s.mint);
  if (tcol) a = Math.max(a, 0.7 * s.a); // tracked coins stay readable while another is hovered
  if (a < 0.01 || !s.row) return;
  const r = s.row;
  const x = L.nodeL, w = L.nodeW, h = L.nodeH, y = s.y - h / 2;
  const hot = hover?.mint === s.mint;
  ctx.globalAlpha = a;
  if (tcol) {
    ctx.fillStyle = tcol;
    ctx.globalAlpha = a * 0.16;
    roundRect(x - 5, y - 4, w + 10, h + 8, 10); ctx.fill();
    ctx.globalAlpha = a;
  }
  ctx.fillStyle = "rgba(18,21,28,0.94)";
  roundRect(x, y, w, h, 7); ctx.fill();
  ctx.strokeStyle = tcol || (hot ? "#eef0f4" : "#2a2f3c");
  ctx.lineWidth = tcol ? 2 : 1;
  ctx.stroke();

  // buy/sell share strip along the bottom edge
  const tot = r.in + r.out || 1;
  const sw = w - 14, bx = x + 7, by = y + h - 4;
  ctx.fillStyle = rgba(BUY, 0.9); ctx.fillRect(bx, by, sw * (r.in / tot), 2);
  ctx.fillStyle = rgba(SELL, 0.9); ctx.fillRect(bx + sw * (r.in / tot), by, sw * (r.out / tot), 2);

  const cy = y + (h - 3) / 2;
  const ir = Math.min(10, (h - 8) / 2);
  ctx.textBaseline = "middle";

  // rank, left edge
  const rank = ranks.get(s.mint);
  ctx.font = "600 11px ui-sans-serif, system-ui, sans-serif";
  ctx.textAlign = "right";
  ctx.fillStyle = tcol || "#8d93a1";
  const rankW = ctx.measureText("00").width;
  ctx.fillText(rank ? String(rank) : "–", x + 7 + rankW, cy);
  const ix = x + 7 + rankW + 6;
  drawIcon(s.mint, ix + ir, cy, ir);

  const net = r.in - r.out;
  ctx.font = "600 12px ui-sans-serif, system-ui, sans-serif";
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";
  const netTxt = `${net >= 0 ? "+" : "−"}${fmtSol(Math.abs(net))}`;
  ctx.fillStyle = net >= 0 ? rgba(BUY, 1) : rgba(SELL, 1);
  ctx.fillText(netTxt, x + w - 8, cy);
  let rightW = ctx.measureText(netTxt).width;

  // places moved since ~DELTA_MS ago, just left of the net
  const d = rankDelta(s.mint, ref);
  if (d !== null) {
    ctx.font = "600 10.5px ui-sans-serif, system-ui, sans-serif";
    ctx.fillStyle = deltaColor(d);
    const dt = deltaText(d);
    ctx.fillText(dt, x + w - 8 - rightW - 6, cy);
    rightW += 6 + ctx.measureText(dt).width;
    ctx.font = "600 12px ui-sans-serif, system-ui, sans-serif";
  }

  ctx.textAlign = "left";
  ctx.fillStyle = "#eef0f4";
  const tx = ix + ir * 2 + 6;
  ctx.fillText(fit(s.label || name(s.mint), x + w - 14 - rightW - tx), tx, cy);
  ctx.textBaseline = "alphabetic";
  ctx.globalAlpha = 1;
}

function drawIcon(mint, cx, cy, r) {
  const url = metaCache[mint]?.image;
  let im = url && imgs.get(mint);
  if (url && (!im || im._src !== url)) {
    im = new Image();
    im.referrerPolicy = "no-referrer";
    im._src = url;
    im.onload = () => (im._ok = true);
    im.src = url;
    imgs.set(mint, im);
  }
  ctx.save();
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, 7); ctx.closePath();
  if (im?._ok) {
    ctx.clip();
    ctx.drawImage(im, cx - r, cy - r, r * 2, r * 2);
  } else {
    ctx.fillStyle = `hsl(${hash(mint) % 360} 45% 35%)`;
    ctx.fill();
    ctx.fillStyle = "#eef0f4";
    ctx.font = `700 ${Math.round(r)}px ui-sans-serif, system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText((metaCache[mint]?.symbol || mint)[0].toUpperCase(), cx, cy + 0.5);
  }
  ctx.restore();
}

function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, Math.min(r, h / 2, w / 2));
}

function fit(text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(t + "…").width > maxW) t = t.slice(0, -1);
  return t + "…";
}

// ---------------------------------------------------------------- hover + click
function hitTest(e) {
  if (!L) return null;
  const rect = cv.getBoundingClientRect();
  const x = e.clientX - rect.left, y = e.clientY - rect.top;
  for (const s of nodes.values()) {
    if (s.t.a === 0) continue;
    if (x >= L.nodeL && x <= L.nodeR && Math.abs(y - s.y) <= L.nodeH / 2) return { mint: s.mint, part: "node" };
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  for (const s of nodes.values()) {
    if (s.t.a === 0) continue;
    for (const part of ["in", "out"]) {
      const w = part === "in" ? s.inW : s.outW;
      if (w <= 0) continue;
      ctx.lineWidth = Math.max(w, 7);
      if (ctx.isPointInStroke(riverPath(part === "in" ? inEnds(s) : outEnds(s)), x * dpr, y * dpr)) return { mint: s.mint, part };
    }
  }
  return null;
}

// Leaving a coin starts a short grace period, then the held order is released.
let releaseTimer = 0;
function setHover(h) {
  const was = hover;
  hover = h;
  if (was && !h) {
    holdUntil = performance.now() + HOLD_GRACE_MS;
    clearTimeout(releaseTimer);
    releaseTimer = setTimeout(() => { if (!holding()) relayout(); }, HOLD_GRACE_MS + 20);
  }
}
cv.addEventListener("mousemove", (e) => {
  setHover(hitTest(e));
  cv.classList.toggle("hot", !!hover);
  if (!hover) return hideTip();
  showTip(e, tipHtml(nodes.get(hover.mint)?.row, hover.part));
});
cv.addEventListener("mouseleave", () => { setHover(null); hideTip(); });
cv.addEventListener("click", (e) => {
  const h = hitTest(e);
  if (!h) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey) window.open(tokenUrl(h.mint), "_blank"); // new tab: the map keeps running
  else toggleTrack(h.mint);
});
cv.addEventListener("auxclick", (e) => {
  const h = e.button === 1 && hitTest(e);
  if (h) window.open(tokenUrl(h.mint), "_blank");
});

function tipHtml(r, part) {
  if (!r) return "";
  const m = metaCache[r.mint];
  const net = r.in - r.out;
  const share = r.in + r.out ? Math.round((r.in / (r.in + r.out)) * 100) : 0;
  const head = part === "in" ? `<div class="k">SOL flowing <b style="color:var(--buy)">into</b> this coin (buys)</div>`
    : part === "out" ? `<div class="k">SOL flowing <b style="color:var(--sell)">out of</b> this coin (sells)</div>` : "";
  const rank = ranks.get(r.mint);
  const ref = refSnap();
  const was = ref?.r.get(r.mint);
  const d = rankDelta(r.mint, ref);
  const ago = ref ? Math.round((Date.now() - ref.t) / 1000) : 0;
  const rankLine = rank
    ? `<div class="line"><span class="k">Rank · ${esc(sortLabel())}</span><span><b>#${rank}</b>${d !== null ? ` <b style="color:${deltaColor(d)}">${deltaText(d)}</b>` : ""}${ref ? ` · ${was ? `was #${was}` : `not in top ${MAX_RANK}`} ${ago}s ago` : ""}</span></div>`
    : "";
  return `${head}
    <div><b>${esc(m?.symbol || name(r.mint))}</b> ${esc(m?.name || "")}</div>
    <div class="mono k" style="margin-bottom:6px">${r.mint}</div>
    ${rankLine}
    <div class="line"><span class="k"><i class="sw buy"></i> SOL in</span><span><b>${fmtSol(r.in)}</b> · ${fmtInt(r.buys)} buys</span></div>
    <div class="line"><span class="k"><i class="sw sell"></i> SOL out</span><span><b>${fmtSol(r.out)}</b> · ${fmtInt(r.sells)} sells</span></div>
    <div class="line"><span class="k">Net flow</span><b style="color:${net >= 0 ? "var(--buy)" : "var(--sell)"}">${net >= 0 ? "+" : "−"}${fmtSol(Math.abs(net))} SOL</b></div>
    <div class="line"><span class="k">Buy share of SOL</span><span>${share}%</span></div>
    ${r.rawIn != null ? `<div class="line"><span class="k">Real share</span><span>${r.rawIn + r.rawOut > 0 ? Math.round(((r.in + r.out) / (r.rawIn + r.rawOut)) * 100) : 0}% of ${fmtSol(r.rawIn + r.rawOut)} SOL</span></div>` : ""}
    <div class="line"><span class="k">Venue</span><span>${r.venue === "pumpswap" ? "PumpSwap" : "pump.fun"}</span></div>
    <div class="k" style="margin-top:6px">Window: ${winLabel(windowKey)} · click to ${tracked.has(r.mint) ? "stop tracking" : "track"} · ⌘/Ctrl-click opens the coin's page</div>`;
}
function sortLabel() { return { gross: "most flow", netin: "net inflow", netout: "net outflow" }[sortBy]; }

function showTip(e, html) {
  tip.innerHTML = html;
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let x = e.clientX + 14, y = e.clientY + 14;
  if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 14;
  if (y + r.height > innerHeight - 8) y = e.clientY - r.height - 14;
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
}
function hideTip() { tip.hidden = true; }

// ---------------------------------------------------------------- KPIs + movers lists
function renderSide() {
  const w = flows?.windows?.[windowKey];
  if (!w) return;
  $("kInLabel").textContent = `SOL in · ${winLabel(windowKey)}`;
  $("kIn").textContent = fmtSol(w.in);
  $("kOut").textContent = fmtSol(w.out);
  const net = w.in - w.out;
  const kNet = $("kNet");
  kNet.textContent = `${net >= 0 ? "+" : "−"}${fmtSol(Math.abs(net))}`;
  kNet.style.color = net >= 0 ? "var(--buy)" : "var(--sell)";
  $("kCoins").textContent = fmtInt(w.coins);

  const cov = $("coverage");
  const want = Number(windowKey);
  cov.hidden = w.covered >= want - 2;
  if (!cov.hidden) cov.textContent = `Still collecting: the server has been running for ${fmtDur(w.covered)}, so this ${winLabel(windowKey)} window only covers that much so far.`;

  const byNet = [...w.rows].map((r) => ({ ...r, net: r.in - r.out }));
  fillList($("mIn"), byNet.filter((r) => r.net > 0).sort((a, b) => b.net - a.net).slice(0, 5), "No coin with net inflow yet");
  fillList($("mOut"), byNet.filter((r) => r.net < 0).sort((a, b) => a.net - b.net).slice(0, 5), "No coin with net outflow yet");
  renderTracked();
}

// ---------------------------------------------------------------- tracked coins panel
// Cards are created once per coin and updated in place, so their buttons never move under the pointer.
const tlist = $("tlist");
const cards = new Map(); // mint -> element
tlist.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-untrack]");
  if (b) toggleTrack(b.dataset.untrack);
});
// The panel sits above the map: when it grows or shrinks, scroll by the same amount so the map stays put.
let panelH = 0;
new ResizeObserver(([e]) => {
  const h = e.target.offsetHeight;
  if (panelH && h !== panelH) scrollBy(0, h - panelH);
  panelH = h;
}).observe(document.querySelector(".tracked"));

function renderTracked() {
  $("tEmpty").hidden = tracked.size > 0;
  for (const [mint, el] of cards) if (!tracked.has(mint)) { el.remove(); cards.delete(mint); }
  const w = curWin();
  const byMint = new Map((w?.rows || []).map((r) => [r.mint, r]));
  const ref = refSnap();
  for (const [mint, col] of tracked) {
    let el = cards.get(mint);
    if (!el) {
      el = document.createElement("div");
      el.className = "tcard";
      el.innerHTML = `<i class="tdot"></i><a class="tname" target="_blank"></a><span class="trank"></span><span class="tdelta"></span>
        <span class="tnet"></span><span class="tspark"></span><span class="tnote"></span>
        <a class="tbtn" target="_blank" title="Open the coin's page">open ↗</a><button class="tbtn" title="Stop tracking">✕</button>`;
      tlist.appendChild(el);
      cards.set(mint, el);
    }
    el.style.setProperty("--tc", col);
    const q = (c) => el.querySelector(c);
    const nm = q(".tname");
    nm.textContent = name(mint);
    nm.title = metaCache[mint]?.name || mint;
    nm.href = q("a.tbtn").href = tokenUrl(mint);
    q("button.tbtn").dataset.untrack = mint;

    const rank = ranks.get(mint);
    q(".trank").textContent = rank ? `#${rank}` : `>${MAX_RANK}`;
    const d = rankDelta(mint, ref);
    const td = q(".tdelta");
    td.textContent = d === null ? "" : deltaText(d);
    td.style.color = d === null ? "" : deltaColor(d);

    const r = byMint.get(mint);
    const tn = q(".tnet");
    if (r) {
      const net = r.in - r.out;
      tn.textContent = `${net >= 0 ? "+" : "−"}${fmtSol(Math.abs(net))} SOL`;
      tn.className = `tnet ${net >= 0 ? "pos" : "neg"}`;
    } else { tn.textContent = "no flow"; tn.className = "tnet"; }

    q(".tspark").innerHTML = sparkSvg(mint, col);
    q(".tnote").textContent = !rank ? `not in top ${MAX_RANK}` : order.includes(mint) ? "" : "off map";
  }
}

// Rank over the kept history: rank 1 at the top, gaps where the coin was out of the ranking.
function sparkSvg(mint, col) {
  const W = 160, H = 26, now = Date.now();
  const pts = snaps.map((s) => [s.t, s.r.get(mint)]);
  const seen = pts.filter((p) => p[1]).map((p) => p[1]);
  if (!seen.length) return `<svg width="${W}" height="${H}"></svg>`;
  const lo = 1, hi = Math.max(5, ...seen);
  const x = (t) => W - ((now - t) / HIST_MS) * W;
  const y = (rk) => 3 + ((rk - lo) / (hi - lo)) * (H - 6);
  let d = "", pen = false;
  for (const [t, rk] of pts) {
    if (!rk) { pen = false; continue; }
    d += `${pen ? "L" : "M"}${x(t).toFixed(1)},${y(rk).toFixed(1)}`;
    pen = true;
  }
  const last = pts[pts.length - 1];
  const dot = last?.[1] ? `<circle cx="${x(last[0]).toFixed(1)}" cy="${y(last[1]).toFixed(1)}" r="2.5" fill="${col}"/>` : "";
  return `<svg width="${W}" height="${H}" aria-label="rank history"><title>rank over the last ${Math.round((now - snaps[0].t) / 60000) || "<1"} min · best #${Math.min(...seen)}, worst #${Math.max(...seen)}</title>
    <line x1="0" x2="${W}" y1="${y(1)}" y2="${y(1)}" stroke="#232733"/>
    <path d="${d}" fill="none" stroke="${col}" stroke-width="1.6" stroke-linejoin="round"/>${dot}</svg>`;
}

function fillList(ol, rows, emptyText) {
  if (ol.matches(":hover")) return; // hold the list still while the pointer is on it
  if (!rows.length) { ol.innerHTML = `<li class="none">${emptyText}</li>`; return; }
  const seen = {};
  for (const r of curWin().rows) seen[name(r.mint)] = (seen[name(r.mint)] || 0) + 1;
  ol.innerHTML = rows.map((r) => {
    const m = metaCache[r.mint];
    const label = seen[name(r.mint)] > 1 ? `${name(r.mint)} ·${r.mint.slice(-4)}` : name(r.mint);
    return `<li><a href="${tokenUrl(r.mint)}" target="_blank" title="${esc(m?.name || r.mint)}">${esc(label)}</a>
      <span class="io">${fmtSol(r.in)} in · ${fmtSol(r.out)} out</span>
      <span class="net ${r.net >= 0 ? "pos" : "neg"}">${r.net >= 0 ? "+" : "−"}${fmtSol(Math.abs(r.net))}</span></li>`;
  }).join("");
}

// ---------------------------------------------------------------- format
function tokenUrl(mint) { return `/token/${mint}`; }
function name(mint) {
  const m = metaCache[mint];
  return m?.symbol ? m.symbol : `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}
function winLabel(k) { return { 10: "last 10s", 60: "last 1m", 300: "last 5m", 900: "last 15m" }[k]; }
function fmtDur(s) { return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`; }
function fmtInt(n) { return Number(n).toLocaleString(); }
function fmtSol(s) { return s >= 1000 ? Math.round(s).toLocaleString() : s >= 100 ? s.toFixed(0) : s >= 1 ? s.toFixed(2) : s >= 0.001 ? s.toFixed(3) : s > 0 ? "<0.001" : "0"; }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]); }
function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }
