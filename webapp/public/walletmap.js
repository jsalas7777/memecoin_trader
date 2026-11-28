// Wallet flow map on the token page: buyer wallets (left) -> coin (middle) -> seller wallets (right).
// River width = SOL. Bot wallets are left out with "Real flow only", and greyed when it is off.
// Uses token.js globals: trades, flowTrades, ensureCL, realOnly, meta, solUsd, priceSol,
// fromSol, fmtVal, fmtSol, fmtInt, fmtClock, showTip, hideTip, esc, short, C.
(() => {
  const cv = document.getElementById("wmap");
  const ctx = cv.getContext("2d");
  const box = document.getElementById("wmWrap");
  const BUY = [61, 155, 255], BUY_CORE = [200, 230, 255], SELL = [255, 90, 95], SELL_CORE = [255, 205, 205];
  const GREY = [141, 147, 161], GREY_CORE = [190, 194, 204];
  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

  let win = 300_000, topN = 20, side = "gross";
  let A = null; // aggregated wallets
  let L = null; // layout
  const nodes = new Map(); // "L:wallet" | "R:wallet" | "L:other" -> animated state
  const coin = { inTop: 0, inH: 0, outTop: 0, outH: 0, top: 0, h: 60, t: { inTop: 0, inH: 0, outTop: 0, outH: 0, top: 0, h: 60 } };
  let particles = [];
  let hover = null;
  let dpr = 1;

  function seg(id, onPick) {
    document.getElementById(id).addEventListener("click", (e) => {
      const b = e.target.closest("button[data-v]");
      if (!b) return;
      for (const x of document.getElementById(id).children) x.setAttribute("aria-checked", String(x === b));
      onPick(b.dataset.v);
      build();
    });
  }
  seg("wmWin", (v) => (win = Number(v)));
  seg("wmTop", (v) => (topN = Number(v)));
  seg("wmMode", (v) => (side = v));
  document.getElementById("realOnly").addEventListener("change", () => setTimeout(build, 0));

  // ---------------------------------------------------------------- aggregate
  function build() {
    const cut = Date.now() - win;
    const per = new Map();
    for (const t of flowTrades()) {
      if (t.t < cut) continue;
      let a = per.get(t.user);
      if (!a) per.set(t.user, (a = { user: t.user, buy: 0, sell: 0, nb: 0, ns: 0, first: t.t, last: t.t, bSol: 0, bTok: 0 }));
      if (t.buy) { a.buy += t.sol; a.nb++; if (t.tok > 0) { a.bSol += t.sol; a.bTok += t.tok; } }
      else { a.sell += t.sol; a.ns++; }
      a.last = t.t;
    }
    const all = [...per.values()];
    let left, right;
    if (side === "net") {
      left = all.filter((a) => a.buy - a.sell > 1e-9).map((a) => ({ a, v: a.buy - a.sell }));
      right = all.filter((a) => a.sell - a.buy > 1e-9).map((a) => ({ a, v: a.sell - a.buy }));
    } else {
      left = all.filter((a) => a.buy > 0).map((a) => ({ a, v: a.buy }));
      right = all.filter((a) => a.sell > 0).map((a) => ({ a, v: a.sell }));
    }
    left.sort((x, y) => y.v - x.v);
    right.sort((x, y) => y.v - x.v);
    const pack = (list) => {
      const top = list.slice(0, topN);
      const rest = list.slice(topN);
      if (rest.length) top.push({ other: true, n: rest.length, v: rest.reduce((s, x) => s + x.v, 0) });
      return top;
    };
    const buyers = all.filter((a) => a.buy > 0).sort((x, y) => y.buy - x.buy);
    const totalIn = buyers.reduce((s, a) => s + a.buy, 0);
    const totalOut = all.reduce((s, a) => s + a.sell, 0);
    A = {
      L: pack(left), R: pack(right),
      buyers: buyers.length, sellers: all.filter((a) => a.sell > 0).length,
      both: all.filter((a) => a.buy > 0 && a.sell > 0).length,
      bots: all.filter((a) => ensureCL().botUsers.has(a.user)).length,
      totalIn, totalOut,
      top5: totalIn ? buyers.slice(0, 5).reduce((s, a) => s + a.buy, 0) / totalIn : 0,
      biggest: buyers[0],
    };
    renderStats();
    layout();
  }
  setInterval(build, 1000);

  function renderStats() {
    const net = A.totalIn - A.totalOut;
    const conc = A.top5 >= 0.5;
    const label = { 60000: "1m", 300000: "5m", 900000: "15m", 1800000: "30m" }[win];
    document.getElementById("wmStats").innerHTML = `
      <span>Last ${label}:</span>
      <span><b>${fmtInt(A.buyers)}</b> buyers</span>
      <span><b>${fmtInt(A.sellers)}</b> sellers</span>
      <span><b>${fmtInt(A.both)}</b> did both</span>
      ${realOnly ? "" : `<span><b>${fmtInt(A.bots)}</b> bot wallets (grey)</span>`}
      <span><b style="color:${C.buy}">${fmtSol(A.totalIn)}</b> SOL in · <b style="color:${C.sell}">${fmtSol(A.totalOut)}</b> out · net <b style="color:${net >= 0 ? C.buy : C.sell}">${net >= 0 ? "+" : "−"}${fmtSol(Math.abs(net))}</b></span>
      <span class="${conc ? "warn" : ""}" title="Share of all buy SOL that came from the 5 biggest buyers">Top 5 buyers = <b>${Math.round(A.top5 * 100)}%</b> of buy SOL${conc ? " · concentrated" : ""}</span>
      ${A.biggest ? `<span>Biggest buyer <b>${fmtSol(A.biggest.buy)}</b> SOL</span>` : ""}`;
  }

  // ---------------------------------------------------------------- layout
  function layout() {
    const W = box.clientWidth;
    if (!W || !A) return;
    const slot = topN <= 10 ? 32 : 26;
    const N = Math.max(A.L.length, A.R.length, 4);
    const padT = 46, padB = 18;
    const H = padT + N * slot + padB;
    dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); cv.style.height = `${H}px`;
    }
    const nodeW = Math.min(190, Math.max(140, W * 0.15));
    const coinW = Math.min(180, Math.max(130, W * 0.13));
    L = { W, H, slot, padT, nodeW, nodeH: slot - 6, lx: 14, rx: W - 14 - nodeW, cL: W / 2 - coinW / 2, cR: W / 2 + coinW / 2, coinW };

    const maxV = Math.max(1e-9, ...A.L.map((x) => x.v), ...A.R.map((x) => x.v));
    const maxT = slot - 6;
    const width = (v) => Math.max(1, (v / maxV) * maxT);
    const GAP = 1.5;
    const mid = padT + (N * slot) / 2;
    const place = (list, prefix) => {
      const colTop = padT + ((N - list.length) * slot) / 2;
      const ws = list.map((x) => width(x.v));
      const total = ws.reduce((s, w) => s + w, 0) + GAP * Math.max(0, ws.length - 1);
      let y = mid - total / 2;
      const live = new Set();
      list.forEach((x, i) => {
        const key = `${prefix}:${x.other ? "other" : x.a.user}`;
        live.add(key);
        const t = { y: colTop + i * slot + slot / 2, w: ws[i], cy: y + ws[i] / 2, a: 1 };
        y += ws[i] + GAP;
        let s = nodes.get(key);
        if (!s) nodes.set(key, (s = { key, side: prefix, ...t, w: 0, a: 0 }));
        s.t = t; s.d = x;
      });
      for (const s of nodes.values()) if (s.side === prefix && !live.has(s.key)) s.t = { ...s.t, a: 0, w: 0 };
      return total;
    };
    const inTotal = place(A.L, "L"), outTotal = place(A.R, "R");
    const h = Math.max(64, inTotal + 24, outTotal + 24);
    coin.t = { inTop: mid - inTotal / 2, inH: inTotal, outTop: mid - outTotal / 2, outH: outTotal, top: mid - h / 2, h };
  }
  new ResizeObserver(() => layout()).observe(box);

  // ---------------------------------------------------------------- live trades -> particles
  window.walletMapTrades = (list) => {
    const per = new Map(); // one dot per transaction and wallet, sized by its net SOL
    for (const t of list) {
      if (realOnly && ensureCL().botUsers.has(t.user)) continue;
      const k = realOnly ? t.sig + t.user : t.id;
      const x = per.get(k) || per.set(k, { user: t.user, net: 0 }).get(k);
      x.net += t.buy ? t.sol : -t.sol;
    }
    const now = performance.now();
    for (const x of per.values()) {
      if (Math.abs(x.net) < 1e-6) continue;
      const buy = x.net > 0;
      const p = buy ? "L" : "R";
      let s = nodes.get(`${p}:${x.user}`);
      if (!s || s.t.a === 0) s = nodes.get(`${p}:other`);
      if (!s || s.t.a === 0) continue;
      particles.push({ key: s.key, buy, r: Math.min(7, 1.4 + Math.sqrt(Math.abs(x.net)) * 1.6), off: (Math.random() * 2 - 1) * 0.6, start: now + Math.random() * 250, dur: 1000 + Math.random() * 400 });
    }
    if (particles.length > 600) particles = particles.slice(-600);
  };

  // ---------------------------------------------------------------- geometry
  const ends = (s) => (s.side === "L" ? [L.lx + L.nodeW, s.y, L.cL, s.cy] : [L.cR, s.cy, L.rx, s.y]);
  function path([x0, y0, x1, y1]) {
    const p = new Path2D(), xm = (x0 + x1) / 2;
    p.moveTo(x0, y0); p.bezierCurveTo(xm, y0, xm, y1, x1, y1);
    return p;
  }
  function at([x0, y0, x1, y1], t) {
    const u = 1 - t, xm = (x0 + x1) / 2, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    return [a * x0 + (b + c) * xm + d * x1, (a + b) * y0 + (c + d) * y1];
  }

  // ---------------------------------------------------------------- draw
  let lastTs = performance.now();
  function frame(ts) {
    const k = 1 - Math.exp(-Math.min(100, ts - lastTs) / 160);
    lastTs = ts;
    for (const [key, s] of nodes) {
      for (const f in s.t) s[f] += (s.t[f] - s[f]) * k;
      if (s.t.a === 0 && s.a < 0.02) nodes.delete(key);
    }
    for (const f in coin.t) coin[f] += (coin.t[f] - coin[f]) * k;
    if (L) draw(ts);
    requestAnimationFrame(frame);
  }

  function draw(now) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, L.W, L.H);
    const focus = hover?.key;
    const dim = (s) => (focus && s.key !== focus ? 0.2 : 1) * s.a;

    ctx.font = "600 12px ui-sans-serif, system-ui, sans-serif";
    ctx.textAlign = "left"; ctx.fillStyle = rgba(BUY, 0.95);
    ctx.fillText(side === "net" ? "NET BUYERS · accumulating" : "BUYERS · SOL in", L.lx, 24);
    ctx.textAlign = "right"; ctx.fillStyle = rgba(SELL, 0.95);
    ctx.fillText(side === "net" ? "NET SELLERS · dumping" : "SELLERS · SOL out", L.rx + L.nodeW, 24);

    if (!nodes.size) {
      ctx.fillStyle = C.muted; ctx.textAlign = "center"; ctx.font = "13px ui-sans-serif, system-ui, sans-serif";
      ctx.fillText("No trades in this window yet…", L.W / 2, L.H / 2);
    }

    // rivers
    ctx.lineCap = "butt";
    for (const s of nodes.values()) {
      const a = dim(s);
      if (a < 0.01 || s.w < 0.25) continue;
      const p = path(ends(s));
      const isBot = !s.d?.other && s.d && ensureCL().botUsers.has(s.d.a.user);
      const col = isBot ? GREY : s.side === "L" ? BUY : SELL, core = isBot ? GREY_CORE : s.side === "L" ? BUY_CORE : SELL_CORE, hot = focus === s.key;
      ctx.globalCompositeOperation = "lighter";
      ctx.lineWidth = s.w + 12; ctx.strokeStyle = rgba(col, (hot ? 0.12 : 0.05) * a); ctx.stroke(p);
      ctx.lineWidth = s.w + 4; ctx.strokeStyle = rgba(col, (hot ? 0.2 : 0.1) * a); ctx.stroke(p);
      ctx.globalCompositeOperation = "source-over";
      ctx.lineWidth = s.w; ctx.strokeStyle = rgba(col, (hot ? 0.85 : 0.55) * a); ctx.stroke(p);
      ctx.lineWidth = Math.max(0.7, s.w * 0.2); ctx.strokeStyle = rgba(core, 0.5 * a); ctx.stroke(p);
    }

    // particles
    ctx.globalCompositeOperation = "lighter";
    const alive = [];
    for (const p of particles) {
      const t = (now - p.start) / p.dur;
      if (t > 1) continue;
      alive.push(p);
      if (t < 0) continue;
      const s = nodes.get(p.key);
      if (!s || s.w <= 0) continue;
      const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      const [x, y0] = at(ends(s), e);
      const y = y0 + p.off * (s.w / 2);
      const a = dim(s) * Math.min(1, t * 8, (1 - t) * 8);
      ctx.fillStyle = rgba(p.buy ? BUY : SELL, 0.18 * a);
      ctx.beginPath(); ctx.arc(x, y, p.r * 3, 0, 7); ctx.fill();
      ctx.fillStyle = rgba(p.buy ? BUY_CORE : SELL_CORE, 0.95 * a);
      ctx.beginPath(); ctx.arc(x, y, p.r, 0, 7); ctx.fill();
    }
    particles = alive;
    ctx.globalCompositeOperation = "source-over";

    // coin node
    const ch = coin.h, cy = coin.top;
    ctx.fillStyle = "rgba(18,21,28,0.95)";
    ctx.beginPath(); ctx.roundRect(L.cL, cy, L.coinW, ch, 10); ctx.fill();
    ctx.strokeStyle = "#3a4050"; ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = rgba(BUY, 0.9); ctx.fillRect(L.cL - 3, coin.inTop, 3, Math.max(1, coin.inH));
    ctx.fillStyle = rgba(SELL, 0.9); ctx.fillRect(L.cR, coin.outTop, 3, Math.max(1, coin.outH));
    if (A) {
      const net = A.totalIn - A.totalOut;
      const mx = (L.cL + L.cR) / 2, my = cy + ch / 2;
      ctx.textAlign = "center";
      ctx.fillStyle = C.text; ctx.font = "700 14px ui-sans-serif, system-ui, sans-serif";
      ctx.fillText(meta?.symbol || short(MINT), mx, my - 10);
      ctx.font = "600 12px ui-sans-serif, system-ui, sans-serif";
      ctx.fillStyle = net >= 0 ? C.buy : C.sell;
      ctx.fillText(`${net >= 0 ? "+" : "−"}${fmtSol(Math.abs(net))} SOL net`, mx, my + 8);
      ctx.fillStyle = C.muted; ctx.font = "11px ui-sans-serif, system-ui, sans-serif";
      ctx.fillText(`${fmtSol(A.totalIn)} in · ${fmtSol(A.totalOut)} out`, mx, my + 24);
    }

    // wallet nodes
    for (const s of nodes.values()) {
      const a = dim(s);
      if (a < 0.01 || !s.d) continue;
      const x = s.side === "L" ? L.lx : L.rx, y = s.y - L.nodeH / 2, w = L.nodeW, h = L.nodeH;
      const d = s.d;
      ctx.globalAlpha = a;
      ctx.fillStyle = "rgba(18,21,28,0.94)";
      ctx.beginPath(); ctx.roundRect(x, y, w, h, 6); ctx.fill();
      ctx.strokeStyle = focus === s.key ? C.text : "#2a2f3c"; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = s.side === "L" ? rgba(BUY, 0.9) : rgba(SELL, 0.9);
      if (s.side === "L") ctx.fillRect(x + w - 3, y + 3, 2, h - 6); else ctx.fillRect(x + 1, y + 3, 2, h - 6);
      ctx.textBaseline = "middle";
      const botReason = !d.other && ensureCL().botUsers.get(d.a.user);
      const val = `${fmtSol(d.v)} SOL`;
      ctx.font = "600 11.5px ui-sans-serif, system-ui, sans-serif";
      const vw = ctx.measureText(val).width;
      ctx.textAlign = "right"; ctx.fillStyle = botReason ? rgba(GREY, 1) : s.side === "L" ? rgba(BUY, 1) : rgba(SELL, 1);
      ctx.fillText(val, x + w - 9, s.y);
      ctx.textAlign = "left";
      if (d.other) {
        ctx.fillStyle = C.muted; ctx.font = "11.5px ui-sans-serif, system-ui, sans-serif";
        ctx.fillText(`+${fmtInt(d.n)} more wallets`, x + 9, s.y);
      } else {
        ctx.fillStyle = C.text; ctx.font = "11.5px ui-monospace, SFMono-Regular, Menlo, monospace";
        const label = botReason ? `${short(d.a.user)} · ${REASON_SHORT[botReason] || "bot"}` : short(d.a.user);
        if (botReason) ctx.fillStyle = C.muted;
        const room = w - 18 - vw - 8;
        let shown = label;
        while (shown.length > 4 && ctx.measureText(shown).width > room) shown = shown.slice(0, -2) + "…";
        ctx.fillText(shown, x + 9, s.y);
        // both sides in gross mode
        if (!botReason && side === "gross" && d.a.buy > 0 && d.a.sell > 0) {
          const lw = ctx.measureText(shown).width;
          if (x + 9 + lw + 18 < x + w - 9 - vw) { ctx.fillStyle = C.muted; ctx.font = "11px ui-sans-serif, system-ui, sans-serif"; ctx.fillText("⇄", x + 13 + lw, s.y); }
        }
      }
      ctx.textBaseline = "alphabetic";
      ctx.globalAlpha = 1;
    }
  }

  // ---------------------------------------------------------------- hover + click
  function hit(e) {
    if (!L) return null;
    const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    for (const s of nodes.values()) {
      if (s.t.a === 0) continue;
      const nx = s.side === "L" ? L.lx : L.rx;
      if (x >= nx && x <= nx + L.nodeW && Math.abs(y - s.y) <= L.nodeH / 2) return s;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (const s of nodes.values()) {
      if (s.t.a === 0 || s.w <= 0) continue;
      ctx.lineWidth = Math.max(s.w, 7);
      if (ctx.isPointInStroke(path(ends(s)), x * dpr, y * dpr)) return s;
    }
    return null;
  }
  cv.addEventListener("mousemove", (e) => {
    hover = hit(e);
    cv.classList.toggle("hot", !!(hover && !hover.d?.other));
    if (!hover?.d) return hideTip();
    const d = hover.d;
    if (d.other) {
      showTip(e, `<b>${fmtInt(d.n)} more wallets</b><div class="line"><span class="k">${hover.side === "L" ? "SOL in" : "SOL out"}</span><span>${fmtSol(d.v)}</span></div>`);
      return;
    }
    const a = d.a, net = a.buy - a.sell;
    const entry = a.bTok > 0 ? fromSol(a.bSol / (a.bTok / 10 ** (meta?.decimals ?? 6))) : null;
    showTip(e, `
      <div class="mono">${a.user}</div>
      ${ensureCL().botUsers.has(a.user) ? `<div style="margin-top:4px;color:${C.muted}">⚠ Flagged as bot: ${RealFlow.REASONS[ensureCL().botUsers.get(a.user)] || "mostly bot activity"}</div>` : ""}
      <div class="line" style="margin-top:6px"><span class="k"><i class="sw buy"></i> Bought</span><span><b>${fmtSol(a.buy)} SOL</b> · ${fmtInt(a.nb)} buys</span></div>
      <div class="line"><span class="k"><i class="sw sell"></i> Sold</span><span><b>${fmtSol(a.sell)} SOL</b> · ${fmtInt(a.ns)} sells</span></div>
      <div class="line"><span class="k">Net</span><b style="color:${net >= 0 ? C.buy : C.sell}">${net >= 0 ? "+" : "−"}${fmtSol(Math.abs(net))} SOL</b></div>
      ${entry ? `<div class="line"><span class="k">Avg buy ${unit === "mc" ? "MC" : "price"}</span><span>${fmtVal(entry)}</span></div>` : ""}
      <div class="line"><span class="k">Active</span><span>${fmtClock(a.first, true)} – ${fmtClock(a.last, true)}</span></div>
      <div class="k" style="margin-top:6px">Click to open the wallet on GMGN</div>`);
  });
  cv.addEventListener("mouseleave", () => { hover = null; hideTip(); });
  cv.addEventListener("click", (e) => {
    const s = hit(e);
    if (s?.d && !s.d.other) window.open(`https://gmgn.ai/sol/address/${s.d.a.user}`, "_blank", "noopener");
  });

  build();
  requestAnimationFrame(frame);
})();
