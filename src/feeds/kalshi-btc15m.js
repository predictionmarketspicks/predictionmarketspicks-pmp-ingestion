// KXBTC15M capture — the order book and the tape, for research.
//
// Site-repo spec: handoffs/BITCOIN_15M_TECHNICAL_REBUILD_2026-09-23.md T1.1/T1.3/T1.5.
// Tables: fifteen_min_book_5s + fifteen_min_trades_10s + fifteen_min_first_touch (migration
// 20260923180000_fifteen_min_book_capture.sql; nightly rollup = cron job
// 'fifteen-min-book-rollup', hourly → fifteen_min_book_windows, then culls detail at 14 days).
//
// ROW BUDGET (Benny 2026-09-23: "way too many rows"). The book is SAMPLED every
// second in memory but STORED every 5s; the tape is stored per 10s bucket per side;
// first-touch is tracked in memory at 1s and written once per window. ~34k rows/day.
//
// WHY ITS OWN SOCKET (not a line in kalshi.js's PHASE_1_SERIES)
//   kalshi.js is torn down and rediscovered every hour at HH:00:30 and carries the
//   metals/oil/KXBTCD books. A 15-minute market needs a roll every quarter-hour, an
//   order-book channel and a trade channel; bolting that onto the shared socket
//   means a fault here can take the metals down with it. Same precedent as the CF
//   Benchmarks adapter (kalshi-auth.js exists so sockets can share signing).
//
// CHANNELS (verified against docs.kalshi.com/websockets, 2026-09-23 — names are
// load-bearing; `ticker_v2` does not exist):
//   orderbook_delta → `orderbook_snapshot` {yes_dollars_fp, no_dollars_fp: [[price, size]]}
//                     then `orderbook_delta` {price_dollars, delta_fp, side}
//   trade           → `trade` {trade_id, yes_price_dollars, count_fp, taker_side, ts_ms}
//                     stored per 10s bucket per side in fifteen_min_trades_10s (aggregateTrades)
//   update_subscription {sids:[one], action:'add_markets'|'delete_markets', market_tickers}
// Both sides of the book are BID ladders: YES ask = 1 − best NO bid.
//
// SUBSCRIBES ONLY THE CURRENT AND NEXT WINDOW, rolled at each :00/:15/:30/:45 with
// update_subscription (add the new next, drop the expired one) so the new window's
// book is already live when it opens. Tickers are deterministic from the ET close
// time (KXBTC15M-26SEP231330-30 closes 13:30 ET) — no discovery call that can fail.
//
// PRECISION: prices stay as the *_dollars strings' floats (tapered_deci_cent — 0.1¢
// steps in the tails). Never rounded to cents.
//
// WRITES: buffered, one multi-row insert per table every 15s. Never one RPC per
// second. A failed flush keeps the buffer (bounded) and retries next flush.
//
// ⛔ PUBLIC SPOT ONLY on these rows (coinbase-ws.js getPubSpot1s). No CF Benchmarks
// value, no running average, ever — those stay where the shadow ticks keep them.
//
// R-AVG-LOCK (engine/btc15m-lock.js, 2026-10-27): at 50/40/30/20/10 s before each close the
// sampler also asks the lock model for a decision row (btc15m_lock_obs — z and the locked
// share only, never an index value), buffered and flushed with the book. Paper only; the
// database grades it. Kill switch: BTC15M_LOCK_ENABLED=0.
//
// Kill switch: BTC15M_CAPTURE_ENABLED=0.
//
// ── ONE FACTORY, KEYED BY SERIES (GOLD_EDGE_15M_A_PLUS B2 + SILVER U6, 2026-12-14) ──
// createFifteenMinCapture({ series: [{ series, commodity }], … }) builds an independent
// recorder: its own socket, roll, buffers, flush and watchdog. Two instances run:
//   btc     — KXBTC15M, exactly as before (deterministic tickers, public spot, lock rows).
//   metals  — KXGOLD15M + KXSILVER15M on ONE socket (commodity 'gold' / 'silver'):
//             the same 5 s book, 10 s tape with taker side, first touch, rows rolled
//             into fifteen_min_book_windows and culled at 14 days by the same cron.
//             pub_spot* stay NULL — the engine's vendor quote never goes in a table.
//             Metals are not 24/7 (daily break, weekends), so the pair is filtered to
//             what Kalshi has LISTED (REST, once per roll + every 60 s while short),
//             and the socket closes when nothing is listed — subscribing an unknown or
//             empty ticker list is never sent. Kill switch: METALS15M_CAPTURE_ENABLED=0.
// The metals engine (engine/metals-15m.js) reads its live book from this socket
// (getMetalsLiveTop); REST stays for window discovery, strike and fallback.
//
// ── ONE SUBSCRIPTION PER MARKET (BRAND_STATUS_ACTIONS_2026-12-22 U1, site repo) ──
// The roll used to move the next window in with `update_subscription add_markets`. Measured
// 2026-12-22 (three weekday rollovers, /health every 5 s + the Fly log): a market added that way
// streams nothing once it opens — an empty pre-open snapshot or none, then no deltas and no
// trades — until Kalshi drops the socket (1006) and the reconnect's fresh `subscribe` heals it.
// 195 gaps in 14 days, 194 starting at a close, lasting until that random reconnect. A fresh
// `subscribe` of a not-yet-open market DOES stream through its open (14:44:16 → 14:45 that day).
// So every market now gets its own `subscribe` command (own sids) and a rolled-off market is
// dropped with `unsubscribe` on its own sids; `update_subscription` is never sent. Belt and
// braces: a live window with no stored row 45 s after its open is resubscribed by itself, and
// /health → rolloverGapMs says, per series, how long the last open took to produce its first row.
// ⚠️ CORRECTION, same day (deployed 5244ee8, watched the 11:30 ET rollover): a per-market `subscribe`
// sent on a connection that has been open a while does not stream either — the 11:45 window,
// subscribed at boot 12 min before its open, sent nothing at its open, and a resubscribe 45 s in
// sent nothing. What streams is what a connection subscribes in its first seconds (every reconnect
// today, and the boot). So each ROLL is a fresh connection (teardown → connect with the new pair),
// and the self-heal is a fresh connection too, at most once a minute.
// Listed-only (metals): a failed listing call is retried within seconds (2 s, 4 s, 8 s), and if it
// still fails the next window is subscribed by its constructed ticker while the series has a
// window open; a refused subscribe is retried at the market's open.
//
// ── THE BOOK IS CONFLATED, AND ITS DELAY IS WATCHED (2026-12-28) ──
// The raw delta stream reaches us at about 500 messages a second at most. When the market makes more, the rest
// queue on the connection: measured on this machine 12-28 6:50 PM ET, 17.7 s behind after 45 s. No seq gap, no
// error, a tight spread — just an old book. By mid-window it was 7–10 minutes old (12-27 6 PM → 12-28 4:30 PM ET,
// recorded mid 12–26¢ off the trade tape). `update_interval_ms: 1000` sends the net change per level once a second:
// a tenth of the messages, p99 under 1 s behind. It loses nothing here — the sampler reads once a second. A book
// more than BOOK_MAX_LAG_MS behind is never stored or served, and gets a fresh connection.
// Kalshi keeps ONE sid per channel per connection, and the `ok` that answers each further `subscribe` takes a seq
// on it. Skipping those read as a gap and reconnected (523 times on metals in 9 h).

import { monitorEventLoopDelay } from 'node:perf_hooks';
import WebSocket from 'ws';

import { setFeedStatus, recordTick } from '../observability/health.js';
import { authHeaders, KALSHI_WS_URL, KALSHI_WS_PATH } from './kalshi-auth.js';
import { getPubSpot1s } from './coinbase-ws.js';
import { insertFifteenMinBookRows, insertFifteenMinTrades, insertFifteenMinFirstTouch, insertBtc15mLockObs } from '../delivery/supabase.js';
import { lockObservation, forgetWindow as forgetLockWindow, lockHealth } from '../engine/btc15m-lock.js';
import { postBotLog } from '../delivery/discord.js';

export const SERIES = 'KXBTC15M';
// 'btc', not 'bitcoin': the key fifteen_min_settles and the shadow ticks already use —
// every research join (handoff Appendix A) is on commodity + event_ticker.
export const COMMODITY = 'btc';
export const FEED_TAG = 'kalshi_btc15m';
const WINDOW_MS = 15 * 60_000;
const AVG_WINDOW_MS = 60_000;
const FLUSH_MS = 15_000;
/** Bound on a buffer that cannot flush: ~4 min of book rows for two markets. */
const MAX_BUFFER_ROWS = 600;
/** Roll a couple of seconds after the boundary so the add lands on a live market. */
const ROLL_DELAY_MS = 2_000;
/** Watchdog: no rows INSERTED for this long → #bot-logs (spec: within 15 min). */
export const WATCHDOG_STALE_MS = 10 * 60_000;
/** The tape can go quiet legitimately (a dead window at 4 AM ET); half an hour with no print on
 *  BOTH live markets while the book keeps flowing is a dropped `trade` subscription, not a market. */
export const TAPE_STALE_MS = 30 * 60_000;
const WATCHDOG_BOOT_GRACE_MS = 5 * 60_000;

const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

// ── pure helpers (exported for tests) ─────────────────────────────────────────

/** The close of the window live at `nowMs`: the next quarter-hour strictly after it. */
export function windowCloseMs(nowMs) {
  return (Math.floor(nowMs / WINDOW_MS) + 1) * WINDOW_MS;
}

/** KXBTC15M market ticker for the window closing at `closeMs` (ticker encodes ET close). */
export function btc15mTicker(closeMs) {
  return fifteenMinTicker(SERIES, closeMs);
}

/** Any 15-minute series' market ticker for the window closing at `closeMs`. Same shape on
 *  KXBTC15M, KXGOLD15M and KXSILVER15M (checked 2026-12-14: KXGOLD15M-26DEC142215-15). */
export function fifteenMinTicker(series, closeMs) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: '2-digit', month: 'numeric', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
      .formatToParts(new Date(closeMs))
      .map((p) => [p.type, p.value]),
  );
  const ev = `${series}-${parts.year}${MON[Number(parts.month) - 1]}${parts.day}${parts.hour}${parts.minute}`;
  return { market: `${ev}-${parts.minute}`, event: ev };
}

const num = (v) => {
  if (v == null) return null;
  const n = typeof v === 'number' ? v : Number.parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

export function emptyBook() {
  return { yes: new Map(), no: new Map(), ready: false };
}

/** Replace a book from an `orderbook_snapshot` msg. */
export function applySnapshot(book, msg) {
  book.yes.clear();
  book.no.clear();
  for (const [side, key] of [['yes', 'yes_dollars_fp'], ['no', 'no_dollars_fp']]) {
    for (const [p, s] of msg[key] || []) {
      const price = num(p), size = num(s);
      if (price != null && size != null && size > 0) book[side].set(price, size);
    }
  }
  book.ready = true;
}

/** Apply an `orderbook_delta` msg. A level that nets to ≤0 is removed. */
export function applyDelta(book, msg) {
  const side = msg.side === 'yes' ? book.yes : msg.side === 'no' ? book.no : null;
  const price = num(msg.price_dollars), d = num(msg.delta_fp);
  if (!side || price == null || d == null) return;
  const next = (side.get(price) || 0) + d;
  if (next > 1e-9) side.set(price, Number(next.toFixed(2)));
  else side.delete(price);
}

/** Top of book in YES terms. A missing side is null (a zero is absence, not a price). */
export function bookTop(book) {
  let bid = null, bidSize = null, noBid = null, askSize = null;
  for (const [p, s] of book.yes) if (bid == null || p > bid) { bid = p; bidSize = s; }
  for (const [p, s] of book.no) if (noBid == null || p > noBid) { noBid = p; askSize = s; }
  return {
    yesBid: bid,
    bidSize,
    yesAsk: noBid == null ? null : Number((1 - noBid).toFixed(4)),
    askSize,
  };
}

/** One `trade` msg → a raw print (aggregated by aggregateTrades before writing); null when unusable. */
export function tradeRow(msg, eventOf, commodity = COMMODITY) {
  const price = num(msg.yes_price_dollars), count = num(msg.count_fp);
  const tsMs = msg.ts_ms ?? (msg.ts != null ? msg.ts * 1000 : null);
  if (!msg.trade_id || !msg.market_ticker || price == null || count == null || tsMs == null) return null;
  if (msg.taker_side !== 'yes' && msg.taker_side !== 'no') return null;
  return {
    commodity,
    market_ticker: msg.market_ticker,
    event_ticker: eventOf(msg.market_ticker),
    ts: new Date(tsMs).toISOString(),
    yes_price: price,
    count,
    taker_side: msg.taker_side,
  };
}

/** A bucket is complete this long after it ends: a bucket is flushed once, never split. */
export const TRADE_SETTLE_MS = 3_000;
/** Tape bucket. Measured 2026-09-23 over 6.6 min: 1s 1,687 rows · 5s 150 · 10s 76 · 1m 14. */
export const TRADE_BUCKET_MS = 10_000;
/** Book cadence stored. Sampled every second in memory (first-touch); written every 5s. */
export const BOOK_EVERY_MS = 5_000;
/** Maker-study limits (handoff §2.7), in cents. */
export const TOUCH_LEVELS = [5, 10, 15, 20, 25, 33, 40, 45];

/**
 * Which 5s book bucket to store at `observedMs`, or null. Stores on bucket CROSSING,
 * not on the exact second: the 1s sampler shares an event loop with the options /
 * commodity engines, and when a tick slipped past the one second divisible by 5 the
 * old `observedMs % BOOK_EVERY_MS === 0` test wrote nothing for that bucket. That is
 * the probable cause of the weekday 10:00–16:00 ET capture gaps (p50 66–157 of 180
 * rows/window, 0 gaps on weekends) — handoffs/BTC15M_MOMENTUM_LIVE_AND_HOURLY_OPTIONS_
 * TEST_2026-10-10.md P4. Returns the bucket's boundary ms, which stamps the row.
 */
export function bookBucketToStore(lastStoredBucket, observedMs) {
  const bucket = Math.floor(observedMs / BOOK_EVERY_MS);
  if (lastStoredBucket != null && bucket <= lastStoredBucket) return null;
  return bucket;
}

/**
 * Collapse raw prints into fifteen_min_trades_10s rows — one per (market, 10s bucket,
 * taker side): prints, contracts, contract-weighted VWAP, min/max YES price. Only
 * buckets that ended at least TRADE_SETTLE_MS before `nowMs` are emitted; the rest
 * come back as `pending`.
 */
export function aggregateTrades(prints, nowMs) {
  const rows = new Map();
  const pending = [];
  for (const p of prints) {
    const bucket = Math.floor(Date.parse(p.ts) / TRADE_BUCKET_MS) * TRADE_BUCKET_MS;
    if (bucket + TRADE_BUCKET_MS > nowMs - TRADE_SETTLE_MS) {
      pending.push(p);
      continue;
    }
    const key = `${p.market_ticker}|${bucket}|${p.taker_side}`;
    let r = rows.get(key);
    if (!r) {
      r = {
        commodity: p.commodity,
        market_ticker: p.market_ticker,
        event_ticker: p.event_ticker,
        bucket_at: new Date(bucket).toISOString(),
        taker_side: p.taker_side,
        prints: 0,
        contracts: 0,
        _px: 0,
        min_price: p.yes_price,
        max_price: p.yes_price,
      };
      rows.set(key, r);
    }
    r.prints += 1;
    r.contracts += p.count;
    r._px += p.yes_price * p.count;
    if (p.yes_price < r.min_price) r.min_price = p.yes_price;
    if (p.yes_price > r.max_price) r.max_price = p.yes_price;
  }
  const out = [...rows.values()].map(({ _px, ...r }) => ({
    ...r,
    contracts: Number(r.contracts.toFixed(2)),
    vwap: r.contracts > 0 ? Number((_px / r.contracts).toFixed(6)) : r.min_price,
  }));
  return { rows: out, pending };
}

export function emptyTouches() {
  return { yes: new Map(), no: new Map() };
}

/**
 * Record, per side, the first second the ask reached ≤ L¢. YES ask is the book's
 * ask; NO ask is 1 − YES bid. Mutates `ft`; returns it.
 */
export function updateFirstTouch(ft, top, observedMs, tauMs) {
  const noAsk = top.yesBid == null ? null : 1 - top.yesBid;
  for (const l of TOUCH_LEVELS) {
    const lim = l / 100 + 1e-9;
    if (top.yesAsk != null && top.yesAsk <= lim && !ft.yes.has(l)) ft.yes.set(l, { at: observedMs, tau: tauMs });
    if (noAsk != null && noAsk <= lim && !ft.no.has(l)) ft.no.set(l, { at: observedMs, tau: tauMs });
  }
  return ft;
}

/** fifteen_min_first_touch rows for one window. */
export function firstTouchRows(event, ft) {
  const out = [];
  for (const side of ['yes', 'no']) {
    for (const [l, v] of ft[side]) {
      out.push({ event_ticker: event, side, level_c: l, first_touch_at: new Date(v.at).toISOString(), tau_ms: v.tau });
    }
  }
  return out;
}

/** One sampled second → a fifteen_min_book_5s row; null when the book has neither side. */
export function bookRow({ market, event, closeMs, commodity = COMMODITY }, book, observedMs, spot) {
  if (!book?.ready) return null;
  const top = bookTop(book);
  if (top.yesBid == null && top.yesAsk == null) return null;
  const tau = closeMs - observedMs;
  return {
    commodity,
    market_ticker: market,
    event_ticker: event,
    observed_at: new Date(observedMs).toISOString(),
    tau_ms: tau,
    yes_bid: top.yesBid,
    yes_ask: top.yesAsk,
    bid_size: top.bidSize,
    ask_size: top.askSize,
    pub_spot: spot ? spot.price : null,
    pub_spot_age_ms: spot ? Math.max(0, Math.round(spot.ageMs)) : null,
    pub_spot_source: spot ? spot.source : null,
    in_avg_window: tau >= 0 && tau <= AVG_WINDOW_MS,
  };
}

// ── pure helpers for the recorder (exported for tests) ───────────────────────

/**
 * Which capture tables are stale right now. Pure, so the test can pin it.
 * The KXBTC15M tick capture is TWO live tables since 2026-09-23 (8a83df1):
 * fifteen_min_book_5s and fifteen_min_trades_10s. The first-hour tables `fifteen_min_trades` and
 * `fifteen_min_trades_1s` were replaced by them on purpose (1s rows were far too many) and are
 * never written — watching them would page forever.
 *   book: no book insert for WATCHDOG_STALE_MS.
 *   tape: book fresh but no tape insert for `tapeStaleMs` (a dropped `trade` channel leaves the
 *         book flowing; a book stall already covers a dead socket or a failing flush).
 * An insert older than `startedAt` counts from `startedAt`: the metals recorder passes the time
 * its market last OPENED, so a weekend gap never reads as a stall.
 */
export function captureStaleTables({ now, startedAt, bookInsertedAt, tapeInsertedAt, tapeStaleMs = TAPE_STALE_MS }) {
  if (now - startedAt < WATCHDOG_BOOT_GRACE_MS) return [];
  const out = [];
  const since = (t) => (t == null ? startedAt : Math.max(t, startedAt));
  const bookAge = now - since(bookInsertedAt);
  if (bookAge > WATCHDOG_STALE_MS) out.push({ table: 'fifteen_min_book_5s', ageMs: bookAge });
  const tapeAge = now - since(tapeInsertedAt);
  if (bookAge <= WATCHDOG_STALE_MS && tapeAge > tapeStaleMs) out.push({ table: 'fifteen_min_trades_10s', ageMs: tapeAge });
  return out;
}

/** The windows a recorder wants at `nowMs`: the live and the next one, per series. Each entry
 *  carries its series and commodity so every row is stamped with the right commodity. */
export function windowPairs(seriesList, nowMs) {
  const c1 = windowCloseMs(nowMs);
  const out = [];
  for (const { series, commodity } of seriesList) {
    for (const closeMs of [c1, c1 + WINDOW_MS]) out.push({ ...fifteenMinTicker(series, closeMs), closeMs, series, commodity });
  }
  return out;
}

/**
 * Keep only the windows Kalshi has LISTED. `listedBySeries`: series → Set of market tickers, or
 * null when discovery failed for that series (after its retries) — then keep what is already
 * subscribed and not yet closed, and, while the series is in session (one of its subscribed
 * windows is still open), the wanted windows by their constructed ticker: a 429 at the rollover
 * must not cost the next window (U1b). Out of session (daily break, weekend) nothing is guessed.
 */
export function filterListed(pairs, listedBySeries, current = new Map(), nowMs = Date.now()) {
  const inSession = (series) => [...current.values()].some((c) => c.series === series && c.closeMs > nowMs);
  return pairs.filter((w) => {
    const listed = listedBySeries.get(w.series);
    if (listed) return listed.has(w.market);
    if (w.closeMs <= nowMs) return false;
    return current.has(w.market) || inSession(w.series);
  });
}

/** Does any of these windows cover `nowMs` (open ≤ now < close)? */
export function anyLiveWindow(windowList, nowMs) {
  for (const w of windowList) if (nowMs >= w.closeMs - WINDOW_MS && nowMs < w.closeMs) return true;
  return false;
}

/** Top of book in whole CENTS (metals-15m priceCents rounding), or null when the socket is down
 *  or the book is not ready/empty — the engine then falls back to REST. */
export function liveTopCents(book, connected) {
  if (!connected || !book?.ready) return null;
  const top = bookTop(book);
  const c = (d) => (d != null && d > 0 && d < 1 ? Math.round(d * 100) : null);
  const yesBid = c(top.yesBid);
  const yesAsk = c(top.yesAsk);
  if (yesBid == null && yesAsk == null) return null;
  return { yesBid, yesAsk, bidSize: top.bidSize, askSize: top.askSize };
}

const KALSHI_API_BASE = process.env.KALSHI_API_BASE || 'https://api.elections.kalshi.com/trade-api/v2';
/** Listed-only recorders re-check listings this often while they hold fewer windows than wanted. */
const LISTING_REFRESH_MS = 60_000;
/** A failed listing call is retried after these waits before the series counts as unknown (U1b). */
export const LISTING_RETRY_MS = [2_000, 4_000, 8_000];
/** A live window with no stored row this long after its open is resubscribed (U1b self-heal). */
export const RESUBSCRIBE_AFTER_OPEN_MS = 45_000;
/** Kalshi's conflation interval for the book (0, 100 or 1000). Matches the 1 s sampler. */
export const BOOK_UPDATE_INTERVAL_MS = 1_000;
/** A book this far behind Kalshi's own send time is not a current price: not stored, not served. */
export const BOOK_MAX_LAG_MS = 5_000;
/** …at most this often per market. */
const RESUBSCRIBE_EVERY_MS = 30_000;
/** A refused subscribe is retried at most this many times (at the open, then every 30 s). */
const SUBSCRIBE_RETRIES = 4;

/** Market tickers listed for `series` closing in the next 40 min — the metals engine's own
 *  discovery shape (never `status=open&limit=200`). */
async function fetchListedTickers(series, nowMs, timeoutMs = 10_000) {
  const nowS = Math.floor(nowMs / 1000);
  const url =
    `${KALSHI_API_BASE}/markets?series_ticker=${encodeURIComponent(series)}` +
    `&min_close_ts=${nowS}&max_close_ts=${nowS + 2400}&limit=20`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'pmp-ingestion/1.0' } });
    if (!res.ok) throw new Error(`kalshi ${series} HTTP ${res.status}`);
    const json = await res.json();
    return new Set((Array.isArray(json?.markets) ? json.markets : []).map((m) => m?.ticker).filter(Boolean));
  } finally {
    clearTimeout(t);
  }
}

// ── the recorder ──────────────────────────────────────────────────────────────

/**
 * One independent recorder (socket, roll, sampler, buffers, flush, watchdog).
 *   name         log prefix ('btc15m')
 *   feedTag      /health feed key
 *   seriesList   [{ series, commodity }]
 *   killSwitch   env var that disables it when '0'
 *   spotAt       (observedMs) → public spot or null (pub_spot* columns)
 *   lock         run the R-AVG-LOCK sampler (bitcoin only)
 *   listedOnly   subscribe only what REST says is listed; close the socket when nothing is
 *   tapeStaleMs  watchdog tape threshold
 *   label        name in #bot-logs alerts
 *   healthPath   where /health shows this recorder (for the alert text)
 */
/** A full window is 180 rows (one per 5 s). Under this, the recorder is missing the market (site BTC_TOOLS_AUDIT U4). */
export const THIN_WINDOW_ROWS = 150;

export function createFifteenMinCapture({
  name,
  feedTag,
  seriesList,
  killSwitch,
  spotAt = () => null,
  lock = false,
  listedOnly = false,
  trackLoopLag = false,
  /** BTC_MAKER_BUCKETS U2 (site repo, 2026-12-26): the `trade` channel on its own socket. A book seq gap tears the
   *  book socket down (~65 an hour on bitcoin, more on busy weekdays) and every print in that reconnect was lost —
   *  tape coverage 37–75% on weekdays, 97–100% on weekends. The tape socket never reconnects for a book gap. */
  separateTape = false,
  tapeStaleMs = TAPE_STALE_MS,
  /** Say so in #bot-logs when a whole window recorded under THIN_WINDOW_ROWS book rows. */
  thinWindowAlert = false,
  label,
  healthPath,
  fetchListed = fetchListedTickers,
  /** Test seams. Production: the real signed socket and a real wait. */
  openSocket = () => new WebSocket(KALSHI_WS_URL, { headers: authHeaders('GET', KALSHI_WS_PATH) }),
  openTapeSocket = openSocket,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  listingRetryMs = LISTING_RETRY_MS,
}) {
  const tag = `[${name}]`;
  const enabled = () => process.env[killSwitch] !== '0';

  let ws = null;
  let stopRequested = false;
  let connecting = false;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let sampleTimer = null;
  let flushTimer = null;
  let rollTimer = null;
  let watchdogTimer = null;
  let refreshTimer = null;
  let cmdId = 100;
  const startedAt = Date.now();
  /** Watchdog anchor: always the boot for an always-on series; for listed-only recorders, the
   *  moment a window last became live (null while nothing is live = nothing to watch). */
  let liveSince = listedOnly ? null : startedAt;

  /** market_ticker → { market, event, closeMs, series, commodity } for the subscribed set. */
  let windows = new Map();
  const books = new Map(); // market_ticker → book
  /** market_ticker → { cmdId, sids: Map(channel → sid), attempts } — one subscription per market. */
  const subs = new Map();
  const cmdToMarket = new Map(); // subscribe command id → market_ticker
  const lastSeq = new Map(); // sid → seq
  const retryTimers = new Map(); // market_ticker → timeout (refused subscribe, retried at the open)
  /** market_ticker → ms of its first stored book row (rolloverGapMs). */
  const firstRowAt = new Map();
  const lastResubscribe = new Map(); // market_ticker → ms

  let bookBuf = [];
  let tradeBuf = []; // raw prints, aggregated at flush
  let tradeRetry = []; // aggregated rows from a failed flush
  let touchBuf = []; // first-touch rows for windows that have rolled off
  let lockBuf = []; // R-AVG-LOCK decision rows (≤ 5 per window)
  /** market_ticker → { event, fromOpen, ft } for the live window's first-touch tracking. */
  const touchState = new Map();
  /** market → book rows recorded, for windows watched since before their open. */
  const windowRows = new Map();
  let thinAlerting = false;
  /** Start counting a window once it is wanted, only if it has not opened yet. */
  function countWindows(pair) {
    const now = Date.now();
    for (const w of pair) if (!windowRows.has(w.market) && now <= w.closeMs - WINDOW_MS) windowRows.set(w.market, { series: w.series, closeMs: w.closeMs, rows: 0 });
  }
  /** Close the count of every window that has ended: the last one per series on /health, one alert per thin spell. */
  function settleWindowRows() {
    const now = Date.now();
    for (const [market, c] of windowRows) {
      if (c.closeMs > now) continue;
      windowRows.delete(market);
      stats.lastWindowRows[c.series] = { market, rows: c.rows };
      if (!thinWindowAlert) continue;
      if (c.rows < THIN_WINDOW_ROWS && !thinAlerting) {
        thinAlerting = true;
        postBotLog(
          `🟥 **${label} recorder is behind** — ${market} stored ${c.rows} of ${WINDOW_MS / BOOK_EVERY_MS} book rows. ` +
            `Book ${bookLagMs == null ? 'lag unknown' : `${Math.round(bookLagMs / 1000)}s behind`}. Next message when a window is full again. ` +
            `Check https://pmp-ingestion.fly.dev/health → ${healthPath}`,
        ).catch(() => {});
      } else if (c.rows >= THIN_WINDOW_ROWS && thinAlerting) {
        thinAlerting = false;
        postBotLog(`🟩 **${label} recorder caught up** — ${market} stored ${c.rows} of ${WINDOW_MS / BOOK_EVERY_MS} book rows.`).catch(() => {});
      }
    }
  }
  /** market → last 5s book bucket stored (bookBucketToStore). */
  const lastBookBucket = new Map();
  /** Event-loop delay histogram (perf_hooks), reset every minute by the watchdog tick. */
  let loopLag = null;
  let loopLagLastMinP99 = null;
  let flushing = false;
  /** Kalshi's send time → our receipt, for the newest book message on this connection. */
  let bookLagMs = null;
  const bookLagging = () => bookLagMs != null && bookLagMs > BOOK_MAX_LAG_MS;

  const stats = {
    wsConnected: false,
    idle: false, // listed-only: nothing listed, socket closed on purpose
    lastListingError: null,
    lastInsertedAt: null, // wall clock of the last successful book insert
    lastAt: null, // observed_at of the newest book row inserted
    tradesLastAt: null,
    tradesInsertedAt: null, // wall clock of the last successful fifteen_min_trades_10s insert
    insertLog: [], // [{ at, book, trades }] for the last-minute counts
    lastFlushError: null,
    droppedRows: 0,
    seqGapReconnects: 0,
    tapeConnected: false,
    tapeOpens: 0,
    tapePrints: 0,
    lastTapeOpen: null,
    lastTapeError: null,
    firstTouchWindows: 0,
    alerting: false,
    /** series → { market, ms } for the last window that opened: open → first stored row; ms null = none all window. */
    rolloverGapMs: {},
    /** series → { market, rows } for the last window watched from its open. 180 is full. */
    lastWindowRows: {},
    resubscribes: 0,
    laggedSamples: 0, // sampled seconds not used because the book was behind
    lastSubscribeError: null,
    lastFreshConnection: null,
  };

  const eventOf = (market) => windows.get(market)?.event ?? market.replace(/-[^-]+$/, '');

  async function resolvePairs(nowMs = Date.now()) {
    const pairs = windowPairs(seriesList, nowMs);
    if (!listedOnly) return pairs;
    const listedBySeries = new Map();
    await Promise.all(
      seriesList.map(async ({ series }) => {
        for (let attempt = 0; ; attempt++) {
          try {
            listedBySeries.set(series, await fetchListed(series, nowMs));
            return;
          } catch (err) {
            stats.lastListingError = { at: new Date().toISOString(), series, attempt: attempt + 1, message: String(err?.message || err).slice(0, 200) };
            console.warn(`${tag} listing check failed for ${series} (try ${attempt + 1}): ${stats.lastListingError.message}`);
            if (attempt >= listingRetryMs.length || stopRequested) {
              listedBySeries.set(series, null);
              return;
            }
            await sleep(listingRetryMs[attempt]);
          }
        }
      }),
    );
    return filterListed(pairs, listedBySeries, windows, Date.now());
  }

  // ── socket ──────────────────────────────────────────────────────────────────

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  /** Its own `subscribe` for one market — never `update_subscription add_markets` (see header). */
  function subscribeMarket(market) {
    if (!ws || ws.readyState !== WebSocket.OPEN || !windows.has(market)) return;
    const prev = subs.get(market);
    const id = ++cmdId;
    cmdToMarket.set(id, market);
    subs.set(market, { cmdId: id, sids: new Map(), attempts: prev?.attempts ?? 0 });
    send({ id, cmd: 'subscribe', params: { channels: separateTape ? ['orderbook_delta'] : ['orderbook_delta', 'trade'], market_tickers: [market], update_interval_ms: BOOK_UPDATE_INTERVAL_MS } });
  }

  function unsubscribeMarket(market) {
    const sub = subs.get(market);
    subs.delete(market);
    const t = retryTimers.get(market);
    if (t) clearTimeout(t);
    retryTimers.delete(market);
    if (!sub) return;
    cmdToMarket.delete(sub.cmdId);
    const ids = [...sub.sids.values()];
    for (const sid of ids) lastSeq.delete(sid);
    if (ids.length) send({ id: ++cmdId, cmd: 'unsubscribe', params: { sids: ids } });
  }

  /** Tear the socket down and subscribe `pair` (default: the current windows) on a new one. */
  function freshConnection(why, pair = null) {
    if (stopRequested) return;
    stats.lastFreshConnection = { at: new Date().toISOString(), why };
    connect(pair ?? [...windows.values()]).catch((err) => {
      console.warn(`${tag} fresh connection failed (${why})`, err?.message || err);
      scheduleReconnect('fresh connection failed');
    });
  }

  /** Self-heal: a silent live window gets a fresh connection (a resubscribe on the old one does not stream). */
  let lastHealAt = 0;
  function resubscribeMarket(market, why) {
    const now = Date.now();
    if (now - lastHealAt < 60_000) return;
    lastHealAt = now;
    stats.resubscribes += 1;
    console.warn(`${tag} fresh connection for ${market} (${why})`);
    freshConnection(`heal ${market}`);
  }

  /** A refused subscribe: retry at the market's open (+2 s), then every 30 s, a few times. */
  function retrySubscribeLater(market) {
    const w = windows.get(market);
    const sub = subs.get(market);
    if (!w || !sub || retryTimers.has(market)) return;
    sub.attempts += 1;
    if (sub.attempts > SUBSCRIBE_RETRIES) return;
    const openMs = w.closeMs - WINDOW_MS;
    const delay = Math.max(5_000, openMs + ROLL_DELAY_MS - Date.now(), sub.attempts > 1 ? 30_000 : 0);
    retryTimers.set(market, setTimeout(() => {
      retryTimers.delete(market);
      if (windows.has(market)) subscribeMarket(market);
    }, delay));
  }

  function scheduleReconnect(reason) {
    if (stopRequested || reconnectTimer) return;
    reconnectAttempts += 1;
    const delay = Math.min(30_000, 500 * 2 ** reconnectAttempts) + Math.floor(Math.random() * 250);
    console.warn(`${tag} reconnecting in ${delay}ms (${reason})`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  // ── the tape socket (separateTape) ──────────────────────────────────────────
  // Follows the window set, never the book: reopened only when the windows change (a roll or a reconnect across a
  // boundary — a fresh connection, per the 12-22 finding), when it closes, or when it has been silent 5 minutes
  // while windows are live. A book seq gap never touches it.
  let tapeWs = null;
  let tapeKey = '';
  let tapeTimer = null;
  let tapeAttempts = 0;
  let tapeLastMsgAt = 0;
  const TAPE_SILENT_MS = 5 * 60_000;

  function closeTape() {
    if (tapeTimer) clearTimeout(tapeTimer);
    tapeTimer = null;
    if (tapeWs) {
      tapeWs.removeAllListeners();
      try { tapeWs.close(); } catch { /* ignore */ }
      tapeWs = null;
    }
    stats.tapeConnected = false;
    tapeKey = '';
  }

  function openTape(markets, why) {
    closeTape();
    if (stopRequested || !markets.length) return;
    tapeKey = markets.join(',');
    stats.tapeOpens += 1;
    stats.lastTapeOpen = { at: new Date().toISOString(), why };
    const sock = openTapeSocket();
    tapeWs = sock;
    tapeLastMsgAt = Date.now();
    sock.on('open', () => {
      if (tapeWs !== sock) return;
      tapeAttempts = 0;
      stats.tapeConnected = true;
      for (const m of markets) {
        sock.send(JSON.stringify({ id: ++cmdId, cmd: 'subscribe', params: { channels: ['trade'], market_tickers: [m] } }));
      }
    });
    sock.on('message', (raw) => { if (tapeWs === sock) onTapeMessage(raw); });
    sock.on('close', () => {
      if (tapeWs !== sock) return;
      tapeWs = null;
      stats.tapeConnected = false;
      scheduleTape('closed');
    });
    sock.on('error', (err) => { stats.lastTapeError = String(err?.message || err).slice(0, 200); });
  }

  function scheduleTape(why) {
    if (stopRequested || tapeTimer) return;
    tapeAttempts += 1;
    const delay = Math.min(30_000, 500 * 2 ** tapeAttempts) + Math.floor(Math.random() * 250);
    tapeTimer = setTimeout(() => {
      tapeTimer = null;
      openTape([...windows.keys()], why);
    }, delay);
  }

  /** Reopen the tape socket when the window set changed (or it is gone); otherwise leave it streaming. */
  function syncTape(why) {
    if (!separateTape) return;
    const key = [...windows.keys()].join(',');
    if (!key) { closeTape(); return; }
    if (key === tapeKey && (tapeWs || tapeTimer)) return;
    openTape([...windows.keys()], why);
  }

  function onTapeMessage(raw) {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    tapeLastMsgAt = Date.now();
    if (m.type === 'error') {
      stats.lastTapeError = JSON.stringify(m).slice(0, 200);
      return;
    }
    if (m.type !== 'trade' || !m.msg) return;
    const w = windows.get(m.msg.market_ticker);
    if (!w) return;
    const row = tradeRow(m.msg, eventOf, w.commodity ?? COMMODITY);
    if (row) { tradeBuf.push(row); stats.tapePrints += 1; }
  }

  function teardown() {
    if (ws) {
      ws.removeAllListeners();
      try { ws.close(); } catch { /* ignore */ }
      ws = null;
    }
    stats.wsConnected = false;
    subs.clear();
    cmdToMarket.clear();
    for (const t of retryTimers.values()) clearTimeout(t);
    retryTimers.clear();
    lastSeq.clear();
    bookLagMs = null;
    for (const b of books.values()) b.ready = false;
  }

  function goIdle() {
    closeTape();
    if (!stats.idle) console.log(`${tag} nothing listed — socket closed until a window is listed`);
    stats.idle = true;
    setFeedStatus(feedTag, { connected: false, lastError: 'idle: no window listed' });
  }

  async function connect(pairOverride = null) {
    if (stopRequested || connecting) return;
    connecting = true;
    try {
      teardown();
      const pair = pairOverride ?? (listedOnly ? await resolvePairs() : windowPairs(seriesList, Date.now()));
      if (stopRequested) return;
      windows = new Map(pair.map((w) => [w.market, w]));
      for (const m of [...books.keys()]) if (!windows.has(m)) books.delete(m);
      // A reconnect that crosses a boundary drops the old window here, not in roll().
      for (const [m, st] of [...touchState]) {
        if (windows.has(m)) continue;
        if (st.fromOpen) touchBuf.push(...firstTouchRows(st.event, st.ft));
        touchState.delete(m);
      }
      for (const w of pair) if (!books.has(w.market)) books.set(w.market, emptyBook());
      // Never subscribe an empty list: with no market_tickers a channel means EVERY market.
      if (windows.size === 0) {
        goIdle();
        return;
      }
      stats.idle = false;
      syncTape('windows');

      ws = openSocket();
      ws.on('open', () => {
        reconnectAttempts = 0;
        stats.wsConnected = true;
        setFeedStatus(feedTag, { connected: true, lastError: null });
        if (windows.size === 0) {
          teardown();
          goIdle();
          return;
        }
        for (const m of windows.keys()) subscribeMarket(m);
        console.log(`${tag} subscribed orderbook_delta+trade on ${[...windows.keys()].join(', ')}`);
      });
      ws.on('message', onMessage);
      ws.on('close', (code, reason) => {
        stats.wsConnected = false;
        setFeedStatus(feedTag, { connected: false, lastError: `closed:${code}:${reason?.toString?.() || ''}` });
        ws = null;
        scheduleReconnect(`closed ${code}`);
      });
      ws.on('error', (err) => {
        setFeedStatus(feedTag, { lastError: err?.message || String(err) });
      });
    } finally {
      connecting = false;
    }
  }

  function onMessage(raw) {
    let m;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (m.type === 'subscribed' && m.msg?.channel) {
      const market = cmdToMarket.get(m.id);
      const sub = market ? subs.get(market) : null;
      if (sub && sub.cmdId === m.id) {
        sub.sids.set(m.msg.channel, m.msg.sid);
        sub.attempts = 0;
      } else if (m.id == null) {
        // Kalshi echoes the command id (docs.kalshi.com/websockets); if it ever stops, keep the stream.
        console.warn(`${tag} subscribed without an id`, JSON.stringify(m).slice(0, 200));
      } else {
        // An answer to a subscription we already dropped: let go of it rather than leak a stream.
        send({ id: ++cmdId, cmd: 'unsubscribe', params: { sids: [m.msg.sid] } });
      }
      return;
    }
    if (m.type === 'unsubscribed') return;
    if (m.type === 'error') {
      const market = cmdToMarket.get(m.id);
      console.warn(`${tag} error message${market ? ` for ${market}` : ''}`, JSON.stringify(m).slice(0, 300));
      setFeedStatus(feedTag, { lastError: JSON.stringify(m).slice(0, 240) });
      if (market) {
        stats.lastSubscribeError = { at: new Date().toISOString(), market, message: JSON.stringify(m.msg ?? m).slice(0, 200) };
        retrySubscribeLater(market);
      }
      return;
    }
    // A gap in a subscription's seq means the local book may be wrong. Rebuild from
    // fresh snapshots rather than keep sampling a book we can no longer vouch for.
    if (m.sid != null && m.seq != null) {
      const prev = lastSeq.get(m.sid);
      lastSeq.set(m.sid, m.seq);
      if (prev != null && m.seq !== prev + 1) {
        stats.seqGapReconnects += 1;
        console.warn(`${tag} seq gap sid=${m.sid} ${prev}→${m.seq}; resubscribing`);
        teardown();
        scheduleReconnect('seq gap');
        return;
      }
    }
    const msg = m.msg;
    if (!msg) return;
    if (m.sending_ts_ms != null && (m.type === 'orderbook_snapshot' || m.type === 'orderbook_delta')) {
      bookLagMs = Math.max(0, Date.now() - m.sending_ts_ms);
    }
    if (m.type === 'orderbook_snapshot') {
      const b = books.get(msg.market_ticker);
      if (b) applySnapshot(b, msg);
      recordTick(feedTag);
    } else if (m.type === 'orderbook_delta') {
      const b = books.get(msg.market_ticker);
      if (b?.ready) applyDelta(b, msg);
      recordTick(feedTag);
    } else if (m.type === 'trade') {
      const w = windows.get(msg.market_ticker);
      if (!w) return;
      const row = tradeRow(msg, eventOf, w.commodity ?? COMMODITY);
      if (row) tradeBuf.push(row);
    }
  }

  // ── roll each quarter-hour ──────────────────────────────────────────────────

  function scheduleRoll() {
    const now = Date.now();
    const delay = windowCloseMs(now) - now + ROLL_DELAY_MS;
    rollTimer = setTimeout(() => {
      rollTimer = null;
      const done = () => {
        if (!stopRequested) scheduleRoll();
      };
      try {
        if (listedOnly) {
          reconcile()
            .catch((err) => console.warn(`${tag} roll failed`, err?.message || err))
            .finally(done);
          return;
        }
        roll(windowPairs(seriesList, Date.now()));
      } catch (err) {
        console.warn(`${tag} roll failed`, err?.message || err);
        scheduleReconnect('roll failed');
      }
      done();
    }, delay);
  }

  /** Move the subscription to `pair`. Returns false when the caller must (re)connect instead. */
  function roll(pair) {
    const want = new Set(pair.map((w) => w.market));
    const drop = [...windows.keys()].filter((m) => !want.has(m));
    const add = pair.filter((w) => !windows.has(w.market));
    const before = windows;
    windows = new Map(pair.map((w) => [w.market, w]));
    const noteMissedOpen = (m) => {
      const w = before.get(m);
      // A window that opened and closed without one stored row: the whole window was a gap.
      if (w && w.closeMs <= Date.now() && !firstRowAt.has(m)) stats.rolloverGapMs[w.series] = { market: m, ms: null };
    };
    for (const m of drop) {
      books.delete(m);
      lastBookBucket.delete(m);
      if (lock) forgetLockWindow(m);
      const st = touchState.get(m);
      if (st?.fromOpen) touchBuf.push(...firstTouchRows(st.event, st.ft));
      touchState.delete(m);
    }
    for (const w of add) books.set(w.market, emptyBook());
    for (const m of drop) {
      noteMissedOpen(m);
      firstRowAt.delete(m);
      lastResubscribe.delete(m);
    }
    if (!ws) return; // not connected: connect() subscribes the new pair
    // A fresh connection per roll (see the header correction): subscriptions added to an aged
    // connection do not stream once their market opens.
    if (add.length || drop.length) freshConnection('roll', pair);
    if (add.length || drop.length) console.log(`${tag} rolled: +${add.map((w) => w.market).join(',')} −${drop.join(',')}`);
  }

  /** Listed-only roll: resolve listings, then roll, go idle, or connect. */
  async function reconcile() {
    const pair = await resolvePairs();
    if (stopRequested) return;
    if (pair.length === 0) {
      // Close first, so roll() sends nothing (a subscription is never emptied), then roll
      // to flush first-touch rows for what rolled off.
      if (ws) teardown();
      roll(pair);
      goIdle();
      return;
    }
    if (!ws) {
      roll(pair);
      stats.idle = false;
      if (!reconnectTimer) connect();
      return;
    }
    roll(pair);
  }

  // ── sample every second, flush every 15s ────────────────────────────────────

  function sampleOnce() {
    const observedMs = Math.floor(Date.now() / 1000) * 1000;
    countWindows(windows.values());
    settleWindowRows();
    if (listedOnly) {
      const live = anyLiveWindow(windows.values(), observedMs);
      if (live && liveSince == null) liveSince = observedMs;
      else if (!live) liveSince = null;
    }
    const spot = spotAt(observedMs);
    for (const w of windows.values()) {
      // Only the live window: the next one is subscribed to pre-warm its book, but it
      // cannot trade before it opens.
      if (observedMs < w.closeMs - WINDOW_MS || observedMs >= w.closeMs) continue;
      const openMs = w.closeMs - WINDOW_MS;
      // Self-heal: a live window that has stored nothing 45 s after its open gets a fresh subscribe.
      if (!firstRowAt.has(w.market) && observedMs - openMs >= RESUBSCRIBE_AFTER_OPEN_MS && stats.wsConnected) {
        const last = lastResubscribe.get(w.market) ?? 0;
        if (observedMs - last >= RESUBSCRIBE_EVERY_MS) {
          lastResubscribe.set(w.market, observedMs);
          resubscribeMarket(w.market, `no row ${Math.round((observedMs - openMs) / 1000)}s after open`);
        }
      }
      const book = books.get(w.market);
      if (!book?.ready) continue;
      // A late book is a gap, not a price.
      if (bookLagging()) {
        stats.laggedSamples += 1;
        resubscribeMarket(w.market, `book ${Math.round(bookLagMs / 1000)}s behind`);
        continue;
      }
      const tau = w.closeMs - observedMs;
      // First-touch at 1-second resolution, in memory. `fromOpen` = we saw this window
      // within 5s of its open; a window joined mid-way never writes a "first" touch.
      let st = touchState.get(w.market);
      if (!st) {
        st = { event: w.event, fromOpen: tau >= WINDOW_MS - 5_000, ft: emptyTouches() };
        touchState.set(w.market, st);
      }
      const top = bookTop(book);
      updateFirstTouch(st.ft, top, observedMs, tau);
      // R-AVG-LOCK decision row at each final-minute checkpoint. Never lets a model fault
      // touch the capture.
      if (lock) {
        try {
          const lk = lockObservation(w, top, observedMs);
          if (lk) lockBuf.push(lk);
        } catch (err) {
          console.warn(`${tag} lock model failed`, err?.message || err);
        }
      }
      const bucket = bookBucketToStore(lastBookBucket.get(w.market), observedMs);
      if (bucket == null) continue;
      lastBookBucket.set(w.market, bucket);
      const row = bookRow(w, book, bucket * BOOK_EVERY_MS, spot);
      if (row) {
        bookBuf.push(row);
        const counted = windowRows.get(w.market);
        if (counted) counted.rows += 1;
        if (!firstRowAt.has(w.market)) {
          firstRowAt.set(w.market, bucket * BOOK_EVERY_MS);
          stats.rolloverGapMs[w.series] = { market: w.market, ms: Math.max(0, bucket * BOOK_EVERY_MS - openMs) };
        }
      }
    }
  }

  function bound(buf) {
    if (buf.length <= MAX_BUFFER_ROWS) return buf;
    stats.droppedRows += buf.length - MAX_BUFFER_ROWS;
    return buf.slice(buf.length - MAX_BUFFER_ROWS);
  }

  async function flush() {
    if (flushing) return;
    flushing = true;
    const book = bookBuf;
    const { rows: trades, pending } = aggregateTrades(tradeBuf, Date.now());
    const printsFlushed = tradeBuf.length - pending.length;
    bookBuf = [];
    tradeBuf = pending;
    try {
      if (book.length) {
        await insertFifteenMinBookRows(book);
        stats.lastInsertedAt = Date.now();
        stats.lastAt = book[book.length - 1].observed_at;
      }
      if (tradeRetry.length) {
        await insertFifteenMinTrades(tradeRetry);
        tradeRetry = [];
      }
      if (trades.length) {
        await insertFifteenMinTrades(trades);
        stats.tradesInsertedAt = Date.now();
        stats.tradesLastAt = trades.reduce((a, r) => (r.bucket_at > a ? r.bucket_at : a), stats.tradesLastAt ?? '');
      }
      if (lockBuf.length) {
        const rows = lockBuf;
        await insertBtc15mLockObs(rows);
        lockBuf = lockBuf.slice(rows.length);
      }
      if (touchBuf.length) {
        const rows = touchBuf;
        await insertFifteenMinFirstTouch(rows);
        touchBuf = touchBuf.slice(rows.length);
        stats.firstTouchWindows += new Set(rows.map((r) => r.event_ticker)).size;
      }
      stats.insertLog.push({ at: Date.now(), book: book.length, trades: trades.length, prints: printsFlushed });
      stats.insertLog = stats.insertLog.filter((e) => Date.now() - e.at <= 60_000);
      stats.lastFlushError = null;
    } catch (err) {
      stats.lastFlushError = { at: new Date().toISOString(), message: String(err?.message || err).slice(0, 240) };
      console.warn(`${tag} flush failed; retrying next flush`, stats.lastFlushError.message);
      // Keep the rows; every insert is idempotent on its PK, so a retry is safe.
      // Book rows go back as-is; trade buckets go back as aggregate rows (they can't be
      // re-split), retried from a side buffer; first-touch rows stay in touchBuf.
      bookBuf = bound(book.concat(bookBuf));
      tradeRetry = bound(trades.concat(tradeRetry));
    } finally {
      flushing = false;
    }
  }

  // ── watchdog: a healthy socket is not a populated table ─────────────────────

  async function watchdog() {
    // Listed-only: nothing live = nothing to watch (a weekend is not a stall).
    const stale =
      liveSince == null
        ? []
        : captureStaleTables({
            now: Date.now(),
            startedAt: liveSince,
            bookInsertedAt: stats.lastInsertedAt,
            tapeInsertedAt: stats.tradesInsertedAt,
            tapeStaleMs,
          });
    const key = stale.map((s) => s.table).join(',');
    if (key && key !== stats.alerting) {
      stats.alerting = key;
      const what = stale.map((s) => `${s.table} (${Math.round(s.ageMs / 60_000)} min)`).join(' · ');
      await postBotLog(
        `🟥 **${label} capture stalled** — no rows inserted into ${what}. ` +
          `wsConnected=${stats.wsConnected} · lastFlushError=${stats.lastFlushError?.message ?? 'none'} · ` +
          `check https://pmp-ingestion.fly.dev/health → ${healthPath}`,
      ).catch(() => {});
    } else if (!key && stats.alerting && liveSince != null) {
      stats.alerting = false;
      await postBotLog(`🟩 **${label} capture recovered** — book and tape rows are inserting again.`).catch(() => {});
    }
  }

  // ── public ──────────────────────────────────────────────────────────────────

  /**
   * First touch so far in the LIVE window, per side per limit: { yes: { "15": tauMs, … },
   * no: {…}, from_open }. The cockpit's "what this price has meant" readout uses it to
   * tell a FRESH drop (first touch this minute) from a price that has been there
   * before — the §2.7 distinction. Kalshi book data only; null when not tracked.
   */
  function getLiveFirstTouch(market) {
    const st = touchState.get(market);
    if (!st) return null;
    const obj = (m) => Object.fromEntries([...m].map(([l, v]) => [String(l), v.tau]));
    return { from_open: st.fromOpen, yes: obj(st.ft.yes), no: obj(st.ft.no) };
  }

  /** Live top of book in cents for a subscribed market, or null (socket down, book not ready or behind). */
  function getLiveTop(market) {
    return liveTopCents(books.get(market), stats.wsConnected && !bookLagging());
  }

  function getHealth() {
    const now = Date.now();
    const recent = stats.insertLog.filter((e) => now - e.at <= 60_000);
    const spot = spotAt(now);
    return {
      enabled: enabled(),
      series: seriesList.map((s) => s.series),
      wsConnected: stats.wsConnected,
      ...(listedOnly ? { idle: stats.idle, liveSince: liveSince ? new Date(liveSince).toISOString() : null, lastListingError: stats.lastListingError } : {}),
      lastAt: stats.lastAt,
      rowsLastMin: recent.reduce((a, e) => a + e.book, 0),
      tradesLastAt: stats.tradesLastAt,
      tradesLastMin: recent.reduce((a, e) => a + e.trades, 0),
      printsLastMin: recent.reduce((a, e) => a + (e.prints || 0), 0),
      markets: [...windows.keys()],
      booksReady: [...books.entries()].filter(([, b]) => b.ready).map(([m]) => m),
      pubSpot: spot ? { source: spot.source, ageMs: Math.round(spot.ageMs) } : null,
      buffered: { book: bookBuf.length, prints: tradeBuf.length, tradeRetry: tradeRetry.length },
      droppedRows: stats.droppedRows,
      seqGapReconnects: stats.seqGapReconnects,
      ...(separateTape ? { tape: { connected: stats.tapeConnected, opens: stats.tapeOpens, prints: stats.tapePrints, lastOpen: stats.lastTapeOpen, lastError: stats.lastTapeError, silentMs: tapeWs ? Date.now() - tapeLastMsgAt : null } } : {}),
      rolloverGapMs: stats.rolloverGapMs,
      lastWindowRows: stats.lastWindowRows,
      resubscribes: stats.resubscribes,
      bookLagMs,
      laggedSamples: stats.laggedSamples,
      lastFreshConnection: stats.lastFreshConnection,
      lastSubscribeError: stats.lastSubscribeError,
      firstTouchWindows: stats.firstTouchWindows,
      pendingFirstTouch: touchBuf.length,
      ...(lock ? { lock: { ...lockHealth(), pending: lockBuf.length } } : {}),
      lastFlushError: stats.lastFlushError,
      alerting: stats.alerting,
      // P4 theory check: if p99 event-loop lag in weekday 10–16 ET is > 1s, the real fix
      // is moving this feed off the options process. Last full minute + the current one.
      ...(trackLoopLag
        ? {
            eventLoopLagMsP99: loopLagLastMinP99,
            eventLoopLagMsP99Now: loopLag ? Math.round(loopLag.percentile(99) / 1e6) : null,
          }
        : {}),
    };
  }

  function start() {
    if (!enabled()) {
      console.log(`${tag} capture disabled via ${killSwitch}=0`);
      return;
    }
    stopRequested = false;
    setFeedStatus(feedTag, { connected: false, lastError: 'starting' });
    connect();
    scheduleRoll();
    if (trackLoopLag && !loopLag) { loopLag = monitorEventLoopDelay({ resolution: 20 }); loopLag.enable(); }
    sampleTimer = setInterval(sampleOnce, 1000);
    flushTimer = setInterval(() => { flush(); }, FLUSH_MS);
    watchdogTimer = setInterval(() => {
      if (separateTape && tapeWs && windows.size && Date.now() - tapeLastMsgAt > TAPE_SILENT_MS) openTape([...windows.keys()], 'silent');
      if (loopLag) { loopLagLastMinP99 = Math.round(loopLag.percentile(99) / 1e6); loopLag.reset(); }
      watchdog();
    }, 60_000);
    // Listed-only: pick up a window listed after the last roll (the next one is usually listed
    // ~45 min ahead, so this only fires around the daily break and the weekend).
    if (listedOnly) {
      refreshTimer = setInterval(() => {
        if (windows.size < seriesList.length * 2 && !connecting) {
          reconcile().catch((err) => console.warn(`${tag} listing refresh failed`, err?.message || err));
        }
      }, LISTING_REFRESH_MS);
    }
  }

  function stop() {
    stopRequested = true;
    for (const t of [sampleTimer, flushTimer, watchdogTimer, refreshTimer]) if (t) clearInterval(t);
    if (rollTimer) clearTimeout(rollTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    sampleTimer = flushTimer = watchdogTimer = refreshTimer = rollTimer = reconnectTimer = null;
    teardown();
    closeTape();
  }

  return { start, stop, getHealth, getLiveFirstTouch, getLiveTop, _test: { connect, reconcile, roll, sampleOnce, onMessage: (o) => onMessage(Buffer.from(JSON.stringify(o))), flush, bufferedPrints: () => tradeBuf.length } };
}

// ── the two recorders ─────────────────────────────────────────────────────────

const btc = createFifteenMinCapture({
  name: 'btc15m',
  feedTag: FEED_TAG,
  seriesList: [{ series: SERIES, commodity: COMMODITY }],
  killSwitch: 'BTC15M_CAPTURE_ENABLED',
  spotAt: (ms) => getPubSpot1s(ms),
  lock: true,
  trackLoopLag: true,
  separateTape: process.env.BTC15M_TAPE_SOCKET !== '0',
  thinWindowAlert: true,
  label: 'KXBTC15M',
  healthPath: 'crypto15m.book1s',
});

export const getLiveFirstTouch = btc.getLiveFirstTouch;
export const getBook1sHealth = btc.getHealth;
export const startKalshiBtc15m = btc.start;
export const stopKalshiBtc15m = btc.stop;

/** KXGOLD15M + KXSILVER15M (commodity keys match fifteen_min_settles and the shadow ticks). */
export const METALS_CAPTURE_SERIES = [
  { series: 'KXGOLD15M', commodity: 'gold' },
  { series: 'KXSILVER15M', commodity: 'silver' },
];
export const METALS_CAPTURE_FEED_TAG = 'kalshi_metals15m';

const metals = createFifteenMinCapture({
  name: 'metals15m-capture',
  feedTag: METALS_CAPTURE_FEED_TAG,
  seriesList: METALS_CAPTURE_SERIES,
  killSwitch: 'METALS15M_CAPTURE_ENABLED',
  // pub_spot* stay NULL: the engine's vendor quote never goes in a table (Benny 2026-09-23).
  spotAt: () => null,
  listedOnly: true,
  // Silver can trade nothing for a long stretch at 3 AM ET; only a 2 h silence while the book
  // flows reads as a dropped `trade` channel.
  tapeStaleMs: 2 * 3600_000,
  label: 'KXGOLD15M/KXSILVER15M',
  healthPath: 'metals15mCapture',
});

export const startMetals15mCapture = metals.start;
export const stopMetals15mCapture = metals.stop;
export const getMetals15mCaptureHealth = metals.getHealth;
/** Live top of book (cents) for a gold/silver market from the capture socket, or null. */
export const getMetalsLiveTop = metals.getLiveTop;
