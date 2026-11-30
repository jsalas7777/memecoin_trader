// Token page: candles (or order flow), volume, transactions and holders on one time axis.
//
// Our own server sees every pump.fun / PumpSwap trade of the coin, so candles, volume,
// transaction counts and the order flow are built here from those trades (last HISTORY_MIN
// minutes). Older candles come from GMGN (price + total volume only). Holder counts are
// sampled by the server every 10s while the page is open.

const $ = (id) => document.getElementById(id);
const MINT = decodeURIComponent(location.pathname.split("/")[2] || "");
const cv = $("chart");
const ctx = cv.getContext("2d");
const wrap = $("wrap");
const tip = $("tip");

const RES = { 1: 1000, 30: 30_000, 60: 60_000, 360: 360_000 };
// GMGN backfill per timeframe: GMGN resolution, pages of 100 candles, aggregation factor
const GM = { 1: null, 30: { res: "30s", pages: 3, agg: 1 }, 60: { res: "1m", pages: 3, agg: 1 }, 360: { res: "1m", pages: 6, agg: 6 } };
const BAR_W = { 1: 6, 30: 9, 60: 10, 360: 14 };

const C = {
  up: "#2ebd85", down: "#f6465d", buy: "#3d9bff", sell: "#ff5a5f",
  bot: "rgba(141,147,161,0.55)", real: "#7ee0a1",
  text: "#eef0f4", muted: "#8d93a1", grid: "#1d212b", border: "#232733", bg: "#12151c", holders: "#c8a2ff",
};

// ---------------------------------------------------------------- state
let meta = null;
let solUsd = null;
let coverFrom = 0;
let historyMin = 30;
let trades = []; // time order
const tradeIds = new Set();
let tradesVer = 0; // bumps whenever trades change (re-run the real-flow classifier)
let CL = null; // real-flow classification of `trades` (see ensureCL)
let botWallets = new Set(); // high-frequency bot wallets (from the server, across all coins)
function setBotWallets(list) {
  if (!list) return;
  const next = new Set(list);
  if (next.size === botWallets.size && [...next].every((u) => botWallets.has(u))) return;
  botWallets = next;
  tradesVer++;
  dataDirty = true;
}
let holders = []; // [{t, n}]
let resKey = "1";
let mode = "candles"; // or "flow"
let unit = "mc";
let realOnly = true; // footprint, delta, KPIs and wallet map use real flow only
const gm = {}; // resKey -> {list, at, loading, error}
let D = null; // derived bars
let dataDirty = true;
let drawDirty = true;
const view = { barW: BAR_W[1], end: 0, live: true };
let mouse = null; // {x, y}
let drag = null;
let FP = null; // footprint of the last frame: {rowStep, blocks: Map(t -> {rows, poc})}, for hover
let PY = null; // price pane scale of the last frame: {lo, hi}
let connected = false;
let lastMsgAt = 0;

if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(MINT)) document.body.innerHTML = `<p style="padding:40px;color:#eee">Not a token address: ${esc(MINT)}</p>`;

$("tMint").textContent = MINT;
$("lGmgn").href = `https://gmgn.ai/sol/token/${MINT}`;
$("lScan").href = `https://solscan.io/token/${MINT}`;
$("navToken").href = location.pathname;
$("copy").onclick = async () => {
  try { await navigator.clipboard.writeText(MINT); $("copy").textContent = "Copied"; } catch { $("copy").textContent = "Copy failed"; }
  setTimeout(() => ($("copy").textContent = "Copy"), 1200);
};

// ---------------------------------------------------------------- controls
function radio(id, onPick) {
  $(id).addEventListener("click", (e) => {
    const b = e.target.closest("button[data-v]");
    if (!b) return;
    for (const x of $(id).children) x.setAttribute("aria-checked", String(x === b));
    onPick(b.dataset.v);
    dataDirty = true;
  });
}
radio("res", (v) => { resKey = v; view.barW = defaultBarW(); goLive(); loadGmgn(); });
radio("unit", (v) => { unit = v; $("feedPx").textContent = v === "mc" ? "MC" : "Price"; renderFeed(true); });
const FLOW_BAR_W = 84; // footprint blocks need room for their price rows
const defaultBarW = () => (mode === "flow" ? FLOW_BAR_W : BAR_W[resKey]);
const toggleFlow = () => {
  mode = mode === "flow" ? "candles" : "flow";
  view.barW = mode === "flow" ? Math.max(view.barW, FLOW_BAR_W) : Math.min(view.barW, BAR_W[resKey]);
  $("flowBtn").setAttribute("aria-pressed", String(mode === "flow"));
  drawDirty = true;
};
$("flowBtn").onclick = toggleFlow;
$("realOnly").onchange = (e) => { realOnly = e.target.checked; dataDirty = true; };
$("liveBtn").onclick = goLive;
document.addEventListener("keydown", (e) => {
  if (e.target.closest("input, textarea")) return;
  if (e.key === "o" || e.key === "O") toggleFlow();
  if (e.key === "l" || e.key === "L") goLive();
});
function goLive() { view.live = true; $("liveBtn").hidden = true; drawDirty = true; }

// ---------------------------------------------------------------- data
function connect() {
  const es = new EventSource(`/token-stream?mint=${encodeURIComponent(MINT)}`);
  es.addEventListener("init", (m) => {
    const d = JSON.parse(m.data);
    coverFrom = d.coverFrom;
    historyMin = d.historyMin;
    if (d.meta) setMeta(d.meta);
    solUsd = d.solUsd ?? solUsd;
    trades = []; tradeIds.clear();
    addTrades(d.trades);
    holders = d.holders || [];
    setBotWallets(d.botWallets);
    if (d.market) window.marketFlow?.(d.market);
    if (d.wallets) window.walletCounts?.(d.wallets);
    connected = true;
    lastMsgAt = Date.now();
    dataDirty = true;
    renderFeed(true);
  });
  es.onmessage = (m) => {
    const d = JSON.parse(m.data);
    connected = true;
    lastMsgAt = Date.now();
    if (d.meta) setMeta(d.meta);
    if (d.solUsd) solUsd = d.solUsd;
    if (d.holders?.length) { holders.push(...d.holders); dataDirty = true; }
    setBotWallets(d.botWallets);
    if (d.market) window.marketFlow?.(d.market);
    if (d.wallets) window.walletCounts?.(d.wallets);
    if (d.trades?.length) { addTrades(d.trades); renderFeed(false, d.trades); window.walletMapTrades?.(d.trades); }
    if (view.live) drawDirty = true;
  };
  es.onerror = () => { connected = false; renderStatus(); };
}

function addTrades(list) {
  let added = false;
  for (const t of list) {
    if (tradeIds.has(t.id)) continue;
    tradeIds.add(t.id);
    trades.push(t);
    added = true;
  }
  if (!added) return;
  tradesVer++;
  // AMM trades can arrive a little late (pool lookup), so keep time order
  for (let i = trades.length - 1; i > 0 && trades[i].t < trades[i - 1].t; i--) [trades[i], trades[i - 1]] = [trades[i - 1], trades[i]];
  dataDirty = true;
}

function setMeta(m) {
  const first = !meta;
  meta = m;
  $("tSym").textContent = m.symbol || short(MINT);
  $("tName").textContent = m.name || "";
  document.title = `${m.symbol || short(MINT)} · token`;
  if (m.image) { $("tIcon").src = m.image; $("tIcon").hidden = false; $("tPh").hidden = true; }
  $("tIcon").onerror = () => { $("tIcon").hidden = true; $("tPh").hidden = false; };
  if (first) { dataDirty = true; renderFeed(true); }
}

async function loadGmgn() {
  const key = resKey, g = GM[key];
  if (!g) return;
  const st = (gm[key] ||= { list: [], at: 0 });
  if (st.loading || Date.now() - st.at < 30_000) return;
  st.loading = true;
  try {
    const j = await (await fetch(`/api/kline?mint=${MINT}&res=${g.res}&pages=${g.pages}`)).json();
    st.error = j.error || "";
    if (j.list?.length || !j.error) st.list = g.agg > 1 ? aggregate(j.list, RES[key]) : j.list;
  } catch (e) { st.error = String(e.message || e); }
  st.at = Date.now();
  st.loading = false;
  dataDirty = true;
}
setInterval(loadGmgn, 30_000);

function aggregate(list, res) {
  const out = new Map();
  for (const c of list) {
    const t = Math.floor(c.t / res) * res;
    const a = out.get(t);
    if (!a) out.set(t, { t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v });
    else { a.h = Math.max(a.h, c.h); a.l = Math.min(a.l, c.l); a.c = c.c; a.v += c.v; }
  }
  return [...out.values()].sort((a, b) => a.t - b.t);
}

// ---------------------------------------------------------------- derive bars
const dec = () => meta?.decimals ?? 6;
const supply = () => meta?.supply || 1e9;
const usd = () => solUsd > 0;
// SOL per token. Tiny trades are skipped: SOL is rounded to 6 decimals, so their price is noise.
const MIN_PRICE_SOL = 0.0001;
const priceSol = (t) => (t.tok > 0 && t.sol >= MIN_PRICE_SOL ? t.sol / (t.tok / 10 ** dec()) : null);
// display value of a SOL-per-token price (MC or price, USD when we know SOL/USD)
const fromSol = (p) => p * (usd() ? solUsd : 1) * (unit === "mc" ? supply() : 1);
const fromUsd = (p) => p * (unit === "mc" ? supply() : 1);
const volOf = (sol) => sol * (usd() ? solUsd : 1);

// Real flow (realflow.js): every trade is labelled real or bot (round trip, dust, wash,
// sandwich, bundle). Re-run when trades change; a wallet can turn out to be a wash wallet later.
function ensureCL() {
  if (CL && CL.ver === tradesVer) return CL;
  const { units, stats } = RealFlow.classify(trades, RealFlow.RULES, { botWallets });
  const reasonById = new Map(); // raw trade id -> bot reason
  const real = [];
  const rvById = new Map(); // raw trade id -> signed real SOL it carries (inflow.js)
  const perUser = new Map(); // user -> {bot, total, reasons}
  for (const u of units) {
    const carrier = u.legs[u.legs.length - 1];
    if (u.reason) for (const leg of u.legs) reasonById.set(leg.id, u.reason);
    else {
      real.push(u);
      rvById.set(carrier.id, u.buy ? u.sol : -u.sol);
      for (const leg of u.legs) if (leg !== carrier) reasonById.set(leg.id, "roundtrip");
    }
    let x = perUser.get(u.user);
    if (!x) perUser.set(u.user, (x = { bot: 0, total: 0, reasons: {} }));
    x.total += u.gross;
    const botSol = u.reason ? u.gross : u.gross - u.sol;
    x.bot += botSol;
    const r = u.reason || (u.rt ? "roundtrip" : null);
    if (r && botSol > 0) x.reasons[r] = (x.reasons[r] || 0) + botSol;
  }
  // wallets whose activity here is mostly bot activity (greyed in the wallet map)
  const botUsers = new Map();
  for (const [user, x] of perUser) {
    if (x.total > 0 && x.bot / x.total >= 0.8) botUsers.set(user, Object.entries(x.reasons).sort((a, b) => b[1] - a[1])[0]?.[0] || "bot");
  }
  // prefix sums for trailing real-flow % (raw trades and real units are both in time order)
  const rawT = new Float64Array(trades.length), rawCum = new Float64Array(trades.length + 1);
  trades.forEach((t, i) => { rawT[i] = t.t; rawCum[i + 1] = rawCum[i] + t.sol; });
  const realT = new Float64Array(real.length), realCum = new Float64Array(real.length + 1);
  real.forEach((u, i) => { realT[i] = u.t; realCum[i + 1] = realCum[i] + u.sol; });
  CL = { ver: tradesVer, units, real, rvById, stats, reasonById, botUsers, rawT, rawCum, realT, realCum };
  return CL;
}

// Trades that feed the footprint, delta, KPIs and wallet map: real units, or every raw trade.
function flowTrades() {
  return realOnly ? ensureCL().real : trades;
}

// Real-flow % over (from, to]: by SOL and by count.
function realPct(from, to) {
  const c = ensureCL();
  const lb = (arr, v) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] <= v) lo = m + 1; else hi = m; } return lo; };
  const r0 = lb(c.rawT, from), r1 = lb(c.rawT, to), u0 = lb(c.realT, from), u1 = lb(c.realT, to);
  const rawN = r1 - r0, rawSol = c.rawCum[r1] - c.rawCum[r0];
  if (!rawN) return null;
  return { sol: rawSol > 0 ? (c.realCum[u1] - c.realCum[u0]) / rawSol : 1, count: (u1 - u0) / rawN, rawN, rawSol };
}

function derive() {
  const res = RES[resKey];
  const firstOwn = Math.ceil(coverFrom / res) * res; // first bucket we have every trade for
  const own = new Map();
  const bucket = (t) => {
    const k = Math.floor(t / res) * res;
    let b = own.get(k);
    if (!b) own.set(k, (b = { t: k, o: null, h: -Infinity, l: Infinity, c: null, buyVol: 0, sellVol: 0, buys: 0, sells: 0, list: [], src: "own",
      raw: 0, rawBuyN: 0, rawSellN: 0, rb: 0, rs: 0, rbn: 0, rsn: 0 }));
    return b;
  };
  for (const t of trades) {
    if (t.t < firstOwn) continue;
    const p = priceSol(t);
    if (p == null) continue;
    const b = bucket(t.t), v = fromSol(p);
    if (b.o == null) b.o = v;
    b.c = v; b.h = Math.max(b.h, v); b.l = Math.min(b.l, v);
  }
  // real vs bot per block (always shown in the volume and transaction panes)
  for (const t of trades) {
    if (t.t < firstOwn) continue;
    const b = bucket(t.t);
    b.raw += volOf(t.sol);
    t.buy ? b.rawBuyN++ : b.rawSellN++;
  }
  for (const u of ensureCL().real) {
    if (u.t < firstOwn) continue;
    const b = bucket(u.t);
    if (u.buy) { b.rb += volOf(u.sol); b.rbn++; } else { b.rs += volOf(u.sol); b.rsn++; }
  }
  for (const t of flowTrades()) {
    if (t.t < firstOwn) continue;
    const b = bucket(t.t);
    const p = priceSol(t);
    if (t.buy) { b.buys++; b.buyVol += volOf(t.sol); } else { b.sells++; b.sellVol += volOf(t.sol); }
    if (p != null) b.list.push({ t: t.t, y: fromSol(p), sol: t.sol, buy: t.buy, user: t.user, sig: t.sig, rt: t.rt });
  }
  const bars = [];
  const gl = GM[resKey] && usd() ? gm[resKey]?.list || [] : [];
  for (const c of gl) if (c.t < firstOwn) bars.push({ t: c.t, o: fromUsd(c.o), h: fromUsd(c.h), l: fromUsd(c.l), c: fromUsd(c.c), vol: c.v, src: "gmgn" });
  for (const b of [...own.values()].sort((a, b) => a.t - b.t)) {
    if (b.o == null) { // only trades without a token amount: no price
      const prev = bars.at(-1);
      if (!prev) continue;
      b.o = b.h = b.l = b.c = prev.c;
    }
    b.vol = b.raw;
    b.botVol = Math.max(0, b.raw - b.rb - b.rs);
    b.bbn = Math.max(0, b.rawBuyN - b.rbn); // bot trades by side (raw legs not carrying a real unit)
    b.bsn = Math.max(0, b.rawSellN - b.rsn);
    bars.push(b);
  }
  const byT = new Map(bars.map((b) => [b.t, b]));
  D = { res, firstOwn, bars, byT };
  dataDirty = false;
  drawDirty = true;
  renderKpis();
  retagFeed();
}

// ---------------------------------------------------------------- layout
const AXIS_W = 78, PAD_L = 10, TIME_H = 24, GAP = 8;
const PANES = [
  { key: "price", h: 360, title: "" },
  { key: "vol", h: 84, title: "Volume" },
  { key: "tx", h: 110, title: "Transactions" },
  { key: "real", h: 92, title: "Real flow %" },
  { key: "holders", h: 110, title: "Holders" },
];
let L = null;
let dpr = 1;

function layout() {
  const W = wrap.clientWidth;
  let y = 8;
  const panes = PANES.map((p) => { const o = { ...p, top: y, bot: y + p.h }; y += p.h + GAP; return o; });
  const H = y - GAP + TIME_H;
  dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); cv.style.height = `${H}px`;
  }
  L = { W, H, plotL: PAD_L, plotR: W - AXIS_W, panes, pane: Object.fromEntries(panes.map((p) => [p.key, p])) };
  drawDirty = true;
}
new ResizeObserver(layout).observe(wrap);

const xOf = (t) => L.plotR - ((view.end - t) / D.res) * view.barW;
const tAt = (x) => view.end - ((L.plotR - x) / view.barW) * D.res;
// Live view: the right edge follows now, but when the coin goes quiet it stays parked on the
// last block with trades (a 1s footprint only spans a few seconds).
const liveEnd = () => {
  const nowEnd = (Math.floor(Date.now() / D.res) + 1) * D.res + 3 * D.res;
  const last = D.bars.at(-1);
  return last ? Math.min(nowEnd, last.t + 4 * D.res) : nowEnd;
};

// ---------------------------------------------------------------- draw
function frame() {
  if (dataDirty) derive();
  if (view.live && D) {
    const e = liveEnd();
    if (e !== view.end) { view.end = e; drawDirty = true; }
  }
  if (drawDirty && L && D) { draw(); drawDirty = false; }
  requestAnimationFrame(frame);
}

function draw() {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, L.W, L.H);
  const res = D.res;
  const tFrom = tAt(L.plotL) - res, tTo = view.end;
  const vis = D.bars.filter((b) => b.t >= tFrom && b.t <= tTo);
  const bw = view.barW;
  const body = Math.max(1, Math.min(bw * 0.7, bw - 1));
  FP = null;

  // ---- price pane
  const P = L.pane.price;
  let lo = Infinity, hi = -Infinity;
  for (const b of vis) { lo = Math.min(lo, b.l); hi = Math.max(hi, b.h); }
  if (!isFinite(lo)) { const last = D.bars.at(-1); lo = last ? last.l : 0; hi = last ? last.h : 1; }
  if (hi - lo < Math.abs(hi) * 1e-6 || hi === lo) { const m = hi || 1; lo = m * 0.98; hi = m * 1.02; }
  const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
  if (mode === "flow") { const span = hi - lo; hi += span * 0.12; lo -= span * 0.06; } // room for block labels
  const py = (v) => P.bot - 18 - ((v - lo) / (hi - lo)) * (P.h - 36);
  PY = { lo, hi };
  const pt = niceTicks(lo, hi, 6);
  const pStep = pt.length > 1 ? pt[1] - pt[0] : 0;
  paneFrame(P, pt, py, (v) => fmtVal(v, pStep));

  // where our own trade history starts (before it: GMGN candles, no order flow)
  if (D.bars.some((b) => b.src === "gmgn")) {
    const x = xOf(D.firstOwn);
    if (x > L.plotL && x < L.plotR) {
      for (const p of L.panes) dashedV(x, p.top, p.bot, "rgba(141,147,161,0.5)");
      // vertical label along the line, so it never collides with block labels
      ctx.save();
      ctx.translate(x - 5, P.bot - 8);
      ctx.rotate(-Math.PI / 2);
      ctx.fillStyle = C.muted; ctx.font = "10.5px ui-sans-serif, system-ui, sans-serif"; ctx.textAlign = "left";
      ctx.fillText("GMGN candles ◂ | ▸ live trades", 0, 0);
      ctx.restore();
    }
  }

  ctx.save();
  clip(P);
  for (const b of vis) {
    const x = xOf(b.t), cx = x + bw / 2;
    const up = b.c >= b.o;
    const col = up ? C.up : C.down;
    const faded = b.src === "gmgn";
    if (mode === "flow" && b.src === "own") continue; // drawn as a footprint below
    ctx.globalAlpha = faded ? 0.5 : 1;
    ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(Math.round(cx) + 0.5, py(b.h)); ctx.lineTo(Math.round(cx) + 0.5, py(b.l)); ctx.stroke();
    const top = py(Math.max(b.o, b.c)), h = Math.max(1, py(Math.min(b.o, b.c)) - top);
    ctx.fillRect(cx - body / 2, top, body, h);
    ctx.globalAlpha = 1;
  }

  // order flow = footprint: each time block is cut into price rows. Per row, sell volume grows
  // left from the block's centre line and buy volume grows right. Rows line up across blocks.
  if (mode === "flow") {
    const rowPx = bw >= 70 ? 16 : bw >= 30 ? 10 : 6;
    const rowStep = niceStepUp(((hi - lo) * rowPx) / (P.h - 36));
    const rowOf = (v) => Math.floor(v / rowStep + 1e-9);
    const blocks = [];
    let maxCell = 0;
    for (const b of vis) {
      if (b.src !== "own" || !b.list.length) continue;
      const rows = new Map();
      for (const tr of b.list) {
        const k = rowOf(tr.y);
        let c = rows.get(k);
        if (!c) rows.set(k, (c = { buy: 0, sell: 0, nb: 0, ns: 0 }));
        const v = volOf(tr.sol);
        if (tr.buy) { c.buy += v; c.nb++; } else { c.sell += v; c.ns++; }
      }
      let poc = null, pv = -1;
      for (const [k, c] of rows) {
        if (c.buy + c.sell > pv) { pv = c.buy + c.sell; poc = k; }
        maxCell = Math.max(maxCell, c.buy, c.sell);
      }
      blocks.push({ b, rows, poc });
    }
    FP = { rowStep, rowOf, blocks: new Map(blocks.map((x) => [x.b.t, x])) };
    const numbers = bw >= 70 && py(0) - py(rowStep) >= 12;
    for (const { b, rows, poc } of blocks) {
      const x0 = xOf(b.t) + 1, w = Math.max(2, bw - 2), cx = x0 + w / 2, half = w / 2 - 1;
      const up = b.c >= b.o;
      const ks = [...rows.keys()];
      const yTop = py((Math.max(...ks, rowOf(b.h)) + 1) * rowStep), yBot = py(Math.min(...ks, rowOf(b.l)) * rowStep);
      ctx.fillStyle = "rgba(255,255,255,0.035)";
      ctx.fillRect(x0, yTop, w, yBot - yTop);
      for (const [k, c] of rows) {
        const y1 = py((k + 1) * rowStep), y2 = py(k * rowStep), h = Math.max(1, y2 - y1 - 1);
        const big = Math.max(c.buy, c.sell);
        // imbalance: one side at least 3x the other on a row that matters
        const buyImb = c.buy >= 3 * c.sell && big >= maxCell * 0.1;
        const sellImb = c.sell >= 3 * c.buy && big >= maxCell * 0.1;
        const sw = (c.sell / maxCell) * half, bwid = (c.buy / maxCell) * half;
        ctx.fillStyle = sellImb ? C.sell : "rgba(255,90,95,0.45)";
        ctx.fillRect(cx - sw, y1 + 0.5, sw, h);
        ctx.fillStyle = buyImb ? C.buy : "rgba(61,155,255,0.45)";
        ctx.fillRect(cx, y1 + 0.5, bwid, h);
        if (k === poc && w >= 8) { ctx.strokeStyle = "#ffd166"; ctx.lineWidth = 1; ctx.strokeRect(x0 + 0.5, y1 + 0.5, w - 1, h); }
        if (numbers) {
          ctx.font = `${sellImb ? 700 : 500} 10px ui-sans-serif, system-ui, sans-serif`;
          ctx.fillStyle = c.sell ? (sellImb ? "#fff" : "#ffc9cb") : "rgba(141,147,161,0.6)";
          ctx.textAlign = "right"; ctx.fillText(cellFmt(c.sell), cx - 4, y1 + h / 2 + 4);
          ctx.font = `${buyImb ? 700 : 500} 10px ui-sans-serif, system-ui, sans-serif`;
          ctx.fillStyle = c.buy ? (buyImb ? "#fff" : "#cfe5ff") : "rgba(141,147,161,0.6)";
          ctx.textAlign = "left"; ctx.fillText(cellFmt(c.buy), cx + 4, y1 + h / 2 + 4);
        }
      }
      // block outline = candle direction; centre line splits sells | buys
      ctx.strokeStyle = up ? "rgba(46,189,133,0.75)" : "rgba(246,70,93,0.75)"; ctx.lineWidth = 1;
      ctx.strokeRect(x0 + 0.5, yTop + 0.5, w - 1, yBot - yTop - 1);
      ctx.strokeStyle = "rgba(238,240,244,0.25)";
      ctx.beginPath(); ctx.moveTo(Math.round(cx) + 0.5, yTop); ctx.lineTo(Math.round(cx) + 0.5, yBot); ctx.stroke();
      if (bw >= 44) {
        ctx.font = "600 10.5px ui-sans-serif, system-ui, sans-serif";
        const ty = Math.max(P.top + 34, yTop - 6);
        ctx.fillStyle = C.muted; ctx.textAlign = "center"; ctx.fillText("·", cx, ty);
        ctx.fillStyle = C.sell; ctx.textAlign = "right"; ctx.fillText(`${b.sells}`, cx - 4, ty);
        ctx.fillStyle = C.buy; ctx.textAlign = "left"; ctx.fillText(`${b.buys}`, cx + 4, ty);
        const d = b.buyVol - b.sellVol;
        ctx.fillStyle = d >= 0 ? C.buy : C.sell; ctx.textAlign = "center";
        ctx.fillText(`Δ ${d >= 0 ? "+" : "−"}${cellFmt(Math.abs(d))}`, cx, Math.min(P.bot - 4, yBot + 13));
      }
    }
  }
  ctx.restore();

  // last price line
  const last = D.bars.at(-1);
  if (last) {
    const y = py(last.c);
    if (y > P.top && y < P.bot) {
      const col = last.c >= last.o ? C.up : C.down;
      ctx.setLineDash([3, 3]); ctx.strokeStyle = col; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(L.plotL, Math.round(y) + 0.5); ctx.lineTo(L.plotR, Math.round(y) + 0.5); ctx.stroke(); ctx.setLineDash([]);
      axisTag(y, fmtVal(last.c), col);
    }
  }
  const lastT = trades.at(-1)?.t;
  const quiet = lastT && Date.now() - lastT > Math.max(10_000, 5 * res) ? ` · last trade ${fmtAgo(Date.now() - lastT)} ago` : "";
  paneTitle(P, `${unit === "mc" ? "Market cap" : "Price"}${usd() ? " (USD)" : " (SOL)"} · ${resLabel()}${quiet}${mode === "flow" ? ` · footprint: sells ◂ | ▸ buys per price row (${usd() ? "USD" : "SOL"}) · bright = 3× imbalance · yellow = most traded row` : ""}`);

  // ---- volume pane
  const V = L.pane.vol;
  if (mode === "flow") {
    // delta (buy − sell volume) per block, plus cumulative delta
    const own = vis.filter((b) => b.src === "own");
    const m = Math.max(1e-9, ...own.map((b) => Math.abs(b.buyVol - b.sellVol)));
    const mid = (V.top + V.bot) / 2 + 6;
    const vy = (v) => mid - (v / m) * (V.h / 2 - 12);
    paneFrame(V, [], null, null);
    ctx.strokeStyle = C.border; ctx.beginPath(); ctx.moveTo(L.plotL, mid + 0.5); ctx.lineTo(L.plotR, mid + 0.5); ctx.stroke();
    ctx.save(); clip(V);
    for (const b of own) {
      const d = b.buyVol - b.sellVol;
      ctx.fillStyle = d >= 0 ? C.buy : C.sell;
      const y = vy(d);
      ctx.fillRect(xOf(b.t) + (bw - body) / 2, Math.min(y, mid), body, Math.max(1, Math.abs(y - mid)));
    }
    let cum = 0; const pts = own.map((b) => { cum += b.buyVol - b.sellVol; return [xOf(b.t) + bw / 2, cum]; });
    const cm = Math.max(1e-9, ...pts.map((p) => Math.abs(p[1])));
    ctx.strokeStyle = C.text; ctx.lineWidth = 1.2; ctx.globalAlpha = 0.8; ctx.beginPath();
    pts.forEach(([x, v], i) => { const y = mid - (v / cm) * (V.h / 2 - 12); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.stroke(); ctx.globalAlpha = 1;
    ctx.restore();
    if (own.length) axisLabel(V, `±${fmtCompact(m)}`);
    paneTitle(V, `Delta: buy − sell volume per block${usd() ? " (USD)" : " (SOL)"} · line = cumulative`);
  } else {
    const m = Math.max(1e-9, ...vis.map((b) => b.vol));
    const vy = (v) => V.bot - (v / m) * (V.h - 20);
    paneFrame(V, [], null, null);
    ctx.save(); clip(V);
    for (const b of vis) {
      const x = xOf(b.t) + (bw - body) / 2;
      if (b.src === "gmgn") { // GMGN: total volume only, drawn as an outline
        ctx.strokeStyle = "rgba(141,147,161,0.6)"; ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, vy(b.vol) + 0.5, Math.max(1, body - 1), V.bot - vy(b.vol) - 1);
        continue;
      }
      // stacked from the bottom: real buys, real sells, bot activity (grey)
      const y1 = vy(b.rb), y2 = vy(b.rb + b.rs), y3 = vy(b.raw);
      ctx.fillStyle = C.buy; ctx.fillRect(x, y1, body, V.bot - y1);
      ctx.fillStyle = C.sell; ctx.fillRect(x, y2, body, y1 - y2);
      ctx.fillStyle = C.bot; ctx.fillRect(x, y3, body, y2 - y3);
    }
    ctx.restore();
    axisLabel(V, fmtCompact(m));
    paneTitle(V, `Volume${usd() ? " (USD)" : " (SOL)"} · real buys / real sells / grey = bots`);
  }

  // ---- transactions pane: buys up, sells down
  const T = L.pane.tx;
  const own = vis.filter((b) => b.src === "own");
  const tm = Math.max(1, ...own.map((b) => Math.max(b.rbn + b.bbn, b.rsn + b.bsn)));
  const tmid = (T.top + T.bot) / 2 + 6;
  const ty = (v) => (v / tm) * (T.h / 2 - 10);
  paneFrame(T, [], null, null);
  ctx.strokeStyle = C.border; ctx.beginPath(); ctx.moveTo(L.plotL, tmid + 0.5); ctx.lineTo(L.plotR, tmid + 0.5); ctx.stroke();
  ctx.save(); clip(T);
  for (const b of own) {
    const x = xOf(b.t) + (bw - body) / 2;
    ctx.fillStyle = C.buy; ctx.fillRect(x, tmid - ty(b.rbn), body, ty(b.rbn));
    ctx.fillStyle = C.bot; ctx.fillRect(x, tmid - ty(b.rbn + b.bbn), body, ty(b.bbn));
    ctx.fillStyle = C.sell; ctx.fillRect(x, tmid, body, ty(b.rsn));
    ctx.fillStyle = C.bot; ctx.fillRect(x, tmid + ty(b.rsn), body, ty(b.bsn));
  }
  ctx.restore();
  axisLabel(T, `${tm}`);
  paneTitle(T, `Transactions per block · real buys ▲ real sells ▼ · grey = bots`);

  // ---- real flow % pane: share of volume (and of trades) that is real, trailing window
  const R = L.pane.real;
  const ry = (v) => R.bot - 6 - v * (R.h - 26);
  paneFrame(R, [0, 0.5, 1], ry, (v) => `${Math.round(v * 100)}%`);
  ctx.fillStyle = "rgba(246,70,93,0.06)"; // under 30%: mostly bots
  ctx.fillRect(L.plotL + 1, ry(0.3), L.plotR - L.plotL - 2, ry(0) - ry(0.3));
  const trail = Math.max(res, 30_000);
  const pts = own.map((b) => ({ x: xOf(b.t) + bw / 2, r: realPct(b.t + res - trail, b.t + res) })).filter((p) => p.r);
  ctx.save(); clip(R);
  for (const [key, col, dash] of [["count", C.muted, [3, 3]], ["sol", C.real, []]]) {
    ctx.setLineDash(dash); ctx.strokeStyle = col; ctx.lineWidth = key === "sol" ? 1.8 : 1.2;
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, ry(p.r[key])) : ctx.moveTo(p.x, ry(p.r[key]))));
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.restore();
  const lastR = pts.at(-1)?.r;
  paneTitle(R, `Real flow % · trailing ${trail >= 60_000 ? `${trail / 60_000}m` : `${trail / 1000}s`} · ━ by SOL${lastR ? ` ${Math.round(lastR.sol * 100)}%` : ""} ┄ by trades${lastR ? ` ${Math.round(lastR.count * 100)}%` : ""} · red zone = mostly bots`);

  // ---- holders pane
  const Hp = L.pane.holders;
  const hv = holders.filter((h) => h.t >= tFrom - 60_000 && h.t <= tTo + 60_000);
  let hlo = Math.min(...hv.map((h) => h.n)), hhi = Math.max(...hv.map((h) => h.n));
  if (!isFinite(hlo)) { hlo = 0; hhi = 1; }
  if (hhi - hlo < 4) { hlo -= 2; hhi += 2; }
  const hp = (hhi - hlo) * 0.12; hlo -= hp; hhi += hp;
  const hy = (v) => Hp.bot - 6 - ((v - hlo) / (hhi - hlo)) * (Hp.h - 28);
  paneFrame(Hp, niceTicks(hlo, hhi, 3).filter((v) => Number.isInteger(v)), hy, (v) => fmtInt(v));
  ctx.save(); clip(Hp);
  if (hv.length) {
    ctx.beginPath();
    hv.forEach((h, i) => (i ? ctx.lineTo(xOf(h.t), hy(h.n)) : ctx.moveTo(xOf(h.t), hy(h.n))));
    ctx.strokeStyle = C.holders; ctx.lineWidth = 1.6; ctx.stroke();
    const lastH = hv.at(-1);
    ctx.lineTo(xOf(lastH.t), Hp.bot); ctx.lineTo(xOf(hv[0].t), Hp.bot); ctx.closePath();
    ctx.fillStyle = "rgba(200,162,255,0.08)"; ctx.fill();
    if (view.barW * (10_000 / D.res) > 6) { ctx.fillStyle = C.holders; for (const h of hv) { ctx.beginPath(); ctx.arc(xOf(h.t), hy(h.n), 1.8, 0, 7); ctx.fill(); } }
  }
  ctx.restore();
  if (holders.length < 2) {
    ctx.fillStyle = C.muted; ctx.font = "12px ui-sans-serif, system-ui, sans-serif"; ctx.textAlign = "center";
    ctx.fillText(holders.length ? "Sampling holders every 10s — the line grows while this page is open" : "Loading holder count…", (L.plotL + L.plotR) / 2, (Hp.top + Hp.bot) / 2 + 8);
  }
  paneTitle(Hp, `Holders${holders.length ? ` · ${fmtInt(holders.at(-1).n)}` : ""}`);

  // ---- time axis
  const step = timeStep(res, bw);
  ctx.fillStyle = C.muted; ctx.font = "11px ui-sans-serif, system-ui, sans-serif"; ctx.textAlign = "center";
  const yT = L.H - 8;
  for (let t = Math.ceil(tFrom / step) * step; t <= tTo; t += step) {
    const x = xOf(t);
    if (x < L.plotL + 20 || x > L.plotR - 20) continue;
    ctx.fillText(fmtClock(t, step < 60_000), x, yT);
    ctx.strokeStyle = C.grid; ctx.lineWidth = 1;
    for (const p of L.panes) { ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, p.top); ctx.lineTo(Math.round(x) + 0.5, p.bot); ctx.stroke(); }
  }

  if (!D.bars.length) {
    ctx.fillStyle = C.muted; ctx.font = "14px ui-sans-serif, system-ui, sans-serif"; ctx.textAlign = "center";
    ctx.fillText(connected ? "No trades for this coin yet — candles appear with the first trade" : "Connecting…", (L.plotL + L.plotR) / 2, (P.top + P.bot) / 2);
  }

  // ---- crosshair
  if (mouse && !drag && mouse.x >= L.plotL && mouse.x <= L.plotR) {
    const t = Math.floor(tAt(mouse.x) / res) * res;
    const x = xOf(t) + bw / 2;
    ctx.strokeStyle = "rgba(238,240,244,0.35)"; ctx.lineWidth = 1; ctx.setLineDash([2, 3]);
    ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, L.panes[0].top); ctx.lineTo(Math.round(x) + 0.5, L.panes.at(-1).bot); ctx.stroke();
    if (mouse.y >= P.top && mouse.y <= P.bot) {
      ctx.beginPath(); ctx.moveTo(L.plotL, Math.round(mouse.y) + 0.5); ctx.lineTo(L.plotR, Math.round(mouse.y) + 0.5); ctx.stroke();
      ctx.setLineDash([]);
      const v = lo + ((P.bot - 18 - mouse.y) / (P.h - 36)) * (hi - lo);
      axisTag(mouse.y, fmtVal(v), "#4a4f5c");
    }
    ctx.setLineDash([]);
  }
}

// ---- drawing helpers
function paneFrame(p, ticks, yf, fmt) {
  ctx.fillStyle = "rgba(255,255,255,0.012)";
  ctx.fillRect(L.plotL, p.top, L.plotR - L.plotL, p.h);
  ctx.strokeStyle = C.border; ctx.lineWidth = 1;
  ctx.strokeRect(L.plotL + 0.5, p.top + 0.5, L.plotR - L.plotL - 1, p.h - 1);
  if (!yf) return;
  ctx.font = "11px ui-sans-serif, system-ui, sans-serif"; ctx.textAlign = "left"; ctx.fillStyle = C.muted;
  for (const v of ticks) {
    const y = yf(v);
    if (y < p.top + 14 || y > p.bot - 4) continue;
    ctx.strokeStyle = C.grid; ctx.beginPath(); ctx.moveTo(L.plotL, Math.round(y) + 0.5); ctx.lineTo(L.plotR, Math.round(y) + 0.5); ctx.stroke();
    ctx.fillText(fmt(v), L.plotR + 8, y + 4);
  }
}
function paneTitle(p, text) {
  ctx.font = "600 11.5px ui-sans-serif, system-ui, sans-serif"; ctx.textAlign = "left";
  const w = ctx.measureText(text).width;
  ctx.fillStyle = "rgba(18,21,28,0.85)"; ctx.fillRect(L.plotL + 1, p.top + 1, w + 16, 18);
  ctx.fillStyle = C.muted; ctx.fillText(text, L.plotL + 8, p.top + 14);
}
function axisLabel(p, text) {
  ctx.font = "11px ui-sans-serif, system-ui, sans-serif"; ctx.textAlign = "left"; ctx.fillStyle = C.muted;
  ctx.fillText(text, L.plotR + 8, p.top + 14);
}
function axisTag(y, text, col) {
  ctx.font = "600 11px ui-sans-serif, system-ui, sans-serif"; ctx.textAlign = "left";
  ctx.fillStyle = col; ctx.fillRect(L.plotR + 2, y - 9, AXIS_W - 4, 18);
  ctx.fillStyle = "#fff"; ctx.fillText(text, L.plotR + 7, y + 4);
}
function dashedV(x, top, bot, col) {
  ctx.strokeStyle = col; ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, top); ctx.lineTo(Math.round(x) + 0.5, bot); ctx.stroke(); ctx.setLineDash([]);
}
function clip(p) { ctx.beginPath(); ctx.rect(L.plotL, p.top, L.plotR - L.plotL, p.h); ctx.clip(); }

function niceStepUp(x) {
  const mag = 10 ** Math.floor(Math.log10(x)), f = x / mag;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * mag;
}
function cellFmt(v) { return v >= 1000 ? fmtCompact(v) : v >= 10 ? v.toFixed(0) : v >= 0.05 ? v.toFixed(1) : v > 0 ? "<.1" : "0"; }
function niceTicks(lo, hi, n) {
  const span = hi - lo;
  if (!(span > 0)) return [lo];
  const raw = span / n, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
  const step = (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * mag;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(+v.toPrecision(12));
  return out;
}
function timeStep(res, bw) {
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400].map((s) => s * 1000);
  const minMs = (110 / bw) * res;
  return steps.find((s) => s >= minMs && s % Math.min(res, 60_000) === 0) || steps.at(-1);
}

// ---------------------------------------------------------------- interaction
cv.addEventListener("wheel", (e) => {
  if (!D) return;
  e.preventDefault();
  const r = cv.getBoundingClientRect(), mx = e.clientX - r.left;
  const tc = tAt(mx);
  view.barW = Math.min(160, Math.max(1.5, view.barW * Math.exp(-e.deltaY * 0.0015)));
  if (!view.live) view.end = tc + ((L.plotR - mx) / view.barW) * D.res;
  drawDirty = true;
}, { passive: false });
cv.addEventListener("pointerdown", (e) => {
  if (!D) return;
  drag = { x: e.clientX, end: view.end, moved: false };
  cv.setPointerCapture(e.pointerId);
});
cv.addEventListener("pointermove", (e) => {
  const r = cv.getBoundingClientRect();
  mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
  if (drag) {
    const dx = e.clientX - drag.x;
    if (Math.abs(dx) > 2) drag.moved = true;
    if (drag.moved) {
      view.end = Math.min(liveEnd(), drag.end - (dx / view.barW) * D.res);
      view.live = view.end >= liveEnd() - D.res;
      $("liveBtn").hidden = view.live;
      cv.classList.add("grab");
    }
    hideTip();
  } else hoverAt(e);
  drawDirty = true;
});
cv.addEventListener("pointerup", () => { drag = null; cv.classList.remove("grab"); });
cv.addEventListener("pointerleave", () => { mouse = null; hideTip(); drawDirty = true; });
cv.addEventListener("dblclick", () => { view.barW = defaultBarW(); goLive(); });

function hoverAt(e) {
  if (!D || !L || !mouse) return;
  if (mouse.x < L.plotL || mouse.x > L.plotR) return hideTip();
  const t = Math.floor(tAt(mouse.x) / D.res) * D.res;
  const b = D.byT.get(t);
  const h = holderAt(t + D.res);
  let html = `<div><b>${fmtClock(t, D.res < 60_000)}</b> <span class="k">· ${resLabel()} block</span></div>`;
  if (b) {
    const chg = b.o ? ((b.c - b.o) / b.o) * 100 : 0;
    html += `<div class="line"><span class="k">Open</span><span>${fmtVal(b.o)}</span></div>
      <div class="line"><span class="k">High</span><span>${fmtVal(b.h)}</span></div>
      <div class="line"><span class="k">Low</span><span>${fmtVal(b.l)}</span></div>
      <div class="line"><span class="k">Close</span><span style="color:${chg >= 0 ? C.up : C.down}">${fmtVal(b.c)} (${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%)</span></div>`;
    if (b.src === "own") {
      html += `<div class="line"><span class="k"><i class="sw buy"></i> ${realOnly ? "Real buys" : "Buys"}</span><span>${fmtInt(b.buys)} · ${fmtMoney(b.buyVol)}</span></div>
        <div class="line"><span class="k"><i class="sw sell"></i> ${realOnly ? "Real sells" : "Sells"}</span><span>${fmtInt(b.sells)} · ${fmtMoney(b.sellVol)}</span></div>
        <div class="line"><span class="k">Delta</span><span style="color:${b.buyVol >= b.sellVol ? C.buy : C.sell}">${b.buyVol >= b.sellVol ? "+" : "−"}${fmtMoney(Math.abs(b.buyVol - b.sellVol))}</span></div>
        <div class="line"><span class="k">Real volume</span><span>${b.raw ? Math.round(((b.rb + b.rs) / b.raw) * 100) : 0}% · bots ${fmtMoney(b.botVol)}</span></div>
        <div class="line"><span class="k">Real trades</span><span>${fmtInt(b.rbn + b.rsn)} of ${fmtInt(b.rawBuyN + b.rawSellN)}</span></div>`;
      html += footprintRowTip(t);
    } else html += `<div class="line"><span class="k">Volume</span><span>${fmtMoney(b.vol)}</span></div><div class="k">GMGN candle (before this server's trade history)</div>`;
  } else html += `<div class="k">No trades in this block</div>`;
  if (h) html += `<div class="line"><span class="k">Holders</span><span>${fmtInt(h.n)}</span></div>`;
  showTip(e, html);
}
// the footprint row under the mouse
function footprintRowTip(t) {
  const blk = mode === "flow" && FP?.blocks.get(t);
  const P = L.pane.price;
  if (!blk || !PY || mouse.y < P.top || mouse.y > P.bot) return "";
  const v = PY.lo + ((P.bot - 18 - mouse.y) / (P.h - 36)) * (PY.hi - PY.lo);
  const k = FP.rowOf(v), c = blk.rows.get(k);
  const range = `${fmtVal(k * FP.rowStep, FP.rowStep)} – ${fmtVal((k + 1) * FP.rowStep, FP.rowStep)}`;
  if (!c) return `<div class="k" style="margin-top:6px">Row ${range}: no trades</div>`;
  return `<div style="margin-top:6px"><b>Row ${range}</b>${k === blk.poc ? ' <span class="rt">most traded</span>' : ""}</div>
    <div class="line"><span class="k"><i class="sw buy"></i> Buys here</span><span>${fmtInt(c.nb)} · ${fmtMoney(c.buy)}</span></div>
    <div class="line"><span class="k"><i class="sw sell"></i> Sells here</span><span>${fmtInt(c.ns)} · ${fmtMoney(c.sell)}</span></div>`;
}
function holderAt(t) {
  let best = null;
  for (const h of holders) { if (h.t <= t) best = h; else break; }
  return best && t - best.t < 60_000 ? best : null;
}

function showTip(e, html) {
  tip.innerHTML = html; tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let x = e.clientX + 16, y = e.clientY + 16;
  if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 16;
  if (y + r.height > innerHeight - 8) y = e.clientY - r.height - 16;
  tip.style.left = `${x}px`; tip.style.top = `${y}px`;
}
function hideTip() { tip.hidden = true; }

// ---------------------------------------------------------------- KPIs
function renderKpis() {
  const last = [...trades].reverse().find((t) => priceSol(t) != null);
  if (last) {
    const p = priceSol(last);
    $("kPrice").textContent = usd() ? `$${fmtPrice(p * solUsd)}` : `${fmtPrice(p)} SOL`;
    $("kPriceSol").textContent = `${fmtPrice(p)} SOL${usd() ? ` · SOL $${solUsd.toFixed(2)}` : ""}`;
    $("kMc").textContent = usd() ? `$${fmtCompact(p * solUsd * supply())}` : `${fmtCompact(p * supply())} SOL`;
    $("kMcSub").textContent = `supply ${fmtCompact(supply())}`;
  }
  if (holders.length) {
    const n = holders.at(-1).n, first = holders[0];
    $("kHolders").textContent = fmtInt(n);
    const d = n - first.n;
    $("kHoldersSub").textContent = holders.length > 1 ? `${d >= 0 ? "+" : ""}${fmtInt(d)} since ${fmtClock(first.t, false)}` : "sampled every 10s";
  }
  const cut = Date.now() - 5 * 60_000;
  const ft = flowTrades().filter((t) => t.t >= cut);
  const buys = ft.filter((t) => t.buy), sells = ft.filter((t) => !t.buy);
  const sum = (a) => a.reduce((s, t) => s + t.sol, 0);
  $("kTx").textContent = fmtInt(ft.length);
  $("kTxSub").textContent = `${fmtInt(buys.length)} buys · ${fmtInt(sells.length)} sells${realOnly ? " · real only" : ""}`;
  const net = sum(buys) - sum(sells);
  $("kNet").textContent = `${net >= 0 ? "+" : "−"}${fmtSol(Math.abs(net))} SOL`;
  $("kNet").style.color = net >= 0 ? C.buy : C.sell;
  $("kNetSub").textContent = `${fmtSol(sum(buys))} in · ${fmtSol(sum(sells))} out${realOnly ? " · real flow" : ""}`;
  const rp = realPct(cut, Date.now() + 1);
  if (rp) {
    $("kReal").textContent = `${Math.round(rp.sol * 100)}% of SOL`;
    $("kReal").style.color = rp.sol >= 0.6 ? C.up : rp.sol >= 0.3 ? "#fbb315" : C.down;
    // biggest bot type in the window, by raw trades
    const by = {};
    for (const t of trades) { if (t.t < cut) continue; const r = CL.reasonById.get(t.id); if (r) by[r] = (by[r] || 0) + 1; }
    const top = Object.entries(by).sort((a, b) => b[1] - a[1])[0];
    $("kRealSub").textContent = `${Math.round(rp.count * 100)}% of trades${top ? ` · most bots: ${REASON_SHORT[top[0]]}` : ""}`;
  } else { $("kReal").textContent = "–"; $("kRealSub").textContent = "no trades in 5m"; }

  const g = gm[resKey];
  const covered = Math.round((Date.now() - coverFrom) / 60_000);
  $("note").textContent = `Candles, volume, transactions and order flow come from this server's own feed of every pump.fun / PumpSwap trade` +
    ` (covering the last ${covered < historyMin ? `${covered < 1 ? "<1" : covered} min, since the server started` : `${historyMin} min`}).` +
    (GM[resKey] ? ` Older candles: GMGN${g?.error ? ` (unavailable: ${g.error})` : ""}.` : " 1s candles exist only for that live window.") +
    ` Holders: GMGN holder count, sampled every 10s while this page is open. Drag to pan, scroll to zoom, double-click to reset.`;
}
setInterval(() => { if (D) renderKpis(); }, 2000);

function renderStatus() {
  const ok = connected && Date.now() - lastMsgAt < 5000;
  $("status").className = "status " + (ok ? "ok" : connected ? "" : "bad");
  $("statusText").textContent = ok ? `live · ${fmtInt(trades.length)} trades in memory` : connected ? "waiting…" : "disconnected — retrying";
}
setInterval(renderStatus, 1000);

// ---------------------------------------------------------------- trade list
const FEED_ROWS = 200;
function renderFeed(rebuild, fresh) {
  const list = $("flist");
  if (rebuild) {
    list.replaceChildren(...trades.slice(-FEED_ROWS).reverse().map((t) => feedRow(t, false)));
  } else if (fresh?.length) {
    const keep = list.scrollTop > 0, before = list.scrollHeight;
    list.prepend(...[...fresh].sort((a, b) => b.t - a.t || b.id - a.id).map((t) => feedRow(t, true)));
    while (list.children.length > FEED_ROWS) list.lastChild.remove();
    if (keep) list.scrollTop += list.scrollHeight - before;
  }
  $("fempty").hidden = list.children.length > 0;
  $("feedSub").textContent = `newest first · ${fmtInt(trades.length)} trades in the last ${historyMin} min`;
}
function feedRow(t, isNew) {
  const el = document.createElement("div");
  el.className = `ftr${isNew ? " new" : ""}${t.sol >= 5 ? " big" : ""}`;
  const p = priceSol(t);
  el.dataset.id = t.id;
  el.innerHTML = `
    <span class="time">${fmtClock(t.t, true)}</span>
    <span class="side ${t.buy ? "buy" : "sell"}">${t.buy ? "Buy" : "Sell"}</span>
    <span class="fsol">${fmtSol(t.sol)}<span class="rt" hidden></span></span>
    <span class="fpx">${p == null ? "–" : fmtVal(fromSol(p))}</span>
    <a class="fwallet" target="_blank" rel="noopener" href="https://gmgn.ai/sol/address/${t.user}">${t.user.slice(0, 4)}…${t.user.slice(-4)}</a>
    <a class="ext" target="_blank" rel="noopener" href="https://solscan.io/tx/${t.sig}" aria-label="View transaction on Solscan">↗</a>`;
  tagRow(el, t.id);
  return el;
}
const REASON_SHORT = { roundtrip: "RT", dust: "dust", wash: "wash", sandwich: "sandw", bundle: "bundle", hfbot: "HF" };
function tagRow(el, id) {
  const r = CL?.reasonById.get(id);
  const tag = el.querySelector(".rt");
  el.classList.toggle("bot", !!r);
  tag.hidden = !r;
  if (r) { tag.textContent = REASON_SHORT[r]; tag.title = RealFlow.REASONS[r]; }
}
// labels change as the classifier sees more trades (a wallet can turn out to be a wash wallet)
function retagFeed() {
  for (const el of $("flist").children) tagRow(el, Number(el.dataset.id));
}

// ---------------------------------------------------------------- format
function resLabel() { return { 1: "1s", 30: "30s", 60: "60s", 360: "6m" }[resKey]; }
function short(m) { return `${m.slice(0, 4)}…${m.slice(-4)}`; }
function fmtVal(v, step) {
  if (v == null || !isFinite(v)) return "–";
  const cur = usd() ? "$" : "";
  const suf = usd() ? "" : " SOL";
  return unit === "mc" ? `${cur}${fmtCompact(v, step)}${suf}` : `${cur}${fmtPrice(v, step)}${suf}`;
}
function fmtMoney(v) { return usd() ? `$${fmtCompact(v)}` : `${fmtSol(v)} SOL`; }
// step (optional): axis tick spacing; adds decimals until neighbouring ticks differ
function fmtCompact(v, step) {
  const a = Math.abs(v) * 1.0000001; // 999,999,999.99 -> "1.00B", not "1000.00M"
  const [div, suf] = a >= 1e9 ? [1e9, "B"] : a >= 1e6 ? [1e6, "M"] : a >= 1e3 ? [1e3, "K"] : [1, ""];
  if (!div || (div === 1 && a < 1)) return fmtPrice(v, step);
  let d = div === 1 ? (a >= 100 ? 0 : 2) : div === 1e3 ? (a >= 1e5 ? 0 : 1) : 2;
  if (step > 0) d = Math.min(6, Math.max(d, Math.ceil(-Math.log10(step / div))));
  return (v / div).toFixed(d) + suf;
}
const SUB = "₀₁₂₃₄₅₆₇₈₉";
function fmtPrice(v, step) {
  if (!v) return "0";
  // significant digits: 4, or more when axis ticks are closer together than that shows
  const sig = step > 0 ? Math.min(8, Math.max(4, Math.ceil(Math.log10(Math.abs(v) / step)) + 1)) : 4;
  if (v >= 1) return v.toFixed(Math.max(v >= 100 ? 2 : 4, step > 0 ? Math.ceil(-Math.log10(step)) : 0));
  const zeros = Math.floor(-Math.log10(v)); // zeros right after "0."
  if (zeros < 4) return v.toPrecision(sig);
  const digits = String(Math.round(v * 10 ** (zeros + sig)));
  return `0.0${String(zeros).split("").map((d) => SUB[d]).join("")}${digits.slice(0, sig)}`;
}
function fmtClock(t, secs) {
  const d = new Date(t);
  return d.toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", ...(secs ? { second: "2-digit" } : {}) });
}
function fmtAgo(ms) { const s = Math.round(ms / 1000); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`; }
function fmtInt(n) { return Number(n).toLocaleString(); }
function fmtSol(s) { return s >= 100 ? s.toFixed(0) : s >= 1 ? s.toFixed(2) : s >= 0.001 ? s.toFixed(3) : s > 0 ? "<0.001" : "0"; }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]); }

// ---------------------------------------------------------------- start
connect();
loadGmgn();
requestAnimationFrame(frame);
