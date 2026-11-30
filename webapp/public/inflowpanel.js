// Token page: "Inflow quality" panel. Computes the coin's inflow state with inflow.js (the
// same code the server logs every active coin with) and shows how that state has done after
// 5 / 15 minutes, from the server's log (/api/inflow-stats).
// Uses globals from token.js: $, trades, ensureCL, coverFrom, fmtSol, fmtInt, showTip, hideTip, esc.
(function () {
  const STATES = Inflow.STATES, R = Inflow.RULES;
  // Until the log has enough samples: the same states measured on the board's alerts
  // (Nov 29-30, 2026). Those only cover moments when an alert fired.
  const PRIOR = {
    building: { n: 183, up5: 0.6, med5: 0.04, med15: 0, dump30: 0.42 },
    spike: { n: 619, up5: 0.26, med5: -0.36, med15: -0.45, dump30: 0.78 },
  };
  const MIN_N = 50; // logged samples before the live record replaces the prior
  let stats = null;
  let last = null;

  async function loadStats() {
    try { stats = await (await fetch("/api/inflow-stats")).json(); } catch { /* keep the last one */ }
  }
  loadStats();
  setInterval(loadStats, 60_000);

  const pct = (v, sign = true) => (v == null ? "–" : `${sign && v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(Math.round(v * 100))}%`);
  const sol = (v) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${fmtSol(Math.abs(v))}`;
  const cls = (v) => (v > 0 ? "pos" : v < 0 ? "neg" : "");

  function recordLine(s, src) {
    return `after 5m: <b>${Math.round(s.up5 * 100)}%</b> up, median <span class="${cls(s.med5)}">${pct(s.med5)}</span>` +
      ` · 15m median <span class="${cls(s.med15)}">${pct(s.med15)}</span>` +
      ` · fell 30%+ within 15m: <b>${Math.round(s.dump30 * 100)}%</b> <span class="muted">(${src}, n=${fmtInt(s.n)})</span>`;
  }

  function renderRecord(f) {
    const label = STATES[f.state].label;
    const all = stats?.states?.[f.state];
    const sub = f.breadth ? stats?.states?.[`${f.state}|${f.breadth}`] : null;
    let html = "";
    if (all && all.n >= MIN_N) {
      html = `<b>${esc(label)}</b> so far — ${recordLine(all, "logged")}`;
      if (sub && sub.n >= MIN_N) html += `<br>with ${f.breadth} buying — ${recordLine(sub, "logged")}`;
    } else if (PRIOR[f.state]) {
      html = `<b>${esc(label)}</b> on past alerts — ${recordLine(PRIOR[f.state], "alerts only")}`;
      html += `<br><span class="muted">Logged record: ${fmtInt(all?.n || 0)} of ${MIN_N} samples needed.</span>`;
    } else {
      html = `<span class="muted">No record for “${esc(label)}” yet (${fmtInt(all?.n || 0)} of ${MIN_N} logged samples).</span>`;
    }
    $("infRec").innerHTML = html;
  }

  function row(k, v, tone, chip, title) {
    return `<div class="inf-row"${title ? ` title="${esc(title)}"` : ""}><span class="k">${k}</span><span class="v">${v}</span><span class="drw ${tone}">${chip}</span></div>`;
  }

  function renderRows(f) {
    const out = [];
    const steadyTone = f.steady >= R.steadyMin ? "ok" : f.negative >= R.sellingMin ? "hi" : "mid";
    out.push(row("Steadiness", `<b>${f.steady}</b> of ${f.steadyOf} windows net buying${f.negative ? ` · ${f.negative} net selling` : ""}`,
      steadyTone, f.steady >= R.steadyMin ? "steady" : f.negative >= R.sellingMin ? "selling" : "not steady",
      "The five 10s windows from 60s to 10s ago. Net real buying in 4 or 5 of them is the best signal in the alert data."));
    const spike = f.ratio >= R.spikeRatio && f.net10 >= R.spikeNet10;
    const near = !spike && (f.ratio >= R.spikeRatio / 2 || f.net10 >= R.spikeNet10 / 2);
    out.push(row("Spike", `<b>${f.ratio >= 100 ? Math.round(f.ratio) : f.ratio.toFixed(1)}×</b> normal · <b>${sol(f.net10)}</b> SOL net in 10s`,
      spike ? "hi" : near ? "mid" : "ok", spike ? "blow-off" : near ? "heating up" : "no spike",
      `Real buy SOL in the last 10s vs its average per 10s over the 5 minutes before (${fmtSol(f.base)} SOL). ` +
      `${R.spikeRatio}×+ and ${R.spikeNet10}+ SOL net = blow-off: 78% of those alerts fell 30%+ within 15m.`));
    if (f.top5 == null) out.push(row("Breadth", `<span class="muted">no real buyers in 30s</span>`, "na", "–"));
    else out.push(row("Breadth", `top 5 = <b>${Math.round(f.top5 * 100)}%</b> of buying · ${fmtInt(f.buyers30)} buyers, ${fmtInt(f.newBuyers30)} new`,
      f.breadth === "broad" ? "ok" : f.breadth === "concentrated" ? "hi" : "mid", f.breadth,
      `Share of real buy SOL in the last 30s from the 5 biggest buyers. Under ${R.broadTop5 * 100}% = broad, over ${R.concTop5 * 100}% = a few wallets carry it. ` +
      "New = never traded this coin before."));
    const pc = f.priceChg60;
    out.push(row("Absorption", `<b>${sol(f.net60)}</b> SOL net in 60s · price <span class="${cls(pc)}">${pct(pc)}</span>`,
      f.absorbed ? "mid" : "na", f.absorbed ? "absorbed" : "–",
      "Net real buying of 1+ SOL in 60s with no price rise means someone is selling into it. Not tested yet: the log will tell."));
    $("infRows").innerHTML = out.join("");
  }

  function renderBars(f) {
    const { net, in: bin, out: bout, count, ms } = f.buckets;
    const n = net.length, max = Math.max(0.05, ...net.map(Math.abs));
    const winLo = n - 1 - f.steadyOf;
    let html = "";
    for (let i = 0; i < n; i++) {
      const h = Math.round((Math.abs(net[i]) / max) * 100);
      const c = i >= winLo && i < n - 1 ? " win" : i === n - 1 ? " cur" : "";
      html += `<div class="inf-col${c}" data-i="${i}"><div class="h top">${net[i] > 0 ? `<i style="height:${h}%"></i>` : ""}</div>` +
        `<div class="h bot">${net[i] < 0 ? `<i style="height:${h}%"></i>` : ""}</div></div>`;
    }
    const el = $("infBars");
    el.innerHTML = html;
    el.onmousemove = (e) => {
      const col = e.target.closest(".inf-col");
      if (!col || !last) return hideTip();
      const i = +col.dataset.i, b = last.buckets;
      const a = ((n - 1 - i) * ms) / 1000;
      showTip(e, `<b>${a ? `${a + 10}s – ${a}s ago` : "last 10s"}</b>` +
        `<div class="line"><span class="k">Real in</span><span>${fmtSol(b.in[i])} SOL</span></div>` +
        `<div class="line"><span class="k">Real out</span><span>${fmtSol(b.out[i])} SOL</span></div>` +
        `<div class="line"><span class="k">Net</span><span>${sol(b.net[i])} SOL</span></div>` +
        `<div class="line"><span class="k">Real trades</span><span>${fmtInt(b.count[i])}</span></div>`);
    };
    el.onmouseleave = hideTip;
  }

  function render() {
    if (!trades.length) return;
    const c = ensureCL();
    const f = Inflow.compute(trades, Date.now(), { since: coverFrom, rvOf: (tr) => c.rvById.get(tr.id) || 0 });
    last = f;
    const S = STATES[f.state];
    const badge = $("infBadge");
    badge.className = `inf-badge drw ${S.tone}`;
    badge.textContent = S.label + (f.state === "building" && f.breadth === "broad" ? " · broad" : "");
    $("infText").textContent = S.text;
    renderBars(f);
    renderRows(f);
    renderRecord(f);
  }
  setInterval(render, 1000);
})();
