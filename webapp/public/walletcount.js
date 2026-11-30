// Token page: "Holders vs market wallets". The coin's holder count (GMGN, sampled every 10s
// while the page is open) and its own active wallets, against every wallet trading pump.fun /
// PumpSwap right now (server, every 10s, real trades only). Bottom pane: the coin's share of
// the market's active wallets.
// Uses globals from token.js: $, holders, trades, ensureCL, C, fmtInt, fmtClock, showTip, hideTip.
(function () {
  const cv = $("wcChart"), ctx = cv.getContext("2d");
  const WIN = 300_000; // "active" = traded in the last 5 minutes
  let series = []; // market points from the server: {t, m1, m5, coins, cov}
  let rank = null;
  let hoverT = null;
  let L = null;

  window.walletCounts = (d) => {
    if (d.series) series = d.series.slice();
    if (d.point && (!series.length || d.point.t > series.at(-1).t)) series.push(d.point);
    if (d.rank) rank = d.rank;
    const cut = Date.now() - 31 * 60_000;
    while (series.length && series[0].t < cut) series.shift();
  };

  // this coin's real wallets in the 5 minutes before each market point (sliding window)
  function coinActive() {
    const real = ensureCL().real;
    const out = new Array(series.length).fill(0);
    const cnt = new Map();
    let lo = 0, hi = 0, uniq = 0;
    series.forEach((p, k) => {
      while (hi < real.length && real[hi].t <= p.t) { const u = real[hi++].user; const c = cnt.get(u) || 0; if (!c) uniq++; cnt.set(u, c + 1); }
      while (lo < hi && real[lo].t <= p.t - WIN) { const u = real[lo++].user; const c = cnt.get(u) - 1; if (!c) { uniq--; cnt.delete(u); } else cnt.set(u, c); }
      out[k] = uniq;
    });
    return out;
  }
  // holder count at or just before t (no older than 60s)
  function holdersAt(t) {
    let best = null;
    for (const h of holders) { if (h.t <= t) best = h; else break; }
    return best && t - best.t < 60_000 ? best.n : null;
  }

  const pct = (v) => (v == null ? "–" : v >= 10 ? `${v.toFixed(0)}%` : v >= 1 ? `${v.toFixed(1)}%` : `${v.toFixed(2)}%`);

  function renderStats(act) {
    const p = series.at(-1);
    const h = holders.at(-1)?.n ?? null;
    const a = act.at(-1) ?? null;
    const stat = (label, value, sub, title = "") => `<div class="wc-stat"${title ? ` title="${title}"` : ""}><div class="label">${label}</div><div class="v">${value}</div><div class="kpi-sub">${sub}</div></div>`;
    const ago = series.find((x) => x.t >= p.t - WIN);
    const k0 = ago ? series.indexOf(ago) : -1;
    const share = p?.m5 ? (a / p.m5) * 100 : null;
    const share0 = k0 >= 0 && series[k0].m5 ? (act[k0] / series[k0].m5) * 100 : null;
    const trend = share != null && share0 ? share / share0 : null;
    $("wcStats").innerHTML = [
      stat("Holders", h != null ? fmtInt(h) : "–", holders.length > 1 ? `${h - holders[0].n >= 0 ? "+" : ""}${fmtInt(h - holders[0].n)} since ${fmtClock(holders[0].t, false)}` : "GMGN, every 10s"),
      stat("Active wallets · market", p ? fmtInt(p.m5) : "–", p ? `last 5m · ${fmtInt(p.m1)} in the last 1m${p.cov < 300 ? " · filling" : ""}` : "waiting for the server…",
        "Unique wallets with real (non-bot) trades in any pump.fun / PumpSwap coin"),
      stat("Holders vs market", p?.m5 && h != null ? pct((h / p.m5) * 100) : "–", "holders ÷ market's active wallets",
        "How big this coin's holder base is next to everyone trading right now. Holders include wallets that are not active."),
      stat("Active in this coin", a != null ? fmtInt(a) : "–", rank?.rank ? `last 5m · #${fmtInt(rank.rank)} of ${fmtInt(rank.of)} coins` : "last 5m",
        "Unique wallets with real trades in this coin in the last 5 minutes, and its rank among all coins by that count"),
      stat("Share of market", pct(share), trend ? `<span class="${trend >= 1 ? "pos" : "neg"}">${trend >= 1 ? "▲" : "▼"} ${trend.toFixed(1)}×</span> vs 5m ago` : "of active wallets",
        "This coin's active wallets ÷ the market's active wallets. Rising = it is pulling in a bigger slice of everyone trading."),
    ].join("");
  }

  function draw(act) {
    const dpr = window.devicePixelRatio || 1;
    const W = cv.clientWidth, H = 250;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); cv.style.height = `${H}px`; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const FONT = "11px ui-sans-serif, system-ui, sans-serif";
    ctx.font = FONT;
    L = { l: 52, r: W - 58, top: { t: 18, b: 150 }, bot: { t: 176, b: 230 } };
    if (series.length < 2) { ctx.fillStyle = C.muted; ctx.fillText("Collecting market wallet counts (one point every 10s)…", L.l, 60); return; }
    const now = series.at(-1).t, t0 = Math.max(series[0].t, now - 30 * 60_000);
    L.t0 = t0; L.t1 = now;
    const X = (t) => L.l + ((t - t0) / Math.max(1, now - t0)) * (L.r - L.l);
    const pts = series.map((p, k) => ({ ...p, a: act[k], h: holdersAt(p.t) })).filter((p) => p.t >= t0);
    // top pane: holders and the market's active wallets are both wallet counts: one axis
    const P = L.top;
    const yMax = Math.max(10, ...pts.map((p) => Math.max(p.m5, p.h || 0)), ...holders.filter((h) => h.t >= t0).map((h) => h.n)) * 1.1;
    const Y = (v) => P.b - (v / yMax) * (P.b - P.t);
    ctx.strokeStyle = C.grid; ctx.lineWidth = 1; ctx.textBaseline = "middle"; ctx.fillStyle = C.muted; ctx.textAlign = "right";
    for (let i = 0; i <= 4; i++) {
      const y = P.t + ((P.b - P.t) * i) / 4;
      ctx.beginPath(); ctx.moveTo(L.l, y + 0.5); ctx.lineTo(L.r, y + 0.5); ctx.stroke();
      ctx.fillText(fmtInt(Math.round(yMax * (1 - i / 4))), L.l - 6, y);
    }
    ctx.textBaseline = "alphabetic"; ctx.textAlign = "left";
    ctx.fillText("wallets: holders of this coin vs active on the whole market (5m)", L.l, P.t - 6);
    ctx.beginPath(); ctx.moveTo(X(pts[0].t), P.b);
    for (const p of pts) ctx.lineTo(X(p.t), Y(p.m5));
    ctx.lineTo(X(pts.at(-1).t), P.b); ctx.closePath();
    ctx.fillStyle = "rgba(141,147,161,0.16)"; ctx.fill();
    ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(X(p.t), Y(p.m5)) : ctx.moveTo(X(p.t), Y(p.m5))));
    ctx.strokeStyle = "rgba(141,147,161,0.75)"; ctx.lineWidth = 1.5; ctx.stroke();
    ctx.beginPath(); let on = false;
    for (const h of holders) { if (h.t < t0) continue; const x = X(h.t), y = Y(h.n); on ? ctx.lineTo(x, y) : ctx.moveTo(x, y); on = true; }
    ctx.strokeStyle = C.holders; ctx.lineWidth = 2; ctx.stroke();
    const lastP = pts.at(-1), lastH = holders.at(-1);
    ctx.font = "600 11px ui-sans-serif, system-ui, sans-serif"; ctx.textBaseline = "middle"; ctx.textAlign = "left";
    ctx.fillStyle = "rgba(141,147,161,0.95)"; ctx.fillText(fmtInt(lastP.m5), L.r + 6, Y(lastP.m5));
    if (lastH && lastH.t >= t0) { ctx.fillStyle = C.holders; ctx.fillText(fmtInt(lastH.n), L.r + 6, Y(lastH.n) + (Math.abs(Y(lastH.n) - Y(lastP.m5)) < 12 ? 12 : 0)); }
    ctx.font = FONT; ctx.textBaseline = "alphabetic";
    // bottom pane: active wallets in this coin (bars, left) and its share of the market (line, right)
    const B = L.bot;
    const aMax = Math.max(5, ...pts.map((p) => p.a)) * 1.15;
    const sh = pts.map((p) => (p.m5 ? (p.a / p.m5) * 100 : 0));
    const sMax = Math.max(0.01, ...sh) * 1.15;
    const Ya = (v) => B.b - (v / aMax) * (B.b - B.t), Ys = (v) => B.b - (v / sMax) * (B.b - B.t);
    ctx.strokeStyle = C.grid; ctx.beginPath(); ctx.moveTo(L.l, B.b + 0.5); ctx.lineTo(L.r, B.b + 0.5); ctx.moveTo(L.l, B.t + 0.5); ctx.lineTo(L.r, B.t + 0.5); ctx.stroke();
    ctx.fillStyle = C.muted; ctx.textAlign = "left"; ctx.fillText("active wallets in this coin (5m, bars) · its share of the market (line)", L.l, B.t - 6);
    ctx.textBaseline = "middle";
    ctx.textAlign = "right"; ctx.fillStyle = C.real; ctx.fillText(fmtInt(Math.round(aMax)), L.l - 6, B.t); ctx.fillText("0", L.l - 6, B.b);
    ctx.textAlign = "left"; ctx.fillStyle = C.text; ctx.fillText(pct(sMax), L.r + 6, B.t); ctx.fillText("0%", L.r + 6, B.b);
    ctx.textBaseline = "alphabetic";
    const bw = Math.max(1, ((L.r - L.l) / Math.max(1, (now - t0) / 10_000)) - 1);
    ctx.fillStyle = "rgba(126,224,161,0.5)";
    for (const p of pts) { const y = Ya(p.a); ctx.fillRect(X(p.t) - bw / 2, y, bw, B.b - y); }
    ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(X(p.t), Ys(sh[i])) : ctx.moveTo(X(p.t), Ys(sh[i]))));
    ctx.strokeStyle = C.text; ctx.lineWidth = 1.5; ctx.stroke();
    // time axis
    ctx.fillStyle = C.muted; ctx.textAlign = "center";
    const step = (now - t0) > 15 * 60_000 ? 5 * 60_000 : (now - t0) > 5 * 60_000 ? 2 * 60_000 : 60_000;
    for (let t = Math.ceil(t0 / step) * step; t <= now; t += step) ctx.fillText(fmtClock(t, false), X(t), H - 4);
    // hover
    if (hoverT != null) {
      const k = pts.reduce((b, p, i) => (Math.abs(p.t - hoverT) < Math.abs(pts[b].t - hoverT) ? i : b), 0);
      const x = X(pts[k].t);
      ctx.strokeStyle = "rgba(255,255,255,0.35)"; ctx.beginPath(); ctx.moveTo(x + 0.5, P.t); ctx.lineTo(x + 0.5, B.b); ctx.stroke();
      L.hover = pts[k];
    } else L.hover = null;
  }

  cv.addEventListener("mousemove", (e) => {
    if (!L?.t1) return;
    const r = cv.getBoundingClientRect(), x = e.clientX - r.left;
    if (x < L.l || x > L.r) { hoverT = null; hideTip(); return; }
    hoverT = L.t0 + ((x - L.l) / (L.r - L.l)) * (L.t1 - L.t0);
    render();
    const p = L.hover;
    if (!p) return;
    showTip(e, `<b>${fmtClock(p.t, true)}</b>` +
      `<div class="line"><span class="k">Holders</span><span>${p.h != null ? fmtInt(p.h) : "not sampled"}</span></div>` +
      `<div class="line"><span class="k">Active in this coin (5m)</span><span>${fmtInt(p.a)}</span></div>` +
      `<div class="line"><span class="k">Market active (5m)</span><span>${fmtInt(p.m5)}</span></div>` +
      `<div class="line"><span class="k">Market active (1m)</span><span>${fmtInt(p.m1)}</span></div>` +
      `<div class="line"><span class="k">Coins traded (5m)</span><span>${fmtInt(p.coins)}</span></div>` +
      `<div class="line"><span class="k">Share of market</span><span>${pct(p.m5 ? (p.a / p.m5) * 100 : null)}</span></div>` +
      (p.h != null ? `<div class="line"><span class="k">Holders vs market</span><span>${pct((p.h / p.m5) * 100)}</span></div>` : ""));
  });
  cv.addEventListener("mouseleave", () => { hoverT = null; hideTip(); render(); });

  function render() {
    if (!trades) return;
    const act = coinActive();
    if (series.length) renderStats(act);
    draw(act);
  }
  setInterval(render, 2000);
  window.addEventListener("resize", render);
})();
