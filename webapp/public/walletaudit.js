// Token page: "Wallet quality". Audits the coin's top 100 holders and the wallets that traded
// it (real flow) in the last 15 minutes: each gets a class and a 0-100 score from GMGN's 7-day
// stats (/api/wallet-audit, fetched by the server one wallet at a time while GMGN is idle),
// GMGN's tags, and our own bot detection. Summaries weight holders by supply and buyers by the
// real SOL they put in over the last 5 minutes.
// Uses globals from token.js: $, MINT, trades, ensureCL, botWallets, fmtInt, fmtSol, fmtCompact,
// short, esc, showTip, hideTip.
(function () {
  const CLASSES = {
    smart: { label: "Smart", col: "#2ebd85", tip: "GMGN smart money / KOL tag, or 45%+ win rate and $1K+ realized profit over 10+ tokens in 7 days" },
    profitable: { label: "Profitable", col: "#9be8b4", tip: "Realized profit over the last 7 days" },
    losing: { label: "Losing", col: "#fbb315", tip: "Realized loss (or nothing) over the last 7 days" },
    fresh: { label: "Fresh / no record", col: "#5ab0ff", tip: "Funded in the last 3 days, tagged fresh by GMGN, or traded 2 or fewer tokens in 7 days" },
    insider: { label: "Insider", col: "#ff6b6b", tip: "GMGN tags it as dev team, creator, bundler, sniper, rat trader or insider on this coin" },
    bot: { label: "Bot", col: "#8d93a1", tip: "High-frequency or wash / sandwich / bundle activity here, a GMGN bot tag, or 2,000+ trades in 7 days" },
    unknown: { label: "Not audited yet", col: "#3a3f4b", tip: "Waiting for GMGN stats" },
  };
  const ORDER = ["smart", "profitable", "losing", "fresh", "insider", "bot", "unknown"];
  const INSIDER = ["dev_team", "dev", "creator", "bundler", "sniper", "rat_trader", "insider"];
  const SMART = /smart|kol|renowned/i;
  const BOT_REASON = { roundtrip: "round trips", dust: "dust trades", wash: "wash trading", sandwich: "sandwiching", bundle: "bundled buys", hfbot: "high-frequency trading" };
  const DAY = 86_400_000;

  let holderSnap = null; // /api/holders
  let audit = {}; // address -> {s, err, at, act}
  let pending = 0, paused = false;
  let rows = []; // last built rows
  let filter = "all", sortBy = "here";

  // ------------------------------------------------------------ data
  async function loadHolders() {
    try { const j = await (await fetch(`/api/holders?mint=${encodeURIComponent(MINT)}`)).json(); if (j.list?.length) holderSnap = j; } catch {}
    setTimeout(loadHolders, 60_000);
  }
  loadHolders();

  function flowByWallet() {
    const now = Date.now(), t15 = now - 15 * 60_000, t5 = now - 5 * 60_000;
    const m = new Map();
    for (const u of ensureCL().real) {
      if (u.t < t15) continue;
      let x = m.get(u.user);
      if (!x) m.set(u.user, (x = { b: 0, s: 0, b5: 0 }));
      if (u.buy) { x.b += u.sol; if (u.t >= t5) x.b5 += u.sol; } else x.s += u.sol;
    }
    return m;
  }

  // who to audit, most important first: top holders and biggest recent buyers interleaved
  function wantList(flow) {
    const hs = (holderSnap?.list || []).filter((h) => !h.pool).sort((a, b) => b.pct - a.pct).map((h) => h.a);
    const bs = [...flow.entries()].sort((a, b) => b[1].b5 - a[1].b5 || b[1].b - a[1].b).filter(([, x]) => x.b > 0).map(([a]) => a);
    const out = [], seen = new Set();
    const add = (list) => { for (const a of list) if (!seen.has(a)) { seen.add(a); out.push(a); } };
    add(hs.slice(0, 20)); add(bs.slice(0, 20)); add(hs); add(bs);
    return out.slice(0, 200);
  }

  let pollTimer = null;
  async function poll() {
    clearTimeout(pollTimer);
    const list = wantList(flowByWallet());
    if (list.length) {
      try {
        const r = await fetch("/api/wallet-audit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallets: list }) });
        const j = await r.json();
        audit = j.wallets || audit;
        pending = j.pending || 0;
        paused = !!j.paused;
      } catch {}
    }
    render();
    pollTimer = setTimeout(poll, pending ? 4000 : 20_000);
  }
  setTimeout(poll, 1500);

  // ------------------------------------------------------------ classification
  function classify(a, h, fl, x) {
    const s = x?.s, now = Date.now();
    const why = { bot: [], insider: [], smart: [], fresh: [] };
    const CL = ensureCL();
    if (x?.act?.hf || botWallets.has(a)) why.bot.push("high-frequency bot (15+ coins or 60+ trades a minute)");
    if (CL.botUsers.has(a)) why.bot.push(`its trades here are mostly ${BOT_REASON[CL.botUsers.get(a)] || "bot activity"}`);
    const gTags = [...(s?.tags || [])];
    for (const t of gTags) if (/bot/i.test(t)) why.bot.push(`GMGN: ${t}`);
    if (s && (s.buys || 0) + (s.sells || 0) >= 2000) why.bot.push(`${fmtInt(s.buys + s.sells)} trades in 7 days`);
    if (s && s.tokens >= 300 && s.hold != null && s.hold < 120) why.bot.push(`${fmtInt(s.tokens)} tokens in 7 days, held ${fmtHold(s.hold)} on average`);
    for (const t of h?.tags || []) if (INSIDER.includes(t)) why.insider.push(`GMGN: ${t.replace("_", " ")} on this coin`);
    for (const t of gTags) if (SMART.test(t)) why.smart.push(`GMGN: ${t.replace(/_/g, " ")}`);
    if (s && s.win >= 0.45 && s.rp >= 1000 && s.tokens >= 10) why.smart.push(`${Math.round(s.win * 100)}% win rate, $${fmtCompact(s.rp)} realized over ${s.tokens} tokens (7d)`);
    if (h?.fresh || (h?.tags || []).includes("fresh_wallet") || gTags.includes("fresh_wallet")) why.fresh.push("GMGN: fresh wallet");
    if (s?.fundAt && now - s.fundAt < 3 * DAY) why.fresh.push(`funded ${fmtAge(now - s.fundAt)} ago${s.fundFrom ? ` from ${s.fundFrom}` : ""}`);
    if (s && s.tokens != null && s.tokens <= 2) why.fresh.push(`traded only ${s.tokens} token${s.tokens === 1 ? "" : "s"} in 7 days`);

    let cls = why.bot.length ? "bot" : why.insider.length ? "insider" : why.smart.length ? "smart" : why.fresh.length ? "fresh"
      : !s ? "unknown" : s.rp > 0 ? "profitable" : "losing";
    const reasons = why[cls] || [];
    if (cls === "profitable" || cls === "losing") reasons.push(`$${fmtCompact(Math.abs(s.rp || 0))} realized ${s.rp > 0 ? "profit" : "loss"} in 7 days, ${Math.round((s.win || 0) * 100)}% win rate`);

    // score 0-100: win rate around 30%, realized profit ratio, share of 2x+ wins, share of -50% losses
    let score = null;
    if (s) {
      const n = Math.max(1, s.tokens || 0);
      score = 50 + 60 * ((s.win ?? 0.3) - 0.3) + 20 * Math.max(-1, Math.min(1, s.rpPnl || 0)) +
        Math.min(10, (50 * ((s.gt5x || 0) + (s.x2to5 || 0))) / n) - Math.min(10, (20 * (s.lose50 || 0)) / n);
    } else if (cls === "bot") score = 5;
    else if (cls === "insider") score = 20;
    if (score != null) {
      if (cls === "bot") score = Math.min(score, 10);
      if (cls === "insider") score = Math.min(score, 30);
      if (cls === "fresh") score = Math.min(score, 45);
      if (cls === "smart" && why.smart.some((r) => r.startsWith("GMGN"))) score = Math.max(score, 75);
      score = Math.round(Math.max(0, Math.min(100, score)));
    }
    return { a, h, fl, s, err: x?.err, act: x?.act, cls, reasons, score };
  }

  function build() {
    const flow = flowByWallet();
    const hs = new Map((holderSnap?.list || []).filter((h) => !h.pool).map((h) => [h.a, h]));
    const all = new Set([...hs.keys(), ...[...flow.keys()]]);
    return [...all].map((a) => classify(a, hs.get(a), flow.get(a), audit[a]));
  }

  // ------------------------------------------------------------ render
  const fmtHold = (s) => (s == null ? "–" : s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 2 * 86400 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 86400)}d`);
  const fmtAge = (ms) => { const h = ms / 3_600_000; return h < 1 ? `${Math.max(1, Math.round(ms / 60_000))}m` : h < 48 ? `${Math.round(h)}h` : h < 24 * 60 ? `${Math.round(h / 24)}d` : `${(h / 24 / 365).toFixed(1)}y`; };
  const usd = (v) => (v == null ? "–" : `${v < 0 ? "−" : "+"}$${fmtCompact(Math.abs(v))}`);
  const scoreTone = (v) => (v == null ? "na" : v >= 65 ? "ok" : v >= 45 ? "mid" : "hi");
  const gradeWord = (v) => (v == null ? "no data yet" : v >= 65 ? "strong" : v >= 45 ? "mixed" : "weak");

  function summary(list, weightOf, title, sub) {
    const by = Object.fromEntries(ORDER.map((k) => [k, 0]));
    let tot = 0, sw = 0, ss = 0;
    for (const r of list) {
      const w = weightOf(r);
      if (!(w > 0)) continue;
      by[r.cls] += w; tot += w;
      if (r.score != null) { sw += w; ss += w * r.score; }
    }
    const q = sw ? Math.round(ss / sw) : null;
    if (!tot) return `<div class="wq-sum"><div class="wq-sum-h"><b>${title}</b> <span class="muted">${sub}</span></div><div class="muted small">Nothing yet.</div></div>`;
    const bar = ORDER.filter((k) => by[k] > 0).map((k) => `<span style="flex-grow:${((by[k] / tot) * 1000).toFixed(1)};background:${CLASSES[k].col}" title="${CLASSES[k].label}: ${Math.round((by[k] / tot) * 100)}%"></span>`).join("");
    const leg = ORDER.filter((k) => by[k] > 0).map((k) => `<span title="${esc(CLASSES[k].tip)}"><i style="background:${CLASSES[k].col}"></i>${CLASSES[k].label} <b>${Math.round((by[k] / tot) * 100)}%</b></span>`).join("");
    const covered = tot ? Math.round((sw / tot) * 100) : 0;
    return `<div class="wq-sum"><div class="wq-sum-h"><b>${title}</b> <span class="muted">${sub}</span></div>` +
      `<div class="wq-score"><span class="drw ${scoreTone(q)}">${q ?? "–"}<small>/100</small></span><span>${gradeWord(q)}<span class="muted small"> · scored ${covered}% of the weight</span></span></div>` +
      `<div class="wq-bar">${bar}</div><div class="wq-leg">${leg}</div></div>`;
  }

  function here(r) {
    const parts = [];
    if (r.h) parts.push(`holds <b>${(r.h.pct * 100).toFixed(r.h.pct >= 0.01 ? 1 : 2)}%</b>${r.h.sold > 0.02 ? ` · sold ${Math.round(r.h.sold * 100)}%` : ""}`);
    if (r.fl && (r.fl.b || r.fl.s)) parts.push(`15m: <span class="pos">+${fmtSol(r.fl.b)}</span> / <span class="neg">−${fmtSol(r.fl.s)}</span>`);
    return parts.join("<br>") || `<span class="muted">–</span>`;
  }

  function tableRow(r) {
    const s = r.s, c = CLASSES[r.cls];
    const name = s?.name ? `<span class="wq-name">${esc(s.name)}</span>` : "";
    const funded = s?.fundAt ? `${fmtAge(Date.now() - s.fundAt)} ago` : "–";
    return `<tr data-a="${esc(r.a)}">` +
      `<td><code>${short(r.a)}</code>${name}</td>` +
      `<td><span class="wq-cls" style="--c:${c.col}">${c.label}</span></td>` +
      `<td class="num"><span class="drw ${scoreTone(r.score)}">${r.score ?? "–"}</span></td>` +
      `<td>${here(r)}</td>` +
      `<td class="num ${s?.rp > 0 ? "pos" : s?.rp < 0 ? "neg" : ""}">${s ? usd(s.rp) : "–"}</td>` +
      `<td class="num">${s?.win != null ? `${Math.round(s.win * 100)}%` : "–"}</td>` +
      `<td class="num">${s?.tokens != null ? fmtInt(s.tokens) : "–"}</td>` +
      `<td class="num">${s ? `${(s.gt5x || 0) + (s.x2to5 || 0)} / ${s.lose50 || 0}` : "–"}</td>` +
      `<td class="num">${s ? fmtHold(s.hold) : "–"}</td>` +
      `<td class="num">${s?.bal != null ? fmtSol(s.bal) : "–"}</td>` +
      `<td class="num">${funded}</td>` +
      `<td class="wq-why">${esc(r.reasons.join(" · ") || (r.err ? `GMGN: ${r.err}` : ""))}</td></tr>`;
  }

  function render() {
    rows = build();
    const holdersRows = rows.filter((r) => r.h);
    const buyers5 = rows.filter((r) => r.fl?.b5 > 0);
    const audited = rows.filter((r) => r.s).length;
    $("wqProg").innerHTML = `Audited <b>${fmtInt(audited)}</b> of ${fmtInt(rows.length)} wallets` +
      (paused ? ` · <span class="neg">GMGN rate-limited, waiting</span>` : pending ? ` · ${fmtInt(pending)} in the queue, about ${Math.ceil(pending * 1.4 / 60)} min (one at a time while GMGN is idle)` : " · up to date") +
      ` · stats cached 30 min`;
    $("wqSums").innerHTML =
      summary(holdersRows, (r) => r.h.pct, "Top holders", "· weighted by share of supply") +
      summary(buyers5, (r) => r.fl.b5, "Buying now", "· weighted by real SOL bought in the last 5 min");

    let list = filter === "holders" ? holdersRows : filter === "buyers" ? rows.filter((r) => r.fl?.b > 0) : filter === "all" ? rows : rows.filter((r) => r.cls === filter);
    const hereW = (r) => (r.h?.pct || 0) * 1000 + (r.fl?.b5 || 0) * 10 + (r.fl?.b || 0);
    list = [...list].sort(sortBy === "score" ? (a, b) => (b.score ?? -1) - (a.score ?? -1) : sortBy === "buys" ? (a, b) => (b.fl?.b || 0) - (a.fl?.b || 0) : (a, b) => hereW(b) - hereW(a));
    $("wqBody").innerHTML = list.slice(0, 200).map(tableRow).join("") || `<tr><td colspan="12" class="muted">No wallets yet.</td></tr>`;
    const counts = Object.fromEntries(ORDER.map((k) => [k, rows.filter((r) => r.cls === k).length]));
    $("wqClassFilter").innerHTML = ORDER.filter((k) => counts[k]).map((k) =>
      `<button class="wq-chip${filter === k ? " on" : ""}" data-f="${k}" style="--c:${CLASSES[k].col}" title="${esc(CLASSES[k].tip)}">${CLASSES[k].label} ${counts[k]}</button>`).join("");
  }

  $("wqFilter").onclick = (e) => { const b = e.target.closest("button[data-v]"); if (!b) return; filter = b.dataset.v; syncSeg(); render(); };
  $("wqClassFilter").onclick = (e) => { const b = e.target.closest("button[data-f]"); if (!b) return; filter = filter === b.dataset.f ? "all" : b.dataset.f; syncSeg(); render(); };
  $("wqSort").onclick = (e) => { const b = e.target.closest("button[data-v]"); if (!b) return; sortBy = b.dataset.v; syncSeg(); render(); };
  function syncSeg() {
    for (const b of $("wqFilter").querySelectorAll("button")) b.setAttribute("aria-checked", String(b.dataset.v === filter));
    for (const b of $("wqSort").querySelectorAll("button")) b.setAttribute("aria-checked", String(b.dataset.v === sortBy));
  }
  $("wqBody").onclick = (e) => { const tr = e.target.closest("tr[data-a]"); if (tr) window.open(`https://gmgn.ai/sol/address/${tr.dataset.a}`, "_blank", "noopener"); };
  $("wqBody").onmousemove = (e) => {
    const tr = e.target.closest("tr[data-a]");
    const r = tr && rows.find((x) => x.a === tr.dataset.a);
    if (!r) return hideTip();
    const s = r.s;
    showTip(e, `<b>${esc(r.a)}</b>${s?.name ? `<div class="k">${esc(s.name)}${s.fans ? ` · ${fmtInt(s.fans)} followers` : ""}</div>` : ""}` +
      `<div class="line"><span class="k">Class</span><span>${CLASSES[r.cls].label} · score ${r.score ?? "–"}</span></div>` +
      (r.reasons.length ? `<div class="line"><span class="k">Why</span><span>${esc(r.reasons.join("; "))}</span></div>` : "") +
      (s ? `<div class="line"><span class="k">7d trades</span><span>${fmtInt(s.buys || 0)} buys · ${fmtInt(s.sells || 0)} sells</span></div>` +
        `<div class="line"><span class="k">7d wins 2x+ / losses −50%</span><span>${(s.gt5x || 0) + (s.x2to5 || 0)} / ${s.lose50 || 0} of ${fmtInt(s.tokens || 0)} tokens</span></div>` +
        `<div class="line"><span class="k">GMGN tags</span><span>${esc((s.tags || []).join(", ") || "none")}</span></div>` +
        (s.fundAt ? `<div class="line"><span class="k">Funded</span><span>${fmtAge(Date.now() - s.fundAt)} ago${s.fundFrom ? ` from ${esc(s.fundFrom)}` : ""}${s.fundAmt ? ` · ${fmtSol(s.fundAmt)} SOL` : ""}</span></div>` : "") : "") +
      (r.h ? `<div class="line"><span class="k">Holder tags here</span><span>${esc((r.h.tags || []).join(", ") || "none")}</span></div>` : "") +
      (r.act ? `<div class="line"><span class="k">Our feed, last 30 min</span><span>${fmtInt(r.act.n)} trades in ${fmtInt(r.act.coins)} coins${r.act.botShare > 0.5 ? ` · ${Math.round(r.act.botShare * 100)}% bot-labelled` : ""}</span></div>` : "") +
      `<div class="k" style="margin-top:4px">Click to open on GMGN</div>`);
  };
  $("wqBody").onmouseleave = hideTip;

  setInterval(render, 5000);
})();
