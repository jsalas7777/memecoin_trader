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
import readline from "node:readline";
import { createHash } from "node:crypto";
import "./public/realflow.js"; // defines globalThis.RealFlow (shared with the token page)
import "./public/inflow.js"; // defines globalThis.Inflow (shared with the token page)

const RF = globalThis.RealFlow;
const IF = globalThis.Inflow;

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
// Board's "Opportunity" filter: coins made on pump.fun that (1) have a crowd of traders,
// (2) trend up over the last 5 minutes and (3) printed one big red candle recently: a dip
// inside an uptrend.
const OPP_MIN_TRADERS = Number(process.env.OPP_MIN_TRADERS || 100); // unique traders in the last 60s
const OPP_CANDLE_MS = Number(process.env.OPP_CANDLE_SEC || 60) * 1000; // candle size (clock aligned, like the token page)
const OPP_RED_PCT = Number(process.env.OPP_RED_PCT || 15) / 100; // a "big" red candle: close at least this far below open
const OPP_RED_MS = Number(process.env.OPP_RED_MIN || 5) * 60_000; // "recently": candles in the last N minutes
// A coin stays on the list this long after it last matched (faded, with the reason), so a coin
// that bounces above 0 or goes quiet for a moment doesn't vanish before you can look at it.
const OPP_HOLD_MS = Number(process.env.OPP_HOLD_MIN || 3) * 60_000;
const OPP_MAX_ROWS = 50;
const oppHeld = new Map(); // mint -> {first, last}: when it first and last matched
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
// mint -> {t, p}: first trade of each coin since the server started (price in SOL per raw token),
// kept 2 hours so the board's 1h market cap change can measure young coins from their launch
const firstSeen = new Map();
setInterval(() => {
  const cut = Date.now() - 2 * 3600_000;
  for (const [mint, f] of firstSeen) { if (f.t >= cut) break; firstSeen.delete(mint); }
}, 60_000);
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
      // virtual reserves after the trade [97] SOL, [105] tokens (the curve prices on these)
      const rv = b.length >= 113 ? { rs: Number(b.readBigUInt64LE(97)) / 1e9, rt: Number(b.readBigUInt64LE(105)) } : {};
      record({ t: now, slot, sig: v.signature, mint: b58(b.subarray(8, 40)), buy: b[56] === 1, sol: Number(b.readBigUInt64LE(40)) / 1e9, tok: Number(b.readBigUInt64LE(48)), user: b58(b.subarray(57, 89)), venue: "pump", ...rv });
    } else if ((disc === D_AMM_BUY || disc === D_AMM_SELL) && b.length >= 184 && running === PUMP_SWAP) {
      // timestamp[8] base_amount[16] ... quote_amount[64] ... pool[120..152] user[152..184]
      const ev = { t: now, slot, sig: v.signature, poolBuy: disc === D_AMM_BUY, base: Number(b.readBigUInt64LE(16)), quote: Number(b.readBigUInt64LE(64)), user: b58(b.subarray(152, 184)),
        rb: Number(b.readBigUInt64LE(48)), rq: Number(b.readBigUInt64LE(56)) }; // pool reserves BEFORE the trade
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
  // pool reserves after the trade (the event carries them from before it)
  const rb = ev.poolBuy ? ev.rb - ev.base : ev.rb + ev.base;
  const rq = ev.poolBuy ? ev.rq + ev.quote : ev.rq - ev.quote;
  const rv = info.solIsBase ? { rs: rb / 1e9, rt: rq } : info.solIsQuote ? { rs: rq / 1e9, rt: rb } : {};
  record({ t: ev.t, slot: ev.slot, sig: ev.sig, mint: info.mint, buy, sol, tok, user: ev.user, venue: "pumpswap", ...rv });
}

let nextId = 1;
const NOT_MEMECOINS = new Set([WSOL, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" /* USDC */, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" /* USDT */]);
function record(tr) {
  if (NOT_MEMECOINS.has(tr.mint)) return;
  tr.id = nextId++;
  tr.sol = +tr.sol.toFixed(6);
  trades.push(tr);
  addFlow(tr);
  if (!firstSeen.has(tr.mint) && tr.sol >= 0.0001 && tr.tok > 0) firstSeen.set(tr.mint, { t: tr.t, p: tr.sol / tr.tok });
  if (tr.venue === "pump") pumpMade.set(tr.mint, true); // trades on the pump.fun curve: made there
  else if (!pumpMade.has(tr.mint)) originQueue.add(tr.mint);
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
function flowSnapshot(pumpOnly = false) {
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
    if (!originOk(pumpOnly, mint)) continue;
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
        if (!originOk(pumpOnly, mint)) continue;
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
  return { now, status: statusInfo(), windows, meta: metaForTop(shown), pumpOnly };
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
// ---------------------------------------------------------------- pump.fun origin
// Was the coin created on pump.fun? pump.fun creates a bonding-curve account for every coin it
// launches (PDA ["bonding-curve", mint] of the pump.fun program) and the account stays after the
// coin graduates to PumpSwap. Coins launched elsewhere that trade in a PumpSwap pool have none.
// (The mint's "pump" suffix is not reliable: some pump.fun coins don't have it.) A trade on the
// curve settles it right away; PumpSwap-only coins are checked in batches of 100, once a second.
const pumpMade = new Map(); // mint -> true (made on pump.fun) | false; missing = not checked yet
const originQueue = new Set();
let originBusy = false;

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58decode(s) {
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(B58.indexOf(c));
  const out = [];
  while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of s) { if (c !== "1") break; out.unshift(0); }
  while (out.length < 32) out.unshift(0);
  return Buffer.from(out);
}
// ed25519: is this 32-byte string a point on the curve? (a PDA must not be)
const ED_P = 2n ** 255n - 19n;
const edMod = (a) => ((a % ED_P) + ED_P) % ED_P;
function edPow(b, e) { let r = 1n; b = edMod(b); while (e > 0n) { if (e & 1n) r = (r * b) % ED_P; b = (b * b) % ED_P; e >>= 1n; } return r; }
const ED_D = edMod(-121665n * edPow(121666n, ED_P - 2n));
function onCurve(bytes) {
  const b = Buffer.from(bytes);
  const sign = b[31] >> 7;
  b[31] &= 0x7f;
  const y = BigInt("0x" + b.reverse().toString("hex"));
  if (y >= ED_P) return false;
  const y2 = (y * y) % ED_P;
  const x2 = edMod((y2 - 1n) * edPow(ED_D * y2 + 1n, ED_P - 2n));
  if (x2 === 0n) return sign === 0;
  return edPow(x2, (ED_P - 1n) / 2n) === 1n; // x² has a square root
}
function findPda(seeds, programId) {
  const prog = b58decode(programId);
  for (let bump = 255; bump >= 0; bump--) {
    const h = createHash("sha256").update(Buffer.concat([...seeds, Buffer.from([bump]), prog, Buffer.from("ProgramDerivedAddress")])).digest();
    if (!onCurve(h)) return b58(h);
  }
  return null;
}
const bondingCurveOf = (mint) => findPda([Buffer.from("bonding-curve"), b58decode(mint)], PUMP_FUN);

setInterval(async () => {
  if (originBusy || originQueue.size === 0) return;
  originBusy = true;
  const mints = [...originQueue].filter((m) => !pumpMade.has(m)).slice(0, 100);
  const curves = mints.map(bondingCurveOf);
  try {
    if (mints.length) {
      const res = await rpc("getMultipleAccounts", [curves, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
      res.value.forEach((acc, i) => pumpMade.set(mints[i], acc?.owner === PUMP_FUN));
    }
    for (const m of originQueue) if (pumpMade.has(m)) originQueue.delete(m);
    if (pumpMade.size > 150_000) for (const k of [...pumpMade.keys()].slice(0, 20_000)) pumpMade.delete(k);
  } catch (e) {
    console.error("[rpc] pump.fun origin lookup failed:", e.message, e.cause?.code || e.cause?.message || "");
  } finally {
    originBusy = false;
  }
}, 1000);

// filter for the board and flow map: true = only coins made on pump.fun (unchecked ones wait)
const originOk = (pumpOnly, mint) => !pumpOnly || pumpMade.get(mint) === true;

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

// pumpOnly: only coins created on pump.fun (the board's "Made on pump.fun" switch)
// opp: the board's "Opportunity" filter (implies pumpOnly): only coins with OPP_MIN_TRADERS+
// traders in the last 60s, market cap up over the last 5 minutes, and a red candle of
// OPP_RED_PCT+ in the last OPP_RED_MIN minutes. KPIs and the timeline still cover every pump.fun
// coin; only the rows are filtered.
const boardMode = (pumpOnly, opp) => (opp ? "opp" : pumpOnly ? "pump" : "all");
function snapshot(pumpOnly = false, opp = false) {
  if (opp) pumpOnly = true;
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
    if (!originOk(pumpOnly, tr.mint)) continue;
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

  // Opportunity filter, cheapest check first: (1) traders over the last 60s, (2) 5m market cap
  // change above 0, (3) a big red candle recently. Coins that matched in the last OPP_HOLD_MS
  // stay listed (held), with why they stopped.
  let opp5 = null, oppInfo = null;
  if (opp) {
    opp5 = new Map(); // mint -> 5m market cap change, coins matching right now
    const last60 = perWindow[WINDOWS.indexOf(60)];
    for (const c of last60.values()) {
      if (c.traders.size < OPP_MIN_TRADERS) continue;
      const v = mcChangeOf(c.mint)?.chg[5];
      if (v == null || v <= 0) continue;
      if (bigRedOf(c.mint, now)?.n) opp5.set(c.mint, v);
    }
    for (const mint of opp5.keys()) {
      const h = oppHeld.get(mint);
      if (h) h.last = now; else oppHeld.set(mint, { first: now, last: now });
    }
    oppInfo = {};
    for (const [mint, h] of oppHeld) {
      if (now - h.last > OPP_HOLD_MS) { oppHeld.delete(mint); continue; }
      const c = last60.get(mint), v = mcChangeOf(mint)?.chg[5], red = bigRedOf(mint, now);
      const why = opp5.has(mint) ? null : [
        (c?.traders.size || 0) < OPP_MIN_TRADERS ? "fewer traders" : null,
        v == null ? "no 5m change" : v <= 0 ? "5m not up" : null,
        red?.n ? null : "red candle aged out",
      ].filter(Boolean).join(", ") || "stopped matching";
      oppInfo[mint] = {
        live: !why, why, first: h.first, last: h.last,
        tx60: c?.sigs.size || 0, traders60: c?.traders.size || 0,
        chg5: v ?? null,
        red: red?.best || null, // the biggest red candle: {t: candle start, chg: close vs open}
        reds: red?.n || 0, // how many big red candles in the window
      };
    }
  }
  const rowOf = (c) => ({ mint: c.mint, tx: c.sigs.size, buys: c.buySigs.size, sells: c.sellSigs.size, traders: c.traders.size, sol: +c.sol.toFixed(6), realSol: +c.realSol.toFixed(6), clsSol: +c.clsSol.toFixed(6), realTx: c.realTx, venue: c.venues.has("pumpswap") ? "pumpswap" : "pump" });
  // a held coin with no trades in this window still gets a row (zeros), so it doesn't flicker
  const emptyRow = (mint) => ({ mint, tx: 0, buys: 0, sells: 0, traders: 0, sol: 0, realSol: 0, clsSol: 0, realTx: 0, venue: hist.get(mint)?.at(-1)?.venue === "pumpswap" ? "pumpswap" : "pump" });

  const windows = {};
  const shown = new Set();
  WINDOWS.forEach((w, wi) => {
    const all = oppInfo
      ? Object.keys(oppInfo).map((mint) => (perWindow[wi].has(mint) ? rowOf(perWindow[wi].get(mint)) : emptyRow(mint)))
      : [...perWindow[wi].values()].map(rowOf);
    // Opportunity: coins matching now first, then held ones; most active first within each
    const live = (r) => (oppInfo?.[r.mint]?.live ? 1 : 0);
    const n = oppInfo ? OPP_MAX_ROWS : TOP_N;
    const rows = [...all].sort((a, b) => live(b) - live(a) || b.tx - a.tx || b.sol - a.sol).slice(0, n);
    const rowsReal = [...all].sort((a, b) => live(b) - live(a) || b.realTx - a.realTx || b.realSol - a.realSol).slice(0, n);
    rows.forEach((r) => shown.add(r.mint));
    rowsReal.forEach((r) => shown.add(r.mint));
    windows[w] = { coins: perWindow[wi].size, tx: new Set(trades.filter((t) => now - t.t < w * 1000 && originOk(pumpOnly, t.mint)).map((t) => t.sig)).size, realTx: all.reduce((s, r) => s + r.realTx, 0), rows, rowsReal };
  });

  const metaOut = metaForTop(shown);
  const risk = {}, mcChg = {};
  for (const mint of shown) {
    const s = sparkSigs.get(mint);
    if (s) spark.set(mint, s.map((x) => x.size));
    risk[mint] = riskOf(mint);
    mcChg[mint] = mcChangeOf(mint);
  }
  // background holder fetches: coins steady over 30s first, then the faster windows
  boardMintsBy[boardMode(pumpOnly, opp)] = [...new Set([30, 60, 5, 1].flatMap((w) => [...windows[w].rows, ...windows[w].rowsReal].map((r) => r.mint)))];
  boardMints = [...new Set([...boardMintsBy.opp, ...boardMintsBy.pump, ...boardMintsBy.all])];

  return {
    now,
    status: statusInfo(),
    totals: totalSigs.map((s) => s.size),
    windows,
    spark: Object.fromEntries(spark),
    meta: metaOut,
    risk,
    mcChg,
    gmgnPaused: Math.max(0, Math.ceil((gmgnState.pausedUntil - now) / 1000)),
    pumpOnly,
    mode: boardMode(pumpOnly, opp),
    opp: opp5 && {
      n: opp5.size, // coins matching right now
      held: Object.keys(oppInfo).length - opp5.size, // stopped matching, still listed
      holdMin: OPP_HOLD_MS / 60_000,
      coins: oppInfo, // mint -> {live, why, first, last, tx60, traders60, chg5, red, reds}
      minTraders: OPP_MIN_TRADERS,
      candleSec: OPP_CANDLE_MS / 1000,
      redPct: OPP_RED_PCT,
      redMin: OPP_RED_MS / 60_000,
      warmIn: mcLocal(5, now) ? 0 : Math.ceil((5 * 60_000 - (now - stats.since)) / 1000), // s until our own 5m change works
    },
  };
}

let lastMsgs = 0;
setInterval(() => { stats.msgRate = stats.msgs - lastMsgs; lastMsgs = stats.msgs; }, 1000);

// ---------------------------------------------------------------- HTTP server + SSE

const clients = new Set();
setInterval(() => {
  if (clients.size === 0) return;
  for (const mode of new Set([...clients].map((res) => res.mode))) {
    const payload = `data: ${JSON.stringify(snapshot(mode !== "all", mode === "opp"))}\n\n`;
    for (const res of clients) if (res.mode === mode) res.write(payload);
  }
}, TICK_MS);
// keep pruning even with no browser open
setInterval(() => {
  if (clients.size === 0) snapshot();
  for (const k of ["all", "pump", "opp"]) if (![...clients].some((res) => res.mode === k)) boardMintsBy[k] = [];
  pruneFlow(Math.floor(Date.now() / 1000));
}, 5000);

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
  const full = flowTick++ % 2 === 0;
  for (const pumpOnly of new Set([...flowClients].map((res) => res.pumpOnly))) {
    const msg = full ? flowSnapshot(pumpOnly) : { now: Date.now(), status: statusInfo(), meta: {} };
    msg.trades = pumpOnly ? fresh.filter((x) => originOk(true, x.mint)) : fresh;
    const payload = `data: ${JSON.stringify(msg)}\n\n`;
    for (const res of flowClients) if (res.pumpOnly === pumpOnly) res.write(payload);
  }
}, FLOW_TICK_MS);

// ---------------------------------------------------------------- flow vs market (token pages)
// Once a second (only while a token page is open): real SOL in and out of every coin that had
// real flow in each window. A token page gets its coin's numbers next to the typical coin
// (median of the active coins), the top 10%, its rank, and a histogram of every coin's net flow.
const MKT = {
  windows: [10, 60, 300, 900], // seconds
  bins: 49, // histogram of net flow across coins
  scale: 0.05, // SOL: the histogram axis is sign(v) * log10(1 + |v| / scale)
  maxX: 4, // ... from -maxX to +maxX (about ±500 SOL)
  floor: 0.01, // SOL: floor for the typical coin when computing "x typical"
};
const mktX = (v) => Math.sign(v) * Math.min(MKT.maxX, Math.log10(1 + Math.abs(v) / MKT.scale));
let market = null;

function computeMarket(now) {
  const maxAge = MKT.windows.at(-1) * 1000;
  const per = new Map(); // mint -> [{in, out} per window]
  for (const [mint, h] of hist) {
    let row = null;
    for (let i = h.length - 1; i >= 0; i--) {
      const age = now - h[i].t;
      if (age >= maxAge) break;
      if (age < 0) continue;
      const rv = realOf(h[i]).rv;
      if (!rv) continue;
      if (!row) per.set(mint, (row = MKT.windows.map(() => ({ in: 0, out: 0 }))));
      MKT.windows.forEach((w, k) => { if (age < w * 1000) rv > 0 ? (row[k].in += rv) : (row[k].out -= rv); });
    }
  }
  const windows = MKT.windows.map((w, k) => {
    const ins = [], outs = [], nets = [];
    for (const row of per.values()) {
      const x = row[k];
      if (x.in + x.out <= 1e-9) continue;
      ins.push(x.in); outs.push(x.out); nets.push(x.in - x.out);
    }
    const asc = (a, b) => a - b;
    ins.sort(asc); outs.sort(asc); nets.sort(asc);
    const q = (a, f) => (a.length ? a[Math.min(a.length - 1, Math.floor(f * a.length))] : 0);
    const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    const hist = new Array(MKT.bins).fill(0);
    for (const v of nets) hist[Math.min(MKT.bins - 1, Math.floor(((mktX(v) + MKT.maxX) / (2 * MKT.maxX)) * MKT.bins))]++;
    return {
      w, n: nets.length, ins, outs, nets, hist,
      covered: Math.min(w, Math.floor((now - stats.since) / 1000)),
      stat: {
        in: { med: q(ins, 0.5), p90: q(ins, 0.9), mean: mean(ins) },
        out: { med: q(outs, 0.5), p90: q(outs, 0.9), mean: mean(outs) },
        net: { med: q(nets, 0.5), p10: q(nets, 0.1), p90: q(nets, 0.9), mean: mean(nets) },
      },
    };
  });
  return { now, per, windows };
}
setInterval(() => {
  for (const w of tokenWatch.values()) if (w.clients.size) { market = computeMarket(Date.now()); return; }
  market = null;
}, 1000);

// How one coin's real flow compares with every other coin with real flow, per window.
function marketFor(mint) {
  if (!market) return null;
  const row = market.per.get(mint);
  // number of values in a sorted array below v, and above v
  const below = (a, v) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < v) lo = m + 1; else hi = m; } return lo; };
  const above = (a, v) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] <= v) lo = m + 1; else hi = m; } return a.length - lo; };
  const r = (v) => +v.toFixed(4);
  return {
    now: market.now,
    scale: MKT.scale, maxX: MKT.maxX,
    windows: market.windows.map((W, k) => {
      const x = row?.[k] || { in: 0, out: 0 };
      const active = x.in + x.out > 1e-9;
      const net = x.in - x.out;
      const others = Math.max(1, W.n - (active ? 1 : 0));
      return {
        w: W.w, n: W.n, covered: W.covered, active,
        in: r(x.in), out: r(x.out), net: r(net),
        rankNet: active ? above(W.nets, net) + 1 : null,
        rankIn: active ? above(W.ins, x.in) + 1 : null,
        // share of the other active coins this coin beats
        pctNet: active ? below(W.nets, net) / others : null,
        pctIn: active ? below(W.ins, x.in) / others : null,
        pctOut: active ? below(W.outs, x.out) / others : null,
        xIn: r(x.in / Math.max(MKT.floor, W.stat.in.med)),
        xOut: r(x.out / Math.max(MKT.floor, W.stat.out.med)),
        typ: { in: r(W.stat.in.med), out: r(W.stat.out.med), net: r(W.stat.net.med) },
        top10: { in: r(W.stat.in.p90), out: r(W.stat.out.p90), net: r(W.stat.net.p90) },
        avg: { in: r(W.stat.in.mean), out: r(W.stat.out.mean), net: r(W.stat.net.mean) },
        hist: W.hist,
      };
    }),
  };
}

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

const compact = (tr) => ({ id: tr.id, t: tr.t, slot: tr.slot, sig: tr.sig, buy: tr.buy, sol: tr.sol, tok: tr.tok, user: tr.user, venue: tr.venue, rs: tr.rs, rt: tr.rt });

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
    if (w.tick % 4 === 0) msg.market = marketFor(mint); // every 1s
    const lastW = walletSeries.at(-1);
    if (lastW && lastW.t !== w.walletsSentT) { msg.wallets = { point: lastW, rank: walletRankFor(mint) }; w.walletsSentT = lastW.t; }
    if (w.newHolders?.length) { msg.holders = w.newHolders; w.newHolders = []; }
    if (meta.get(mint) && !w.metaSent) { msg.meta = meta.get(mint); w.metaSent = true; }
    const payload = `data: ${JSON.stringify(msg)}\n\n`;
    for (const res of w.clients) res.write(payload);
  }
}, TICK_MS);

// GMGN: request pacing, SOL/USD and holder counts.
const gmgnState = { solUsd: null, next: 0, error: "", pausedUntil: 0 };
// points: GMGN's cost of the call (token_top_holders costs 5, most others 1)
async function gmgn(pathname, params, points = 1) {
  if (Date.now() < gmgnState.pausedUntil) throw new Error(`GMGN ${pathname}: rate-limited, paused ${Math.ceil((gmgnState.pausedUntil - Date.now()) / 1000)}s`);
  const wait = gmgnState.next - Date.now();
  gmgnState.next = Math.max(Date.now(), gmgnState.next) + 450 * points; // stay well under the free 5 points/s
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const q = new URLSearchParams({ ...params, timestamp: String(Math.floor(Date.now() / 1000)), client_id: crypto.randomUUID() });
  const r = await fetch(`https://openapi.gmgn.ai${pathname}?${q}`, { headers: { "X-APIKEY": GMGN_KEY } });
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (r.status === 429 || j.code === 429) {
    // keep quiet for a while: hammering a rate-limited key gets the IP banned for longer
    gmgnState.pausedUntil = Date.now() + 90_000;
    console.error(`[gmgn] rate-limited (${j.message || j.error || 429}); pausing GMGN calls 90s`);
  }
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
setInterval(() => { if (clients.size || [...tokenWatch.values()].some((w) => w.clients.size)) refreshSolUsd(); }, 60_000);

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

// Top 100 holders from GMGN (balance, average cost, profit, tags such as dev team / bundler /
// sniper), for the token page's holder P&L map, dump simulator and supply bar. The call costs
// 5 GMGN points, so it is cached for a minute and shared by every open page.
const holdersCache = new Map(); // mint -> {at, data, pending}
const HOLDERS_TTL = 60_000;
function gmgnHolders(mint) {
  const hit = holdersCache.get(mint);
  if (hit?.pending) return hit.pending;
  if (hit?.data && Date.now() - hit.at < HOLDERS_TTL) return Promise.resolve(hit.data);
  const pending = gmgn("/v1/market/token_top_holders", { chain: "sol", address: mint, limit: "100", order_by: "amount_percentage", direction: "desc" }, 5)
    .then((d) => {
      const list = (d?.list || []).map((h) => ({
        a: h.address,
        pool: h.addr_type === 2, // liquidity pool / bonding curve, not a holder
        ex: h.exchange || "",
        bal: Number(h.balance) || 0, // tokens (UI units)
        val: Number(h.usd_value) || 0, // USD value of the balance at GMGN's price
        bought: Number(h.buy_amount_cur) || 0, // tokens bought in total
        soldTok: Number(h.sell_amount_cur) || 0, // tokens sold in total
        pct: Number(h.amount_percentage) || 0, // share of supply 0..1
        cost: Number(h.avg_cost) || 0, // average buy price, USD per token (0 = unknown)
        up: Number(h.unrealized_profit) || 0, // USD
        sold: Number(h.sell_amount_percentage) || 0, // share of what it bought that it has sold 0..1
        buyUsd: Number(h.buy_volume_cur) || 0,
        sellUsd: Number(h.sell_volume_cur) || 0,
        nb: h.buy_tx_count_cur || 0,
        ns: h.sell_tx_count_cur || 0,
        tags: [...new Set([...(h.maker_token_tags || []), ...(h.tags || [])])],
        fresh: !!h.is_new,
        xfer: !!h.transfer_in, // holding came in by transfer, not bought
        since: (h.start_holding_at || 0) * 1000,
        last: (h.last_active_timestamp || 0) * 1000,
      }));
      const data = { at: Date.now(), list };
      holdersCache.set(mint, { at: data.at, data });
      if (holdersCache.size > 100) holdersCache.delete(holdersCache.keys().next().value);
      return data;
    })
    .catch((e) => {
      if (hit?.data) { holdersCache.set(mint, { at: hit.at, data: hit.data }); return { ...hit.data, stale: e.message }; }
      holdersCache.delete(mint);
      throw e;
    });
  holdersCache.set(mint, { ...hit, pending });
  return pending;
}

// ---------------------------------------------------------------- active wallets (market vs coin)
// Every 10s: unique wallets with real (non-bot) trades across every pump.fun / PumpSwap coin in
// the last 1 and 5 minutes, and per coin in the last 5 minutes (for its rank). Kept for
// HISTORY_MIN, so a token page can chart its holders against the whole market's active wallets.
const WALLETS_EVERY_MS = 10_000;
const walletSeries = []; // [{t, m1, m5, coins, cov}]
let coinWalletRank = { counts: new Map(), sorted: [] }; // per coin: real wallets in the last 5 min
setInterval(() => {
  const now = Date.now(), t1 = now - 60_000, t5 = now - 300_000;
  const m1 = new Set(), m5 = new Set(), counts = new Map();
  for (const [mint, h] of hist) {
    let users = null;
    for (let i = h.length - 1; i >= 0 && h[i].t > t5; i--) {
      const tr = h[i];
      if (!realOf(tr).ru) continue;
      m5.add(tr.user);
      if (tr.t > t1) m1.add(tr.user);
      (users ||= new Set()).add(tr.user);
    }
    if (users) counts.set(mint, users.size);
  }
  coinWalletRank = { counts, sorted: [...counts.values()].sort((a, b) => a - b) };
  walletSeries.push({ t: now, m1: m1.size, m5: m5.size, coins: counts.size, cov: Math.min(300, Math.floor((now - stats.since) / 1000)) });
  while (walletSeries.length && walletSeries[0].t < now - HIST_MS) walletSeries.shift();
}, WALLETS_EVERY_MS);
function walletRankFor(mint) {
  const { counts, sorted } = coinWalletRank;
  const n = counts.get(mint) || 0;
  let lo = 0, hi = sorted.length; // coins with more wallets than this one
  while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] <= n) lo = m + 1; else hi = m; }
  return { n, rank: n ? sorted.length - lo + 1 : null, of: sorted.length };
}

// ---------------------------------------------------------------- wallet audit
// GMGN 7-day stats per wallet (/v1/user/wallet_stats, 3 points each, no batch form), fetched
// one at a time only while the GMGN queue is idle, so holder counts and charts go first.
// A token page posts the wallets it wants in priority order (biggest holders and buyers first).
// Results are cached for 30 minutes and shared by every page.
const AUDIT = { ttlMs: 30 * 60_000, failTtlMs: 5 * 60_000, wantMs: 60_000, maxWallets: 300 };
const walletCache = new Map(); // address -> {at, s} or {at, err}
const auditWant = new Map(); // address -> {pri, at}: requested by an open page
let auditBusy = false;
const num = (v) => (v == null || v === "" ? null : Number(v));
function slimWalletStats(d) {
  const p = d?.pnl_stat || {}, c = d?.common || {};
  return {
    bal: num(d?.native_balance), // SOL
    rp: num(d?.realized_profit), // USD, 7d
    rpPnl: num(d?.realized_profit_pnl), // realized profit / cost, 7d
    buys: d?.buy ?? null, sells: d?.sell ?? null,
    tokens: p.token_num ?? null, win: num(p.winrate),
    gt5x: p.pnl_gt_5x_num ?? 0, x2to5: p.pnl_2x_5x_num ?? 0, lose50: p.pnl_lt_nd5_num ?? 0,
    hold: num(p.avg_holding_period), // seconds
    last: (d?.last_timestamp || 0) * 1000,
    tags: c.tags || [],
    name: c.twitter_username || c.name || c.nick_name || "",
    fans: c.twitter_fans_num || c.followers_count || 0,
    created: (c.created_at || 0) * 1000,
    fundAt: (c.fund_from_ts || 0) * 1000, fundFrom: c.fund_from || "", fundAmt: num(c.fund_amount),
    created_tokens: c.created_token_count || 0,
  };
}
setInterval(() => {
  if (auditBusy || !auditWant.size) return;
  const now = Date.now();
  if (now < gmgnState.pausedUntil || gmgnState.next > now) return; // GMGN busy
  let pick = null;
  for (const [a, w] of auditWant) {
    if (now - w.at > AUDIT.wantMs) { auditWant.delete(a); continue; }
    const c = walletCache.get(a);
    if (c && now - c.at < (c.err ? AUDIT.failTtlMs : AUDIT.ttlMs)) continue;
    if (!pick || w.pri < pick.pri) pick = { a, pri: w.pri };
  }
  if (!pick) return;
  auditBusy = true;
  gmgn("/v1/user/wallet_stats", { chain: "sol", wallet_address: pick.a, period: "7d" }, 3)
    .then((d) => walletCache.set(pick.a, { at: Date.now(), s: slimWalletStats(d) }))
    .catch((e) => walletCache.set(pick.a, { at: Date.now(), err: e.message }))
    .finally(() => {
      auditBusy = false;
      if (walletCache.size > 20_000) walletCache.delete(walletCache.keys().next().value);
    });
}, 200);

// our own view of each wallet across every coin in the last HISTORY_MIN minutes (rebuilt at
// most every 15s, only while a page is auditing): coins traded, trades, and the HF-bot flag
let walletActivity = { at: 0, map: new Map() };
function activityOf(a) {
  const now = Date.now();
  if (now - walletActivity.at > 15_000) {
    const map = new Map();
    for (const [mint, h] of hist) for (const tr of h) {
      let x = map.get(tr.user);
      if (!x) map.set(tr.user, (x = { coins: new Set(), n: 0, bot: 0 }));
      x.coins.add(mint); x.n++;
      if (tr.cls && !tr.ru && tr.bot) x.bot++;
    }
    walletActivity = { at: now, map };
  }
  const x = walletActivity.map.get(a);
  return { coins: x?.coins.size || 0, n: x?.n || 0, botShare: x?.n ? x.bot / x.n : 0, hf: botWallets.has(a) };
}

// ---------------------------------------------------------------- dump risk on the board
// The token page's dump simulator, run here for the coins on the board: how far the market
// cap falls if the top 10 holders (and, separately, the insiders: dev team, bundlers,
// snipers) sell into the coin's own pool. Holders come from GMGN's top 100 (5 points a call),
// so the board fetches them slowly in the background: one coin every few seconds, only while
// the GMGN queue is idle, so open token pages (holder counts, charts) always go first.
const SELL_FEE = { pump: 0.0125, pumpswap: 0.003 };
const BOARD_FETCH_EVERY_MS = 8000;
const BOARD_HOLDERS_MAX_AGE = 3 * 60_000;
const INSIDER_TAGS = ["dev_team", "dev", "creator", "bundler", "sniper", "rat_trader", "insider"];
const riskCache = new Map(); // mint -> {at, r}
const riskFail = new Map(); // mint -> time of the last failed holders fetch
let boardMints = []; // coins on the board, most important first (set by snapshot())
const boardMintsBy = { all: [], pump: [], opp: [] }; // ... per board mode; boardMints is all of them
let lastBoardFetch = 0;

setInterval(() => {
  const now = Date.now();
  if (!clients.size || now - lastBoardFetch < BOARD_FETCH_EVERY_MS) return;
  if (now < gmgnState.pausedUntil || gmgnState.next - now > 1000) return; // GMGN busy
  const due = boardMints.find((m) => {
    const h = holdersCache.get(m);
    if (h?.pending || (h?.data && now - h.at < BOARD_HOLDERS_MAX_AGE)) return false;
    return !(now - (riskFail.get(m) || 0) < 2 * 60_000);
  });
  if (!due) return;
  lastBoardFetch = now;
  gmgnHolders(due).catch(() => {
    riskFail.set(due, Date.now());
    if (riskFail.size > 500) riskFail.delete(riskFail.keys().next().value);
  });
}, 1000);

function riskOf(mint) {
  const now = Date.now();
  const c = riskCache.get(mint);
  if (c && now - c.at < 2000) return c.r;
  const r = computeRisk(mint, now);
  riskCache.set(mint, { at: now, r });
  if (riskCache.size > 300) riskCache.delete(riskCache.keys().next().value);
  return r;
}

// Token decimals: from the metadata when we have it; pump.fun curve coins are always 6;
// otherwise read off the pool: its raw reserve vs the balance GMGN shows for that pool.
function decimalsOf(mint, snap, res) {
  const m = meta.get(mint)?.decimals;
  if (m != null) return m;
  if (res.venue === "pump") return 6;
  const pools = snap.list.filter((x) => x.pool && x.bal > 0);
  if (pools.length === 1) {
    const e = Math.round(Math.log10(res.rt / pools[0].bal));
    if (e >= 0 && e <= 12) return e;
  }
  return 6;
}

function computeRisk(mint, now) {
  const snap = holdersCache.get(mint)?.data;
  if (!snap) return { wait: holdersCache.get(mint)?.pending || !riskFail.has(mint) ? "holders" : "failed" };
  const h = hist.get(mint) || [];
  let res = null;
  for (let i = h.length - 1; i >= 0; i--) if (h[i].rs > 0 && h[i].rt > 0) { res = h[i]; break; }
  if (!res) return { wait: "reserves" };
  const d = 10 ** decimalsOf(mint, snap, res);
  const ref = snap.list.find((x) => x.pct > 0 && x.bal > 0);
  const sup = ref ? ref.bal / ref.pct : meta.get(mint)?.supply || 1e9;

  // GMGN's holders, kept live with our trades since the snapshot
  const wallets = new Map();
  for (const x of snap.list) if (!x.pool) wallets.set(x.a, { a: x.a, bal: x.bal, tags: x.tags });
  for (const tr of h) {
    if (tr.t <= snap.at || !(tr.tok > 0)) continue;
    let w = wallets.get(tr.user);
    if (!w) { if (!tr.buy) continue; wallets.set(tr.user, (w = { a: tr.user, bal: 0, tags: [] })); }
    w.bal = Math.max(0, w.bal + (tr.buy ? 1 : -1) * (tr.tok / d));
  }
  const holders = [...wallets.values()].filter((w) => w.bal > 0).sort((a, b) => b.bal - a.bal);
  if (!holders.length) return { wait: "holders" };

  const fee = SELL_FEE[res.venue] ?? 0.01;
  const price0 = res.rs / res.rt; // SOL per raw token
  const sim = (ws) => {
    const tok = ws.reduce((s, w) => s + w.bal, 0);
    const y = res.rt + tok * d, x = (res.rs * res.rt) / y;
    return { drop: +(x / y / price0 - 1).toFixed(4), sol: +((res.rs - x) * (1 - fee)).toFixed(3), pct: +(tok / sup).toFixed(4), n: ws.length };
  };
  const top10 = sim(holders.slice(0, 10));
  const insiders = holders.filter((w) => w.tags?.some((t) => INSIDER_TAGS.includes(t)));
  const ins = insiders.length ? sim(insiders) : { drop: 0, sol: 0, pct: 0, n: 0 };

  // real buying pace over the last 5 minutes (or since our history of the coin starts)
  const cut = now - 5 * 60_000;
  let realBuy = 0;
  for (let i = h.length - 1; i >= 0 && h[i].t >= cut; i--) { const rv = realOf(h[i]).rv; if (rv > 0) realBuy += rv; }
  const span = Math.max(1, (now - Math.max(cut, h[0]?.t ?? now)) / 60_000);
  const rate = realBuy / span; // SOL per minute
  const mcSol = price0 * d * sup;

  return {
    top10, ins,
    top1: +((holders[0].bal) / sup).toFixed(4),
    mins: rate > 0 ? +(top10.sol / rate).toFixed(1) : null, // minutes of real buying to absorb the top 10 selling
    rate: +rate.toFixed(3),
    mc: gmgnState.solUsd ? Math.round(mcSol * gmgnState.solUsd) : null,
    mcSol: +mcSol.toFixed(2),
    venue: res.venue,
    age: now - snap.at, // how old the holder list is
  };
}

// ---------------------------------------------------------------- market cap change on the board
// Market cap change over the last 1, 5 and 60 minutes (the same as the price change: supply is
// fixed). Measured on our own trades: the pool price now vs at the start of the window. When
// our history doesn't reach that far back (the server started less than the window ago, or the
// window is longer than HISTORY_MIN), the start price comes from GMGN's token info ("price at
// the start of the 1m / 5m / 1h window"), fetched slowly in the background like the holders.
const MC_WINDOWS = [1, 5, 60]; // minutes
const MC_REF_EVERY_MS = 3000; // one GMGN token info call (1 point) every 3s at most
const MC_REF_REFRESH_MS = 4 * 60_000; // the 1h number accepts a start price up to 6 min old
const mcRef = new Map(); // mint -> {at, p: {1, 5, 60}} USD price at the start of each GMGN window
const mcRefPending = new Set();
const mcRefFail = new Map(); // mint -> time of the last failed fetch
const mcChgCache = new Map(); // mint -> {at, r}
let lastMcRefFetch = 0;

// can our own trade history measure an m-minute window right now?
function mcLocal(m, now) { return m * 60_000 <= HIST_MS && now - stats.since >= m * 60_000; }

setInterval(() => {
  const now = Date.now();
  if (!clients.size || now - lastMcRefFetch < MC_REF_EVERY_MS) return;
  if (MC_WINDOWS.every((m) => mcLocal(m, now))) return; // nothing needs GMGN (HISTORY_MIN >= 60, up 1h+)
  if (now < gmgnState.pausedUntil || gmgnState.next - now > 1000) return; // GMGN busy
  // the coin with the oldest start price (never fetched first, then board order), so lower
  // ranked coins don't starve while the top ones come due again
  let due = null, dueAt = Infinity;
  for (const m of boardMints) {
    const at = mcRef.get(m)?.at || 0;
    if (mcRefPending.has(m) || now - at < MC_REF_REFRESH_MS || now - (mcRefFail.get(m) || 0) < 2 * 60_000) continue;
    if (at < dueAt) { due = m; dueAt = at; }
  }
  if (!due) return;
  lastMcRefFetch = now;
  mcRefPending.add(due);
  gmgn("/v1/token/info", { chain: "sol", address: due })
    .then((d) => {
      const pr = d?.price || {};
      const num = (v) => (Number(v) > 0 ? Number(v) : null);
      const born = (Number(d?.creation_timestamp) || Number(d?.open_timestamp) || 0) * 1000 || null;
      mcRef.set(due, { at: Date.now(), born, p: { 1: num(pr.price_1m), 5: num(pr.price_5m), 60: num(pr.price_1h) } });
      if (mcRef.size > 500) mcRef.delete(mcRef.keys().next().value);
    })
    .catch(() => {
      mcRefFail.set(due, Date.now());
      if (mcRefFail.size > 500) mcRefFail.delete(mcRefFail.keys().next().value);
    })
    .finally(() => mcRefPending.delete(due));
}, 1000);

// index of the last trade at or before t (history is in arrival order), -1 if none
function histIndexAt(h, t) {
  let lo = 0, hi = h.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (h[mid].t <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}
// pool price (SOL per raw token) right after the last trade at or before t
function poolPriceAt(h, t) {
  for (let i = histIndexAt(h, t); i >= 0; i--) if (h[i].rs > 0 && h[i].rt > 0) return h[i].rs / h[i].rt;
  return null;
}

// Opportunity filter's "big red candle": clock-aligned OPP_CANDLE_MS candles of the pool price
// over the last OPP_RED_MS (the current, still forming candle included). A candle opens at the
// previous candle's close, so a gap down between candles counts too. Returns how many closed
// OPP_RED_PCT+ below their open and the biggest one, or null without trade history.
const bigRedCache = new Map(); // mint -> {at, r}
function bigRedOf(mint, now) {
  const c = bigRedCache.get(mint);
  if (c && now - c.at < 1000) return c.r;
  const r = computeBigRed(mint, now);
  bigRedCache.set(mint, { at: now, r });
  if (bigRedCache.size > 300) bigRedCache.delete(bigRedCache.keys().next().value);
  return r;
}
function computeBigRed(mint, now) {
  const h = hist.get(mint);
  if (!h?.length) return null;
  const from = Math.floor((now - OPP_RED_MS) / OPP_CANDLE_MS) * OPP_CANDLE_MS;
  let prev = poolPriceAt(h, from - 1); // close before the window
  let n = 0, best = null, bucket = null, open = null, close = null;
  const flush = () => {
    if (bucket == null || !open || !close) return;
    const chg = close / open - 1;
    if (chg > -OPP_RED_PCT) return;
    n++;
    if (!best || chg < best.chg) best = { t: bucket, chg: +chg.toFixed(4) };
  };
  for (let i = histIndexAt(h, from - 1) + 1; i < h.length; i++) {
    const tr = h[i];
    if (!(tr.rs > 0 && tr.rt > 0)) continue;
    const p = tr.rs / tr.rt, b = Math.floor(tr.t / OPP_CANDLE_MS) * OPP_CANDLE_MS;
    if (b !== bucket) { flush(); bucket = b; open = prev ?? p; }
    close = p;
    prev = p;
  }
  flush();
  return { n, best };
}

function mcChangeOf(mint) {
  const now = Date.now();
  const c = mcChgCache.get(mint);
  if (c && now - c.at < 1000) return c.r;
  const r = computeMcChange(mint, now);
  mcChgCache.set(mint, { at: now, r });
  if (mcChgCache.size > 300) mcChgCache.delete(mcChgCache.keys().next().value);
  return r;
}

function computeMcChange(mint, now) {
  const h = hist.get(mint) || [];
  const p = poolPriceAt(h, now);
  if (!p) return null;
  const m = meta.get(mint);
  const unitUsd = gmgnState.solUsd ? 10 ** (m?.decimals ?? 6) * gmgnState.solUsd : null; // raw SOL price -> USD per token
  const ref = mcRef.get(mint);
  const first = firstSeen.get(mint);
  const chg = {}, src = {};
  for (const w of MC_WINDOWS) {
    chg[w] = null;
    const t0 = now - w * 60_000;
    if (mcLocal(w, now)) {
      // start price: the pool right after the last trade before the window; if the coin had no
      // trade since then (new or quiet coin), the price of its first trade we saw
      let p0 = poolPriceAt(h, t0);
      if (!p0) { const f = h.find((tr) => tr.sol >= 0.0001 && tr.tok > 0); p0 = f ? f.sol / f.tok : null; }
      if (p0) { chg[w] = +(p / p0 - 1).toFixed(4); src[w] = "live"; }
    } else if (ref?.born > t0) {
      // younger than the window: GMGN's start price is junk then (about 1e-10 USD), so measure
      // from its launch, if we saw its first trade
      if (first && first.t - ref.born < 60_000) { chg[w] = +(p / first.p - 1).toFixed(4); src[w] = "launch"; }
    } else if (ref?.p[w] && unitUsd && now - ref.at <= Math.max(20_000, w * 6_000)) {
      // GMGN's window started (now - ref age) ago, so allow ref age up to 10% of the window.
      // Over 1000x means the junk start price of a coin younger than the window: skip it.
      const x = (p * unitUsd) / ref.p[w];
      if (x < 1000) { chg[w] = +(x - 1).toFixed(4); src[w] = "gmgn"; }
    }
  }
  const sup = m?.supply || 1e9;
  return {
    chg, src,
    mc: unitUsd ? Math.round(p * unitUsd * sup) : null,
    age: ref?.born ? now - ref.born : null, // coin age, from GMGN
  };
}

// mint -> made on pump.fun (true / false) for the last 500 alerts' coins; unchecked ones are
// queued for the bonding-curve check and sent once known
function alertOrigins() {
  const out = {};
  for (const a of alerts.slice(-500)) {
    const v = pumpMade.get(a.mint);
    if (v === undefined) originQueue.add(a.mint);
    else out[a.mint] = v;
  }
  return out;
}

// ---------------------------------------------------------------- real-flow alerts (screener)
// Every second, look for coins where REAL net inflow (bots removed) suddenly speeds up, driven
// by many new real buyers and not concentrated in a few wallets. Each alert is scored with
// the price 1, 5 and 15 minutes later. Alerts and scores are saved to data/alerts.jsonl so
// the scorecard survives restarts.
const SCREEN = {
  netSol10: 1.5, // real net inflow in the last 10s, SOL
  ratio: 3, // real buy inflow in the last 10s vs its average per 10s over the previous 5 min
  baseFloor: 0.2, // SOL per 10s: floor for that average (new coins have no history)
  newBuyers30: 8, // real buyer wallets in the last 30s that never traded the coin before
  top5Max: 0.6, // max share of real buy SOL (last 30s) from the top 5 buyers
  realMin: 0.4, // min real share of SOL volume (last 60s)
  cooldownMs: 3 * 60_000, // one alert per coin per 3 minutes
  warmupMs: 2 * 60_000, // no alerts in the first 2 minutes after the server starts
};
const HORIZONS = [1, 5, 15]; // minutes
const alerts = []; // oldest first
const alertById = new Map();
const lastAlertAt = new Map(); // mint -> time
const alertClients = new Set();
const ALERT_FILE = path.join(ROOT, "data", "alerts.jsonl");
let nextAlertId = 1;

// load saved alerts and their scores
try {
  for (const line of fs.readFileSync(ALERT_FILE, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    if (e.type === "alert") { alertById.set(e.a.id, e.a); alerts.push(e.a); nextAlertId = Math.max(nextAlertId, e.a.id + 1); }
    else if (e.type === "score" && alertById.has(e.id)) Object.assign(alertById.get(e.id), e.s);
  }
  // alerts that were still being scored when the server stopped can't be finished (no history)
  for (const a of alerts) if (!a.done) { a.done = true; a.incomplete = true; }
  console.log(`[alerts] loaded ${alerts.length} saved alerts`);
} catch (e) { if (e.code !== "ENOENT") console.error("[alerts] load failed:", e.message); }
function saveAlertEvent(e) {
  fs.mkdir(path.dirname(ALERT_FILE), { recursive: true }, () => fs.appendFile(ALERT_FILE, JSON.stringify(e) + "\n", () => {}));
}

// last price (SOL per raw token unit) at or before time t; tiny trades have imprecise prices
function priceAt(h, t) {
  for (let i = h.length - 1; i >= 0; i--) if (h[i].t <= t && h[i].sol >= 0.0001 && h[i].tok > 0) return h[i].sol / h[i].tok;
  return null;
}
function mcUsd(mint, p) {
  const m = meta.get(mint);
  if (!p || !m || m.decimals == null || !gmgnState.solUsd) return null;
  return p * 10 ** m.decimals * gmgnState.solUsd * (m.supply || 1e9);
}

function screen() {
  const now = Date.now();
  if (now - stats.since < SCREEN.warmupMs) return; // right after start every coin lacks history and looks like a spike
  const fresh = [];
  for (const [mint, h] of hist) {
    if (!h.length || now - h[h.length - 1].t > 10_000) continue;
    if (now - (lastAlertAt.get(mint) || 0) < SCREEN.cooldownMs) continue;
    // cheap checks first: real net inflow and acceleration (classified trades only)
    const t10 = now - 10_000, tBase = t10 - 300_000;
    let in10 = 0, net10 = 0, inBase = 0;
    for (let i = h.length - 1; i >= 0 && h[i].t >= tBase; i--) {
      const tr = h[i];
      if (!tr.cls || !tr.rv) continue;
      if (tr.t >= t10) { net10 += tr.rv; if (tr.rv > 0) in10 += tr.rv; }
      else if (tr.rv > 0) inBase += tr.rv;
    }
    if (net10 < SCREEN.netSol10) continue;
    const span = Math.min(300_000, t10 - Math.max(h[0].t, stats.since));
    const base = Math.max(SCREEN.baseFloor, span > 0 ? inBase / (span / 10_000) : 0);
    const ratio = in10 / base;
    if (ratio < SCREEN.ratio) continue;
    // breadth, concentration and real share
    const t30 = now - 30_000, t60 = now - 60_000;
    const seenBefore = new Set(), buyers = new Map();
    let raw60 = 0, real60 = 0;
    for (const tr of h) {
      if (tr.t < t30) seenBefore.add(tr.user);
      if (tr.t >= t60) { raw60 += tr.sol; if (tr.cls) real60 += Math.abs(tr.rv); }
      if (tr.t >= t30 && tr.cls && tr.rv > 0) buyers.set(tr.user, (buyers.get(tr.user) || 0) + tr.rv);
    }
    const newBuyers = [...buyers.keys()].filter((u) => !seenBefore.has(u)).length;
    const buySol = [...buyers.values()].reduce((a, b) => a + b, 0);
    const top5 = buySol ? [...buyers.values()].sort((a, b) => b - a).slice(0, 5).reduce((a, b) => a + b, 0) / buySol : 1;
    const realPct = raw60 ? real60 / raw60 : 0;
    if (newBuyers < SCREEN.newBuyers30 || top5 > SCREEN.top5Max || realPct < SCREEN.realMin) continue;
    const p0 = priceAt(h, now);
    if (!p0) continue;
    // real net flow per second over the last 60s, for the sparkline
    const spark = new Array(60).fill(0);
    for (let i = h.length - 1; i >= 0 && h[i].t >= t60; i--) if (h[i].cls) spark[59 - Math.floor((now - h[i].t) / 1000)] += h[i].rv;
    const a = {
      id: nextAlertId++, t: now, mint, net10: +net10.toFixed(3), in10: +in10.toFixed(3), ratio: +ratio.toFixed(1),
      newBuyers, buyers: buyers.size, top5: +top5.toFixed(3), realPct: +realPct.toFixed(3),
      p0, mc0: mcUsd(mint, p0), spark: spark.map((v) => +v.toFixed(3)), ret: {}, peak: 0, trough: 0, done: false,
    };
    if (!meta.has(mint)) metaQueue.add(mint);
    lastAlertAt.set(mint, now);
    alerts.push(a);
    alertById.set(a.id, a);
    if (alerts.length > 2000) alertById.delete(alerts.shift().id);
    saveAlertEvent({ type: "alert", a });
    fresh.push(a);
    console.log(`[alert] ${meta.get(mint)?.symbol || mint} real net +${a.net10} SOL/10s, ${a.ratio}x, ${newBuyers} new buyers`);
  }
  if (fresh.length) pushAlerts(fresh);
}
setTimeout(() => setInterval(screen, 1000), 500); // half a second after each classification pass

// score open alerts: price change after 1 / 5 / 15 min, plus best and worst price within 15 min
setInterval(() => {
  const now = Date.now();
  const changed = [];
  for (let i = alerts.length - 1; i >= 0; i--) {
    const a = alerts[i];
    if (a.done) { if (now - a.t > 20 * 60_000) break; continue; }
    const h = hist.get(a.mint) || [];
    let ch = false;
    if (a.mc0 == null && (a.mc0 = mcUsd(a.mint, a.p0)) != null) ch = true;
    const end = Math.min(now, a.t + 15 * 60_000);
    let hi = a.p0, lo = a.p0;
    for (const tr of h) if (tr.t > a.t && tr.t <= end && tr.sol >= 0.0001 && tr.tok > 0) { const p = tr.sol / tr.tok; if (p > hi) hi = p; if (p < lo) lo = p; }
    const peak = +(hi / a.p0 - 1).toFixed(4), trough = +(lo / a.p0 - 1).toFixed(4);
    if (peak !== a.peak || trough !== a.trough) { a.peak = peak; a.trough = trough; ch = true; }
    for (const m of HORIZONS) {
      if (a.ret[m] != null || now < a.t + m * 60_000) continue;
      const p = priceAt(h, a.t + m * 60_000);
      a.ret[m] = p ? +(p / a.p0 - 1).toFixed(4) : null;
      ch = true;
    }
    if (a.ret[15] !== undefined && now >= a.t + 15 * 60_000) a.done = true;
    if (ch) {
      changed.push(a);
      saveAlertEvent({ type: "score", id: a.id, s: { ret: a.ret, peak: a.peak, trough: a.trough, mc0: a.mc0, done: a.done } });
    }
  }
  if (changed.length) pushAlerts(changed);
}, 5000);

// ---------------------------------------------------------------- inflow log
// Every FLOWLOG.everyMs, each coin with real buying computes its inflow state (inflow.js, the
// same code as the token page's "Inflow quality" panel). 15 minutes later the sample is written
// to data/flowlog.jsonl with the price change after 1 / 5 / 15 min and the best and worst price
// in between. Unlike alerts, this covers every active moment, not only the ones a rule picked,
// so the panel's states can be judged fairly. The token page shows each state's record.
const FLOWLOG = {
  everyMs: Number(process.env.FLOWLOG_EVERY_S || 30) * 1000,
  minIn60: 1, // real buy SOL in the last 60s for a coin to be logged
  warmupMs: 5 * 60_000, // coins need 5 minutes of history for their "normal" inflow
  keepPerKey: 20_000, // outcomes kept in memory per state, for medians
};
const FLOWLOG_FILE = path.join(ROOT, "data", "flowlog.jsonl");
const flowPending = []; // samples waiting for their 15 minutes
const inflowAgg = new Map(); // "building" or "building|broad" -> {r5:[], r15:[], peak:[], trough:[]}
let flowLogged = 0;

function addInflowOutcome(s) {
  if (s.ret?.[5] == null) return;
  for (const key of [s.st, `${s.st}|${s.br || "none"}`]) {
    let a = inflowAgg.get(key);
    if (!a) inflowAgg.set(key, (a = { r5: [], r15: [], peak: [], trough: [] }));
    a.r5.push(s.ret[5]); a.r15.push(s.ret[15] ?? s.ret[5]); a.peak.push(s.peak); a.trough.push(s.trough);
    if (a.r5.length > FLOWLOG.keepPerKey) for (const k in a) a[k].shift();
  }
}
// load saved outcomes (streamed: the file grows by tens of MB a day)
if (fs.existsSync(FLOWLOG_FILE)) {
  const rl = readline.createInterface({ input: fs.createReadStream(FLOWLOG_FILE) });
  rl.on("line", (line) => { try { addInflowOutcome(JSON.parse(line)); flowLogged++; } catch {} });
  rl.on("close", () => console.log(`[inflow] loaded ${flowLogged} logged samples`));
}

function inflowStats() {
  const med = (x) => { const y = [...x].sort((a, b) => a - b); return y.length ? y[Math.floor(y.length / 2)] : null; };
  const share = (x, f) => (x.length ? x.filter(f).length / x.length : null);
  const out = {};
  for (const [key, a] of inflowAgg) {
    out[key] = {
      n: a.r5.length, up5: share(a.r5, (v) => v > 0), med5: med(a.r5), med15: med(a.r15),
      medPeak: med(a.peak), hit30: share(a.peak, (v) => v >= 0.3), dump30: share(a.trough, (v) => v <= -0.3),
    };
  }
  return { logged: flowLogged, pending: flowPending.length, everyS: FLOWLOG.everyMs / 1000, states: out };
}

const r4 = (v) => (v == null ? null : +v.toFixed(4));
setInterval(() => {
  const now = Date.now();
  if (now - stats.since < FLOWLOG.warmupMs) return;
  for (const [mint, h] of hist) {
    if (!h.length || now - h[h.length - 1].t > 60_000) continue;
    const f = IF.compute(h, now, { since: stats.since, rvOf: (tr) => realOf(tr).rv });
    if (f.in60 < FLOWLOG.minIn60 || !f.p0) continue;
    const first = Math.max(h[0].t, stats.since);
    flowPending.push({
      t: now, mint, venue: h[h.length - 1].venue, mc0: mcUsd(mint, f.p0),
      seen: Math.round((now - first) / 1000), // seconds of history (coin age, capped by server uptime and HISTORY_MIN)
      st: f.state, br: f.breadth, ab: f.absorbed, steady: f.steady, neg: f.negative,
      net10: r4(f.net10), in10: r4(f.in10), base: r4(f.base), ratio: +f.ratio.toFixed(2),
      net60: r4(f.net60), in60: r4(f.in60), out60: r4(f.out60), top5: r4(f.top5),
      buyers30: f.buyers30, new30: f.newBuyers30, real60: r4(f.realPct60), pc60: r4(f.priceChg60),
      p0: f.p0, hi: f.p0, lo: f.p0, scanned: now, ret: {},
    });
  }
}, FLOWLOG.everyMs);

// score pending samples: only trades since the last pass are scanned
setInterval(() => {
  const now = Date.now();
  let keep = 0;
  for (const s of flowPending) {
    const h = hist.get(s.mint) || [];
    const end = Math.min(now, s.t + 15 * 60_000);
    for (let i = h.length - 1; i >= 0 && h[i].t > s.scanned; i--) {
      const tr = h[i];
      if (tr.t > end || tr.sol < 0.0001 || !(tr.tok > 0)) continue;
      const p = tr.sol / tr.tok;
      if (p > s.hi) s.hi = p;
      if (p < s.lo) s.lo = p;
    }
    s.scanned = end;
    for (const m of HORIZONS) {
      if (s.ret[m] !== undefined || now < s.t + m * 60_000) continue;
      const p = priceAt(h, s.t + m * 60_000);
      s.ret[m] = p ? r4(p / s.p0 - 1) : null;
    }
    if (now >= s.t + 15 * 60_000) {
      const { p0, hi, lo, scanned, ...rest } = s;
      const done = { ...rest, mc0: s.mc0 ?? mcUsd(s.mint, p0), peak: r4(hi / p0 - 1), trough: r4(lo / p0 - 1) };
      fs.mkdir(path.dirname(FLOWLOG_FILE), { recursive: true }, () => fs.appendFile(FLOWLOG_FILE, JSON.stringify(done) + "\n", () => {}));
      addInflowOutcome(done);
      flowLogged++;
    } else flowPending[keep++] = s;
  }
  flowPending.length = keep;
}, 5000);

function pushAlerts(list) {
  if (!alertClients.size) return;
  const origin = Object.fromEntries(list.filter((a) => pumpMade.has(a.mint)).map((a) => [a.mint, pumpMade.get(a.mint)]));
  const payload = `data: ${JSON.stringify({ alerts: list, meta: metaForTop(new Set(list.map((a) => a.mint))), origin })}\n\n`;
  for (const res of alertClients) res.write(payload);
}
// symbols arrive a moment after an alert: send meta for recent alerts every few seconds
setInterval(() => {
  if (!alertClients.size) return;
  const recent = alerts.slice(-50).map((a) => a.mint);
  const payload = `data: ${JSON.stringify({ meta: metaForTop(new Set(recent)), origin: alertOrigins() })}\n\n`;
  for (const res of alertClients) res.write(payload);
}, 3000);

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
http
  .createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write("retry: 2000\n\n");
      // ?filter=opp: the Opportunity filter (pump.fun coins only, whatever the origin switch says)
      res.mode = url.searchParams.get("filter") === "opp" ? "opp" : url.searchParams.get("origin") === "pump" ? "pump" : "all";
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    if (url.pathname === "/alerts-stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write("retry: 2000\n\n");
      const recent = alerts.slice(-500);
      res.write(`event: init\ndata: ${JSON.stringify({ alerts: recent, meta: metaForTop(new Set(recent.map((a) => a.mint))), origin: alertOrigins(), rules: SCREEN })}\n\n`);
      alertClients.add(res);
      req.on("close", () => alertClients.delete(res));
      return;
    }
    if (url.pathname === "/flow-stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write("retry: 2000\n\n");
      res.pumpOnly = url.searchParams.get("origin") === "pump";
      res.write(`data: ${JSON.stringify({ ...flowSnapshot(res.pumpOnly), trades: [] })}\n\n`);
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
        market: marketFor(mint),
        wallets: { series: walletSeries, rank: walletRankFor(mint) },
      };
      res.write(`event: init\ndata: ${JSON.stringify(init)}\n\n`);
      w.clients.add(res);
      w.lastViewer = Date.now();
      req.on("close", () => { w.clients.delete(res); w.lastViewer = Date.now(); });
      return;
    }
    if (url.pathname === "/api/wallet-audit" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => { body += c; if (body.length > 100_000) req.destroy(); });
      req.on("end", () => {
        let list = [];
        try { list = JSON.parse(body).wallets || []; } catch {}
        list = list.filter((a) => typeof a === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)).slice(0, AUDIT.maxWallets);
        const now = Date.now();
        const out = {};
        let pending = 0;
        list.forEach((a, i) => {
          const w = auditWant.get(a);
          auditWant.set(a, { pri: Math.min(i, w && now - w.at < AUDIT.wantMs ? w.pri : Infinity), at: now });
          const c = walletCache.get(a);
          const fresh = c && now - c.at < (c.err ? AUDIT.failTtlMs : AUDIT.ttlMs);
          if (!fresh) pending++;
          out[a] = { s: c?.s || null, err: c?.err || null, at: c?.at || 0, act: activityOf(a) };
        });
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-cache" });
        res.end(JSON.stringify({ wallets: out, pending, queued: auditWant.size, paused: now < gmgnState.pausedUntil }));
      });
      return;
    }
    if (url.pathname === "/api/inflow-stats") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-cache" });
      res.end(JSON.stringify(inflowStats()));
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
    if (url.pathname === "/api/holders") {
      const mint = url.searchParams.get("mint") || "";
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) { res.writeHead(400).end("bad request"); return; }
      gmgnHolders(mint)
        .then((d) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(d)))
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
