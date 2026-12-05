# Live memecoin transaction board

Shows which Solana memecoins are getting the most transactions right now, with rolling
windows of 1s, 5s, 30s and 60s. Data comes from the Helius **free** plan.

## Run

```bash
cd webapp
cp .env.example .env        # paste your free key from https://dashboard.helius.dev
npm start                   # or: node server.js   (Node 22+, no npm install needed)
open http://localhost:3000
```

## How it works

```
Helius websocket (logsSubscribe)  ──>  server.js  ──SSE, 4×/s──>  browser (public/)
  pump.fun + PumpSwap logs             decode + aggregate
```

- **One upstream websocket.** It uses the standard Solana `logsSubscribe` method, which the
  free plan includes, subscribed to the pump.fun bonding-curve program (`6EF8…F6P`) and the
  PumpSwap AMM (`pAMM…EXEA`), where pump.fun coins trade after they graduate.
- **No per-transaction fetches.** Every trade writes an Anchor event to the transaction logs
  (`Program data: …`). The server decodes it directly:
  - pump.fun `TradeEvent`: mint, SOL amount, buy/sell flag, trader.
  - PumpSwap `BuyEvent`/`SellEvent`: pool, amounts, trader. Each pool is resolved to its
    coin once, with a batched `getMultipleAccounts` call, then cached.
- **Names and images** come from Helius DAS `getAssetBatch`. Only coins that reach a top list
  are looked up, and the results are cached.
- Failed transactions are skipped. A transaction seen by both subscriptions is counted once.
- **Tx** = unique transactions that traded the coin. **Traders** = unique signer wallets.
  **SOL vol** = SOL moved in those trades (0 for non-SOL pairs).
- The key stays on the server. The browser only talks to `localhost`.

## UI

- Window toggle: 1s / 5s / 30s / 60s. "Last 1s" is a rolling 1000 ms window, so bars don't
  reset to zero at every second boundary.
- **All coins / Made on pump.fun** (board and flow map, the choice is shared and remembered):
  "Made on pump.fun" keeps only coins created on pump.fun, whether still on the bonding curve or
  graduated to PumpSwap, and hides coins launched elsewhere that trade in a PumpSwap pool. The
  server decides it from the chain: pump.fun creates a bonding-curve account (PDA
  `["bonding-curve", mint]`) for every coin it launches and the account stays after graduation.
  A trade on the curve settles it at once; PumpSwap-only coins are checked in batches of 100 per
  second (one `getMultipleAccounts` call) and cached, so a new one shows up within a second or
  two. The mint's "pump" suffix is not used: some pump.fun coins don't have it. The server ranks
  the filtered coins (top 25, KPIs, timeline, flow totals), and the board's alert panel and its
  scorecard, sound and notifications follow the same switch.
- **Opportunity filter** (remembered): shows only coins made on pump.fun that dipped inside an
  uptrend. A coin matches when all three hold:
  1. **Traders**: at least `OPP_MIN_TRADERS` unique traders (default 100) in the last 60s.
  2. **5m trending up**: market cap change over the last 5 minutes above 0.
  3. **One big red candle recently**: at least one `OPP_CANDLE_SEC` candle (default 60s, clock
     aligned like the token page's 1m candles) in the last `OPP_RED_MIN` minutes (default 5,
     the forming candle included) closed `OPP_RED_PCT`% (default 15) or more below its open.
     A candle opens at the previous close, so a gap down counts. The row shows the biggest one
     ("red −18% 2m ago"); the tooltip shows how many there were.
  The server applies it before ranking, so the list holds the matches themselves (up to 50), not
  a filtered top 25. A coin that stops matching (fewer traders, 5m not up, or the red candle aged
  out of the window) stays listed for `OPP_HOLD_MIN` minutes (default 3) after it last matched,
  faded and tagged with why it stopped, so it doesn't vanish before you can look at it.
  Coins matching now sort first. Activity is always measured over 60s; the window toggle only
  changes the order, and a listed coin with no trades in a short window shows zeros instead of
  dropping off. The 5m change and the candles come from the server's own trades, so the filter
  is empty for the first 5 minutes after the server starts. It ignores the origin switch (always
  pump.fun coins); KPIs and the timeline still cover every pump.fun coin.
- **Pause** (or press space) freezes the list so you can read it. Click any row to open the coin's
  token page in a new tab (so the board keeps running). The "Top coin" card, the alerts and the
  flow map's bubbles and list open coins the same way.
- **Dump** column: the token page's dump simulator, run on the server for the coins on the
  board. It shows how far the market cap falls if the top 10 holders sell into the coin's own
  pool (red at −80% or worse, amber at −50%). Hover for the insiders' (dev team, bundlers,
  snipers) version, SOL they'd take out, the top holder's share, and how many minutes of real
  buying it would take to absorb it. Holders come from GMGN's top 100 (5 points a call), so the
  server fetches them in the background, one coin every 8s and only while the GMGN queue is
  idle, which keeps open token pages first. A new coin shows "…" until its turn (each coin
  refreshes about every 3 minutes).
- **MC 1m / 5m / 1h** columns: market cap change over the last 1, 5 and 60 minutes (the same
  as the price change, since supply is fixed). Measured on our own trades: the pool price now
  vs right after the last trade before the window started. When our trade history doesn't reach
  that far back (the server started less than the window ago, or the window is longer than
  `HISTORY_MIN`, 30 min by default), the start price comes from GMGN's token info (1 point, one
  board coin every 3s, refreshed every 4 min); those cells have a dotted underline. A coin younger
  than the window is measured from its first trade, if the server saw it launch. "…" means no
  start price yet. Hover a row for the market cap now and where each number came from.
- A coin's own trades are on its token page (the board no longer has a live trade list).
- Hover a row or a timeline bar for details.

## Flow map (`/map`)

A river map of where SOL is going. The left hub is SOL coming **in** to coins (buys) and the
right hub is SOL going **out** of them (sells). Each coin in the middle gets one river from each
hub, and a river's width is the SOL moved in the selected window. The rivers glow, and every
live trade travels its river as a dot sized by its SOL.

- Windows: 10s / 1m / 5m / 15m. The server keeps per-second SOL totals for 15 minutes, so the
  longer windows fill up after the server has run that long. The page says so until they do.
- Sort by most flow (in + out), net inflow or net outflow. Show the top 15 / 25 / 40 coins.
  The √ scale keeps small rivers visible next to a dominant one.
- Hover a river or coin to highlight it and see SOL in/out, trade counts, net and buy share.
  Click it to open the coin's token page. Space pauses. Below the map: the 5 biggest net inflows and
  net outflows.
- **Netted per transaction.** About 3/4 of raw SOL volume is bots buying and selling the same
  coin in one transaction (arbitrage). The map nets each transaction per coin, so a round trip
  only counts for the SOL it actually left in or took out. Its in/out numbers are therefore
  lower than the board's "SOL vol".
- Data comes over `/flow-stream` (SSE, 2×/s), from the same upstream websocket. No extra credits.

## Token page (`/token/<mint>`)

Click a coin anywhere (board ranking, alerts, top coin, flow map) to open its page in a new tab.

- **Kline** with 1s / 30s / 60s / 6m blocks, as market cap or price, in USD.
  Candles come from this server's own trades of the coin, kept for `HISTORY_MIN` minutes
  (default 30), so 1s candles cover that window. Older candles come from GMGN (30s and 1m;
  6m is built from GMGN's 1m). A dashed line marks where GMGN candles end and live trades begin.
- **Volume** (buys / sells), **transactions per block** (buys up, sells down) and **holders**
  share the same time axis. Hover any block for its numbers.
- **Order flow** button (or `O`) switches the price chart to a **footprint**. Each time block is
  cut into price rows (the same rows across blocks). In each row, sell volume grows left from
  the block's centre line and buy volume grows right, with numbers once blocks are wide enough.
  A bright row means one side traded 3x the other there (imbalance). The yellow box is the row
  where the most volume traded (point of control). Above each block: sells · buys count; below:
  Δ = buy − sell volume. The block outline is green or red like a candle. Blocks widen
  automatically (zoom with the wheel), and hovering a row shows its buys and sells. The volume
  pane switches to delta per block plus a cumulative delta line.
- **Wallet flow map** (below the chart): buyer wallets on the left send SOL into the coin, seller
  wallets on the right take SOL out. River width = SOL, and each live trade travels its wallet's
  river as a dot. Window 1m / 5m / 15m / 30m, top 10 or 20 wallets per side (the rest are grouped
  as "+N more wallets"). **Gross** shows every wallet's buys and sells (⇄ = wallet traded both
  ways). **Net** puts each wallet once, on the side of its net SOL (accumulating vs dumping).
  Above it: buyers, sellers, wallets that did both, SOL in / out / net, and the share of buy SOL
  from the top 5 buyers (flagged when ≥ 50%: a few wallets are carrying the buying). Hover a
  wallet for bought / sold / net, average buy MC and when it was active; click to open it on
  GMGN. Follows the "Real flow only" setting.
- In live mode, a coin that goes quiet stays on screen: the chart parks on its last block with
  trades and the title says how long ago the last trade was.
- **Real flow only** (on by default): bot activity is left out of the order flow, delta,
  KPIs and wallet map (see "Real flow" below). Price candles always use every trade.
- **Holders** is GMGN's holder count, sampled every 10s while the page is open (and 10 min
  after). It has no history before that: neither GMGN nor Helius offers holder history, and
  an exact on-chain count needs paginated `getProgramAccountsV2` calls that would use many
  Helius credits every 10s.
- Drag to pan, scroll to zoom, double-click or `L` to go back to live. The right panel lists
  the coin's trades as they land (`RT` = bot round trip).
- Data: `/token-stream?mint=` (SSE), `/api/kline` (GMGN proxy, cached 20s). Set
  `GMGN_API_KEY` for reliable GMGN data. Without it the shared public test key is used.

## Flow vs market (token page)

The first panel under the KPIs: how much real SOL (bots removed) this coin is taking in and
giving out compared with **every coin trading right now**, for the last 10s, 1m, 5m and 15m.

- **Verdict** (from the last minute): Heavy inflow (net inflow in the top 5% of coins), Above-market
  inflow (top 20%), In line with the market, Money leaving (bottom 20%) or Heavy outflow (bottom 5%).
  Under it: SOL in vs out, in-for-every-out, and what the typical coin took in. It says
  **Accelerating** when the coin ranks 20+ points higher over the last minute than over 15 minutes
  (5 minutes until the server has run 15), and **Fading** when it ranks 20+ points lower.
- **One row per window:** SOL in and SOL out with "× typical", where typical is the median coin
  with real flow in that window. The bars share one log scale (0 to ~500 SOL): white tick = typical
  coin, yellow tick = top 10% coin. Then net SOL, rank among all coins by net, and a top / bottom %.
- **Crowd strip:** a histogram of every coin's net flow in that window (outflow left, inflow
  right, log scale). The white line is the typical coin, the glowing line is this coin.
- Hover a row for the typical, average and top 10% coin and the ranks by SOL in and by net.
  A window longer than the server's uptime is marked "filling".
- Computed on the server once a second, only while a token page is open (`computeMarket` /
  `marketFor` in `server.js`), with the same real-flow labels as every other coin, and sent over
  `/token-stream` as `market`.

## Holders vs market wallets (token page)

How big the coin's holder base and its active crowd are next to everyone trading right now.

- **Active wallets on the market:** every 10s the server counts unique wallets with real
  (non-bot) trades in any pump.fun / PumpSwap coin in the last 5 minutes (and 1 minute), and
  keeps 30 minutes of history. It runs whether or not a page is open, so the chart has history
  when you open a coin. The first 5 minutes after a start are marked "filling".
- **Top chart:** the coin's holders (GMGN, sampled every 10s while the page is open) and the
  market's active wallets on one axis, since both count wallets.
- **Bottom chart:** wallets with real trades in this coin in the last 5 minutes (bars), and that
  number as a share of the market's active wallets (line). A rising line means the coin is pulling
  in a bigger slice of everyone trading.
- **Stats:** holders, the market's active wallets, holders ÷ market active, active in this coin
  with its rank among all coins, and its share of the market vs 5 minutes ago. Hover the chart for
  any moment's numbers.

## Wallet quality (token page)

An audit of the top 100 holders and every wallet that traded the coin (real flow) in the last
15 minutes.

- **Data:** GMGN's 7-day wallet stats (`/v1/user/wallet_stats`: realized profit, win rate, tokens
  traded, 2x+ wins, −50% losses, average hold, SOL balance, GMGN tags, when and from where the
  wallet was funded), the holder tags GMGN gives each wallet on this coin, and our own real-flow
  labels. GMGN has no batch form of these stats (the batch P&L route's cost fields are
  inconsistent), so the server fetches one wallet at a time (3 points), **only while the GMGN
  queue is idle**, biggest holders and buyers first, and caches each wallet for 30 minutes for
  every page. Expect about one wallet every 1.4s, so 100+ wallets take 2–4 minutes on a new coin.
- **Class** (first match wins):

  | class | rule |
  |---|---|
  | Bot | our HF-bot flag, mostly wash / sandwich / bundle / dust / round-trip trades here, a GMGN `*bot*` tag, 2,000+ trades in 7 days, or 300+ tokens in 7 days held under 2 min on average |
  | Insider | GMGN tags it dev team, creator, bundler, sniper, rat trader or insider on this coin |
  | Smart | GMGN smart money / KOL / renowned tag, or 45%+ win rate and $1K+ realized over 10+ tokens in 7 days |
  | Fresh / no record | GMGN fresh wallet, funded in the last 3 days, or 2 or fewer tokens in 7 days |
  | Profitable / Losing | realized profit / loss over 7 days |

- **Score 0–100:** 50, + 60 × (win rate − 30%), + 20 × realized profit ratio (capped at ±1),
  + up to 10 for the share of tokens closed at 2x+, − up to 10 for the share closed at −50% or
  worse. Capped at 10 for bots, 30 for insiders and 45 for fresh wallets. A GMGN smart / KOL tag
  lifts it to at least 75. 65+ = strong, 45–65 = mixed, under 45 = weak.
- **Summaries:** top holders weighted by share of supply, and "buying now" weighted by the real
  SOL each wallet bought in the last 5 minutes: average score and the split by class.
- **Table:** filter by holders / bought in 15m / class, sort by size here, score or recent buys.
  Hover for the full record and the reasons, click to open the wallet on GMGN.
- API: `POST /api/wallet-audit {wallets:[...]}` (up to 300, priority order) returns what is cached
  and queues the rest.

## Inflow quality (token page)

A panel under the KPIs that answers "is real money coming in, and in a way that has led to a
move or in a way that has marked the top?". It always uses real flow (bots removed), whatever
the "Real flow only" switch says. The code is `public/inflow.js`, shared with the server's logger.

- **State:** Building, Spike · likely top, Selling, Mixed or Quiet (first match wins, top down):

  | state | rule |
  |---|---|
  | Quiet | under 0.3 SOL of real buying and under 0.3 SOL net in the last 60s |
  | Spike · likely top | real buy SOL in the last 10s is 20×+ its normal pace (average per 10s over the 5 min before) **and** 6+ SOL net in 10s |
  | Building | net real buying in 4 or 5 of the five 10s windows from 60s to 10s ago |
  | Selling | net real selling in 4 or 5 of those windows |
  | Mixed | anything else |

- **Strip:** real net SOL per 10s for the last 5 minutes. The boxed columns are the minute that
  decides "steady", and the outlined last column is the current 10s. Hover for in / out / trades.
- **Rows:** steadiness, spike (×normal and net SOL in 10s), breadth (top 5 buyers' share of real
  buy SOL in 30s: broad under 30%, concentrated over 60%; new = never traded the coin before) and
  absorption (1+ SOL net real buying in 60s with no price rise: someone is selling into it).
- **Record:** how the current state did afterwards: share up after 5m, median change at 5m and
  15m, and how often it fell 30%+ within 15m. Once a state has 50 logged samples this comes from
  the server's log (below), also split by breadth. Until then Building and Spike show their numbers
  from the board's alerts (Nov 29–30: Building 60% up after 5m, median +4%; Spike 26% up, median
  −36%, 78% fell 30%+), which only cover moments when an alert fired.

**Inflow log.** Every 30s (`FLOWLOG_EVERY_S`) the server computes the state of every coin with
1+ SOL of real buying in the last minute, and 15 minutes later writes it to `data/flowlog.jsonl`
with the price change after 1 / 5 / 15 min and the best and worst price in between. It starts 5
minutes after the server does. Expect ~70 coins per pass on a busy day (~200k lines, roughly
100 MB a day). `/api/inflow-stats` serves the record per state, and
`node scripts/inflow-report.js` breaks it down by state, breadth and each signal, with a
first-half / second-half split to catch signals that only worked by luck. Use it to re-tune
`Inflow.RULES`.

## Dump risk (token page)

Below the chart, three panels show who holds the coin, where they bought it, and what the
price does if they sell.

- **Holder P&L map:** a bar chart of the supply held, by the market cap each wallet bought at
  (its average cost). The white line is today's market cap: everything to its left is in profit,
  and the dashed lines mark wallets that are up 2×, 5×, 10× or 100×. Bars are coloured by group
  (dev team, bundlers, snipers, bots, fresh wallets, whales). Holdings that came in by transfer
  sit in a "cost ?" column. Hover a bar to see its wallets.
- **Dump simulator:** pick who sells (top 1/5/10/20, a top-N slider, insiders, or wallets up
  5×+). It sells their tokens into the coin's own pump.fun curve or PumpSwap pool, largest
  wallet first, using the reserves from the last trade. It shows the market cap after, the SOL
  they would take out, and how many minutes of real buying (bots removed, at the last 5 minutes'
  pace) it would take to put that SOL back. Each dot on the curve is one wallet.
- **Holder heat map:** every holder as a square (a treemap). Size is its share of supply,
  colour its current P&L (full green at +900%, full red at −75%, grey when the cost is unknown),
  or its group with the Group toggle. Squares show share, P&L, wallet and group, and get a red
  outline and ▼ when the wallet sold 0.05+ SOL in the last 60 seconds. Click one to open the
  wallet on GMGN.
- **Who holds the supply:** a bar of the supply split by group, including the pool / curve
  (tokens nobody can dump) and holders outside the top 100. The table shows each group's share,
  wallets, how much of their tokens are in profit, how much of what they bought they have
  already sold, and the SOL they put in or took out in the last 5 minutes. Warning tags light up
  for dev, bundler or sniper selling, insiders holding 8%+ / 20%+, the top 10 holding 25%+ / 40%+,
  fresh wallets holding 15%+, and 20%+ of supply being up 5× or more.

Holders come from GMGN's top 100 (`/api/holders`, the call costs 5 GMGN points, so the server
caches it for a minute) and are kept live with this page's trades in between. Groups come from
GMGN's tags plus our own bot detection. Without GMGN the panels fall back to wallets seen trading
in the server's own history, which misses anyone who bought earlier.

Limits: the simulator ignores other buyers and sellers in the meantime, and fees are
approximate (1.25% on the curve, 0.3% on PumpSwap). On a coin still on the curve, a big sell can
only take out the SOL the curve actually holds.

## Real-flow alerts (board)

The server watches every coin every second and fires an alert when **real** buying (bots
removed) takes off. All of these must hold:

| rule | default |
|---|---|
| real net inflow in the last 10s | ≥ 1.5 SOL |
| real buy inflow in the last 10s vs its average per 10s over the previous 5 min | ≥ 3× (average floored at 0.2 SOL) |
| real buyers in the last 30s who never traded the coin before | ≥ 8 |
| top 5 buyers' share of real buy SOL (30s) | ≤ 60% |
| real share of SOL volume (60s) | ≥ 40% |

One alert per coin per 3 minutes, and none in the first 2 minutes after the server starts.
The thresholds are `SCREEN` in `server.js`.

- The **alert panel** at the top of the board lists alerts as they fire: why (how many times
  normal, real net SOL, new buyers, concentration, real %), a 60s sparkline of real net flow,
  market cap at the alert, and the price change **1m / 5m / 15m** later plus the best and worst
  price within 15 minutes. Results fill in as time passes. Click a row to open the coin's page.
- **Scorecard** above the list: share of alerts up after 5m, average and median change at
  1m / 5m / 15m, and average peak and low. Use it to judge and tune the rules.
- **Sound** and **browser notifications** (shown when the tab isn't visible) can be turned on;
  the choice is remembered.
- Alerts and their scores are saved to `data/alerts.jsonl` (git-ignored), so the scorecard
  builds up across restarts. An alert still inside its 15 minutes when the server stops is
  marked incomplete (its coin's trade history is gone).
- Stream: `/alerts-stream` (SSE).

## Real flow (bots removed)

`public/realflow.js` labels every trade real or bot. The server and the token page use the
same file. Each transaction is first netted per coin, then a trade counts as bot activity when
it is one of these:

| type | rule |
|---|---|
| round trip | the transaction bought and sold the coin (only its net SOL can be real) |
| HF bot | the wallet traded 15+ coins or made 60+ trades in the last minute, across all coins (flagged for 10 min). One such wallet made ~10% of all trades. |
| dust | under 0.002 SOL (bump bots) |
| wash | the wallet bought and sold the coin at least 2 times each and ended within 15% of flat (≥ 0.2 SOL) |
| sandwich | the wallet bought and sold the coin in the same block around another wallet's trade |
| bundle | 4+ fresh wallets bought within 2% of the same size in the same block |

Real-flow % is measured two ways: **by SOL** (is the money real?) and **by trades** (are the
trades real?). The server re-classifies every coin that traded once a second, so a wallet that
turns out to be a wash wallet gets its earlier trades re-labelled. Thresholds are in
`RealFlow.RULES`.

Where it shows:
- **Token page:** volume and transaction bars split into real buys / real sells / grey bots; a
  **Real flow %** section (trailing 30s, or one block if longer; solid = by SOL, dashed = by
  trades; red zone under 30%); a **Real flow · last 5m** card with the most common bot type; bot
  trades dimmed and tagged in the trade list. **Real flow only** (on by default) leaves bots
  out of the footprint, delta, KPIs and wallet map. With it off, bot wallets are grey in the
  wallet map.
- **Board:** a **Real** column (green ≥ 60%, amber 30–60%, red < 30%, "…" for trades under a
  second old, "–" for coins with no SOL volume) and **Rank by: All tx / Real tx**.
- **Flow map:** **All flow / Real only**. Real only redraws every river with real SOL only.

Trade decoding only reads events emitted while pump.fun or PumpSwap itself is running.
Programs that emit look-alike events in the same transaction (one produced a fake 793,100 SOL
"trade") are ignored. USDC and USDT are not counted as coins.

## Config (`.env`)

| var | default | |
|---|---|---|
| `HELIUS_API_KEY` | — | required |
| `PORT` | 3000 | |
| `COMMITMENT` | processed | `processed` is fastest. `confirmed` drops the rare forked tx and adds ~0.5–1s. |
| `RPC_WS_URL` / `RPC_HTTP_URL` | Helius URLs | override to use any other Solana RPC |
| `GMGN_API_KEY` | GMGN public test key | token page: older candles, holder counts, SOL/USD |
| `HISTORY_MIN` | 30 | minutes of per-coin trade history for token pages |
| `OPP_MIN_TRADERS` | 100 | Opportunity filter: minimum unique traders in the last 60s |
| `OPP_CANDLE_SEC` | 60 | Opportunity filter: candle size for the red candle check |
| `OPP_RED_PCT` | 15 | Opportunity filter: a big red candle closes at least this % below its open |
| `OPP_RED_MIN` | 5 | Opportunity filter: how recent the red candle must be, in minutes |
| `OPP_HOLD_MIN` | 3 | Opportunity filter: minutes a coin stays listed after it stops matching |

## Limits

- It covers pump.fun and PumpSwap, which is where most memecoin transactions on Solana
  happen. Raydium, Meteora and other launchpads are not included. Each needs its own
  event decoder.
- Free plan credits: the websocket streams continuously, so check usage in the Helius
  dashboard if you leave it running for long.
