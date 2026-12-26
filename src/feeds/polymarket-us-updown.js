// Polymarket US Up/Down capture — the 5-Minute Board's writer.
// Spec: prediction-marketspicks/handoffs/FINAL_MINUTE_LANE_AND_5MIN_HUB_2026-10-27.md §4.6.
//
// Mirrors kalshi-btc15m.js in spirit: research/information capture, nothing prices off it, not a
// required feed (it can never 503 /health).
//
// What it writes:
//   poly_us_updown_book_5s  — top of book (Up/"Yes" side) for the CURRENT 5m window of BTC, ETH,
//                             SOL, XRP and (since 2026-12-17) DOGE, HYPE, ZEC, BNB every 15 s, every 5 s in the final 90 s (~32 rows a
//                             window, ~37K a day; BTC every 5 s for the whole window, ~60 rows,
//                             +8K a day, BTC5M_BOARD_REDESIGN U2), plus the current 15m window in ITS final 5 min
//                             at the same cadence (the site's "same closing minute" panel, ~12K a
//                             day). BTC's 15m window is sampled for its WHOLE 15 minutes (the
//                             Polymarket US bot's market; ~7K a day), each row carrying the
//                             Coinbase BTC-USD spot beside the quote (pub_spot*, same columns as
//                             fifteen_min_book_5s; null when Coinbase is stale or for other coins).
//                             14-day TTL (pg_cron poly-us-updown-book-cull).
//   poly_us_updown_windows  — one permanent ledger row per 5m AND 15m window, rolled 2 min after
//                             the close (retried each minute until 30 min after) from the closed
//                             event's outcome + published terms and this process's own book samples,
//                             plus `shares_traded` from the market's /bbo (contracts, not dollars).
//
// Reads (public gateway, no key):
//   GET /v1/events/slug/<coin>-updown-<h>-<UTC start>z — once per window for the market slug, and
//       again whenever the book 404s (its first ~90–120 s): the event's own bestBid/bestAsk stand
//       in, sizes null.
//   GET /v1/markets/<market slug>/book — the Yes-side book (lib/arb/depth.ts on the site).
//
// ⚠ The gateway keeps 5m events for a rolling ~120 h only (measured 2026-10-27), so the ledger is
// the long-run record: a catch-up sweep on boot and hourly re-reads any of the last 6 h of windows
// missing from it (those rows carry no book prices; source 'backfill').
//
// ⛔ Price to beat / settlement are Polymarket US's PUBLISHED market terms (stored for move_bps and
// audit; the site renders derived values only, decision D1). Nothing here stores an index print:
// pub_spot is Coinbase's exchange print only (never the BRTI-basket fallback), research-only. POLY_US_UPDOWN_ENABLED=0 switches it off without a redeploy.

import { getClient } from '../delivery/supabase.js';
import { registerFeed, recordTick, setFeedStatus } from '../observability/health.js';
import { getCoinSpot, COINBASE_SOURCE_TAG } from './coinbase-ws.js';

export const FEED = 'poly_us_updown';
const BASE = process.env.POLY_US_GATEWAY_BASE || 'https://gateway.polymarket.us';
const UA = { 'User-Agent': 'PredictionMarketsPicks/1.0', Accept: 'application/json' };
const ENABLED = process.env.POLY_US_UPDOWN_ENABLED !== '0';

/**
 * DOGE, HYPE, ZEC and BNB listed 5m + 15m on Polymarket US on 2026-12-15 (PMP POLY_US_ALTCOINS_ONE_PAGE_2026-12-17
 * U2): same 5 s book cadence and ledger rule as SOL/XRP, for the site's one altcoins page. Their market slugs are
 * `cpc<coin>-<coin>-updown-…` (BTC alone is `cpc-btc-…`) — read from the event, never built here. No spot for them.
 */
export const ALTCOINS = ['doge', 'hype', 'zec', 'bnb'];
export const COINS = ['btc', 'eth', 'sol', 'xrp', ...ALTCOINS];
/**
 * Polymarket US 15-minute metals (FIVE_FIFTEEN_MIN_TOOLS_DEEP_DIVE_2026-12-04 U4b): recorded by the hourly
 * sweep ONLY — closed windows into the ledger for the site's tape and base rates. No live sampling, no spot
 * (metals spot never renders on our pages; price_to_beat/settlement_price stay server-side). Slugs
 * `gold|silver|wti-updown-15m-…z` confirmed on the gateway 2026-12-04. Weekend/closed windows 404 → skipped.
 */
export const SWEEP_METALS = ['gold', 'silver', 'wti'];
/** Coins the sweep records per horizon: the eight coins everywhere, plus the metals at 15m. */
export function sweepCoins(horizon) {
  return horizon === '15m' ? [...COINS, ...SWEEP_METALS] : COINS;
}
export const HORIZONS = ['5m', '15m'];
export const HORIZON_MS = { '5m': 300_000, '15m': 900_000 };
/** 15m windows are captured in their last 5 minutes (when a 5m window closes with them) — except BTC's, whole. */
export const CAPTURE_FROM_TAU_MS = { '5m': 300_000, '15m': 300_000 };
export const FULL_WINDOW = new Set(['btc|15m']);
// All four coins since 2026-10-28 (bucket-loop §5): Coinbase prints only, never the BRTI basket.
const SPOT_COINS = new Set(['btc', 'eth', 'sol', 'xrp']);
export const FAST_TAU_MS = 90_000;
export const SLOW_EVERY_S = 15;
export const FAST_EVERY_S = 5;
// Windows sampled at the fast cadence start to finish: the site's Bitcoin 5-Minute board.
export const FAST_WHOLE = new Set(['btc|5m']);
// 15 s (was 120 s): the gateway shows the closed event with its settlementPrice ~35 s after the close
// (measured 2026-10-31 05:10Z), and window N's settlement = N+1's price to beat — the site's Bitcoin
// 5-Minute tool reads it as the official price to beat (BTC5M_POLY_US_TOOL_2026-10-31 A3). Not resolved
// yet → the existing retry loop tries again (every 15 s now, was 60 s), until ROLL_GIVE_UP_MS.
export const ROLL_DELAY_MS = 15_000;
export const ROLL_GIVE_UP_MS = 30 * 60_000;
const MAX_SPREAD = 0.15;

// ── pure helpers (test/feeds.polymarket-us-updown.test.js) ─────────────────────

const pad = (n) => String(n).padStart(2, '0');

/** `btc-updown-5m-2026-10-27-1230z` — the window START in UTC. */
export function eventSlug(coin, horizon, startMs) {
  const d = new Date(startMs);
  return `${coin}-updown-${horizon}-${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}z`;
}

export function windowStart(nowMs, horizon) {
  const len = HORIZON_MS[horizon];
  return Math.floor(nowMs / len) * len;
}

/** Sample on this 5-second boundary? Every 15 s, every 5 s inside the final 90 s; 15m only in its last 5 min unless FULL_WINDOW. */
export function shouldSample(tauMs, horizon, boundaryMs, coin) {
  const from = FULL_WINDOW.has(`${coin}|${horizon}`) ? HORIZON_MS[horizon] : CAPTURE_FROM_TAU_MS[horizon];
  if (tauMs <= 0 || tauMs > from) return false;
  const s = Math.round(boundaryMs / 1000);
  if (FAST_WHOLE.has(`${coin}|${horizon}`)) return s % FAST_EVERY_S === 0;
  if (tauMs <= FAST_TAU_MS) return s % FAST_EVERY_S === 0;
  return s % SLOW_EVERY_S === 0;
}

const num = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** `/book` body → best Yes bid/ask (dollars) and sizes. Levels are re-sorted best-first. */
export function topOfBook(body) {
  const md = body?.marketData;
  if (!md) return null;
  const lv = (arr) => (Array.isArray(arr) ? arr : []).map((l) => ({ px: num(l?.px?.value), qty: num(l?.qty) })).filter((l) => l.px != null && l.px > 0 && l.px < 1);
  const bids = lv(md.bids).sort((a, b) => b.px - a.px);
  const asks = lv(md.offers).sort((a, b) => a.px - b.px);
  return {
    up_bid: bids[0]?.px ?? null,
    up_ask: asks[0]?.px ?? null,
    bid_size: bids[0]?.qty ?? null,
    ask_size: asks[0]?.qty ?? null,
  };
}

/** Venue snapshot time of a `/book` body (ms), or null. transactTime carries ns digits; Date.parse needs ≤ ms. */
export function bookTransactMs(body) {
  const t = body?.marketData?.transactTime;
  if (typeof t !== 'string') return null;
  const ms = Date.parse(t.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isFinite(ms) ? ms : null;
}

/** fetched − venue snapshot, ms (≥ 0); null when the venue time is unknown. */
export function bookAgeMs(fetchedMs, transactMs) {
  if (transactMs == null || !Number.isFinite(fetchedMs)) return null;
  return Math.max(0, Math.round(fetchedMs - transactMs));
}

/**
 * Cache-buster for reads that must be fresh. The gateway sits behind a CDN with cache-control max-age=30:
 * a plain GET of /book returned a book 11–30 s old (cf-cache-status HIT), which is what made the P5 paper
 * ledger buy winners before the price moved (BTC5M_FAIR_VALUE_LANE_2026-12-03 U1). A unique query string
 * misses the cache: measured 0.0–0.2 s old on 2026-12-03.
 */
export function freshPath(path, nowMs = Date.now()) {
  return `${path}${path.includes('?') ? '&' : '?'}_=${nowMs}`;
}

/** Event market's own bestBid/bestAsk (the Yes side; the book stand-in while /book 404s). */
export function topFromEventMarket(m) {
  if (!m) return null;
  const bid = num(m.bestBidQuote?.value);
  const ask = num(m.bestAskQuote?.value);
  return { up_bid: bid != null && bid > 0 && bid < 1 ? bid : null, up_ask: ask != null && ask > 0 && ask < 1 ? ask : null, bid_size: null, ask_size: null };
}

/** Up mid in cents (2 dp) from a sample — two-sided, uncrossed, spread ≤ 15¢; else null. */
export function midCents(s) {
  if (!s || s.up_bid == null || s.up_ask == null) return null;
  if (s.up_ask < s.up_bid || s.up_ask - s.up_bid > MAX_SPREAD + 1e-9) return null;
  return Math.round(((s.up_bid + s.up_ask) / 2) * 10000) / 100;
}

/** Coinbase spot columns for a book row — BTC only, Coinbase prints only (never the index-basket fallback). */
export function spotColumns(coin, spot) {
  if (!SPOT_COINS.has(coin) || !spot || spot.source !== COINBASE_SOURCE_TAG) return { pub_spot: null, pub_spot_age_ms: null, pub_spot_source: null };
  return { pub_spot: spot.price, pub_spot_age_ms: Math.max(0, Math.round(spot.ageMs)), pub_spot_source: spot.source };
}

/**
 * Contracts traded in a window from `/v1/markets/<market slug>/bbo` (`marketData.sharesTraded`, $1 notional each —
 * contracts, never dollars). The event body carries no volume field and `/trades` + `/stats` 404 (measured
 * 2026-12-17). Null when absent or unparseable — never 0. Mirror of the site's lib/five-min/ledger.ts sharesTradedFromBbo.
 */
export function sharesTradedFromBbo(body) {
  const v = num(body?.marketData?.sharesTraded);
  return v != null && v >= 0 ? v : null;
}

/** The four ledger prices from one window's samples ({tau_ms, up_bid, up_ask}, any order). */
export function windowPrices(samples) {
  const s = [...samples].sort((a, b) => b.tau_ms - a.tau_ms); // earliest first
  const lastAtOrBefore = (tau) => {
    let hit = null;
    for (const x of s) if (x.tau_ms >= tau && midCents(x) != null) hit = x;
    return hit ? midCents(hit) : null;
  };
  const firstPriced = s.find((x) => midCents(x) != null);
  const lastPriced = [...s].reverse().find((x) => midCents(x) != null);
  return {
    up_open_c: firstPriced ? midCents(firstPriced) : null,
    up_t60_c: lastAtOrBefore(60_000),
    up_t30_c: lastAtOrBefore(30_000),
    up_final_c: lastPriced ? midCents(lastPriced) : null,
    observations: s.length,
  };
}

const parseArr = (v) => {
  if (Array.isArray(v)) return v;
  try {
    const a = JSON.parse(v);
    return Array.isArray(a) ? a : null;
  } catch {
    return null;
  }
};

/** 'up' | 'down' from a resolved market (by the long side's name, never array order), else null. Mirror of the site's lib/five-min/ledger.ts. */
export function resolvedResult(m) {
  const outcomes = parseArr(m?.outcomes)?.map(String);
  const prices = parseArr(m?.outcomePrices)?.map(num);
  if (!outcomes || !prices || outcomes.length !== 2 || prices.length !== 2) return null;
  const longName = m.marketSides?.find((x) => x.long === true)?.description ?? 'Yes';
  const i = outcomes.indexOf(longName);
  if (i < 0) return null;
  if (prices[i] === 1 && prices[1 - i] === 0) return 'up';
  if (prices[i] === 0 && prices[1 - i] === 1) return 'down';
  return null;
}

/** A closed event body (+ this process's samples, may be empty) → a ledger row, or null while unresolved. */
export function ledgerRow(body, coin, horizon, samples = []) {
  const ev = body?.event;
  const m = ev?.markets?.[0];
  const t = m?.assetPriceTerms;
  if (!ev?.slug || !m?.slug || !t?.windowStart || !t?.windowEnd) return null;
  if (t.horizon && t.horizon !== horizon) return null;
  if (!(ev.closed || m.closed)) return null;
  const result = resolvedResult(m);
  if (!result) return null;
  const ptb = num(t.priceToBeat?.value);
  const sp = num(t.settlementPrice?.value);
  if (ptb != null && sp != null && (sp >= ptb ? 'up' : 'down') !== result) return null;
  const move = ptb != null && sp != null && ptb > 0 ? Math.round(((sp - ptb) / ptb) * 1e4 * 1000) / 1000 : null;
  const prices = samples.length ? windowPrices(samples) : { up_open_c: null, up_t60_c: null, up_t30_c: null, up_final_c: null, observations: 0 };
  // A window sampled only in its last 5 minutes has no opening read — its first sample is T−5 min.
  if (CAPTURE_FROM_TAU_MS[horizon] < HORIZON_MS[horizon] && !FULL_WINDOW.has(`${coin}|${horizon}`)) prices.up_open_c = null;
  return {
    coin,
    horizon,
    window_start: new Date(Date.parse(t.windowStart)).toISOString(),
    window_end: new Date(Date.parse(t.windowEnd)).toISOString(),
    event_slug: ev.slug,
    market_slug: m.slug,
    result,
    price_to_beat: ptb,
    settlement_price: sp,
    move_bps: move,
    ...prices,
    source: samples.length ? 'worker' : 'backfill',
    captured_at: new Date().toISOString(),
  };
}

// ── gateway ───────────────────────────────────────────────────────────────────

async function getJson(path, timeoutMs = 4_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${BASE}${path}`, { headers: UA, signal: ctrl.signal });
    if (res.status === 404) return { status: 404, body: null };
    if (!res.ok) return { status: res.status, body: null };
    const body = await res.json();
    return { status: 200, body, receivedMs: Date.now() };
  } catch {
    return { status: 0, body: null };
  } finally {
    clearTimeout(timer);
  }
}

// ── state ─────────────────────────────────────────────────────────────────────

const state = {
  started: false,
  timer: null,
  sweepTimer: null,
  rowsWritten: 0,
  windowsRolled: 0,
  sweepRows: 0,
  lastSampleAt: null,
  lastRollAt: null,
  lastError: null,
  lastErrorAt: null,
};
/** `${coin}|${horizon}|${startMs}` → { marketSlug, samples: [] } */
const windows = new Map();
/** `${coin}|${horizon}|${startMs}` → first roll attempt due (ms) for windows awaiting the ledger. */
const pendingRolls = new Map();
let buffer = [];

function noteError(where, err) {
  state.lastError = `${where}: ${err?.message ?? err}`;
  state.lastErrorAt = new Date().toISOString();
  setFeedStatus(FEED, { lastError: state.lastError, lastErrorAt: state.lastErrorAt });
}

async function marketSlugFor(coin, horizon, startMs) {
  const key = `${coin}|${horizon}|${startMs}`;
  let w = windows.get(key);
  if (!w) {
    w = { marketSlug: null, samples: [] };
    windows.set(key, w);
    pendingRolls.set(key, startMs + HORIZON_MS[horizon] + ROLL_DELAY_MS);
  }
  return w;
}

async function sampleOne(coin, horizon, boundaryMs) {
  const startMs = windowStart(boundaryMs, horizon);
  const endMs = startMs + HORIZON_MS[horizon];
  const tauMs = endMs - boundaryMs;
  if (!shouldSample(tauMs, horizon, boundaryMs, coin)) return;
  const w = await marketSlugFor(coin, horizon, startMs);
  let eventMarket = null;
  if (!w.marketSlug) {
    const ev = await getJson(`/v1/events/slug/${eventSlug(coin, horizon, startMs)}`);
    eventMarket = ev.body?.event?.markets?.[0] ?? null;
    if (!eventMarket?.slug) return;
    w.marketSlug = eventMarket.slug;
  }
  const book = await getJson(freshPath(`/v1/markets/${encodeURIComponent(w.marketSlug)}/book`));
  let top = book.status === 200 ? topOfBook(book.body) : null;
  let src = top ? 'book' : null;
  let fetchedMs = top ? book.receivedMs : null;
  let ageMs = top ? bookAgeMs(book.receivedMs, bookTransactMs(book.body)) : null;
  if (!top && book.status === 404) {
    // Always re-read the event fresh here: the copy fetched for the slug may be from the CDN cache.
    const ev = await getJson(freshPath(`/v1/events/slug/${eventSlug(coin, horizon, startMs)}`));
    eventMarket = ev.body?.event?.markets?.[0] ?? eventMarket;
    top = topFromEventMarket(eventMarket);
    if (top) { src = 'event'; fetchedMs = ev.receivedMs ?? null; ageMs = null; }
  }
  if (!top) return;
  const row = {
    coin,
    horizon,
    market_slug: w.marketSlug,
    observed_at: new Date(boundaryMs).toISOString(),
    tau_ms: tauMs,
    ...top,
    ...spotColumns(coin, getCoinSpot(coin, boundaryMs)),
    fetched_at: fetchedMs != null ? new Date(fetchedMs).toISOString() : null,
    book_age_ms: ageMs,
    book_src: src,
  };
  w.samples.push({ tau_ms: tauMs, up_bid: top.up_bid, up_ask: top.up_ask });
  buffer.push(row);
}

async function flush() {
  if (!buffer.length) return;
  const rows = buffer;
  buffer = [];
  const { error } = await getClient().from('poly_us_updown_book_5s').upsert(rows, { onConflict: 'market_slug,observed_at', ignoreDuplicates: true });
  if (error) {
    noteError('book insert', error);
    return;
  }
  state.rowsWritten += rows.length;
}

/** A closed window's contracts traded, or null on any failure (one extra read per window, at the roll). */
async function sharesTradedFor(marketSlug) {
  const r = await getJson(`/v1/markets/${encodeURIComponent(marketSlug)}/bbo`);
  return r.status === 200 ? sharesTradedFromBbo(r.body) : null;
}

async function rollDue(nowMs) {
  for (const [key, dueMs] of pendingRolls) {
    if (nowMs < dueMs) continue;
    const [coin, horizon, startStr] = key.split('|');
    const startMs = Number(startStr);
    if (nowMs > startMs + HORIZON_MS[horizon] + ROLL_GIVE_UP_MS) {
      pendingRolls.delete(key);
      windows.delete(key);
      continue;
    }
    const ev = await getJson(`/v1/events/slug/${eventSlug(coin, horizon, startMs)}`);
    const w = windows.get(key);
    const row = ev.body ? ledgerRow(ev.body, coin, horizon, w?.samples ?? []) : null;
    if (!row) {
      pendingRolls.set(key, nowMs + 15_000); // not resolved yet — retry in 15 s
      continue;
    }
    row.shares_traded = await sharesTradedFor(row.market_slug);
    const { error } = await getClient().from('poly_us_updown_windows').upsert(row, { onConflict: 'coin,horizon,window_start' });
    if (error) {
      noteError('ledger upsert', error);
      pendingRolls.set(key, nowMs + 60_000);
      continue;
    }
    pendingRolls.delete(key);
    windows.delete(key);
    state.windowsRolled += 1;
    state.lastRollAt = new Date().toISOString();
  }
}

/** Re-read any of the last `hours` of 5m/15m windows missing from the ledger (the gateway forgets 5m after ~120 h). */
export async function sweepMissing({ hours = 6, nowMs = Date.now() } = {}) {
  const since = new Date(nowMs - hours * 3_600_000).toISOString();
  const { data, error } = await getClient()
    .from('poly_us_updown_windows')
    .select('coin, horizon, window_start')
    .gte('window_start', since)
    .order('window_start', { ascending: true })
    .limit(1000); // 6 h × ((12 + 4) × 8 coins + 4 × 3 metals) = 840 rows max — inside one page
  if (error) {
    noteError('sweep read', error);
    return 0;
  }
  const have = new Set((data ?? []).map((r) => `${r.coin}|${r.horizon}|${Date.parse(r.window_start)}`));
  let wrote = 0;
  for (const horizon of HORIZONS) {
    const len = HORIZON_MS[horizon];
    const newest = windowStart(nowMs, horizon) - 2 * len; // closed ≥ one window ago
    for (const coin of sweepCoins(horizon)) {
      for (let s = newest; s >= nowMs - hours * 3_600_000; s -= len) {
        const key = `${coin}|${horizon}|${s}`;
        if (have.has(key) || pendingRolls.has(key)) continue;
        const ev = await getJson(`/v1/events/slug/${eventSlug(coin, horizon, s)}`);
        const row = ev.body ? ledgerRow(ev.body, coin, horizon, []) : null;
        if (!row) continue;
        row.shares_traded = await sharesTradedFor(row.market_slug);
        const { error: e2 } = await getClient().from('poly_us_updown_windows').upsert(row, { onConflict: 'coin,horizon,window_start', ignoreDuplicates: true });
        if (e2) noteError('sweep upsert', e2);
        else wrote += 1;
        await new Promise((r) => setTimeout(r, 200)); // ≤ 5 req/s
      }
    }
  }
  state.sweepRows += wrote;
  return wrote;
}

async function tick() {
  const boundaryMs = Math.round(Date.now() / 5000) * 5000;
  try {
    await Promise.all(COINS.flatMap((c) => HORIZONS.map((h) => sampleOne(c, h, boundaryMs).catch((e) => noteError(`sample ${c} ${h}`, e)))));
    if (buffer.length) state.lastSampleAt = new Date(boundaryMs).toISOString();
    await flush();
    await rollDue(Date.now());
    recordTick(FEED);
    setFeedStatus(FEED, { rowsWritten: state.rowsWritten, windowsRolled: state.windowsRolled, sweepRows: state.sweepRows, lastSampleAt: state.lastSampleAt, lastRollAt: state.lastRollAt });
  } catch (e) {
    noteError('tick', e);
  }
}

function schedule() {
  const now = Date.now();
  const next = Math.ceil((now + 1) / 5000) * 5000;
  state.timer = setTimeout(async () => {
    await tick();
    schedule();
  }, next - now);
}

export function startPolymarketUsUpdown() {
  registerFeed(FEED);
  if (!ENABLED) {
    setFeedStatus(FEED, { enabled: false });
    console.log('[poly-us-updown] disabled (POLY_US_UPDOWN_ENABLED=0)');
    return;
  }
  if (state.started) return;
  state.started = true;
  setFeedStatus(FEED, { enabled: true });
  schedule();
  const sweep = () => sweepMissing().then((n) => n && console.log(`[poly-us-updown] sweep wrote ${n} missing windows`)).catch((e) => noteError('sweep', e));
  setTimeout(sweep, 30_000);
  state.sweepTimer = setInterval(sweep, 60 * 60_000);
  console.log('[poly-us-updown] started: 5m book 15 s / 5 s final 90 s (BTC 5 s whole window), 15m final 5 min (BTC whole window + Coinbase spot), 5m+15m ledger roll T+2 min');
}

export function stopPolymarketUsUpdown() {
  clearTimeout(state.timer);
  clearInterval(state.sweepTimer);
  state.started = false;
}

/**
 * The bitcoin 5m and 15m windows open right now whose market slug is known — the trade tape's subscription
 * (feeds/polymarket-us-trades.js, BTC_MAKER_BUCKETS U4). Empty before the first sample resolves a slug.
 */
export function currentBtcMarkets(nowMs = Date.now()) {
  const out = [];
  for (const [k, w] of windows) {
    const [coin, horizon, start] = k.split('|');
    const startMs = Number(start);
    if (coin !== 'btc' || !w.marketSlug) continue;
    if (nowMs >= startMs && nowMs < startMs + HORIZON_MS[horizon]) out.push({ slug: w.marketSlug, horizon });
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

export function getPolymarketUsUpdownHealth() {
  return { enabled: ENABLED, ...state, timer: undefined, sweepTimer: undefined, openWindows: windows.size, pendingRolls: pendingRolls.size, buffered: buffer.length };
}
