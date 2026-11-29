// Dump risk on the token page: who holds the coin, where they bought it, and what the price
// does if they sell.
//   1. Holder P&L map  supply held by entry market cap; left of "now" is in profit
//   2. Dump simulator  market cap after the top holders (or one group) sell into the pool
//   3. Supply bar      who holds the supply: dev team, bundlers, snipers, bots, whales, ...
//
// Holders: GMGN's top 100 (balance, average cost, tags), refreshed every minute and kept live
// with this page's trades since. Without GMGN: only wallets seen trading in our own history.
// The simulator prices sells on the coin's own reserves (pump.fun curve or PumpSwap pool),
// read from the last trade.
//
// Uses token.js globals: MINT, trades, tradesVer, meta, solUsd, dec, supply, priceSol,
// ensureCL, botWallets, fmtCompact, fmtSol, fmtInt, fmtAgo, short, esc, showTip, hideTip, C.
(() => {
  const $ = (id) => document.getElementById(id);
  const CATS = [
    { k: "dev", label: "Dev team", col: "#ff6b6b", tip: "GMGN tags these wallets as the developer's team" },
    { k: "bundler", label: "Bundlers", col: "#ff9f43", tip: "bought in a bundle (several wallets in one block), usually the dev's own" },
    { k: "sniper", label: "Snipers / insiders", col: "#f7d046", tip: "bought in the first blocks, or flagged as insider (rat) traders" },
    { k: "bot", label: "Bots", col: "#9aa0ad", tip: "high-frequency or wash/round-trip wallets (our real-flow classifier)" },
    { k: "fresh", label: "Fresh wallets", col: "#c8a2ff", tip: "new wallets with no trading history: often the same person splitting a bag" },
    { k: "whale", label: "Whales ≥1%", col: "#3d9bff", tip: "other wallets holding 1% of supply or more" },
    { k: "other", label: "Other holders", col: "#4fc3b5", tip: "the rest of the holders we can see" },
    { k: "pool", label: "Pool / curve", col: "#2b3a57", tip: "tokens sitting in the liquidity pool or bonding curve: not a holder, nobody can dump these" },
    { k: "rest", label: "Not seen", col: "#262a33", tip: "small holders outside GMGN's top 100 (or, without GMGN, wallets that did not trade in our history)" },
  ];
  const CAT = Object.fromEntries(CATS.map((c) => [c.k, c]));
  const HOLDER_CATS = CATS.filter((c) => c.k !== "pool" && c.k !== "rest");
  // pump.fun curve: virtual token reserves minus real ones (tokens the curve never holds)
  const PUMP_VIRTUAL_EXTRA = 279_900_000;
  const FEE = { pump: 0.0125, pumpswap: 0.003 };

  let snap = null; // GMGN holders {at, list}
  let snapErr = "";
  let M = null; // model
  let builtVer = -1, builtAt = 0;
  let group = "top10", customN = 10;
  let pnlHover = null, simHover = null;
  let PL = null, SL = null; // last layouts, for hover

  // ---------------------------------------------------------------- data
  async function load() {
    let next = 60_000;
    try {
      const r = await fetch(`/api/holders?mint=${encodeURIComponent(MINT)}`);
      if (r.status === 404) throw new Error("the server is running an older version: restart it (npm start)");
      const j = await r.json();
      if (j.list?.length) snap = j;
      snapErr = j.error || j.stale || "";
      if (j.error) next = 30_000;
    } catch (e) { snapErr = String(e.message || e); next = 30_000; }
    builtVer = -1;
    setTimeout(load, next);
  }
  load();

  // USD per SOL: the server's price, else implied by GMGN's holder values
  function usdPerSol() {
    if (solUsd > 0) return solUsd;
    const h = snap?.list?.find((x) => x.val > 0 && x.bal > 0 && !x.pool);
    const lastP = lastPriced(snap?.at);
    return h && lastP ? h.val / h.bal / priceSol(lastP) : null;
  }
  function lastPriced(before = Infinity) {
    for (let i = trades.length - 1; i >= 0; i--) if (trades[i].t <= before && priceSol(trades[i]) != null) return trades[i];
    return null;
  }
  function lastReserves() {
    for (let i = trades.length - 1; i >= 0; i--) if (trades[i].rs > 0 && trades[i].rt > 0) return trades[i];
    return null;
  }

  function build() {
    const d = 10 ** dec(), sup = supply();
    const last = lastPriced();
    const qf = usdPerSol(); // quote: USD when we know it, else SOL
    const q = qf ? { f: qf, usd: true } : { f: 1, usd: false };
    const nowPrice = last ? priceSol(last) * q.f : null; // quote per token
    const res = lastReserves();
    const cl = ensureCL();
    const bots = new Set([...botWallets, ...cl.botUsers.keys()]);
    const wallets = new Map();
    let source = "trades";
    if (snap?.list?.length) {
      source = "gmgn";
      for (const h of snap.list) {
        wallets.set(h.a, { ...h, cost: h.cost * (q.usd ? 1 : 1 / (usdPerSol() || Infinity)) || 0 });
      }
      // keep it live: apply our trades since the snapshot
      const pools = snap.list.filter((h) => h.pool);
      const pool = pools.length === 1 ? wallets.get(pools[0].a) : null;
      for (const t of trades) {
        if (t.t <= snap.at) continue;
        applyTrade(wallets, t, d, q);
        if (pool && t.tok > 0) pool.bal = Math.max(0, pool.bal + (t.buy ? -1 : 1) * (t.tok / d));
      }
    } else {
      for (const t of trades) applyTrade(wallets, t, d, q);
      // pool tokens from the reserves (the curve's virtual reserves include tokens it never holds)
      if (res) {
        const tok = res.rt / d - (res.venue === "pump" ? PUMP_VIRTUAL_EXTRA : 0);
        if (tok > 0) wallets.set("__pool", { a: "__pool", pool: true, bal: tok, tags: [], cost: 0 });
      }
    }
    const list = [];
    for (const w of wallets.values()) {
      if (!(w.bal > 0)) continue;
      w.pct = w.bal / sup;
      w.cat = catOf(w, bots);
      w.entry = w.cost > 0 ? w.cost * sup : 0; // entry market cap
      w.mult = w.cost > 0 && nowPrice ? nowPrice / w.cost : null;
      list.push(w);
    }
    list.sort((a, b) => b.bal - a.bal);
    M = { source, list, holders: list.filter((w) => !w.pool), q, nowPrice, nowMc: nowPrice ? nowPrice * sup : null, res, d, sup, at: Date.now() };
  }

  // a trade changes the wallet's balance and (for buys) its average cost
  function applyTrade(wallets, t, d, q) {
    const tok = t.tok / d;
    if (!(tok > 0)) return;
    let w = wallets.get(t.user);
    if (!w) {
      if (!t.buy) return; // sold tokens it got before our history: nothing known
      wallets.set(t.user, (w = { a: t.user, bal: 0, cost: 0, tags: [], bought: 0, soldTok: 0, live: true, since: t.t }));
    }
    if (t.buy) {
      const paid = t.sol * q.f;
      const base = w.cost > 0 ? w.cost * w.bal : 0;
      w.cost = w.bal > 0 && !(w.cost > 0) ? 0 : (base + paid) / (w.bal + tok); // unknown cost stays unknown
      w.bal += tok;
      w.bought = (w.bought || 0) + tok;
    } else {
      w.bal = Math.max(0, w.bal - tok);
      w.soldTok = (w.soldTok || 0) + tok;
    }
  }

  function catOf(w, bots) {
    if (w.pool) return "pool";
    const t = w.tags || [];
    if (t.includes("dev_team") || t.includes("dev") || t.includes("creator")) return "dev";
    if (t.includes("bundler")) return "bundler";
    if (t.includes("sniper") || t.includes("rat_trader") || t.includes("insider")) return "sniper";
    if (bots.has(w.a)) return "bot";
    if (w.fresh || t.includes("fresh_wallet")) return "fresh";
    if (w.pct >= 0.01) return "whale";
    return "other";
  }

  // ---------------------------------------------------------------- formatting
  const qMoney = (v) => (M?.q.usd ? `$${fmtCompact(v)}` : `${fmtSol(v)} SOL`);
  const pct = (v, dd) => (v === 0 ? "0%" : dd == null && Math.abs(v) < 0.0001 ? "<0.01%" : `${(v * 100).toFixed(dd ?? (v >= 0.1 ? 0 : v >= 0.01 ? 1 : 2))}%`);
  const mult = (m) => (m == null ? "–" : m >= 10 ? `${m.toFixed(0)}×` : `${m.toFixed(1)}×`);
  const signSol = (v) => `${v >= 0 ? "+" : "−"}${fmtSol(Math.abs(v))} SOL`;
  function wLine(w) {
    const tags = [CAT[w.cat].label, ...(w.tags || []).filter((x) => !["top_holder", "transfer_in"].includes(x))].filter((v, i, a) => a.indexOf(v) === i);
    return `<div class="line"><span class="mono">${esc(short(w.a))}</span><span>${pct(w.pct)} · ${w.entry ? qMoney(w.entry) : "cost ?"} · <b class="${w.mult >= 1 ? "pos" : w.mult ? "neg" : ""}">${mult(w.mult)}</b></span></div>` +
      `<div class="k" style="margin:-1px 0 4px;font-size:11px">${esc(tags.join(" · "))}${w.bought > 0 ? ` · sold ${pct(Math.min(1, (w.soldTok || 0) / w.bought))} of buys` : ""}${w.live ? " · seen live" : ""}</div>`;
  }

  // ---------------------------------------------------------------- canvas helpers
  function sizeCanvas(cv, h) {
    const dpr = window.devicePixelRatio || 1;
    const w = cv.parentElement.clientWidth;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      cv.style.width = `${w}px`; cv.style.height = `${h}px`;
    }
    const ctx = cv.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }
  const FONT = (px, wt = 400) => `${wt} ${px}px ui-sans-serif, system-ui, sans-serif`;
  function logTicks(lo, hi) {
    const out = [];
    for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) for (const m of [1, 2, 5]) { const v = m * 10 ** e; if (v >= lo && v <= hi) out.push(v); }
    return out;
  }
  function message(cv, h, text) {
    const { ctx, w } = sizeCanvas(cv, h);
    ctx.fillStyle = C.muted; ctx.font = FONT(13); ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(text, w / 2, h / 2);
  }

  // ---------------------------------------------------------------- 1. holder P&L map
  const PNL_H = 300;
  function drawPnl() {
    const cv = $("drPnl");
    const hs = M?.holders || [];
    if (!M?.nowMc) { $("pnlStats").innerHTML = ""; return message(cv, PNL_H, "Waiting for a trade to read the price…"); }
    const known = hs.filter((w) => w.entry > 0);
    const unknown = hs.filter((w) => !(w.entry > 0));
    if (!known.length && !unknown.length) { $("pnlStats").innerHTML = ""; return message(cv, PNL_H, snapErr ? `Holders unavailable (${snapErr}). Waiting for trades…` : "Loading holders…"); }
    const now = M.nowMc;

    // summary
    const sum = (a, f) => a.reduce((s, w) => s + f(w), 0);
    const prof = known.filter((w) => w.mult >= 1), loss = known.filter((w) => w.mult < 1), big = known.filter((w) => w.mult >= 5);
    const profPct = sum(prof, (w) => w.pct), lossPct = sum(loss, (w) => w.pct), unkPct = sum(unknown, (w) => w.pct);
    const avgMult = profPct ? sum(prof, (w) => w.pct * w.mult) / profPct : 0;
    const profitQ = sum(prof, (w) => w.bal * (M.nowPrice - w.cost));
    $("pnlStats").innerHTML =
      `<span>In profit <b class="pos">${pct(profPct)}</b> of supply · ${fmtInt(prof.length)} wallets · avg <b>${mult(avgMult)}</b></span>` +
      `<span class="${big.length ? "warn" : ""}">Up 5× or more <b>${pct(sum(big, (w) => w.pct))}</b></span>` +
      `<span>Profit on paper <b>${qMoney(profitQ)}</b></span>` +
      `<span>At a loss <b class="neg">${pct(lossPct)}</b> · ${fmtInt(loss.length)} wallets</span>` +
      (unknown.length ? `<span title="Holdings that came in by transfer, or wallets that bought before our history">Cost unknown <b>${pct(unkPct)}</b></span>` : "");

    const { ctx, w: W, h: H } = sizeCanvas(cv, PNL_H);
    const UNK_W = unknown.length ? 46 : 0;
    const L = { l: 12 + UNK_W + (UNK_W ? 10 : 0), r: W - 48, t: 30, b: H - 34 };
    const entries = known.map((w) => w.entry);
    let lo = Math.min(now / 20, ...entries) / 1.3, hi = Math.max(now * 3, ...entries) * 1.3;
    lo = Math.max(lo, now / 1e4); hi = Math.min(hi, now * 1e3);
    const X = (v) => L.l + ((Math.log(v) - Math.log(lo)) / (Math.log(hi) - Math.log(lo))) * (L.r - L.l);
    const NB = Math.max(16, Math.min(60, Math.floor((L.r - L.l) / 12)));
    const bins = Array.from({ length: NB }, (_, i) => ({ i, lo: lo * (hi / lo) ** (i / NB), hi: lo * (hi / lo) ** ((i + 1) / NB), by: {}, tot: 0, ws: [] }));
    for (const w of known) {
      const e = Math.min(hi * 0.9999, Math.max(lo, w.entry));
      const b = bins[Math.min(NB - 1, Math.floor((Math.log(e / lo) / Math.log(hi / lo)) * NB))];
      b.by[w.cat] = (b.by[w.cat] || 0) + w.pct; b.tot += w.pct; b.ws.push(w);
    }
    const unkBin = { unk: true, by: {}, tot: unkPct, ws: unknown };
    for (const w of unknown) unkBin.by[w.cat] = (unkBin.by[w.cat] || 0) + w.pct;
    const ymax = Math.max(0.005, unkPct, ...bins.map((b) => b.tot)) * 1.12;
    const Y = (v) => L.b - (v / ymax) * (L.b - L.t);

    // profit / loss zones
    const xn = X(now);
    ctx.fillStyle = "rgba(46,189,133,0.07)"; ctx.fillRect(L.l, L.t, xn - L.l, L.b - L.t);
    ctx.fillStyle = "rgba(246,70,93,0.07)"; ctx.fillRect(xn, L.t, L.r - xn, L.b - L.t);
    // y grid
    ctx.font = FONT(11); ctx.textBaseline = "middle"; ctx.textAlign = "left";
    const step = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2].find((s) => ymax / s <= 5) || 0.25;
    for (let v = step; v < ymax; v += step) {
      ctx.strokeStyle = C.grid; ctx.beginPath(); ctx.moveTo(L.l, Y(v) + 0.5); ctx.lineTo(L.r, Y(v) + 0.5); ctx.stroke();
      ctx.fillStyle = C.muted; ctx.fillText(pct(v), L.r + 6, Y(v));
    }
    // profit multiples: wallets that bought at a fifth of today's MC are up 5x
    ctx.setLineDash([2, 4]); ctx.textAlign = "center";
    for (const m of [2, 5, 10, 100]) {
      const v = now / m; if (v <= lo) continue;
      const x = X(v);
      ctx.strokeStyle = "rgba(46,189,133,0.35)"; ctx.beginPath(); ctx.moveTo(x + 0.5, L.t); ctx.lineTo(x + 0.5, L.b); ctx.stroke();
      ctx.fillStyle = "rgba(126,224,161,0.8)"; ctx.fillText(`${m}×`, x, L.t + 8);
    }
    ctx.setLineDash([]);
    // bars, stacked by group
    const drawStack = (b, x0, x1) => {
      let y = L.b;
      for (const c of HOLDER_CATS) {
        const v = b.by[c.k]; if (!v) continue;
        const h = (v / ymax) * (L.b - L.t);
        ctx.fillStyle = c.col; ctx.globalAlpha = pnlHover && pnlHover !== b ? 0.45 : 1;
        ctx.fillRect(x0, y - h, Math.max(1, x1 - x0), Math.max(1, h));
        y -= h;
      }
      ctx.globalAlpha = 1;
      if (pnlHover === b) { ctx.strokeStyle = C.text; ctx.lineWidth = 1; ctx.strokeRect(x0 - 0.5, y - 0.5, x1 - x0 + 1, L.b - y + 1); }
    };
    for (const b of bins) { if (!b.tot) continue; b.x0 = X(b.lo) + 1; b.x1 = X(b.hi) - 1; drawStack(b, b.x0, b.x1); }
    if (UNK_W) {
      unkBin.x0 = 12; unkBin.x1 = 12 + UNK_W;
      ctx.fillStyle = "rgba(255,255,255,0.03)"; ctx.fillRect(unkBin.x0 - 4, L.t, UNK_W + 8, L.b - L.t);
      drawStack(unkBin, unkBin.x0 + 6, unkBin.x1 - 6);
      ctx.fillStyle = C.muted; ctx.textAlign = "center"; ctx.fillText("cost ?", 12 + UNK_W / 2, L.b + 12);
    }
    // now line
    ctx.strokeStyle = C.text; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(xn, L.t - 6); ctx.lineTo(xn, L.b); ctx.stroke(); ctx.lineWidth = 1;
    const tag = `now ${qMoney(now)}`;
    ctx.font = FONT(11, 600); const tw = ctx.measureText(tag).width + 10;
    const tx = Math.min(L.r - tw, Math.max(L.l, xn - tw / 2));
    ctx.fillStyle = C.text; ctx.beginPath(); ctx.roundRect(tx, L.t - 24, tw, 16, 4); ctx.fill();
    ctx.fillStyle = "#0b0d12"; ctx.textAlign = "left"; ctx.fillText(tag, tx + 5, L.t - 16);
    ctx.font = FONT(11, 600);
    ctx.fillStyle = "#7ee0a1"; ctx.textAlign = "left"; if (xn - L.l > 150) ctx.fillText("◂ IN PROFIT", L.l + 4, L.t - 16);
    ctx.fillStyle = "#ff8a8f"; ctx.textAlign = "right"; if (L.r - xn > 130) ctx.fillText("AT A LOSS ▸", L.r - 4, L.t - 16);
    // x axis: entry market cap
    ctx.font = FONT(11); ctx.fillStyle = C.muted; ctx.textAlign = "center";
    let lastX = -1e9;
    for (const v of logTicks(lo, hi)) { const x = X(v); if (x - lastX < 46) continue; ctx.fillText(qMoney(v), x, L.b + 12); lastX = x; }
    ctx.fillText("market cap when they bought (average cost)", (L.l + L.r) / 2, L.b + 26);
    PL = { bins: UNK_W ? [unkBin, ...bins] : bins, L };
  }

  function pnlTip(e, b) {
    const ws = [...b.ws].sort((a, c) => c.pct - a.pct);
    const head = b.unk ? "<b>Cost unknown</b> <span class=k>(transferred in, or bought before our history)</span>" : `<b>Bought at ${qMoney(b.lo)} – ${qMoney(b.hi)} MC</b>`;
    showTip(e, `${head}<div class="line"><span class="k">Share of supply</span><span>${pct(b.tot)} · ${fmtInt(ws.length)} wallets</span></div>` +
      `<div style="margin-top:6px">${ws.slice(0, 7).map(wLine).join("")}</div>${ws.length > 7 ? `<div class="k">+${ws.length - 7} more</div>` : ""}`);
  }

  // ---------------------------------------------------------------- 2. dump simulator
  const SIM_H = 230;
  const GROUPS = {
    top1: { label: "Top holder", pick: (hs) => hs.slice(0, 1) },
    top5: { label: "Top 5", pick: (hs) => hs.slice(0, 5) },
    top10: { label: "Top 10", pick: (hs) => hs.slice(0, 10) },
    top20: { label: "Top 20", pick: (hs) => hs.slice(0, 20) },
    insiders: { label: "Insiders", pick: (hs) => hs.filter((w) => ["dev", "bundler", "sniper"].includes(w.cat)) },
    winners: { label: "Up 5×+", pick: (hs) => hs.filter((w) => w.mult >= 5) },
    custom: { label: "Top N", pick: (hs) => hs.slice(0, customN) },
  };
  function simulate(ws) {
    const r = M.res;
    if (!r) return null;
    const fee = FEE[r.venue] ?? 0.01;
    let x = r.rs, y = r.rt; // SOL, raw tokens (after the last trade)
    const k = x * y;
    const mcOf = (x, y) => (x / (y / M.d)) * M.q.f * M.sup;
    const start = mcOf(x, y);
    const pts = [{ cum: 0, mc: start, sol: 0 }];
    const path = [{ cum: 0, mc: start }]; // the curve bends inside a big sell, so draw it in steps
    let cum = 0, sol = 0;
    for (const w of ws) {
      for (let i = 1; i < 12; i++) { const yy = y + (w.bal * M.d * i) / 12; path.push({ cum: cum + (w.pct * i) / 12, mc: mcOf(k / yy, yy) }); }
      const y2 = y + w.bal * M.d, x2 = k / y2;
      const got = (x - x2) * (1 - fee);
      sol += got; cum += w.pct; x = x2; y = y2;
      pts.push({ cum, mc: mcOf(x, y), sol, w, got });
      path.push({ cum, mc: pts.at(-1).mc });
    }
    return { pts, path, start, end: pts.at(-1).mc, sol, venue: r.venue, age: Date.now() - r.t };
  }
  // real buying pace over the last 5 minutes, or since our history starts (SOL per minute)
  function realBuyRate() {
    const now = Date.now(), cut = now - 5 * 60_000;
    let s = 0;
    for (const u of ensureCL().real) if (u.t >= cut && u.buy) s += u.sol;
    const span = Math.max(1, (now - Math.max(cut, coverStart())) / 60_000);
    return s / span;
  }
  const coverStart = () => (typeof coverFrom === "number" && coverFrom > 0 ? coverFrom : Date.now() - 5 * 60_000);

  function drawSim() {
    const cv = $("drSim");
    const out = $("simOut");
    if (!M?.holders.length) { out.innerHTML = ""; return message(cv, SIM_H, snapErr ? `Holders unavailable (${snapErr})` : "Loading holders…"); }
    if (!M.res) {
      out.innerHTML = "";
      // trades from a server that predates pool reserves never carry them
      const stale = trades.length > 20 && !trades.some((t) => "rs" in t);
      return message(cv, SIM_H, stale ? "The server is running an older version without pool reserves: restart it (npm start)" : "Waiting for a trade to read the pool…");
    }
    const ws = GROUPS[group].pick(M.holders).sort((a, b) => b.bal - a.bal);
    const maxN = Math.max(1, Math.min(50, M.holders.length));
    $("simN").max = String(maxN);
    customN = Math.min(customN, maxN);
    $("simN").value = String(customN); $("simNv").textContent = String(customN);
    if (!ws.length) { out.innerHTML = `<div class="sim-none">No wallets in “${esc(GROUPS[group].label)}” right now.</div>`; return message(cv, SIM_H, "Nothing to sell"); }
    const s = simulate(ws);
    const drop = s.end / s.start - 1;
    const rate = realBuyRate();
    const mins = rate > 0 ? s.sol / rate : Infinity;
    const gPct = ws.reduce((a, w) => a + w.pct, 0);
    const inProf = ws.filter((w) => w.mult >= 1).length;
    const sev = drop <= -0.5 ? "hi" : drop <= -0.25 ? "mid" : "lo";
    const solUsdNow = usdPerSol();
    out.innerHTML =
      `<div class="sim-group">${esc(GROUPS[group].label === "Top N" ? `Top ${customN}` : GROUPS[group].label)} · ${fmtInt(ws.length)} wallet${ws.length === 1 ? "" : "s"} · <b>${pct(gPct)}</b> of supply · ${fmtInt(inProf)} in profit</div>` +
      `<div class="sim-big"><span>${qMoney(s.start)} → <b>${qMoney(s.end)}</b></span><span class="sim-drop ${sev}">${Math.round(drop * 100) === 0 ? "0" : (drop * 100).toFixed(0)}%</span></div>` +
      `<div class="sim-lines">` +
      `<div>They'd take out <b>${fmtSol(s.sol)} SOL</b>${solUsdNow ? ` <span class="muted">($${fmtCompact(s.sol * solUsdNow)})</span>` : ""}</div>` +
      `<div title="How long it would take real buyers (bots removed), at the pace of the last 5 minutes, to put that SOL back">= <b>${isFinite(mins) ? (mins >= 100 ? mins.toFixed(0) : mins.toFixed(1)) : "∞"} min</b> of real buying at the last 5 min's pace <span class="muted">(${fmtSol(rate)} SOL/min)</span></div>` +
      `</div>`;

    const { ctx, w: W, h: H } = sizeCanvas(cv, SIM_H);
    const L = { l: 12, r: W - 58, t: 14, b: H - 30 };
    const maxCum = Math.max(s.pts.at(-1).cum, 0.001);
    const X = (c) => L.l + (c / maxCum) * (L.r - L.l);
    const Y = (mc) => L.b - (mc / s.start) * (L.b - L.t);
    // grid: share of today's market cap
    ctx.font = FONT(11); ctx.textBaseline = "middle"; ctx.textAlign = "left";
    for (const f of [0.25, 0.5, 0.75, 1]) {
      ctx.strokeStyle = f === 1 ? "#2e3442" : C.grid; ctx.beginPath(); ctx.moveTo(L.l, Y(s.start * f) + 0.5); ctx.lineTo(L.r, Y(s.start * f) + 0.5); ctx.stroke();
      ctx.fillStyle = C.muted; ctx.fillText(qMoney(s.start * f), L.r + 6, Y(s.start * f));
    }
    // area + line
    const grad = ctx.createLinearGradient(0, L.t, 0, L.b);
    grad.addColorStop(0, "rgba(255,90,95,0.05)"); grad.addColorStop(1, "rgba(255,90,95,0.28)");
    ctx.beginPath(); ctx.moveTo(X(0), Y(s.start));
    for (const p of s.path) ctx.lineTo(X(p.cum), Y(p.mc));
    ctx.lineTo(X(maxCum), Y(s.start)); ctx.closePath(); ctx.fillStyle = grad; ctx.fill();
    ctx.beginPath(); s.path.forEach((p, i) => (i ? ctx.lineTo(X(p.cum), Y(p.mc)) : ctx.moveTo(X(p.cum), Y(p.mc))));
    ctx.strokeStyle = C.sell; ctx.lineWidth = 2; ctx.stroke(); ctx.lineWidth = 1;
    // one dot per wallet, coloured by its group
    const dots = [];
    for (const p of s.pts.slice(1)) {
      const x = X(p.cum), y = Y(p.mc);
      dots.push({ x, y, p });
      ctx.beginPath(); ctx.arc(x, y, simHover?.p === p ? 5 : ws.length > 30 ? 2.5 : 3.5, 0, Math.PI * 2);
      ctx.fillStyle = CAT[p.w.cat].col; ctx.fill(); ctx.strokeStyle = "#0b0d12"; ctx.stroke();
    }
    // x axis
    ctx.fillStyle = C.muted; ctx.textAlign = "center";
    const xs = [0, 0.25, 0.5, 0.75, 1].map((f) => f * maxCum);
    xs.forEach((c, i) => { ctx.textAlign = i === 0 ? "left" : "center"; ctx.fillText(pct(c), X(c), L.b + 12); });
    ctx.textAlign = "center";
    ctx.fillText("share of supply sold, largest wallet first", (L.l + L.r) / 2, L.b + 25);
    SL = { dots, s };
  }

  // ---------------------------------------------------------------- 3. supply bar
  function drawSupply() {
    const bar = $("drBar"), leg = $("drLegend"), warn = $("drWarn");
    if (!M?.list.length) { bar.innerHTML = ""; leg.innerHTML = `<div class="muted small">${snapErr ? `Holders unavailable (${esc(snapErr)}).` : "Loading holders…"}</div>`; warn.innerHTML = ""; return; }
    const g = Object.fromEntries(CATS.map((c) => [c.k, { pct: 0, n: 0, bought: 0, sold: 0, profBal: 0, knownBal: 0, net5: 0, sell5: 0 }]));
    const catOfWallet = new Map();
    for (const w of M.list) {
      const x = g[w.cat];
      x.pct += w.pct; x.n++;
      if (w.bought > 0) { x.bought += w.bought; x.sold += Math.min(w.bought, w.soldTok || 0); }
      if (w.mult != null) { x.knownBal += w.bal; if (w.mult >= 1) x.profBal += w.bal; }
      catOfWallet.set(w.a, w.cat);
    }
    g.rest.pct = Math.max(0, 1 - CATS.filter((c) => c.k !== "rest").reduce((s, c) => s + g[c.k].pct, 0));
    // SOL each group put in or took out over the last 5 minutes (our own trades)
    const cut = Date.now() - 5 * 60_000;
    for (let i = trades.length - 1; i >= 0 && trades[i].t >= cut; i--) {
      const t = trades[i], c = catOfWallet.get(t.user);
      if (!c) continue;
      g[c].net5 += t.buy ? t.sol : -t.sol;
      if (!t.buy) g[c].sell5 += t.sol;
    }

    bar.innerHTML = CATS.filter((c) => g[c.k].pct > 0.0005).map((c) => {
      const v = g[c.k].pct;
      return `<div class="drs ${c.k}" style="flex-grow:${v};background:${c.col}" data-k="${c.k}">${v >= 0.05 ? `<span>${esc(c.label.split(" ")[0])} ${pct(v)}</span>` : ""}</div>`;
    }).join("");
    leg.innerHTML =
      `<div class="drl head"><span>Group</span><span class="num">Supply</span><span class="num">Wallets</span><span class="num" title="Share of the group's tokens bought below today's price">In profit</span><span class="num" title="Tokens they have sold, as a share of what they bought">Sold of buys</span><span class="num" title="SOL the group put in (+) or took out (−) in the last 5 minutes, from our own trades">Net SOL · 5m</span></div>` +
      CATS.filter((c) => g[c.k].pct > 0 || (c.k !== "rest" && c.k !== "pool" && g[c.k].n)).map((c) => {
        const x = g[c.k];
        const holder = c.k !== "pool" && c.k !== "rest";
        return `<div class="drl" title="${esc(c.tip)}"><span><i style="background:${c.col}"></i>${esc(c.label)}</span><span class="num"><b>${pct(x.pct)}</b></span>` +
          `<span class="num">${holder ? fmtInt(x.n) : ""}</span>` +
          `<span class="num">${holder && x.knownBal ? pct(x.profBal / x.knownBal) : ""}</span>` +
          `<span class="num">${holder && x.bought ? pct(x.sold / x.bought) : ""}</span>` +
          `<span class="num ${x.net5 > 0.0005 ? "pos" : x.net5 < -0.0005 ? "neg" : "muted"}">${holder ? (Math.abs(x.net5) > 0.0005 ? signSol(x.net5) : "0") : ""}</span></div>`;
      }).join("");

    // warnings
    const W = [];
    const ins = g.dev.pct + g.bundler.pct + g.sniper.pct;
    if (g.dev.sell5 > 0.05) W.push(["hi", `Dev team sold ${fmtSol(g.dev.sell5)} SOL in the last 5 min`]);
    if (g.bundler.sell5 > 0.5) W.push(["hi", `Bundlers sold ${fmtSol(g.bundler.sell5)} SOL in the last 5 min`]);
    if (g.sniper.sell5 > 0.5) W.push(["mid", `Snipers sold ${fmtSol(g.sniper.sell5)} SOL in the last 5 min`]);
    if (ins >= 0.2) W.push(["hi", `Insiders hold ${pct(ins)}`]); else if (ins >= 0.08) W.push(["mid", `Insiders hold ${pct(ins)}`]);
    const top10 = M.holders.slice(0, 10).reduce((s, w) => s + w.pct, 0);
    if (top10 >= 0.4) W.push(["hi", `Top 10 hold ${pct(top10)}`]); else if (top10 >= 0.25) W.push(["mid", `Top 10 hold ${pct(top10)}`]);
    if (g.fresh.pct >= 0.15) W.push(["mid", `Fresh wallets hold ${pct(g.fresh.pct)}`]);
    const hs = M.holders.filter((w) => w.mult >= 5).reduce((s, w) => s + w.pct, 0);
    if (hs >= 0.2) W.push(["mid", `${pct(hs)} of supply is up 5× or more`]);
    warn.innerHTML = W.length ? W.map(([s, t]) => `<span class="drw ${s}">${esc(t)}</span>`).join("") : `<span class="drw ok">No insider selling or heavy concentration right now</span>`;
  }

  // ---------------------------------------------------------------- 4. holder heat map
  // Treemap: one square per holder, area = share of supply, colour = current P&L (or group).
  const HEAT_H = 420;
  const HEAT_MIN_SELL = 0.05; // SOL sold in the last 60s to count as "selling now"
  let heatMode = "pnl", heatHover = null, HL = null;
  // profit is full green at 10x, loss full red at -75%
  const pnlT = (m) => (m == null ? null : m >= 1 ? Math.min(1, Math.log(m) / Math.log(10)) : -Math.min(1, Math.log(1 / m) / Math.log(4)));
  const mix = (a, b, t) => `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * t)).join(",")})`;
  const G0 = [24, 52, 40], G1 = [46, 205, 135], R0 = [58, 26, 31], R1 = [246, 70, 93];
  function heatColor(w) {
    if (heatMode === "group") return CAT[w.cat].col;
    const t = pnlT(w.mult);
    if (t == null) return "#2a2e38";
    return t >= 0 ? mix(G0, G1, Math.sqrt(t)) : mix(R0, R1, Math.sqrt(-t));
  }
  // squarified treemap (Bruls et al.): rows that keep squares close to square
  function squarify(items, x, y, w, h) {
    const total = items.reduce((s, it) => s + it.v, 0);
    if (!(total > 0)) return [];
    const k = (w * h) / total;
    const rest = items.map((it) => ({ it, a: it.v * k }));
    const out = [];
    const worst = (row, side) => {
      let s = 0, mx = 0, mn = Infinity;
      for (const r of row) { s += r.a; mx = Math.max(mx, r.a); mn = Math.min(mn, r.a); }
      return Math.max((side * side * mx) / (s * s), (s * s) / (side * side * mn));
    };
    let i = 0;
    while (i < rest.length) {
      const side = Math.min(w, h);
      const row = [rest[i++]];
      let cur = worst(row, side);
      while (i < rest.length) {
        const nxt = worst([...row, rest[i]], side);
        if (nxt > cur) break;
        row.push(rest[i++]); cur = nxt;
      }
      const ra = row.reduce((s, r) => s + r.a, 0), thick = ra / side;
      if (w >= h) { let yy = y; for (const r of row) { const hh = r.a / thick; out.push({ x, y: yy, w: thick, h: hh, it: r.it }); yy += hh; } x += thick; w -= thick; }
      else { let xx = x; for (const r of row) { const ww = r.a / thick; out.push({ x: xx, y, w: ww, h: thick, it: r.it }); xx += ww; } y += thick; h -= thick; }
    }
    return out;
  }
  const TAG_SHORT = { dev: "DEV", bundler: "BUNDLE", sniper: "SNIPER", bot: "BOT", fresh: "FRESH" };

  function drawHeat() {
    const cv = $("drHeat");
    const hs = (M?.holders || []).filter((w) => w.pct > 0);
    $("heatLegend").innerHTML = heatMode === "pnl"
      ? `<span>−75%</span><span class="grad" style="background:linear-gradient(90deg, ${mix(R0, R1, 1)}, ${mix(R0, R1, 0.25)}, #1e2a26 50%, ${mix(G0, G1, 0.25)}, ${mix(G0, G1, 1)})"></span><span>+900%</span><span><i style="background:#2a2e38"></i>cost unknown</span>`
      : HOLDER_CATS.map((c) => `<span><i style="background:${c.col}"></i>${esc(c.label)}</span>`).join("");
    if (!hs.length) { $("heatStats").innerHTML = ""; HL = null; return message(cv, HEAT_H, snapErr ? `Holders unavailable (${snapErr})` : "Loading holders…"); }

    // who sold in the last 60s, and how much (dust-sized selling is left out: volume bots
    // sell 0.002 SOL at a time from dozens of wallets)
    const cut = Date.now() - 60_000, selling = new Map();
    for (let i = trades.length - 1; i >= 0 && trades[i].t >= cut; i--) { const t = trades[i]; if (!t.buy) selling.set(t.user, (selling.get(t.user) || 0) + t.sol); }
    for (const [a, v] of selling) if (v < HEAT_MIN_SELL) selling.delete(a);

    const sum = (a, f) => a.reduce((s, w) => s + f(w), 0);
    const total = sum(hs, (w) => w.pct);
    const sellers = hs.filter((w) => selling.has(w.a));
    const prof = hs.filter((w) => w.mult >= 1), loss = hs.filter((w) => w.mult != null && w.mult < 1);
    $("heatStats").innerHTML =
      `<span><b>${fmtInt(hs.length)}</b> holders shown · <b>${pct(total)}</b> of supply</span>` +
      `<span>In profit <b class="pos">${fmtInt(prof.length)}</b> (${pct(sum(prof, (w) => w.pct))})</span>` +
      `<span>At a loss <b class="neg">${fmtInt(loss.length)}</b> (${pct(sum(loss, (w) => w.pct))})</span>` +
      `<span class="${sellers.length ? "warn" : ""}">Sold in the last 60s <b>${fmtInt(sellers.length)}</b>${sellers.length ? ` (${pct(sum(sellers, (w) => w.pct))} of supply still held, ${fmtSol(sum(sellers, (w) => selling.get(w.a)))} SOL out)` : ""}</span>`;

    const { ctx, w: W, h: H } = sizeCanvas(cv, HEAT_H);
    const boxes = squarify([...hs].sort((a, b) => b.pct - a.pct).map((w) => ({ v: w.pct, w })), 0, 0, W, H);
    for (const b of boxes) {
      const w = b.it.w, x = b.x + 1, y = b.y + 1, bw = b.w - 2, bh = b.h - 2;
      if (bw <= 0 || bh <= 0) continue;
      ctx.fillStyle = heatColor(w);
      ctx.globalAlpha = heatHover && heatHover.it.w !== w ? 0.55 : 1;
      ctx.fillRect(x, y, bw, bh);
      ctx.globalAlpha = 1;
      const sold = selling.get(w.a);
      if (sold) { ctx.strokeStyle = "#ff5a5f"; ctx.lineWidth = 2; ctx.strokeRect(x + 1, y + 1, bw - 2, bh - 2); ctx.lineWidth = 1; }
      if (heatHover?.it.w === w) { ctx.strokeStyle = C.text; ctx.lineWidth = 2; ctx.strokeRect(x + 1, y + 1, bw - 2, bh - 2); ctx.lineWidth = 1; }
      // labels, as many lines as fit
      if (bw < 34 || bh < 16) continue;
      const fs = Math.max(10, Math.min(22, Math.sqrt(bw * bh) / 9));
      const lines = [];
      const tag = TAG_SHORT[w.cat];
      lines.push({ t: `${sold ? "▼ " : ""}${pct(w.pct)}`, f: FONT(fs + 1, 700) });
      lines.push({ t: w.mult == null ? "cost ?" : `${w.mult >= 1 ? "+" : ""}${((w.mult - 1) * 100).toFixed(Math.abs(w.mult - 1) < 0.1 ? 1 : 0)}%`, f: FONT(fs, 600) });
      lines.push({ t: short(w.a), f: `${fs - 2}px ui-monospace, SFMono-Regular, Menlo, monospace` });
      if (tag) lines.push({ t: tag, f: FONT(fs - 3, 700), tag: true });
      if (sold) lines.push({ t: `sold ${fmtSol(sold)} SOL`, f: FONT(fs - 3, 600), sell: true });
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, bw, bh); ctx.clip();
      ctx.textAlign = "left"; ctx.textBaseline = "top";
      let yy = y + 5;
      for (const l of lines) {
        const lh = parseFloat(l.f.match(/(\d+(\.\d+)?)px/)[1]) + 3;
        if (yy + lh > y + bh - 2) break;
        ctx.font = l.f;
        if (ctx.measureText(l.t).width > bw - 10) continue;
        ctx.fillStyle = l.sell ? "#ffd0d2" : l.tag ? "rgba(255,255,255,0.75)" : "rgba(255,255,255,0.95)";
        ctx.fillText(l.t, x + 6, yy);
        yy += lh;
      }
      ctx.restore();
    }
    HL = { boxes, selling };
  }

  // ---------------------------------------------------------------- source line + loop
  function drawSrc() {
    const el = $("drSrc");
    if (M?.source === "gmgn") el.textContent = `Top 100 holders from GMGN, updated ${fmtAgo(Date.now() - snap.at)} ago, kept live with trades since${snapErr ? ` · refresh failed: ${snapErr}` : ""}`;
    else el.textContent = `GMGN holders unavailable${snapErr ? ` (${snapErr})` : ""}: showing only wallets seen trading here since ${new Date(coverStart()).toLocaleTimeString([], { hour12: false })}`;
  }

  function render(force) {
    if (!force && builtVer === tradesVer && Date.now() - builtAt < 5000) return;
    builtVer = tradesVer; builtAt = Date.now();
    build();
    pnlHover = null; simHover = null; heatHover = null; // their objects belong to the old model
    drawPnl(); drawSim(); drawHeat(); drawSupply(); drawSrc();
  }
  setInterval(() => render(false), 1000);
  new ResizeObserver(() => render(true)).observe($("dr"));

  // controls
  $("simGroup").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-v]");
    if (!b) return;
    group = b.dataset.v;
    for (const x of $("simGroup").children) x.setAttribute("aria-checked", String(x === b));
    drawSim();
  });
  $("simN").addEventListener("input", (e) => {
    customN = Number(e.target.value);
    group = "custom";
    for (const x of $("simGroup").children) x.setAttribute("aria-checked", "false");
    drawSim();
  });

  $("heatMode").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-v]");
    if (!b) return;
    heatMode = b.dataset.v;
    for (const x of $("heatMode").children) x.setAttribute("aria-checked", String(x === b));
    drawHeat();
  });
  const heatAt = (e) => {
    if (!HL) return null;
    const r = $("drHeat").getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    return HL.boxes.find((b) => x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h) || null;
  };
  $("drHeat").addEventListener("pointermove", (e) => {
    const b = heatAt(e);
    if (b?.it.w !== heatHover?.it.w) { heatHover = b; drawHeat(); }
    $("drHeat").classList.toggle("hot", !!b);
    if (!b) return hideTip();
    const w = b.it.w, sold = HL.selling.get(w.a);
    const valQ = M.nowPrice ? w.bal * M.nowPrice : null;
    showTip(e, wLine(w) +
      (valQ != null ? `<div class="line"><span class="k">Holding worth</span><span>${qMoney(valQ)}</span></div>` : "") +
      (w.mult != null ? `<div class="line"><span class="k">Profit on paper</span><span class="${w.mult >= 1 ? "pos" : "neg"}">${w.mult >= 1 ? "+" : "−"}${qMoney(Math.abs(w.bal * (M.nowPrice - w.cost)))}</span></div>` : "") +
      (w.entry ? `<div class="line"><span class="k">Bought at (avg)</span><span>${qMoney(w.entry)} MC</span></div>` : "") +
      (sold ? `<div class="line"><span class="k">Sold in the last 60s</span><span class="neg">${fmtSol(sold)} SOL</span></div>` : "") +
      `<div class="k" style="margin-top:4px">Click to open the wallet on GMGN</div>`);
  });
  $("drHeat").addEventListener("pointerleave", () => { heatHover = null; hideTip(); drawHeat(); });
  $("drHeat").addEventListener("click", (e) => { const b = heatAt(e); if (b) window.open(`https://gmgn.ai/sol/address/${b.it.w.a}`, "_blank", "noopener"); });

  // hover
  $("drPnl").addEventListener("pointermove", (e) => {
    if (!PL) return;
    const r = e.currentTarget.getBoundingClientRect(), x = e.clientX - r.left;
    const b = PL.bins.find((b) => b.tot && x >= b.x0 - 2 && x <= b.x1 + 2) || null;
    if (b !== pnlHover) { pnlHover = b; drawPnl(); }
    if (b) pnlTip(e, b); else hideTip();
  });
  $("drPnl").addEventListener("pointerleave", () => { pnlHover = null; hideTip(); drawPnl(); });
  $("drSim").addEventListener("pointermove", (e) => {
    if (!SL) return;
    const r = e.currentTarget.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    let best = null, bd = 14 * 14;
    for (const d of SL.dots) { const dd = (d.x - x) ** 2 + (d.y - y) ** 2 * 0.25; if (dd < bd) { bd = dd; best = d; } }
    if (best?.p !== simHover?.p) { simHover = best; drawSim(); }
    if (!best) return hideTip();
    const p = best.p;
    showTip(e, `${wLine(p.w)}<div class="line"><span class="k">Its sell would get</span><span>${fmtSol(p.got)} SOL</span></div>` +
      `<div class="line"><span class="k">Market cap after</span><span>${qMoney(p.mc)} (${((p.mc / SL.s.start - 1) * 100).toFixed(0)}%)</span></div>` +
      `<div class="line"><span class="k">SOL out so far</span><span>${fmtSol(p.sol)} SOL</span></div>`);
  });
  $("drSim").addEventListener("pointerleave", () => { simHover = null; hideTip(); drawSim(); });
  $("drBar").addEventListener("pointermove", (e) => {
    const seg = e.target.closest(".drs");
    if (!seg || !M) return hideTip();
    const c = CAT[seg.dataset.k];
    const ws = M.list.filter((w) => w.cat === c.k).sort((a, b) => b.pct - a.pct);
    const v = c.k === "rest" ? null : ws.reduce((s, w) => s + w.pct, 0);
    showTip(e, `<b>${esc(c.label)}</b> <span class="k">${esc(c.tip)}</span>` + (v != null ? `<div class="line" style="margin-top:4px"><span class="k">Supply</span><span>${pct(v)} · ${fmtInt(ws.length)} wallets</span></div>` : "") +
      (c.k !== "pool" && c.k !== "rest" ? `<div style="margin-top:6px">${ws.slice(0, 6).map(wLine).join("")}</div>` : ""));
  });
  $("drBar").addEventListener("pointerleave", hideTip);
})();
