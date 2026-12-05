const ROW_H = 48;
const $ = (id) => document.getElementById(id);
const rowsEl = $("rows");
const tip = $("tip");

let windowSec = 1;
let rankReal = false; // rank by real transactions (bots removed) instead of all transactions
// only coins created on pump.fun (the server filters; shared with the flow map and alerts.js)
let pumpOnly = localStorage.getItem("originFilter") === "pump";
// Opportunity filter: pump.fun coins with a crowd of traders, trending up over 5 minutes, with one
// big red candle recently (a dip in an uptrend). The server filters (it implies "Made on
// pump.fun"); remembered across reloads.
let oppOn = localStorage.getItem("boardFilter") === "opp";
const boardMode = () => (oppOn ? "opp" : pumpOnly ? "pump" : "all");
let paused = false;
let last = null;
const rowEls = new Map(); // mint -> element
const metaCache = {};

// ---------------------------------------------------------------- controls
$("windows").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-w]");
  if (!b) return;
  windowSec = Number(b.dataset.w);
  for (const x of $("windows").children) x.setAttribute("aria-checked", String(x === b));
  if (last) render(last);
});
const togglePause = () => {
  paused = !paused;
  $("pause").setAttribute("aria-pressed", String(paused));
  $("pause").textContent = paused ? "Paused — resume" : "Pause";
  if (!paused && last) render(last);
};
$("pause").addEventListener("click", togglePause);
$("rank").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-v]");
  if (!b) return;
  rankReal = b.dataset.v === "real";
  for (const x of $("rank").children) x.setAttribute("aria-checked", String(x === b));
  $("thTx").textContent = rankReal ? "Real tx" : "Tx";
  if (last) render(last);
});
for (const x of $("origin").children) x.setAttribute("aria-checked", String((x.dataset.v === "pump") === pumpOnly));
$("origin").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-v]");
  if (!b || (b.dataset.v === "pump") === pumpOnly) return;
  pumpOnly = b.dataset.v === "pump";
  localStorage.setItem("originFilter", pumpOnly ? "pump" : "all");
  for (const x of $("origin").children) x.setAttribute("aria-checked", String(x === b));
  connect(); // the server ranks the filtered coins, so reconnect with the new filter
  window.dispatchEvent(new Event("originchange"));
});
const syncOpp = () => {
  $("opp").setAttribute("aria-pressed", String(oppOn));
  $("origin").classList.toggle("locked", oppOn); // the filter always uses pump.fun coins
  $("origin").title = oppOn ? "The Opportunity filter only shows coins made on pump.fun" : "";
  $("oppNote").hidden = !oppOn;
  $("empty").textContent = "Waiting for trades…";
};
syncOpp();
$("opp").addEventListener("click", () => {
  oppOn = !oppOn;
  localStorage.setItem("boardFilter", oppOn ? "opp" : "all");
  syncOpp();
  rowsEl.replaceChildren(); rowEls.clear(); // don't animate from the other list
  connect();
});
document.addEventListener("keydown", (e) => {
  if (e.code === "Space" && e.target === document.body) { e.preventDefault(); togglePause(); }
});

// ---------------------------------------------------------------- stream
let es;
function connect() {
  es?.close();
  es = new EventSource(oppOn ? "/stream?filter=opp" : pumpOnly ? "/stream?origin=pump" : "/stream");
  es.onmessage = (m) => {
    const snap = JSON.parse(m.data);
    if ((snap.mode || (snap.pumpOnly ? "pump" : "all")) !== boardMode()) return; // from before the switch
    Object.assign(metaCache, snap.meta);
    last = snap;
    renderStatus(snap.status);
    if (!paused) render(snap);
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

// ---------------------------------------------------------------- render
function render(snap) {
  const win = snap.windows[windowSec];
  if (!win) return;
  const w = { ...win, rows: rankReal ? win.rowsReal || win.rows : win.rows };
  const label = windowSec === 1 ? "last 1s" : `last ${windowSec}s`;
  $("kTxLabel").textContent = `Transactions · ${label}`;
  $("kTx").textContent = fmtInt(w.tx);
  $("kCoins").textContent = fmtInt(w.coins);
  const top = w.rows[0];
  const kTop = $("kTop");
  kTop.textContent = top ? `${name(top.mint)} · ${top.tx} tx` : "–";
  if (top) { kTop.href = tokenUrl(top.mint); kTop.target = "_blank"; } else kTop.removeAttribute("href");

  renderTimeline(snap.totals);
  renderOpp(snap.opp, w.rows.length);

  $("empty").hidden = w.rows.length > 0;
  rowsEl.style.height = `${w.rows.length * ROW_H}px`;
  const max = Math.max(1, ...w.rows.map((r) => r.tx));
  const live = new Set();

  w.rows.forEach((r, i) => {
    live.add(r.mint);
    let el = rowEls.get(r.mint);
    if (!el) {
      el = makeRow(r.mint);
      el.classList.add("enter");
      el.style.transform = `translateY(${i * ROW_H}px)`;
      rowsEl.appendChild(el);
      rowEls.set(r.mint, el);
      requestAnimationFrame(() => el.classList.remove("enter"));
    }
    el._data = r;
    el.style.transform = `translateY(${i * ROW_H}px)`;
    const m = metaCache[r.mint];
    el.querySelector(".rank").textContent = i + 1;
    const sym = el.querySelector(".sym");
    sym.firstChild.textContent = name(r.mint);
    sym.title = m?.name || r.mint;
    el.querySelector(".venue").textContent = r.venue === "pumpswap" ? "PumpSwap" : "pump.fun";
    // Opportunity filter: matching now, or held (stopped matching; faded, with the reason)
    const oi = oppOn ? snap.opp?.coins?.[r.mint] : null;
    el._opp = oi;
    el.classList.toggle("held", !!oi && !oi.live);
    const otag = el.querySelector(".otag");
    otag.textContent = !oi ? "" : oi.live ? `matching · ${redTag(oi, snap.now)}` : `${oi.why} · ${fmtAgo(snap.now - oi.last)} ago`;
    otag.className = `otag ${oi ? (oi.live ? "live" : "off") : ""}`;
    const img = el.querySelector("img");
    if (m?.image && img.dataset.src !== m.image) { img.dataset.src = m.image; img.src = m.image; img.hidden = false; el.querySelector(".ph").hidden = true; }

    const bar = el.querySelector(".bar");
    bar.style.width = `${(r.tx / max) * 100}%`;
    const [bi, si] = bar.children;
    bi.style.flexGrow = r.buys;
    si.style.flexGrow = r.sells;
    bi.style.display = r.buys ? "" : "none";
    si.style.display = r.sells ? "" : "none";
    bi.classList.toggle("solo", !r.sells);
    si.classList.toggle("solo", !r.buys);

    el.querySelector(".tx").textContent = fmtInt(r.tx);
    el.querySelector(".tr").textContent = fmtInt(r.traders);
    el.querySelector(".sol").textContent = fmtSol(r.sol);
    if (rankReal) el.querySelector(".tx").textContent = fmtInt(r.realTx);
    const pill = el.querySelector(".real");
    const pct = realPctOf(r);
    pill.textContent = pct === undefined ? "–" : pct == null ? "…" : `${Math.round(pct * 100)}%`;
    pill.title = pct === undefined ? "No SOL volume (not a SOL pair)" : "Share of this coin's SOL volume that is real demand, not bots";
    pill.className = `real ${pct == null ? "" : pct >= 0.6 ? "hi" : pct >= 0.3 ? "mid" : "lo"}`;
    const risk = snap.risk?.[r.mint];
    el._risk = risk;
    const dp = el.querySelector(".dump");
    const lvl = riskLevel(risk);
    dp.textContent = risk?.top10 ? `${Math.round(risk.top10.drop * 100)}%` : risk?.wait === "failed" ? "?" : "…";
    dp.className = `dump ${lvl || "wait"}`;
    const mc = snap.mcChg?.[r.mint];
    el._mc = mc;
    for (const w of [1, 5, 60]) {
      const c = el.querySelector(`.c${w}`), v = mc?.chg[w];
      c.textContent = v == null ? "…" : fmtChg(v);
      c.className = `chg c${w} ${v == null ? "wait" : v > 0.0005 ? "up" : v < -0.0005 ? "down" : ""} ${mc?.src[w] === "gmgn" ? "gmgn" : ""}`;
    }
    drawSpark(el.querySelector(".spark"), snap.spark[r.mint] || []);
  });

  for (const [mint, el] of rowEls) {
    if (!live.has(mint)) { el.remove(); rowEls.delete(mint); }
  }
}

// the Opportunity filter's rule, how many coins pass it, and why the list may be empty
function renderOpp(o, shown) {
  if (!oppOn || !o) return;
  const rule = `Made on pump.fun · <b>${fmtInt(o.minTraders)}+ traders</b> in the last 60s · <b>MC 5m above 0</b> · a <b>${fmtCandle(o.candleSec)} red candle of ${Math.round(o.redPct * 100)}%+</b> in the last ${o.redMin} min`;
  const warm = o.warmIn > 0 ? ` · 5m change needs 5 min of server history (<b>${Math.ceil(o.warmIn / 60)} min</b> left)` : "";
  const held = o.held ? ` · <b>${fmtInt(o.held)}</b> stopped matching, kept ${o.holdMin} min (faded)` : "";
  $("oppNote").innerHTML = `${rule}${warm} · <b>${fmtInt(o.n)}</b> matching now${held}`;
  $("empty").textContent = o.warmIn > 0 ? "Warming up: the 5 minute market cap change isn't ready yet."
    : `No busy pump.fun coin is up over 5 minutes with a big red candle right now (or in the last ${o.holdMin} min).`;
}

// "red −18% 2m ago": the biggest red candle (its start, so the age matches the chart's candle)
function redTag(oi, now) {
  return oi?.red ? `red ${Math.round(oi.red.chg * 100)}% ${fmtAgo(now - oi.red.t)} ago` : "";
}
const fmtCandle = (sec) => (sec % 60 ? `${sec}s` : `${sec / 60}m`);

function oppTip(oi) {
  if (!oi) return "";
  const t = last?.now || Date.now();
  return `<div class="k" style="margin-top:8px">Opportunity filter</div>
    <div class="line"><span class="k">Status</span><span>${oi.live ? "<b>matching now</b>" : `stopped matching: <b>${esc(oi.why)}</b>`}</span></div>
    <div class="line"><span class="k">First matched</span><span>${fmtAgo(t - oi.first)} ago</span></div>
    ${oi.live ? "" : `<div class="line"><span class="k">Last matched</span><span>${fmtAgo(t - oi.last)} ago · leaves the list ${last?.opp?.holdMin} min after</span></div>`}
    <div class="line"><span class="k">Last 60s</span><span>${fmtInt(oi.tx60)} tx · ${fmtInt(oi.traders60)} traders</span></div>
    <div class="line"><span class="k">MC 5m</span><span>${oi.chg5 == null ? "—" : `${oi.chg5 > 0 ? "+" : ""}${Math.round(oi.chg5 * 100)}%`}</span></div>
    <div class="line"><span class="k">Big red candle</span><span>${oi.red ? `${redTag(oi, t).slice(4)}${oi.reds > 1 ? ` (biggest of ${oi.reds})` : ""}` : "none in the window"}</span></div>`;
}
function fmtAgo(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s`;
}

function makeRow(mint) {
  const el = document.createElement("div");
  el.className = "row";
  el.innerHTML = `
    <span class="rank"></span>
    <span class="coin">
      <img alt="" hidden referrerpolicy="no-referrer"><span class="ph"></span>
      <span class="txt">
        <a class="sym" href="${tokenUrl(mint)}" target="_blank"><span></span></a>
        <span class="mint">${mint.slice(0, 4)}…${mint.slice(-5)}<span class="venue"></span><span class="otag"></span></span>
      </span>
    </span>
    <span class="bar"><i class="buy"></i><i class="sell"></i></span>
    <span class="v tx"></span>
    <span class="v tr"></span>
    <span class="v sol"></span>
    <span class="real" title="Share of this coin's SOL volume that is real demand, not bots (round trips, dust, wash wallets, sandwiches, bundles)"></span>
    <span class="dump"></span>
    <span class="chg c1"></span><span class="chg c5"></span><span class="chg c60"></span>
    <svg class="spark" viewBox="0 0 128 28" preserveAspectRatio="none" aria-hidden="true"><path></path><circle r="2"></circle></svg>`;
  el.querySelector("img").onerror = function () { this.hidden = true; el.querySelector(".ph").hidden = false; };
  // Clicking anywhere on the row opens the coin's page in a new tab (the name link does too).
  el.addEventListener("click", (e) => {
    if (e.target.closest("a")) return;
    openToken(mint);
  });
  el.addEventListener("mousemove", (e) => showRowTip(e, el._data, el._risk, el._mc, el._opp));
  el.addEventListener("mouseleave", hideTip);
  return el;
}

function drawSpark(svg, series) {
  const n = series.length;
  if (!n) return;
  const max = Math.max(1, ...series);
  const W = 128, H = 28, pad = 3;
  const x = (i) => (i / (n - 1)) * (W - pad * 2) + pad;
  const y = (v) => H - pad - (v / max) * (H - pad * 2);
  svg.querySelector("path").setAttribute("d", series.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(""));
  const c = svg.querySelector("circle");
  c.setAttribute("cx", x(n - 1));
  c.setAttribute("cy", y(series[n - 1]));
}

let tlBars = [];
function renderTimeline(totals) {
  const el = $("timeline");
  if (tlBars.length !== totals.length) {
    el.innerHTML = "";
    tlBars = totals.map((_, i) => {
      const b = document.createElement("div");
      b.className = "b";
      b.addEventListener("mousemove", (e) => {
        const v = b._v, ago = totals.length - 1 - i;
        showTip(e, `<b>${fmtInt(v)}</b> transactions<br><span class="k">${ago === 0 ? "current second (still filling)" : `${ago}s ago`}</span>`);
      });
      b.addEventListener("mouseleave", hideTip);
      el.appendChild(b);
      return b;
    });
  }
  const max = Math.max(1, ...totals);
  totals.forEach((v, i) => { tlBars[i]._v = v; tlBars[i].style.height = `${Math.max(2, (v / max) * 100)}%`; });
}

// ---------------------------------------------------------------- tooltip
function showRowTip(e, r, risk, mc, oi) {
  if (!r) return;
  const m = metaCache[r.mint];
  const pct = r.tx ? Math.round((r.buys / (r.buys + r.sells || 1)) * 100) : 0;
  showTip(e, `
    <div><b>${esc(m?.symbol || "")}</b> ${esc(m?.name || "")}</div>
    <div class="k" style="font-family:ui-monospace,monospace;font-size:11px;word-break:break-all;margin-bottom:6px">${r.mint}</div>
    <div class="line"><span class="k">Transactions</span><b>${fmtInt(r.tx)}</b></div>
    <div class="line"><span class="k"><i class="sw buy"></i> Buys</span><span>${fmtInt(r.buys)} (${pct}%)</span></div>
    <div class="line"><span class="k"><i class="sw sell"></i> Sells</span><span>${fmtInt(r.sells)}</span></div>
    <div class="line"><span class="k">Unique traders</span><span>${fmtInt(r.traders)}</span></div>
    <div class="line"><span class="k">SOL volume</span><span>${fmtSol(r.sol)}</span></div>
    <div class="line"><span class="k">Real flow</span><span>${realPctOf(r) === undefined ? "no SOL volume" : realPctOf(r) == null ? "classifying…" : `${Math.round(realPctOf(r) * 100)}% of SOL · ${fmtInt(r.realTx)} real tx`}</span></div>
    ${oppTip(oi)}
    ${mcTip(mc)}
    ${riskTip(risk)}
    <div class="k" style="margin-top:6px">Window: last ${windowSec}s · click: the coin's page in a new tab</div>`);
}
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

// ---------------------------------------------------------------- format
// real share of SOL volume, over the trades the server has classified (null: none yet)
function realPctOf(r) { return r.sol === 0 ? undefined : r.clsSol > 0 ? Math.min(1, r.realSol / r.clsSol) : null; }
function tokenUrl(mint) { return `/token/${mint}`; }
// token pages always open in a new tab, so the board keeps running
function openToken(mint) { window.open(tokenUrl(mint), "_blank"); }

// Dump risk (the token page's dump simulator, run on the server): how far the market cap
// falls if the top 10 holders, or the insiders, sell into the pool. Colour follows the top 10
// number shown: on small coins almost any top 10 exit is big, so the bands are wide.
function riskLevel(r) {
  if (!r?.top10) return null;
  const d = r.top10.drop;
  return d <= -0.8 ? "hi" : d <= -0.5 ? "mid" : "lo";
}
function riskTip(r) {
  const head = `<div class="k" style="margin-top:8px">Dump risk</div>`;
  if (!r) return "";
  if (!r.top10) {
    const why = {
      holders: last?.gmgnPaused ? `GMGN is rate-limited (${last.gmgnPaused}s left); holders load after that` : "loading holders from GMGN (a few coins per minute, in the background)",
      reserves: "waiting for a trade to read the pool",
      failed: "GMGN has no holders for this coin yet; retrying in 2 min",
    }[r.wait] || "…";
    return `${head}<div class="k">${why}</div>`;
  }
  const pc = (v) => (v === 0 ? "0%" : v < 0.001 ? "<0.1%" : `${(v * 100).toFixed(v >= 0.1 ? 0 : 1)}%`);
  const mc = r.mc ? `$${fmtCompact(r.mc)}` : `${fmtSol(r.mcSol)} SOL`;
  const line = (label, s) => `<div class="line"><span class="k">${label}</span><span>${pc(s.pct)} sold → <b>${Math.round(s.drop * 100)}%</b> · ${fmtSol(s.sol)} SOL</span></div>`;
  return `${head}
    <div class="line"><span class="k">Market cap now</span><span>${mc}</span></div>
    ${line("Top 10", r.top10)}
    ${r.ins.n ? line(`Insiders (${r.ins.n})`, r.ins) : `<div class="line"><span class="k">Insiders</span><span>none tagged in the top 100</span></div>`}
    <div class="line"><span class="k">Top holder</span><span>${pc(r.top1)} of supply</span></div>
    <div class="line"><span class="k">Absorbed by real buying in</span><span>${r.mins == null ? "∞ (no real buying)" : `${r.mins} min`} <span class="k">· ${fmtSol(r.rate)} SOL/min</span></span></div>
    <div class="k" style="font-size:11px">Holders from GMGN, ${Math.round(r.age / 1000)}s old, kept live with trades since</div>`;
}
// Market cap change (= price change, supply is fixed): live from our own trades, or from GMGN
// (dotted underline) for windows our trade history doesn't cover yet.
function fmtChg(v) {
  if (v >= 9) return `${(1 + v).toFixed(v >= 99 ? 0 : 1)}x`;
  const p = v * 100, a = Math.abs(p);
  return `${p > 0 ? "+" : p < 0 ? "−" : ""}${a < 10 ? a.toFixed(1) : Math.round(a)}%`;
}
function mcTip(mc) {
  const head = `<div class="k" style="margin-top:8px">Market cap change</div>`;
  if (!mc) return `${head}<div class="k">waiting for a trade to read the pool</div>`;
  const now = mc.mc ? `<div class="line"><span class="k">Market cap now</span><span>$${fmtCompact(mc.mc)}</span></div>` : "";
  const line = (w, label) => {
    const v = mc.chg[w];
    const how = mc.src[w] === "gmgn" ? ` <span class="k">· GMGN start price</span>` : mc.src[w] === "launch" ? ` <span class="k">· since launch</span>` : "";
    const why = mc.age != null && mc.age < w * 60_000 ? "younger than this; launched before the server started"
      : w === 60 ? "loading the start price from GMGN" : "not enough history yet";
    return `<div class="line"><span class="k">${label}</span><span>${v == null ? `<span class="k">${why}</span>` : `<b>${fmtChg(v)}</b>${how}`}</span></div>`;
  };
  return `${head}${now}${line(1, "1 min")}${line(5, "5 min")}${line(60, "1 hour")}`;
}
function fmtCompact(n) { return n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : n.toFixed(0); }
function name(mint) {
  const m = metaCache[mint];
  return m?.symbol ? m.symbol : `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}
function fmtInt(n) { return Number(n).toLocaleString(); }
function fmtSol(s) { return s >= 100 ? s.toFixed(0) : s >= 1 ? s.toFixed(2) : s >= 0.001 ? s.toFixed(3) : s > 0 ? "<0.001" : "0"; }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]); }
