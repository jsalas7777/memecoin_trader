// Live "most-traded coins right now" server.
//
// One websocket to Helius (standard Solana `logsSubscribe`, available on the free plan)
// listens to every transaction that touches pump.fun (bonding curve) or PumpSwap (the AMM
// pump.fun coins graduate to). Each trade emits an Anchor event in the logs, which we decode
// to get the coin's mint without fetching the transaction. Trades are aggregated into rolling
// windows (1s / 5s / 30s / 60s) and pushed to browsers over Server-Sent Events.
//
// No dependencies: Node >= 22 has a global WebSocket client and fetch.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "./public/realflow.js"; // defines globalThis.RealFlow (shared with the token page)

const RF = globalThis.RealFlow;

const ROOT = path.dirname(fileURLToPath(import.meta.url));
loadDotEnv(path.join(ROOT, ".env"));

const PORT = Number(process.env.PORT || 3000);
const KEY = process.env.HELIUS_API_KEY || "";
const WS_URL = process.env.RPC_WS_URL || (KEY && `wss://mainnet.helius-rpc.com/?api-key=${KEY}`);
const HTTP_URL = process.env.RPC_HTTP_URL || (KEY && `https://mainnet.helius-rpc.com/?api-key=${KEY}`);
const COMMITMENT = process.env.COMMITMENT || "processed"; // processed = fastest
// GMGN OpenAPI (read-only): older candles, holder counts, SOL/USD. Falls back to GMGN's
// public test key, which is shared by everyone and rate limited.
const GMGN_KEY = process.env.GMGN_API_KEY || "gmgn_solbscbaseethmonadtron";
const HISTORY_MIN = Number(process.env.HISTORY_MIN || 30); // per-coin trade history kept for token pages
if (!WS_URL || !HTTP_URL) {
  console.error("Missing HELIUS_API_KEY. Copy .env.example to .env and paste your free key from https://dashboard.helius.dev");
  process.exit(1);
}

const PUMP_FUN = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const PUMP_SWAP = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
const WSOL = "So11111111111111111111111111111111111111112";

// Anchor event discriminators (first 8 bytes of the "Program data:" payload).
const D_PUMP_TRADE = "bddb7fd34ee661ee"; // pump.fun TradeEvent
const D_AMM_BUY = "67f4521f2cf57777"; // PumpSwap BuyEvent
const D_AMM_SELL = "3e2f370aa503dc2a"; // PumpSwap SellEvent

const WINDOWS = [1, 5, 30, 60]; // seconds
const KEEP_MS = 60_000;
const TOP_N = 25;
const SPARK_SECONDS = 30;
const TICK_MS = 250;
// Flow map: SOL in (buys) / SOL out (sells) per coin, kept in 1-second buckets.
const FLOW_WINDOWS = [10, 60, 300, 900]; // seconds
const FLOW_KEEP_S = 900;
const FLOW_TICK_MS = 500;
const HIST_MS = HISTORY_MIN * 60_000;
const HOLDER_EVERY_MS = 10_000; // holder count sample interval while a token page is open
const HOLDER_GRACE_MS = 10 * 60_000; // keep sampling this long after the last viewer leaves

// ---------------------------------------------------------------- state

/** @type {{t:number, sig:string, mint:string, buy:boolean, sol:number, user:string, venue:string}[]} */
let trades = [];
const seenSigs = new Map(); // signature -> time, to dedupe a tx reported by both subscriptions
const poolMint = new Map(); // PumpSwap pool -> {mint, solIsBase, solIsQuote}
const pendingPools = new Map(); // pool -> [events waiting for the pool's mint]
const meta = new Map(); // mint -> {symbol, name, image} | null (lookup failed)
const metaQueue = new Set();
const flowBuckets = new Map(); // epoch second -> Map(mint -> {b, s, nb, ns, amm})
const hist = new Map(); // mint -> every trade of the last HISTORY_MIN minutes (for token pages)
const dirtyMints = new Set(); // coins with new trades since the last real-flow classification
const tokenWatch = new Map(); // mint -> {clients:Set, outbox:[], holders:[{t,n}], lastViewer, nextHolderAt, busy}
const flowTx = new Map(); // signature+mint -> {sec, net, t}: net SOL of that tx for that coin
const stats = { connected: false, msgs: 0, msgRate: 0, lastMsgAt: 0, error: "", since: Date.now() };

// ---------------------------------------------------------------- upstream websocket

let ws;
let reconnectDelay = 1000;
function connect() {
  console.log(`[ws] connecting to ${mask(WS_URL)}`);
  ws = new WebSocket(WS_URL);
  const subIds = new Map();
  ws.onopen = () => {
    stats.connected = true;
    stats.error = "";
    reconnectDelay = 1000;
    console.log("[ws] connected, subscribing to pump.fun + PumpSwap logs");
    [PUMP_FUN, PUMP_SWAP].forEach((program, i) =>
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "logsSubscribe", params: [{ mentions: [program] }, { commitment: COMMITMENT }] })),
    );
  };
  ws.onmessage = (m) => {
    stats.msgs++;
    stats.lastMsgAt = Date.now();
    let d;
    try { d = JSON.parse(m.data); } catch { return; }
    if (d.error) { stats.error = d.error.message || JSON.stringify(d.error); console.error("[ws] error:", stats.error); return; }
    if (d.id) { subIds.set(d.result, d.id); return; }
    const v = d.params?.result?.value;
    if (v) onLogs(v, d.params.result.context?.slot);
  };
  ws.onerror = (e) => { stats.error = e.message || "websocket error"; };
  ws.onclose = (e) => {
    stats.connected = false;
    if (e.code !== 1000) stats.error = stats.error || `closed (${e.code}${e.reason ? " " + e.reason : ""})`;
    console.log(`[ws] closed (${e.code}); reconnecting in ${reconnectDelay}ms`);
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
  };
}
// pump.fun never goes quiet for long, so silence means a dead socket.
setInterval(() => {
  if (stats.connected && Date.now() - stats.lastMsgAt > 30_000) { stats.error = "no data for 30s"; ws.close(); }
}, 5000);

function onLogs(v, slot) {
  if (v.err) return; // failed tx: no trade happened
  const now = Date.now();
  if (seenSigs.has(v.signature)) return;
  seenSigs.set(v.signature, now);

  // Track which program is running: other programs in the same transaction (pump.fun forks,
  // aggregators) can emit events with the same Anchor name and discriminator, but a different
  // layout. Only decode events emitted while pump.fun / PumpSwap itself is running.
  const stack = [];
  for (const line of v.logs) {
    if (line.startsWith("Program ") && !line.startsWith("Program data: ") && !line.startsWith("Program log: ")) {
      const m = line.match(/^Program (\w+) (invoke|success|failed)/);
      if (m) { if (m[2] === "invoke") stack.push(m[1]); else stack.pop(); }
      continue;
    }
    if (!line.startsWith("Program data: ")) continue;
    const running = stack.at(-1);
    let b;
    try { b = Buffer.from(line.slice(14), "base64"); } catch { continue; }
    if (b.length < 8) continue;
    const disc = b.toString("hex", 0, 8);
    if (disc === D_PUMP_TRADE && b.length >= 97 && running === PUMP_FUN) {
      // mint[8..40] sol_amount u64[40] token_amount u64[48] is_buy u8[56] user[57..89]
      record({ t: now, slot, sig: v.signature, mint: b58(b.subarray(8, 40)), buy: b[56] === 1, sol: Number(b.readBigUInt64LE(40)) / 1e9, tok: Number(b.readBigUInt64LE(48)), user: b58(b.subarray(57, 89)), venue: "pump" });
    } else if ((disc === D_AMM_BUY || disc === D_AMM_SELL) && b.length >= 184 && running === PUMP_SWAP) {
      // timestamp[8] base_amount[16] ... quote_amount[64] ... pool[120..152] user[152..184]
      const ev = { t: now, slot, sig: v.signature, poolBuy: disc === D_AMM_BUY, base: Number(b.readBigUInt64LE(16)), quote: Number(b.readBigUInt64LE(64)), user: b58(b.subarray(152, 184)) };
      const pool = b58(b.subarray(120, 152));
      const info = poolMint.get(pool);
      if (info) recordAmm(ev, info);
      else if (info === undefined) {
        if (!pendingPools.has(pool)) pendingPools.set(pool, []);
        const q = pendingPools.get(pool);
        if (q.length < 500) q.push(ev);
      }
    }
  }
}

function recordAmm(ev, info) {
  // A pool "buy" buys the base token. When SOL is the base, that is a sell of the memecoin.
  const buy = info.solIsBase ? !ev.poolBuy : ev.poolBuy;
  const sol = info.solIsBase ? ev.base / 1e9 : info.solIsQuote ? ev.quote / 1e9 : 0;
  const tok = info.solIsBase ? ev.quote : ev.base; // raw token units (divide by 10^decimals)
  record({ t: ev.t, slot: ev.slot, sig: ev.sig, mint: info.mint, buy, sol, tok, user: ev.user, venue: "pumpswap" });
}

const outbox = []; // trades not yet sent to browsers (the live trade list)
let nextId = 1;
const NOT_MEMECOINS = new Set([WSOL, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" /* USDC */, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" /* USDT */]);
function record(tr) {
  if (NOT_MEMECOINS.has(tr.mint)) return;
  tr.id = nextId++;
  tr.sol = +tr.sol.toFixed(6);
  trades.push(tr);
  if (outbox.length < 5000) outbox.push(tr);
  addFlow(tr);
  let h = hist.get(tr.mint);
  if (!h) hist.set(tr.mint, (h = []));
  h.push(tr);
  dirtyMints.add(tr.mint);
  const watch = tokenWatch.get(tr.mint);
  if (watch && watch.clients.size && watch.outbox.length < 5000) watch.outbox.push(tr);
}

// Flow is netted per transaction and coin: a bot that buys and sells the same coin in one
// transaction (arbitrage, ~3/4 of raw SOL volume) only counts for the SOL it actually left in
// or took out, so round trips don't look like huge rivers.
function addFlow(tr) {
  if (!(tr.sol > 0)) return; // non-SOL pairs move no SOL
  const key = tr.sig + tr.mint;
  const prev = flowTx.get(key);
  if (prev) applyFlow(prev.sec, tr.mint, prev.net, -1, false);
  const sec = prev ? prev.sec : Math.floor(tr.t / 1000);
  const net = (prev ? prev.net : 0) + (tr.buy ? tr.sol : -tr.sol);
  flowTx.set(key, { sec, net, t: tr.t });
  applyFlow(sec, tr.mint, net, 1, tr.venue === "pumpswap");
  if (flowClients.size && flowOutbox.length < 5000) flowOutbox.push(tr);
}

function applyFlow(sec, mint, net, sign, amm) {
  let bk = flowBuckets.get(sec);
  if (!bk) flowBuckets.set(sec, (bk = new Map()));
  let e = bk.get(mint);
  if (!e) bk.set(mint, (e = { b: 0, s: 0, nb: 0, ns: 0, amm: false }));
  if (net > 1e-9) { e.b += sign * net; e.nb += sign; }
  else if (net < -1e-9) { e.s -= sign * net; e.ns += sign; }
  if (amm) e.amm = true;
}

function pruneFlow(nowSec) {
  for (const sec of flowBuckets.keys()) if (sec <= nowSec - FLOW_KEEP_S) flowBuckets.delete(sec);
  for (const [key, v] of flowTx) { if (nowSec * 1000 - v.t > KEEP_MS) flowTx.delete(key); else break; }
}

// ---------------------------------------------------------------- real flow
// Once a second, re-classify the recent trades of every coin that traded (realflow.js) and
// write the result onto each trade: rv = signed real SOL it carries (+ buy, - sell), ru = 1 if
// it carries one real transaction, bot = why it is bot activity. A wallet can turn out to be a
// wash wallet later, so its earlier trades are re-labelled too.
setInterval(() => {
  const mints = [...dirtyMints];
  dirtyMints.clear();
  for (const mint of mints) {
    const h = hist.get(mint);
    if (!h) continue;
    for (const tr of h) { tr.rv = 0; tr.ru = 0; tr.bot = null; tr.cls = true; }
    for (const u of RF.classify(h, RF.RULES, { botWallets }).units) {
      const carrier = u.legs[u.legs.length - 1];
      if (u.reason) for (const leg of u.legs) leg.bot = u.reason;
      else {
        carrier.rv = u.buy ? u.sol : -u.sol;
        carrier.ru = 1;
        for (const leg of u.legs) if (leg !== carrier) leg.bot = "roundtrip";
      }
    }
  }
}, 1000);

// High-frequency bots: wallets that traded 15+ coins or made 60+ trades in the last minute,
// across all coins (one wallet was ~10% of all trades). Flagged for 10 minutes.
const botWallets = new Map(); // wallet -> {until, coins, trades}
setInterval(() => {
  const now = Date.now();
  const per = new Map();
  for (const tr of trades) { // last 60s
    let x = per.get(tr.user);
    if (!x) per.set(tr.user, (x = { coins: new Set(), n: 0 }));
    x.coins.add(tr.mint);
    x.n++;
  }
  for (const [user, x] of per) {
    if (x.coins.size >= RF.RULES.hfCoinsPerMin || x.n >= RF.RULES.hfTradesPerMin) {
      if (!botWallets.has(user)) for (const m of x.coins) dirtyMints.add(m); // re-label their trades
      botWallets.set(user, { until: now + 10 * 60_000, coins: x.coins.size, trades: x.n });
    }
  }
  for (const [user, x] of botWallets) if (x.until < now) botWallets.delete(user);
}, 5000);
// the flagged bot wallets that traded this coin (sent to its token page)
function botWalletsFor(mint) {
  const out = new Set();
  for (const tr of hist.get(mint) || []) if (botWallets.has(tr.user)) out.add(tr.user);
  return [...out];
}

// Real part of a trade. Trades not classified yet (under a second old) count as real for now.
const realOf = (tr) => (tr.cls ? tr : { rv: tr.buy ? tr.sol : -tr.sol, ru: 1 });

// Per window: SOL that flowed into each coin (buys) and out of it (sells).
// Sends the coins with the most total flow plus the biggest net inflows and net outflows.
function flowSnapshot() {
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  pruneFlow(nowSec);
  const secs = [...flowBuckets.keys()].sort((a, b) => b - a); // newest first
  const acc = new Map();
  const tot = { in: 0, out: 0, trades: 0 };
  const windows = {};
  const shown = new Set();
  // real flow per window, from the per-coin trade history
  const real = Object.fromEntries(FLOW_WINDOWS.map((w) => [w, { map: new Map(), in: 0, out: 0 }]));
  const maxAge = FLOW_WINDOWS.at(-1) * 1000;
  for (const [mint, h] of hist) {
    for (let i = h.length - 1; i >= 0; i--) {
      const age = now - h[i].t;
      if (age >= maxAge) break;
      const rv = realOf(h[i]).rv;
      if (!rv) continue;
      for (const w of FLOW_WINDOWS) {
        if (age >= w * 1000) continue;
        const R = real[w];
        let x = R.map.get(mint);
        if (!x) R.map.set(mint, (x = { rin: 0, rout: 0 }));
        if (rv > 0) { x.rin += rv; R.in += rv; } else { x.rout -= rv; R.out -= rv; }
      }
    }
  }
  let si = 0;
  for (const w of FLOW_WINDOWS) {
    // window w covers the current (partial) second and the w-1 seconds before it
    while (si < secs.length && secs[si] > nowSec - w) {
      for (const [mint, e] of flowBuckets.get(secs[si])) {
        let a = acc.get(mint);
        if (!a) acc.set(mint, (a = { mint, in: 0, out: 0, buys: 0, sells: 0, amm: false }));
        a.in += e.b; a.out += e.s; a.buys += e.nb; a.sells += e.ns; a.amm ||= e.amm;
        tot.in += e.b; tot.out += e.s; tot.trades += e.nb + e.ns;
      }
      si++;
    }
    const all = [...acc.values()].filter((r) => r.in + r.out > 1e-6);
    for (const r of all) { const x = real[w].map.get(r.mint); r.rin = x?.rin || 0; r.rout = x?.rout || 0; }
    const pick = new Map();
    const take = (arr, n) => arr.slice(0, n).forEach((r) => pick.set(r.mint, r));
    take([...all].sort((a, b) => b.in + b.out - (a.in + a.out)), 40);
    take([...all].sort((a, b) => b.in - b.out - (a.in - a.out)), 25);
    take([...all].sort((a, b) => a.in - a.out - (b.in - b.out)), 25);
    // the same lists by real flow (bots removed), for the map's "Real flow only" switch
    take([...all].sort((a, b) => b.rin + b.rout - (a.rin + a.rout)), 40);
    take([...all].sort((a, b) => b.rin - b.rout - (a.rin - a.rout)), 25);
    take([...all].sort((a, b) => a.rin - a.rout - (b.rin - b.rout)), 25);
    const rows = [...pick.values()].map((r) => ({ mint: r.mint, in: +Math.max(0, r.in).toFixed(4), out: +Math.max(0, r.out).toFixed(4), rin: +r.rin.toFixed(4), rout: +r.rout.toFixed(4), buys: r.buys, sells: r.sells, venue: r.amm ? "pumpswap" : "pump" }));
    rows.forEach((r) => shown.add(r.mint));
    windows[w] = { coins: all.length, in: +tot.in.toFixed(4), out: +tot.out.toFixed(4), rin: +real[w].in.toFixed(4), rout: +real[w].out.toFixed(4), realCoins: real[w].map.size, trades: tot.trades, covered: Math.min(w, Math.floor((now - stats.since) / 1000)), rows };
  }
  return { now, status: statusInfo(), windows, meta: metaForTop(shown) };
}

function statusInfo() {
  return { connected: stats.connected, error: stats.error, msgRate: stats.msgRate, pendingPools: pendingPools.size, upstream: mask(WS_URL), commitment: COMMITMENT };
}

// Metadata for coins on a top list; unknown ones are queued for lookup.
function metaForTop(mints) {
  const out = {};
  for (const mint of mints) {
    if (meta.has(mint)) { if (meta.get(mint)) out[mint] = meta.get(mint); }
    else metaQueue.add(mint);
  }
  return out;
}

function metaFor(mints) {
  const out = {};
  for (const m of mints) if (meta.get(m)) out[m] = meta.get(m);
  return out;
}

// ---------------------------------------------------------------- HTTP RPC lookups (batched, rate-friendly)

async function rpc(method, params) {
  const r = await fetch(HTTP_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  if (!r.ok) throw new Error(`${method} HTTP ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

// Resolve PumpSwap pools to their coin. Pool account: base_mint at byte 43, quote_mint at 75.
let poolBusy = false;
setInterval(async () => {
  if (poolBusy || pendingPools.size === 0) return;
  poolBusy = true;
  const pools = [...pendingPools.keys()].slice(0, 100);
  try {
    const res = await rpc("getMultipleAccounts", [pools, { encoding: "base64", commitment: "confirmed" }]);
    res.value.forEach((acc, i) => {
      const pool = pools[i];
      const evs = pendingPools.get(pool) || [];
      pendingPools.delete(pool);
      if (!acc || acc.owner !== PUMP_SWAP) { poolMint.set(pool, null); return; }
      const d = Buffer.from(acc.data[0], "base64");
      const base = b58(d.subarray(43, 75));
      const quote = b58(d.subarray(75, 107));
      const info = { mint: base === WSOL ? quote : base, solIsBase: base === WSOL, solIsQuote: quote === WSOL };
      poolMint.set(pool, info);
      for (const ev of evs) recordAmm(ev, info);
    });
  } catch (e) {
    console.error("[rpc] pool lookup failed:", e.message, e.cause?.code || e.cause?.message || "");
  } finally {
    poolBusy = false;
  }
}, 300);

// Names, symbols and images via Helius DAS (getAssetBatch), only for coins that make a top list.
let metaBusy = false;
setInterval(async () => {
  if (metaBusy || metaQueue.size === 0) return;
  metaBusy = true;
  const ids = [...metaQueue].slice(0, 100);
  ids.forEach((id) => metaQueue.delete(id));
  try {
    const assets = await rpc("getAssetBatch", { ids });
    ids.forEach((id, i) => {
      const a = assets?.[i];
      const md = a?.content?.metadata || {};
      const ti = a?.token_info || {};
      meta.set(id, {
        symbol: md.symbol || ti.symbol || "",
        name: md.name || "",
        image: a?.content?.files?.[0]?.cdn_uri || a?.content?.links?.image || "",
        decimals: ti.decimals ?? null,
        supply: ti.supply != null && ti.decimals != null ? ti.supply / 10 ** ti.decimals : null,
      });
    });
  } catch (e) {
    console.error("[rpc] metadata lookup failed:", e.message, e.cause?.code || e.cause?.message || "");
    ids.forEach((id) => meta.set(id, null)); // don't hammer; retried below
    setTimeout(() => ids.forEach((id) => meta.delete(id)), 60_000);
  } finally {
    metaBusy = false;
  }
}, 1500);

// ---------------------------------------------------------------- aggregation

function snapshot() {
  const now = Date.now();
  // prune
  let cut = 0;
  while (cut < trades.length && now - trades[cut].t > KEEP_MS) cut++;
  if (cut) trades = trades.slice(cut);
  for (const [sig, t] of seenSigs) { if (now - t > KEEP_MS) seenSigs.delete(sig); else break; }

  const perWindow = WINDOWS.map(() => new Map());
  const totalSigs = Array.from({ length: 60 }, () => new Set());
  const spark = new Map(); // mint -> per-second unique tx counts (oldest first)
  const sparkSigs = new Map();

  for (let i = trades.length - 1; i >= 0; i--) {
    const tr = trades[i];
    const age = now - tr.t;
    const sec = Math.floor(age / 1000);
    if (sec < 60) totalSigs[59 - sec].add(tr.sig);
    if (sec < SPARK_SECONDS) {
      if (!sparkSigs.has(tr.mint)) sparkSigs.set(tr.mint, Array.from({ length: SPARK_SECONDS }, () => new Set()));
      sparkSigs.get(tr.mint)[SPARK_SECONDS - 1 - sec].add(tr.sig);
    }
    WINDOWS.forEach((w, wi) => {
      if (age >= w * 1000) return;
      const m = perWindow[wi];
      let c = m.get(tr.mint);
      if (!c) m.set(tr.mint, (c = { mint: tr.mint, sigs: new Set(), buySigs: new Set(), sellSigs: new Set(), traders: new Set(), sol: 0, realSol: 0, realTx: 0, clsSol: 0, venues: new Set() }));
      if (tr.cls) { // real % only over trades the classifier has seen (it runs every second)
        c.clsSol += tr.sol;
        c.realSol += Math.abs(tr.rv);
        c.realTx += tr.ru;
      }
      c.sigs.add(tr.sig);
      (tr.buy ? c.buySigs : c.sellSigs).add(tr.sig);
      c.traders.add(tr.user);
      c.sol += tr.sol;
      c.venues.add(tr.venue);
    });
  }

  const windows = {};
  const shown = new Set();
  WINDOWS.forEach((w, wi) => {
    const all = [...perWindow[wi].values()]
      .map((c) => ({ mint: c.mint, tx: c.sigs.size, buys: c.buySigs.size, sells: c.sellSigs.size, traders: c.traders.size, sol: +c.sol.toFixed(6), realSol: +c.realSol.toFixed(6), clsSol: +c.clsSol.toFixed(6), realTx: c.realTx, venue: c.venues.has("pumpswap") ? "pumpswap" : "pump" }));
    const rows = [...all].sort((a, b) => b.tx - a.tx || b.sol - a.sol).slice(0, TOP_N);
    const rowsReal = [...all].sort((a, b) => b.realTx - a.realTx || b.realSol - a.realSol).slice(0, TOP_N);
    rows.forEach((r) => shown.add(r.mint));
    rowsReal.forEach((r) => shown.add(r.mint));
    windows[w] = { coins: perWindow[wi].size, tx: new Set(trades.filter((t) => now - t.t < w * 1000).map((t) => t.sig)).size, realTx: all.reduce((s, r) => s + r.realTx, 0), rows, rowsReal };
  });

  const metaOut = metaForTop(shown);
  for (const mint of shown) {
    const s = sparkSigs.get(mint);
    if (s) spark.set(mint, s.map((x) => x.size));
  }

  return {
    now,
    status: statusInfo(),
    totals: totalSigs.map((s) => s.size),
    windows,
    spark: Object.fromEntries(spark),
    meta: metaOut,
  };
}

let lastMsgs = 0;
setInterval(() => { stats.msgRate = stats.msgs - lastMsgs; lastMsgs = stats.msgs; }, 1000);

// ---------------------------------------------------------------- HTTP server + SSE

const clients = new Set();
setInterval(() => {
  const fresh = outbox.splice(0);
  if (clients.size === 0) return;
  const snap = snapshot();
  snap.trades = fresh;
  Object.assign(snap.meta, metaFor(new Set(fresh.map((t) => t.mint))));
  const payload = `data: ${JSON.stringify(snap)}\n\n`;
  for (const res of clients) res.write(payload);
}, TICK_MS);
// keep pruning even with no browser open
setInterval(() => { if (clients.size === 0) snapshot(); pruneFlow(Math.floor(Date.now() / 1000)); }, 5000);

// Flow map stream: new trades every tick (the map animates them), flow totals every second.
const flowClients = new Set();
const flowOutbox = [];
let flowTick = 0;
setInterval(() => {
  const batch = flowOutbox.splice(0);
  if (flowClients.size === 0) return;
  // one dot per transaction and coin, sized by its net SOL (round trips mostly vanish)
  const perTx = new Map();
  for (const tr of batch) {
    const k = tr.sig + tr.mint;
    const x = perTx.get(k) || perTx.set(k, { t: tr.t, mint: tr.mint, net: 0 }).get(k);
    x.net += tr.buy ? tr.sol : -tr.sol;
  }
  const fresh = [...perTx.values()].filter((x) => Math.abs(x.net) > 1e-6).map((x) => ({ t: x.t, mint: x.mint, buy: x.net > 0, sol: +Math.abs(x.net).toFixed(6) }));
  const msg = flowTick++ % 2 === 0 ? flowSnapshot() : { now: Date.now(), status: statusInfo(), meta: {} };
  msg.trades = fresh;
  const payload = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of flowClients) res.write(payload);
}, FLOW_TICK_MS);

// ---------------------------------------------------------------- token pages

// Per-coin trade history: drop trades older than HISTORY_MIN.
setInterval(() => {
  const cut = Date.now() - HIST_MS;
  for (const [mint, h] of hist) {
    let i = 0;
    while (i < h.length && h[i].t < cut) i++;
    if (i === h.length) hist.delete(mint);
    else if (i) h.splice(0, i);
  }
}, 10_000);

const compact = (tr) => ({ id: tr.id, t: tr.t, slot: tr.slot, sig: tr.sig, buy: tr.buy, sol: tr.sol, tok: tr.tok, user: tr.user, venue: tr.venue });

function watchOf(mint) {
  let w = tokenWatch.get(mint);
  if (!w) tokenWatch.set(mint, (w = { clients: new Set(), outbox: [], holders: [], lastViewer: Date.now(), nextHolderAt: 0, busy: false }));
  return w;
}

// New trades of each open token page, 4x per second; holders and meta ride along.
setInterval(() => {
  for (const [mint, w] of tokenWatch) {
    if (!w.clients.size) { w.outbox.length = 0; continue; }
    const fresh = w.outbox.splice(0);
    const msg = { now: Date.now(), trades: fresh.map(compact), solUsd: gmgnState.solUsd };
    if ((w.tick = (w.tick || 0) + 1) % 8 === 0) msg.botWallets = botWalletsFor(mint); // every 2s
    if (w.newHolders?.length) { msg.holders = w.newHolders; w.newHolders = []; }
    if (meta.get(mint) && !w.metaSent) { msg.meta = meta.get(mint); w.metaSent = true; }
    const payload = `data: ${JSON.stringify(msg)}\n\n`;
    for (const res of w.clients) res.write(payload);
  }
}, TICK_MS);

// GMGN: request pacing, SOL/USD and holder counts.
const gmgnState = { solUsd: null, next: 0, error: "" };
async function gmgn(pathname, params) {
  const wait = gmgnState.next - Date.now();
  gmgnState.next = Math.max(Date.now(), gmgnState.next) + 450; // stay well under the free 5 points/s
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const q = new URLSearchParams({ ...params, timestamp: String(Math.floor(Date.now() / 1000)), client_id: crypto.randomUUID() });
  const r = await fetch(`https://openapi.gmgn.ai${pathname}?${q}`, { headers: { "X-APIKEY": GMGN_KEY } });
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (j.code !== 0) throw new Error(`GMGN ${pathname}: ${j.error || j.message || r.status}`);
  return j.data;
}

async function refreshSolUsd() {
  try {
    const d = await gmgn("/v1/token/info", { chain: "sol", address: WSOL });
    const p = Number(d?.price?.price);
    if (p > 0) gmgnState.solUsd = p;
  } catch (e) { console.error("[gmgn] SOL price:", e.message); }
}
refreshSolUsd();
setInterval(() => { if ([...tokenWatch.values()].some((w) => w.clients.size)) refreshSolUsd(); }, 60_000);

setInterval(() => {
  const now = Date.now();
  for (const [mint, w] of tokenWatch) {
    if (w.clients.size) w.lastViewer = now;
    else if (now - w.lastViewer > HOLDER_GRACE_MS) { if (!w.holders.length || now - w.lastViewer > 60 * 60_000) tokenWatch.delete(mint); continue; }
    if (w.busy || now < w.nextHolderAt) continue;
    w.busy = true;
    w.nextHolderAt = now + HOLDER_EVERY_MS;
    gmgn("/v1/token/info", { chain: "sol", address: mint })
      .then((d) => {
        const n = Number(d?.holder_count);
        if (!(n >= 0)) return;
        const pt = { t: Date.now(), n };
        w.holders.push(pt);
        if (w.holders.length > 20_000) w.holders.splice(0, w.holders.length - 20_000);
        (w.newHolders ||= []).push(pt);
      })
      .catch((e) => { console.error("[gmgn] holders:", e.message); w.nextHolderAt = Date.now() + 30_000; })
      .finally(() => { w.busy = false; });
  }
}, 1000);

// Older candles from GMGN (USD), for the part of the chart before our own trade history.
const klineCache = new Map(); // key -> {at, list}
async function gmgnKline(mint, resolution, pages) {
  const key = `${mint}:${resolution}:${pages}`;
  const hit = klineCache.get(key);
  if (hit && Date.now() - hit.at < 20_000) return hit.list;
  const out = new Map();
  let to = Date.now();
  for (let p = 0; p < pages; p++) {
    const span = { "1s": 1000, "30s": 30_000, "1m": 60_000, "5m": 300_000 }[resolution] * 100;
    const d = await gmgn("/v1/market/token_kline", { chain: "sol", address: mint, resolution, from: String(to - span), to: String(to) });
    const list = d?.list || [];
    for (const c of list) out.set(Number(c.time), { t: Number(c.time), o: +c.open, h: +c.high, l: +c.low, c: +c.close, v: +c.volume });
    if (!list.length && p > 0) break;
    to -= span;
  }
  const res = [...out.values()].sort((a, b) => a.t - b.t);
  klineCache.set(key, { at: Date.now(), list: res });
  if (klineCache.size > 200) klineCache.delete(klineCache.keys().next().value);
  return res;
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
http
  .createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write("retry: 2000\n\n");
      // Seed the trade list with the most recent trades so it isn't empty on page load.
      const recent = trades.slice(-300);
      res.write(`event: backfill\ndata: ${JSON.stringify({ trades: recent, meta: metaFor(new Set(recent.map((t) => t.mint))) })}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    if (url.pathname === "/flow-stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write("retry: 2000\n\n");
      res.write(`data: ${JSON.stringify({ ...flowSnapshot(), trades: [] })}\n\n`);
      flowClients.add(res);
      req.on("close", () => flowClients.delete(res));
      return;
    }
    if (url.pathname === "/token-stream") {
      const mint = url.searchParams.get("mint") || "";
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) { res.writeHead(400).end("bad mint"); return; }
      if (!meta.has(mint)) metaQueue.add(mint);
      const w = watchOf(mint);
      w.metaSent = false;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write("retry: 2000\n\n");
      const init = {
        mint,
        now: Date.now(),
        coverFrom: Math.max(stats.since, Date.now() - HIST_MS), // every trade of this coin since then is in `trades`
        historyMin: HISTORY_MIN,
        trades: (hist.get(mint) || []).map(compact),
        holders: w.holders,
        meta: meta.get(mint) || null,
        solUsd: gmgnState.solUsd,
        botWallets: botWalletsFor(mint),
      };
      res.write(`event: init\ndata: ${JSON.stringify(init)}\n\n`);
      w.clients.add(res);
      w.lastViewer = Date.now();
      req.on("close", () => { w.clients.delete(res); w.lastViewer = Date.now(); });
      return;
    }
    if (url.pathname === "/api/kline") {
      const mint = url.searchParams.get("mint") || "";
      const resolution = url.searchParams.get("res");
      const pages = Math.min(8, Math.max(1, Number(url.searchParams.get("pages") || 2)));
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint) || !["1s", "30s", "1m", "5m"].includes(resolution)) { res.writeHead(400).end("bad request"); return; }
      gmgnKline(mint, resolution, pages)
        .then((list) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ list })))
        .catch((e) => res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: e.message, list: [] })));
      return;
    }
    if (url.pathname === "/trades") {
      // Every trade of one coin still in memory (last 60s), newest last.
      const mint = url.searchParams.get("mint") || "";
      const list = trades.filter((t) => t.mint === mint).slice(-2000);
      if (mint && !meta.has(mint)) metaQueue.add(mint);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ trades: list, meta: metaFor([mint]) }));
      return;
    }
    const file = path.join(ROOT, "public", url.pathname === "/" ? "index.html" : url.pathname === "/map" ? "map.html" : url.pathname.startsWith("/token/") ? "token.html" : path.normalize(url.pathname));
    if (!file.startsWith(path.join(ROOT, "public"))) { res.writeHead(403).end(); return; }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404).end("not found"); return; }
      res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" }).end(buf);
    });
  })
  .on("error", (e) => {
    if (e.code === "EADDRINUSE") {
      console.error(`Port ${PORT} is already in use (another copy of this server?). Stop it with:\n  lsof -ti tcp:${PORT} | xargs kill\nor run on another port:  PORT=3001 npm start`);
      process.exit(1);
    }
    throw e;
  })
  .listen(PORT, () => console.log(`[http] open http://localhost:${PORT}`));

connect();

// ---------------------------------------------------------------- helpers

function b58(buf) {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const digits = [];
  for (const byte of buf) {
    let carry = byte;
    for (let j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
    while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let s = "";
  for (const byte of buf) { if (byte === 0) s += "1"; else break; }
  for (let i = digits.length - 1; i >= 0; i--) s += A[digits[i]];
  return s;
}

function mask(u) {
  return String(u).replace(/(api-key=)[^&]+/, "$1••••");
}

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
