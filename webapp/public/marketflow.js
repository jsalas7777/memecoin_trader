// Token page: "Flow vs market". The coin's real SOL in and out (bots removed) next to every
// other coin with real flow, per window, from the server (marketFor in server.js, 1x/s).
// Uses globals from token.js: $, fmtSol, fmtInt, showTip, hideTip, esc.
(function () {
  const LABEL = { 10: "10s", 60: "1m", 300: "5m", 900: "15m" };
  let M = null;

  // bars and the crowd strip share one log axis: sign(v) * log10(1 + |v| / scale)
  const ax = (v) => Math.sign(v) * Math.min(M.maxX, Math.log10(1 + Math.abs(v) / M.scale));
  const barPct = (v) => (Math.max(0, ax(v)) / M.maxX) * 100;
  const stripPct = (v) => ((ax(v) + M.maxX) / (2 * M.maxX)) * 100;
  const sol = (v) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${fmtSol(Math.abs(v))}`;
  const topOf = (p) => Math.max(1, Math.ceil((1 - p) * 100));
  const mult = (x) => (x >= 100 ? Math.round(x).toLocaleString() : x >= 10 ? x.toFixed(0) : x.toFixed(1));

  function verdict() {
    const by = Object.fromEntries(M.windows.map((w) => [w.w, w]));
    const w1 = by[60], long = by[900].covered >= 900 ? by[900] : by[300];
    if (!w1.active) return { tone: "mid", head: "No real flow in the last minute", sub: `${fmtInt(w1.n)} coins had real flow in that minute.` };
    const p = w1.pctNet, n = fmtInt(w1.n);
    let tone, head;
    if (w1.net > 0 && p >= 0.95) { tone = "ok"; head = `Heavy inflow · top ${topOf(p)}% of ${n} coins`; }
    else if (w1.net > 0 && p >= 0.8) { tone = "ok"; head = `Above-market inflow · top ${topOf(p)}% of ${n} coins`; }
    else if (w1.net < 0 && p <= 0.05) { tone = "hi"; head = `Heavy outflow · bottom ${Math.max(1, Math.ceil(p * 100))}% of ${n} coins`; }
    else if (w1.net < 0 && p <= 0.2) { tone = "hi"; head = `Money leaving · bottom ${Math.max(1, Math.ceil(p * 100))}% of ${n} coins`; }
    else { tone = "mid"; head = `In line with the market · ranks #${fmtInt(w1.rankNet)} of ${n}`; }
    const ratio = w1.out > 0 ? w1.in / w1.out : null;
    let sub = `Last minute: ${fmtSol(w1.in)} SOL in, ${fmtSol(w1.out)} SOL out` +
      (ratio != null ? ` (${ratio >= 1 ? `${ratio.toFixed(1)} in for every 1 out` : `${(1 / ratio).toFixed(1)} out for every 1 in`})` : " (nothing out)") +
      ` · the typical coin took in ${fmtSol(w1.typ.in)}.`;
    if (long.active && w1.pctNet != null) {
      const d = w1.pctNet - long.pctNet, L = LABEL[long.w];
      if (d >= 0.2) sub += ` Accelerating: top ${topOf(w1.pctNet)}% now vs top ${topOf(long.pctNet)}% over ${L}.`;
      else if (d <= -0.2) sub += ` Fading: top ${topOf(w1.pctNet)}% now vs top ${topOf(long.pctNet)}% over ${L}.`;
    }
    return { tone, head, sub };
  }

  function bar(v, typ, top10, side) {
    return `<div class="mf-bar ${side}"><i style="width:${barPct(v)}%"></i>` +
      `<b class="mf-tick typ" style="left:${barPct(typ)}%"></b><b class="mf-tick top" style="left:${barPct(top10)}%"></b></div>`;
  }

  function strip(w) {
    const max = Math.max(1, ...w.hist);
    const nb = w.hist.length;
    let cols = "";
    w.hist.forEach((c, i) => { if (c) cols += `<rect x="${(i / nb) * 100}" width="${100 / nb - 0.3}" y="${30 - (Math.sqrt(c / max) * 26)}" height="${Math.sqrt(c / max) * 26}" />`; });
    const me = w.active ? `<line class="me ${w.net >= 0 ? "pos" : "neg"}" x1="${stripPct(w.net)}" x2="${stripPct(w.net)}" y1="0" y2="34" />` : "";
    return `<svg class="mf-strip" viewBox="0 0 100 34" preserveAspectRatio="none" aria-hidden="true">` +
      `<line class="zero" x1="50" x2="50" y1="0" y2="34" /><g class="crowd">${cols}</g>` +
      `<line class="typ" x1="${stripPct(w.typ.net)}" x2="${stripPct(w.typ.net)}" y1="4" y2="30" />${me}</svg>`;
  }

  function row(w) {
    const filling = w.covered < w.w;
    const rank = w.active
      ? `<span class="mf-rank">#${fmtInt(w.rankNet)} <span class="muted">of ${fmtInt(w.n)}</span></span>` +
        `<span class="drw ${w.net > 0 && w.pctNet >= 0.8 ? "ok" : w.net < 0 && w.pctNet <= 0.2 ? "hi" : "mid"}">` +
        `${w.pctNet >= 0.5 ? `top ${topOf(w.pctNet)}%` : `bottom ${Math.max(1, Math.ceil(w.pctNet * 100))}%`}</span>`
      : `<span class="muted">no real flow</span>`;
    return `<div class="mf-row${filling ? " filling" : ""}" data-w="${w.w}">` +
      `<div class="mf-w">${LABEL[w.w]}${filling ? `<span class="muted small"> filling</span>` : ""}</div>` +
      `<div class="mf-side"><div class="mf-num"><b class="in">${fmtSol(w.in)}</b> SOL in <span class="muted">· ${mult(w.xIn)}× typical</span></div>${bar(w.in, w.typ.in, w.top10.in, "in")}</div>` +
      `<div class="mf-side"><div class="mf-num"><b class="out">${fmtSol(w.out)}</b> SOL out <span class="muted">· ${mult(w.xOut)}× typical</span></div>${bar(w.out, w.typ.out, w.top10.out, "out")}</div>` +
      `<div class="mf-net"><b class="${w.net > 0 ? "pos" : w.net < 0 ? "neg" : ""}">${sol(w.net)}</b> net<div>${rank}</div></div>` +
      `<div class="mf-crowd">${strip(w)}</div></div>`;
  }

  function tipFor(w) {
    return `<b>Last ${LABEL[w.w]} · ${fmtInt(w.n)} coins with real flow</b>` +
      `<div class="line"><span class="k">This coin</span><span>${fmtSol(w.in)} in · ${fmtSol(w.out)} out · ${sol(w.net)} net</span></div>` +
      `<div class="line"><span class="k">Typical coin (median)</span><span>${fmtSol(w.typ.in)} in · ${fmtSol(w.typ.out)} out · ${sol(w.typ.net)} net</span></div>` +
      `<div class="line"><span class="k">Average coin</span><span>${fmtSol(w.avg.in)} in · ${fmtSol(w.avg.out)} out · ${sol(w.avg.net)} net</span></div>` +
      `<div class="line"><span class="k">Top 10% coin</span><span>${fmtSol(w.top10.in)} in · ${fmtSol(w.top10.out)} out · ${sol(w.top10.net)} net</span></div>` +
      (w.active ? `<div class="line"><span class="k">Rank by SOL in</span><span>#${fmtInt(w.rankIn)} · beats ${Math.round(w.pctIn * 100)}%</span></div>` +
        `<div class="line"><span class="k">Rank by net</span><span>#${fmtInt(w.rankNet)} · beats ${Math.round(w.pctNet * 100)}%</span></div>` : "") +
      (w.covered < w.w ? `<div class="line"><span class="k">Covers</span><span>only ${w.covered}s (server uptime)</span></div>` : "");
  }

  function render() {
    if (!M) return;
    const v = verdict();
    const head = $("mfHead");
    head.className = `mf-verdict drw ${v.tone}`;
    head.textContent = v.head;
    $("mfSub").textContent = v.sub;
    const rows = $("mfRows");
    rows.innerHTML = M.windows.map(row).join("");
    rows.onmousemove = (e) => {
      const r = e.target.closest(".mf-row");
      const w = r && M.windows.find((x) => x.w === +r.dataset.w);
      w ? showTip(e, tipFor(w)) : hideTip();
    };
    rows.onmouseleave = hideTip;
  }

  window.marketFlow = (m) => { M = m; render(); };
})();
