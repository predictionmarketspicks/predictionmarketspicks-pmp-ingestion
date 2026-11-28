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
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: '2-digit', month: 'numeric', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
      .formatToParts(new Date(closeMs))
      .map((p) => [p.type, p.value]),
  );
  const ev = `${SERIES}-${parts.year}${MON[Number(parts.month) - 1]}${parts.day}${parts.hour}${parts.minute}`;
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
export function tradeRow(msg, eventOf) {
  const price = num(msg.yes_price_dollars), count = num(msg.count_fp);
  const tsMs = msg.ts_ms ?? (msg.ts != null ? msg.ts * 1000 : null);
  if (!msg.trade_id || !msg.market_ticker || price == null || count == null || tsMs == null) return null;
  if (msg.taker_side !== 'yes' && msg.taker_side !== 'no') return null;
  return {
    commodity: COMMODITY,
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
export function bookRow({ market, event, closeMs }, book, observedMs, spot) {
  if (!book?.ready) return null;
  const top = bookTop(book);
  if (top.yesBid == null && top.yesAsk == null) return null;
  const tau = closeMs - observedMs;
  return {
    commodity: COMMODITY,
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

// ── state ─────────────────────────────────────────────────────────────────────

let ws = null;
let stopRequested = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
let sampleTimer = null;
let flushTimer = null;
let rollTimer = null;
let watchdogTimer = null;
let cmdId = 100;
const startedAt = Date.now();

/** market_ticker → { market, event, closeMs } for the subscribed pair. */
let windows = new Map();
const books = new Map(); // market_ticker → book
const sids = new Map(); // channel → sid
const lastSeq = new Map(); // sid → seq

let bookBuf = [];
let tradeBuf = []; // raw prints, aggregated at flush
let tradeRetry = []; // aggregated rows from a failed flush
let touchBuf = []; // first-touch rows for windows that have rolled off
let lockBuf = []; // R-AVG-LOCK decision rows (≤ 5 per window)
/** market_ticker → { event, fromOpen, ft } for the live window's first-touch tracking. */
const touchState = new Map();
/** market → last 5s book bucket stored (bookBucketToStore). */
const lastBookBucket = new Map();
/** Event-loop delay histogram (perf_hooks), reset every minute by the watchdog tick. */
let loopLag = null;
let loopLagLastMinP99 = null;
let flushing = false;

const stats = {
  wsConnected: false,
  lastInsertedAt: null, // wall clock of the last successful book insert
  lastAt: null, // observed_at of the newest book row inserted
  tradesLastAt: null,
  tradesInsertedAt: null, // wall clock of the last successful fifteen_min_trades_10s insert
  insertLog: [], // [{ at, book, trades }] for the last-minute counts
  lastFlushError: null,
  droppedRows: 0,
  seqGapReconnects: 0,
  firstTouchWindows: 0,
  alerting: false,
};

function currentPair(nowMs = Date.now()) {
  const c1 = windowCloseMs(nowMs);
  return [c1, c1 + WINDOW_MS].map((closeMs) => ({ ...btc15mTicker(closeMs), closeMs }));
}

const eventOf = (market) => windows.get(market)?.event ?? market.replace(/-[^-]+$/, '');

// ── socket ────────────────────────────────────────────────────────────────────

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function scheduleReconnect(reason) {
  if (stopRequested || reconnectTimer) return;
  reconnectAttempts += 1;
  const delay = Math.min(30_000, 500 * 2 ** reconnectAttempts) + Math.floor(Math.random() * 250);
  console.warn(`[btc15m] reconnecting in ${delay}ms (${reason})`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function teardown() {
  if (ws) {
    ws.removeAllListeners();
    try { ws.close(); } catch { /* ignore */ }
    ws = null;
  }
  stats.wsConnected = false;
  sids.clear();
  lastSeq.clear();
  for (const b of books.values()) b.ready = false;
}

function connect() {
  if (stopRequested) return;
  teardown();
  const pair = currentPair();
  windows = new Map(pair.map((w) => [w.market, w]));
  for (const m of [...books.keys()]) if (!windows.has(m)) books.delete(m);
  // A reconnect that crosses a boundary drops the old window here, not in roll().
  for (const [m, st] of [...touchState]) {
    if (windows.has(m)) continue;
    if (st.fromOpen) touchBuf.push(...firstTouchRows(st.event, st.ft));
    touchState.delete(m);
  }
  for (const w of pair) if (!books.has(w.market)) books.set(w.market, emptyBook());

  ws = new WebSocket(KALSHI_WS_URL, { headers: authHeaders('GET', KALSHI_WS_PATH) });
  ws.on('open', () => {
    reconnectAttempts = 0;
    stats.wsConnected = true;
    setFeedStatus(FEED_TAG, { connected: true, lastError: null });
    send({ id: ++cmdId, cmd: 'subscribe', params: { channels: ['orderbook_delta', 'trade'], market_tickers: [...windows.keys()] } });
    console.log(`[btc15m] subscribed orderbook_delta+trade on ${[...windows.keys()].join(', ')}`);
  });
  ws.on('message', onMessage);
  ws.on('close', (code, reason) => {
    stats.wsConnected = false;
    setFeedStatus(FEED_TAG, { connected: false, lastError: `closed:${code}:${reason?.toString?.() || ''}` });
    ws = null;
    scheduleReconnect(`closed ${code}`);
  });
  ws.on('error', (err) => {
    setFeedStatus(FEED_TAG, { lastError: err?.message || String(err) });
  });
}

function onMessage(raw) {
  let m;
  try {
    m = JSON.parse(raw.toString());
  } catch {
    return;
  }
  if (m.type === 'subscribed' && m.msg?.channel) {
    sids.set(m.msg.channel, m.msg.sid);
    return;
  }
  if (m.type === 'error') {
    console.warn('[btc15m] error message', JSON.stringify(m).slice(0, 300));
    setFeedStatus(FEED_TAG, { lastError: JSON.stringify(m).slice(0, 240) });
    return;
  }
  // A gap in a subscription's seq means the local book may be wrong. Rebuild from
  // fresh snapshots rather than keep sampling a book we can no longer vouch for.
  if (m.sid != null && m.seq != null) {
    const prev = lastSeq.get(m.sid);
    lastSeq.set(m.sid, m.seq);
    if (prev != null && m.seq !== prev + 1) {
      stats.seqGapReconnects += 1;
      console.warn(`[btc15m] seq gap sid=${m.sid} ${prev}→${m.seq}; resubscribing`);
      teardown();
      scheduleReconnect('seq gap');
      return;
    }
  }
  const msg = m.msg;
  if (!msg) return;
  if (m.type === 'orderbook_snapshot') {
    const b = books.get(msg.market_ticker);
    if (b) applySnapshot(b, msg);
    recordTick(FEED_TAG);
  } else if (m.type === 'orderbook_delta') {
    const b = books.get(msg.market_ticker);
    if (b?.ready) applyDelta(b, msg);
    recordTick(FEED_TAG);
  } else if (m.type === 'trade') {
    if (!windows.has(msg.market_ticker)) return;
    const row = tradeRow(msg, eventOf);
    if (row) tradeBuf.push(row);
  }
}

// ── roll each quarter-hour ────────────────────────────────────────────────────

function scheduleRoll() {
  const now = Date.now();
  const delay = windowCloseMs(now) - now + ROLL_DELAY_MS;
  rollTimer = setTimeout(() => {
    rollTimer = null;
    try {
      roll();
    } catch (err) {
      console.warn('[btc15m] roll failed', err?.message || err);
      scheduleReconnect('roll failed');
    } finally {
      if (!stopRequested) scheduleRoll();
    }
  }, delay);
}

function roll() {
  const pair = currentPair();
  const want = new Set(pair.map((w) => w.market));
  const drop = [...windows.keys()].filter((m) => !want.has(m));
  const add = pair.filter((w) => !windows.has(w.market));
  windows = new Map(pair.map((w) => [w.market, w]));
  for (const m of drop) {
    books.delete(m);
    lastBookBucket.delete(m);
    forgetLockWindow(m);
    const st = touchState.get(m);
    if (st?.fromOpen) touchBuf.push(...firstTouchRows(st.event, st.ft));
    touchState.delete(m);
  }
  for (const w of add) books.set(w.market, emptyBook());
  if (!ws || sids.size === 0) return; // not connected: connect() subscribes the new pair
  for (const sid of sids.values()) {
    if (add.length) send({ id: ++cmdId, cmd: 'update_subscription', params: { sids: [sid], market_tickers: add.map((w) => w.market), action: 'add_markets' } });
    if (drop.length) send({ id: ++cmdId, cmd: 'update_subscription', params: { sids: [sid], market_tickers: drop, action: 'delete_markets' } });
  }
  console.log(`[btc15m] rolled: +${add.map((w) => w.market).join(',')} −${drop.join(',')}`);
}

// ── sample every second, flush every 15s ──────────────────────────────────────

function sampleOnce() {
  const observedMs = Math.floor(Date.now() / 1000) * 1000;
  const spot = getPubSpot1s(observedMs);
  for (const w of windows.values()) {
    // Only the live window: the next one is subscribed to pre-warm its book, but it
    // cannot trade before it opens.
    if (observedMs < w.closeMs - WINDOW_MS || observedMs >= w.closeMs) continue;
    const book = books.get(w.market);
    if (!book?.ready) continue;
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
    try {
      const lock = lockObservation(w, top, observedMs);
      if (lock) lockBuf.push(lock);
    } catch (err) {
      console.warn('[btc15m] lock model failed', err?.message || err);
    }
    const bucket = bookBucketToStore(lastBookBucket.get(w.market), observedMs);
    if (bucket == null) continue;
    lastBookBucket.set(w.market, bucket);
    const row = bookRow(w, book, bucket * BOOK_EVERY_MS, spot);
    if (row) bookBuf.push(row);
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
    console.warn('[btc15m] flush failed; retrying next flush', stats.lastFlushError.message);
    // Keep the rows; every insert is idempotent on its PK, so a retry is safe.
    // Book rows go back as-is; trade buckets go back as aggregate rows (they can't be
    // re-split), retried from a side buffer; first-touch rows stay in touchBuf.
    bookBuf = bound(book.concat(bookBuf));
    tradeRetry = bound(trades.concat(tradeRetry));
  } finally {
    flushing = false;
  }
}

// ── watchdog: a healthy socket is not a populated table ───────────────────────

/**
 * Which capture tables are stale right now. Pure, so the test can pin it.
 * The KXBTC15M tick capture is TWO live tables since 2026-09-23 (8a83df1):
 * fifteen_min_book_5s and fifteen_min_trades_10s. The first-hour tables `fifteen_min_trades` and
 * `fifteen_min_trades_1s` were replaced by them on purpose (1s rows were far too many) and are
 * never written — watching them would page forever.
 *   book: no book insert for WATCHDOG_STALE_MS.
 *   tape: book fresh but no tape insert for TAPE_STALE_MS (a dropped `trade` channel leaves the
 *         book flowing; a book stall already covers a dead socket or a failing flush).
 */
export function captureStaleTables({ now, startedAt, bookInsertedAt, tapeInsertedAt }) {
  if (now - startedAt < WATCHDOG_BOOT_GRACE_MS) return [];
  const out = [];
  const bookAge = now - (bookInsertedAt ?? startedAt);
  if (bookAge > WATCHDOG_STALE_MS) out.push({ table: 'fifteen_min_book_5s', ageMs: bookAge });
  const tapeAge = now - (tapeInsertedAt ?? startedAt);
  if (bookAge <= WATCHDOG_STALE_MS && tapeAge > TAPE_STALE_MS) out.push({ table: 'fifteen_min_trades_10s', ageMs: tapeAge });
  return out;
}

async function watchdog() {
  const stale = captureStaleTables({
    now: Date.now(),
    startedAt,
    bookInsertedAt: stats.lastInsertedAt,
    tapeInsertedAt: stats.tradesInsertedAt,
  });
  const key = stale.map((s) => s.table).join(',');
  if (key && key !== stats.alerting) {
    stats.alerting = key;
    const what = stale.map((s) => `${s.table} (${Math.round(s.ageMs / 60_000)} min)`).join(' · ');
    await postBotLog(
      `🟥 **KXBTC15M capture stalled** — no rows inserted into ${what}. ` +
        `wsConnected=${stats.wsConnected} · lastFlushError=${stats.lastFlushError?.message ?? 'none'} · ` +
        `check https://pmp-ingestion.fly.dev/health → crypto15m.book1s`,
    ).catch(() => {});
  } else if (!key && stats.alerting) {
    stats.alerting = false;
    await postBotLog('🟩 **KXBTC15M capture recovered** — book and tape rows are inserting again.').catch(() => {});
  }
}

// ── public ────────────────────────────────────────────────────────────────────

/**
 * First touch so far in the LIVE window, per side per limit: { yes: { "15": tauMs, … },
 * no: {…}, from_open }. The cockpit's "what this price has meant" readout uses it to
 * tell a FRESH drop (first touch this minute) from a price that has been there
 * before — the §2.7 distinction. Kalshi book data only; null when not tracked.
 */
export function getLiveFirstTouch(market) {
  const st = touchState.get(market);
  if (!st) return null;
  const obj = (m) => Object.fromEntries([...m].map(([l, v]) => [String(l), v.tau]));
  return { from_open: st.fromOpen, yes: obj(st.ft.yes), no: obj(st.ft.no) };
}

export function getBook1sHealth() {
  const now = Date.now();
  const recent = stats.insertLog.filter((e) => now - e.at <= 60_000);
  const spot = getPubSpot1s(now);
  return {
    enabled: process.env.BTC15M_CAPTURE_ENABLED !== '0',
    wsConnected: stats.wsConnected,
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
    firstTouchWindows: stats.firstTouchWindows,
    pendingFirstTouch: touchBuf.length,
    lock: { ...lockHealth(), pending: lockBuf.length },
    lastFlushError: stats.lastFlushError,
    alerting: stats.alerting,
    // P4 theory check: if p99 event-loop lag in weekday 10–16 ET is > 1s, the real fix
    // is moving this feed off the options process. Last full minute + the current one.
    eventLoopLagMsP99: loopLagLastMinP99,
    eventLoopLagMsP99Now: loopLag ? Math.round(loopLag.percentile(99) / 1e6) : null,
  };
}

export function startKalshiBtc15m() {
  if (process.env.BTC15M_CAPTURE_ENABLED === '0') {
    console.log('[btc15m] capture disabled via BTC15M_CAPTURE_ENABLED=0');
    return;
  }
  stopRequested = false;
  setFeedStatus(FEED_TAG, { connected: false, lastError: 'starting' });
  connect();
  scheduleRoll();
  if (!loopLag) { loopLag = monitorEventLoopDelay({ resolution: 20 }); loopLag.enable(); }
  sampleTimer = setInterval(sampleOnce, 1000);
  flushTimer = setInterval(() => { flush(); }, FLUSH_MS);
  watchdogTimer = setInterval(() => {
    if (loopLag) { loopLagLastMinP99 = Math.round(loopLag.percentile(99) / 1e6); loopLag.reset(); }
    watchdog();
  }, 60_000);
}

export function stopKalshiBtc15m() {
  stopRequested = true;
  for (const t of [sampleTimer, flushTimer, watchdogTimer]) if (t) clearInterval(t);
  if (rollTimer) clearTimeout(rollTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  sampleTimer = flushTimer = watchdogTimer = rollTimer = reconnectTimer = null;
  teardown();
}
