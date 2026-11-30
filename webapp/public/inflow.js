// Inflow quality: is real money (bots removed) coming into a coin in a way that has led to a
// move, or in a way that has marked the top? Shared by server.js (logger + scorecard) and the
// token page (<script>), so both compute the same numbers.
//
// Input: one coin's trades in time order: {t, user, sol, tok, ...}. opts.rvOf(tr) returns the
// signed real SOL a trade carries (+ buy, - sell, 0 = bot activity or the non-carrying leg of
// a netted transaction).
//
// Rules come from the board's 1,775 scored alerts (Nov 29-30, 2026):
//   steady    net real buying in 4-5 of the five 10s windows before the latest one:
//             60% up after 5m, median +4%, vs 39% / -14% for all alerts
//   spike     20x+ the coin's normal buy inflow AND 6+ SOL net in 10s:
//             26% up after 5m, median -36%, 78% fell 30%+ within 15m (the top, not the start)
//   broad     top 5 buyers < 30% of real buy SOL (30s): 56% up, median +7% (small sample)
// Those numbers only cover moments when an alert fired. data/flowlog.jsonl logs every active
// coin every 10s so the rules can be re-checked on all moments (see scripts/inflow-report.js).
(function (root) {
  const RULES = {
    bucketMs: 10_000,
    buckets: 30, // 5-minute strip of 10s windows
    steadyWindows: 5, // the five 10s windows before the latest one (60s..10s ago)
    steadyMin: 4, // positive windows needed for "building"
    sellingMin: 4, // negative windows for "selling"
    baseMs: 300_000, // "normal" buy inflow: average per 10s over the 5 minutes before the last 10s
    baseFloor: 0.2, // SOL per 10s (new coins have no history)
    spikeRatio: 20,
    spikeNet10: 6, // SOL
    broadTop5: 0.3,
    concTop5: 0.6,
    quietIn60: 0.3, // real buy SOL in 60s below which the coin is "quiet"
    absorbNet60: 1, // net real SOL in 60s with no price rise = "absorbed"
    minPriceSol: 0.0001, // tiny trades have imprecise prices
  };
  const STATES = {
    building: { label: "Building", tone: "ok", text: "Real buying has kept coming for the last minute without a blow-off spike." },
    spike: { label: "Spike · likely top", tone: "hi", text: "A sudden burst far above normal. Historically this is where early holders sell, not where moves start." },
    selling: { label: "Selling", tone: "hi", text: "Real net selling in most of the last minute." },
    mixed: { label: "Mixed", tone: "mid", text: "Real flow is going both ways. No steady inflow yet." },
    quiet: { label: "Quiet", tone: "mid", text: "Almost no real buying in the last minute." },
  };

  function priceAt(h, t, minSol) {
    for (let i = h.length - 1; i >= 0; i--) if (h[i].t <= t && h[i].sol >= minSol && h[i].tok > 0) return h[i].sol / h[i].tok;
    return null;
  }

  function compute(h, now, opts = {}) {
    const R = opts.rules || RULES;
    const rvOf = opts.rvOf || ((tr) => tr.rv || 0);
    const since = opts.since || 0; // when this history starts being complete
    const B = R.bucketMs, n = R.buckets;
    const net = new Array(n).fill(0), bin = new Array(n).fill(0), bout = new Array(n).fill(0), bcount = new Array(n).fill(0);
    const t10 = now - B, t30 = now - 30_000, t60 = now - 60_000, tBase = t10 - R.baseMs;
    let in10 = 0, net10 = 0, inBase = 0, raw60 = 0, real60 = 0, in60 = 0, out60 = 0;
    const buyers = new Map(), seenBefore = new Set();
    const lo = Math.min(tBase, now - n * B);
    for (let i = h.length - 1; i >= 0; i--) {
      const tr = h[i];
      if (tr.t > now) continue;
      if (tr.t < t30) { seenBefore.add(tr.user); if (tr.t < lo) continue; }
      const rv = rvOf(tr);
      const age = now - tr.t;
      const k = n - 1 - Math.floor(age / B);
      if (k >= 0 && rv) { net[k] += rv; rv > 0 ? (bin[k] += rv) : (bout[k] -= rv); bcount[k]++; }
      if (tr.t > t10) { net10 += rv; if (rv > 0) in10 += rv; }
      else if (tr.t > tBase && rv > 0) inBase += rv;
      if (tr.t > t60) { raw60 += tr.sol; real60 += Math.abs(rv); rv > 0 ? (in60 += rv) : (out60 -= rv); }
      if (tr.t > t30 && rv > 0) buyers.set(tr.user, (buyers.get(tr.user) || 0) + rv);
    }
    const first = h.length ? h[0].t : now;
    const span = Math.min(R.baseMs, t10 - Math.max(first, since));
    const base = Math.max(R.baseFloor, span > 0 ? inBase / (span / B) : 0);
    const ratio = in10 / base;
    const buySol = [...buyers.values()].reduce((a, b) => a + b, 0);
    const top5 = buySol ? [...buyers.values()].sort((a, b) => b - a).slice(0, 5).reduce((a, b) => a + b, 0) / buySol : null;
    const newBuyers = [...buyers.keys()].filter((u) => !seenBefore.has(u)).length;
    const win = net.slice(n - 1 - R.steadyWindows, n - 1);
    const steady = win.filter((v) => v > 1e-9).length;
    const negative = win.filter((v) => v < -1e-9).length;
    const p0 = priceAt(h, now, R.minPriceSol), p60 = priceAt(h, t60, R.minPriceSol);
    const priceChg60 = p0 && p60 ? p0 / p60 - 1 : null;
    const net60 = in60 - out60;

    let state;
    if (in60 < R.quietIn60 && Math.abs(net60) < R.quietIn60) state = "quiet";
    else if (ratio >= R.spikeRatio && net10 >= R.spikeNet10) state = "spike";
    else if (steady >= R.steadyMin) state = "building";
    else if (negative >= R.sellingMin) state = "selling";
    else state = "mixed";
    const breadth = top5 == null ? null : top5 < R.broadTop5 ? "broad" : top5 > R.concTop5 ? "concentrated" : "normal";
    const absorbed = net60 >= R.absorbNet60 && priceChg60 != null && priceChg60 <= 0;

    return {
      now, state, breadth, absorbed,
      buckets: { net, in: bin, out: bout, count: bcount, ms: B },
      steady, negative, steadyOf: R.steadyWindows,
      net10, in10, base, ratio, net60, in60, out60,
      top5, buyers30: buyers.size, newBuyers30: newBuyers,
      realPct60: raw60 ? real60 / raw60 : null,
      p0, priceChg60,
    };
  }

  root.Inflow = { compute, RULES, STATES };
})(typeof globalThis !== "undefined" ? globalThis : window);
