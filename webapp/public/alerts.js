// Real-flow alerts panel on the board. The server detects and scores the alerts (server.js,
// "real-flow alerts"); this file lists them, fills in their 1m / 5m / 15m results as they come
// in, and keeps a running scorecard. Uses app.js globals: metaCache, tokenUrl, openToken,
// fmtSol, fmtInt, esc, showTip, hideTip.
(() => {
  const $ = (id) => document.getElementById(id);
  const list = [];
  const byId = new Map();
  const rowEls = new Map();
  const origin = {}; // mint -> made on pump.fun (from the server's bonding-curve check)
  // the board's "Made on pump.fun" switch (app.js pumpOnly): hide other coins' alerts
  const visible = (a) => !pumpOnly || origin[a.mint] === true;
  window.addEventListener("originchange", () => render());
  let ready = false;
  let sound = localStorage.getItem("alSound") === "1";
  let notify = localStorage.getItem("alNotify") === "1" && "Notification" in window && Notification.permission === "granted";

  // ---------------------------------------------------------------- controls
  const setSound = (v) => {
    sound = v; localStorage.setItem("alSound", v ? "1" : "0");
    $("alSound").setAttribute("aria-pressed", String(v));
    $("alSound").textContent = v ? "🔊 Sound on" : "🔈 Sound off";
  };
  const setNotify = (v) => {
    notify = v; localStorage.setItem("alNotify", v ? "1" : "0");
    $("alNotify").setAttribute("aria-pressed", String(v));
    $("alNotify").textContent = v ? "Notifications on" : "Notifications off";
  };
  setSound(sound);
  setNotify(notify);
  $("alSound").onclick = () => { setSound(!sound); if (sound) beep(); };
  $("alNotify").onclick = async () => {
    if (notify) return setNotify(false);
    if (!("Notification" in window)) return alert("This browser doesn't support notifications.");
    const p = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
    setNotify(p === "granted");
  };

  let audio;
  function beep() {
    try {
      audio ||= new AudioContext();
      const o = audio.createOscillator(), g = audio.createGain();
      o.type = "sine";
      o.frequency.setValueAtTime(880, audio.currentTime);
      o.frequency.setValueAtTime(1320, audio.currentTime + 0.09);
      g.gain.setValueAtTime(0.0001, audio.currentTime);
      g.gain.exponentialRampToValueAtTime(0.18, audio.currentTime + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.3);
      o.connect(g).connect(audio.destination);
      o.start(); o.stop(audio.currentTime + 0.32);
    } catch {}
  }

  // ---------------------------------------------------------------- stream
  function connect() {
    const es = new EventSource("/alerts-stream");
    es.addEventListener("init", (m) => {
      const d = JSON.parse(m.data);
      Object.assign(metaCache, d.meta || {});
      Object.assign(origin, d.origin || {});
      list.length = 0; byId.clear(); rowEls.clear(); $("alList").replaceChildren();
      for (const a of d.alerts) upsert(a, false);
      if (d.rules) {
        const r = d.rules;
        $("alRules").textContent = `Fires when real net inflow (bots removed) is ≥ ${r.netSol10} SOL in 10s and ≥ ${r.ratio}× its 5-minute average, ` +
          `with ≥ ${r.newBuyers30} new real buyers in 30s, the top 5 buyers ≤ ${Math.round(r.top5Max * 100)}% of buying, and ≥ ${Math.round(r.realMin * 100)}% real volume. One alert per coin per ${r.cooldownMs / 60000} min.`;
      }
      ready = true;
      render();
    });
    es.onmessage = (m) => {
      const d = JSON.parse(m.data);
      Object.assign(metaCache, d.meta || {});
      Object.assign(origin, d.origin || {});
      for (const a of d.alerts || []) upsert(a, ready);
      render();
    };
  }

  function upsert(a, live) {
    const isNew = !byId.has(a.id);
    byId.set(a.id, a);
    if (isNew) {
      list.push(a);
      list.sort((x, y) => y.t - x.t);
      if (live && visible(a)) announce(a);
    } else {
      const i = list.findIndex((x) => x.id === a.id);
      if (i >= 0) list[i] = a;
    }
    a._fresh = isNew && live;
  }

  function announce(a) {
    if (sound) beep();
    if (notify && document.visibilityState !== "visible") {
      const n = new Notification(`${sym(a.mint)}: real buying ${a.ratio}× normal`, {
        body: `+${fmtSol(a.net10)} SOL real net in 10s · ${a.newBuyers} new real buyers · top 5 = ${Math.round(a.top5 * 100)}%`,
        tag: `alert-${a.id}`,
      });
      n.onclick = () => { window.open(tokenUrl(a.mint), "_blank"); };
    }
  }

  // ---------------------------------------------------------------- render
  function render() {
    const el = $("alList");
    const vis = list.filter(visible);
    $("alEmpty").hidden = vis.length > 0;
    $("alEmpty").textContent = pumpOnly
      ? "No alerts for coins made on pump.fun yet."
      : "No alerts yet. They appear here the moment a coin's real buying takes off.";
    const shown = vis.slice(0, 300);
    shown.forEach((a, i) => {
      let row = rowEls.get(a.id);
      if (!row) {
        row = makeRow(a);
        rowEls.set(a.id, row);
        const next = el.children[i];
        next ? el.insertBefore(row, next) : el.appendChild(row);
      }
      if (el.children[i] !== row) el.insertBefore(row, el.children[i] || null); // order changes with the filter
      fillRow(row, a);
      if (a._fresh) { row.classList.remove("new"); void row.offsetWidth; row.classList.add("new"); a._fresh = false; }
    });
    for (const [id, row] of rowEls) if (!shown.some((a) => a.id === id)) { row.remove(); rowEls.delete(id); }
    renderSummary(vis);
  }

  function makeRow(a) {
    const row = document.createElement("div");
    row.className = "al-row";
    row.innerHTML = `
      <span class="al-time"></span>
      <span class="al-coin"><img alt="" hidden referrerpolicy="no-referrer"><span class="ph"></span><a href="${tokenUrl(a.mint)}" target="_blank"></a></span>
      <span class="al-why"></span>
      <svg class="al-spark" viewBox="0 0 130 26" preserveAspectRatio="none" aria-hidden="true"></svg>
      <span class="al-ret mc"></span>
      <span class="al-ret r1"></span><span class="al-ret r5"></span><span class="al-ret r15"></span>
      <span class="al-ret pk"></span><span class="al-ret lo"></span>`;
    row.querySelector("img").onerror = function () { this.hidden = true; row.querySelector(".ph").hidden = false; };
    row.addEventListener("click", (e) => { if (!e.target.closest("a")) openToken(a.mint, e); });
    row.addEventListener("mousemove", (e) => showTip(e, tipHtml(byId.get(a.id))));
    row.addEventListener("mouseleave", hideTip);
    drawSpark(row.querySelector("svg"), a.spark || []);
    return row;
  }

  function fillRow(row, a) {
    const m = metaCache[a.mint];
    row.querySelector(".al-time").textContent = new Date(a.t).toLocaleTimeString([], { hour12: false });
    const link = row.querySelector(".al-coin a");
    link.textContent = sym(a.mint);
    link.title = m?.name || a.mint;
    const img = row.querySelector("img");
    if (m?.image && img.dataset.src !== m.image) { img.dataset.src = m.image; img.src = m.image; img.hidden = false; row.querySelector(".ph").hidden = true; }
    row.querySelector(".al-why").innerHTML =
      `real buying <b>${a.ratio}×</b> normal · <b>+${fmtSol(a.net10)} SOL</b> net in 10s<br>` +
      `<b>${a.newBuyers}</b> new real buyers · top 5 = <b>${Math.round(a.top5 * 100)}%</b> · <b>${Math.round(a.realPct * 100)}%</b> real`;
    row.querySelector(".mc").textContent = a.mc0 ? `$${compact(a.mc0)}` : "–";
    row.querySelector(".mc").classList.add("wait");
    const age = Date.now() - a.t;
    for (const [cls, min] of [["r1", 1], ["r5", 5], ["r15", 15]]) setRet(row.querySelector(`.${cls}`), a.ret?.[min], age < min * 60_000 && !a.incomplete ? `in ${Math.ceil((min * 60_000 - age) / 60_000)}m` : "–");
    setRet(row.querySelector(".pk"), age > 2000 || a.peak ? a.peak : undefined, "…");
    setRet(row.querySelector(".lo"), age > 2000 || a.trough ? a.trough : undefined, "…");
  }

  function setRet(el, v, pending) {
    if (v == null) { el.textContent = pending; el.className = el.className.replace(/ (up|down|wait)/g, "") + " wait"; return; }
    el.textContent = `${v >= 0 ? "+" : ""}${(v * 100).toFixed(v * 100 >= 100 || v * 100 <= -100 ? 0 : 1)}%`;
    el.className = el.className.replace(/ (up|down|wait)/g, "") + (v > 0 ? " up" : v < 0 ? " down" : "");
  }

  function drawSpark(svg, s) {
    if (!s.length) return;
    const W = 130, H = 26, mid = H / 2;
    const m = Math.max(1e-9, ...s.map(Math.abs));
    const bw = W / s.length;
    svg.innerHTML = `<line x1="0" x2="${W}" y1="${mid}" y2="${mid}" stroke="var(--grid)" stroke-width="1"/>` +
      s.map((v, i) => {
        const h = (Math.abs(v) / m) * (mid - 1);
        return h < 0.3 ? "" : `<rect x="${(i * bw).toFixed(1)}" width="${Math.max(1, bw - 0.6).toFixed(1)}" y="${(v >= 0 ? mid - h : mid).toFixed(1)}" height="${h.toFixed(1)}" fill="${v >= 0 ? "var(--buy)" : "var(--sell)"}"/>`;
      }).join("");
  }

  // ---------------------------------------------------------------- scorecard
  function renderSummary(list) {
    const scored = (m) => list.filter((a) => a.ret?.[m] != null);
    const avg = (arr) => (arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : null);
    const med = (arr) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
    const pct = (v) => (v == null ? "–" : `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}%`);
    const col = (v) => (v == null ? "" : v >= 0 ? "var(--good)" : "var(--critical)");
    const s5 = scored(5).map((a) => a.ret[5]);
    const today = list.filter((a) => Date.now() - a.t < 24 * 3600_000).length;
    const parts = [`<span><b>${fmtInt(list.length)}</b> alerts (${fmtInt(today)} in 24h)</span>`];
    if (s5.length) {
      parts.push(`<span title="Share of alerts whose price was higher 5 minutes later">Up after 5m: <b>${Math.round((s5.filter((v) => v > 0).length / s5.length) * 100)}%</b> of ${fmtInt(s5.length)}</span>`);
      for (const m of [1, 5, 15]) {
        const r = scored(m).map((a) => a.ret[m]);
        if (r.length) parts.push(`<span title="Average (median) price change ${m} min after the alert">${m}m: <b style="color:${col(avg(r))}">${pct(avg(r))}</b> avg · <b style="color:${col(med(r))}">${pct(med(r))}</b> median</span>`);
      }
      const done = list.filter((a) => a.done && !a.incomplete);
      if (done.length) parts.push(`<span title="Average best price within 15 minutes of the alert">Avg peak <b style="color:var(--good)">${pct(avg(done.map((a) => a.peak)))}</b> · avg low <b style="color:var(--critical)">${pct(avg(done.map((a) => a.trough)))}</b></span>`);
    } else if (list.length) parts.push(`<span>Results appear 5 minutes after the first alert.</span>`);
    $("alSum").innerHTML = parts.join("");
  }

  function tipHtml(a) {
    if (!a) return "";
    const m = metaCache[a.mint];
    const r = (v) => (v == null ? "–" : `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}%`);
    return `<div><b>${esc(sym(a.mint))}</b> ${esc(m?.name || "")}</div>
      <div class="mono k" style="margin-bottom:6px">${a.mint}</div>
      <div class="line"><span class="k">Alert</span><span>${new Date(a.t).toLocaleString()}</span></div>
      <div class="line"><span class="k">Real net inflow, 10s</span><span>+${fmtSol(a.net10)} SOL</span></div>
      <div class="line"><span class="k">Real buying vs 5-min average</span><span>${a.ratio}×</span></div>
      <div class="line"><span class="k">Real buyers, 30s</span><span>${a.buyers} (${a.newBuyers} new)</span></div>
      <div class="line"><span class="k">Top 5 buyers' share</span><span>${Math.round(a.top5 * 100)}%</span></div>
      <div class="line"><span class="k">Real volume, 60s</span><span>${Math.round(a.realPct * 100)}%</span></div>
      <div class="line"><span class="k">MC at alert</span><span>${a.mc0 ? "$" + compact(a.mc0) : "–"}</span></div>
      <div class="line"><span class="k">After 1m / 5m / 15m</span><span>${r(a.ret?.[1])} / ${r(a.ret?.[5])} / ${r(a.ret?.[15])}</span></div>
      <div class="line"><span class="k">Best / worst within 15m</span><span>${r(a.peak)} / ${r(a.trough)}</span></div>
      ${a.incomplete ? `<div class="k">Not fully scored: the server restarted during the 15 minutes.</div>` : ""}
      <div class="k" style="margin-top:6px">Click to open the coin's page</div>`;
  }

  function sym(mint) { const m = metaCache[mint]; return m?.symbol || `${mint.slice(0, 4)}…${mint.slice(-4)}`; }
  function compact(v) { return v >= 1e9 ? (v / 1e9).toFixed(2) + "B" : v >= 1e6 ? (v / 1e6).toFixed(2) + "M" : v >= 1e3 ? (v / 1e3).toFixed(1) + "K" : v.toFixed(0); }

  setInterval(() => { if (list.length) render(); }, 5000); // countdowns ("in 3m")
  connect();
})();
