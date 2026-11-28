// Real-flow classifier: which of a coin's trades are genuine demand and which are bot activity.
// Shared by server.js (imported for its side effect) and the token page (<script>).
//
// Input: one coin's trades, in time order: {t, sig, buy, sol, tok, user, slot}.
// Each transaction is first netted (a transaction that buys and sells the coin keeps only its
// net SOL), giving "units". A unit is bot activity when it is:
//   roundtrip  the transaction bought and sold the coin and netted to ~0
//   dust       under RULES.dustSol (bump bots)
//   wash       its wallet keeps buying and selling this coin and ends roughly flat
//   sandwich   its wallet bought and sold the coin in the same block around someone else's trade
//   bundle     one of several fresh wallets buying near-identical amounts in the same block
//   hfbot      its wallet is a high-frequency bot across all coins (opts.botWallets, found by
//              the server: 15+ coins or 60+ trades in a minute, which no person does)
// The SOL that round trips cancel out is bot volume too.
(function (root) {
  const RULES = {
    dustSol: 0.002,
    washMinTrades: 4, // buys + sells
    washMinSide: 2, // at least this many buys and this many sells
    washMinGross: 0.2, // SOL
    washMaxNetShare: 0.15, // |buys - sells| / (buys + sells)
    bundleMinWallets: 4,
    bundleSizeTol: 0.02, // sizes within 2% of each other
    hfCoinsPerMin: 15, // high-frequency bot: distinct coins traded in the last minute
    hfTradesPerMin: 60, // ... or trades in the last minute
  };
  const REASONS = {
    roundtrip: "bought and sold in one transaction",
    dust: "dust trade (bump bot)",
    wash: "wash wallet: keeps trading both ways, ends flat",
    sandwich: "sandwich bot: bought and sold around another trade in the same block",
    bundle: "bundle: several fresh wallets bought the same size in the same block",
    hfbot: "high-frequency bot: trades dozens of coins or 60+ times a minute",
  };

  // opts.botWallets: wallets known to be bots from activity across all coins (has(user))
  function classify(trades, rules = RULES, opts = {}) {
    // 1. net each transaction
    const bySig = new Map();
    for (const tr of trades) {
      let g = bySig.get(tr.sig);
      if (!g) bySig.set(tr.sig, (g = { b: 0, s: 0, net: 0, gross: 0, legs: [], last: tr }));
      tr.buy ? g.b++ : g.s++;
      g.net += tr.buy ? tr.sol : -tr.sol;
      g.gross += tr.sol;
      g.legs.push(tr);
      g.last = tr;
    }
    const units = [];
    for (const g of bySig.values()) {
      const last = g.last;
      const rt = g.b > 0 && g.s > 0;
      const sol = Math.abs(g.net);
      // keep the price of the last leg (SOL per raw token unit)
      const tok = last.sol > 0 && last.tok > 0 ? sol * (last.tok / last.sol) : 0;
      units.push({
        t: last.t, sig: last.sig, user: last.user, slot: last.slot, venue: last.venue,
        buy: rt ? g.net > 0 : last.buy, sol, tok, gross: g.gross, legs: g.legs, rt,
        reason: rt && sol < 1e-6 ? "roundtrip" : null,
      });
    }
    units.sort((a, b) => a.t - b.t);

    // 2. high-frequency bots, then dust
    if (opts.botWallets) for (const u of units) if (!u.reason && opts.botWallets.has(u.user)) u.reason = "hfbot";
    for (const u of units) if (!u.reason && u.sol < rules.dustSol) u.reason = "dust";

    // 3. wash wallets
    const byUser = new Map();
    for (const u of units) {
      if (u.reason) continue;
      let w = byUser.get(u.user);
      if (!w) byUser.set(u.user, (w = { nb: 0, ns: 0, b: 0, s: 0, units: [] }));
      if (u.buy) { w.nb++; w.b += u.sol; } else { w.ns++; w.s += u.sol; }
      w.units.push(u);
    }
    for (const w of byUser.values()) {
      const gross = w.b + w.s;
      if (w.nb >= rules.washMinSide && w.ns >= rules.washMinSide && w.nb + w.ns >= rules.washMinTrades &&
          gross >= rules.washMinGross && Math.abs(w.b - w.s) / gross <= rules.washMaxNetShare) {
        for (const u of w.units) u.reason = "wash";
      }
    }

    // 4 + 5. same-block patterns (need the block number)
    const bySlot = new Map();
    for (const u of units) {
      if (u.slot == null) continue;
      let a = bySlot.get(u.slot);
      if (!a) bySlot.set(u.slot, (a = []));
      a.push(u);
    }
    const seenUsers = new Set(); // wallets with an earlier trade in this coin (for "fresh")
    const slots = [...bySlot.keys()].sort((a, b) => a - b);
    for (const slot of slots) {
      const list = bySlot.get(slot);
      // sandwich: a wallet buys and sells in separate transactions in the same block, with
      // another wallet trading in that block too
      const users = new Set(list.map((u) => u.user));
      if (users.size >= 2) {
        const sides = new Map();
        for (const u of list) {
          const x = sides.get(u.user) || sides.set(u.user, { b: false, s: false, us: [] }).get(u.user);
          u.buy ? (x.b = true) : (x.s = true);
          x.us.push(u);
        }
        for (const x of sides.values()) if (x.b && x.s && x.us.length >= 2) for (const u of x.us) if (!u.reason) u.reason = "sandwich";
      }
      // bundle: several fresh wallets buying near-identical sizes in the same block
      const buys = list.filter((u) => u.buy && !u.reason && !seenUsers.has(u.user)).sort((a, b) => a.sol - b.sol);
      for (let i = 0; i < buys.length; ) {
        let j = i;
        while (j + 1 < buys.length && buys[j + 1].sol <= buys[i].sol * (1 + rules.bundleSizeTol)) j++;
        const group = buys.slice(i, j + 1);
        if (new Set(group.map((u) => u.user)).size >= rules.bundleMinWallets) for (const u of group) u.reason = "bundle";
        i = j + 1;
      }
      for (const u of list) seenUsers.add(u.user);
    }

    // stats
    const st = { rawSol: 0, rawCount: trades.length, realSol: 0, realCount: 0, bySol: {}, byCount: {} };
    for (const tr of trades) st.rawSol += tr.sol;
    // counts are in raw trades (legs), so real + bot counts add up to rawCount
    const add = (reason, sol, n) => { st.bySol[reason] = (st.bySol[reason] || 0) + sol; st.byCount[reason] = (st.byCount[reason] || 0) + n; };
    for (const u of units) {
      if (u.rt && u.gross - u.sol > 1e-9) add("roundtrip", u.gross - u.sol, 0); // SOL the round trip cancelled out
      if (u.reason) add(u.reason, u.sol, u.legs.length);
      else {
        st.realSol += u.sol;
        st.realCount++;
        if (u.legs.length > 1) add("roundtrip", 0, u.legs.length - 1);
      }
    }
    return { units, stats: st };
  }

  root.RealFlow = { classify, RULES, REASONS };
})(typeof globalThis !== "undefined" ? globalThis : window);
