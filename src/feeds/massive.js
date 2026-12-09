// Massive REST poller (was Polygon pre-rebrand).
//
// Architecture decision per BUILD_PLAN §6: REST polling primary, WebSocket
// deferred to v2. Massive's /v3/snapshot/options/{underlyingAsset} returns
// fully-computed Greeks + IV server-side on the Options Advanced tier — that
// collapses our pipeline from "subscribe → solve IV in JS" to "fetch chain →
// take their IV". Brent's-method solver in src/engine/options.js stays as a
// fallback for null-IV strikes (deep ITM with no live two-sided quote).
//
// Tier: real-time as of 2026-05-04 (Options Advanced). Same URL, same response
// shape — Massive flipped server-side on the existing API key, no code change
// in this file. WRITER_TAG=intraday in production; the delayed_test branch is
// preserved for any future bridge scenario.
//
// Auth: Bearer header, NOT query param. Plan §6 spec. Some Massive endpoints
// also accept ?apiKey= as a fallback; we use the header form so the key never
// shows up in any URL log.

import { setFeedStatus, recordTick } from '../observability/health.js';
import {
  DELTA_FILTER_MIN,
  DELTA_FILTER_MAX,
  OPTION_QUALITY_MIN_VOLUME,
  OPTION_QUALITY_MIN_OI,
  OPTION_QUALITY_MAX_SPREAD_RATIO,
  OPTION_VOLUME_SPECULATIVE_MAX,
} from '../engine/thresholds.js';

const MASSIVE_BASE = process.env.MASSIVE_API_BASE || 'https://api.massive.com';

// Cadence: 15min during US options market hours, 1h off-hours. Reduced from
// 5s on 2026-05-05 after Massive Options Advanced (real-time) tier was cut;
// off-hours dropped from 60s → 1h on 2026-05-06 since the delayed tier only
// refreshes ~every 15 min and the options market is closed off-hours, so 60s
// polling was just re-fetching the same stale snapshot. Restore market=5s and
// off=60s when the replacement real-time source is wired.
const POLL_INTERVAL_MARKET_MS = 15 * 60 * 1000;
const POLL_INTERVAL_OFF_MS = 60 * 60 * 1000;

// Limit the chain pull to plausibly-near-the-money strikes. Massive returns up
// to 250 contracts per page; SLV weekly chains are ~40-60 strikes per side, so
// 250 covers both sides plus headroom.
const CHAIN_LIMIT = 250;

// Per-underlying chain cache. Key = underlying, value = { fetchedAt, expirationDate, contracts }.
const chainCache = new Map();

let stopRequested = false;
const timers = new Map(); // underlying → setTimeout id

// US equity/options market full-closure holidays (NYSE / Cboe / OPRA). Keyed
// by the ET calendar date (YYYY-MM-DD). Verified against the NYSE Group
// 2025–2027 holiday calendar (ir.theice.com, 2024-11 announcement).
//
// Half-day early closes (1 PM ET) ARE special-cased since 2026-12-09 (site handoff
// OIL_EIA_LANE_AND_BITCOIN_AFTER_HOURS B1 step 10): the session ends at 1:00 PM,
// so 1–4 PM on those days is not an options session — the engine pauses instead
// of pricing against a chain that stopped printing, and the bitcoin 2, 3 and 4 PM
// settles become after-hours events. Same dates as the site's
// lib/tools/nyse-early-closes.json (US_MARKET_EARLY_CLOSES below).
//
// UPDATE ANNUALLY: append the next year's dates from the NYSE calendar before
// the prior year lapses, or the bot will treat new-year holidays as trading
// days. (Tracked: handoffs/FLY_BOT_MARKET_HOURS_GATE_2026-06-13.md)
const US_MARKET_HOLIDAYS = new Set([
  // 2026
  '2026-01-01', // New Year's Day
  '2026-01-19', // Martin Luther King Jr. Day
  '2026-02-16', // Washington's Birthday
  '2026-04-03', // Good Friday
  '2026-05-25', // Memorial Day
  '2026-06-19', // Juneteenth
  '2026-07-03', // Independence Day (observed — Jul 4 is a Saturday)
  '2026-09-07', // Labor Day
  '2026-11-26', // Thanksgiving Day
  '2026-12-25', // Christmas Day
  // 2027
  '2027-01-01', // New Year's Day
  '2027-01-18', // Martin Luther King Jr. Day
  '2027-02-15', // Washington's Birthday
  '2027-03-26', // Good Friday
  '2027-05-31', // Memorial Day
  '2027-06-18', // Juneteenth (observed — Jun 19 is a Saturday)
  '2027-07-05', // Independence Day (observed — Jul 4 is a Sunday)
  '2027-09-06', // Labor Day
  '2027-11-25', // Thanksgiving Day
  '2027-12-24', // Christmas Day (observed — Dec 25 is a Saturday)
]);

// ET calendar date as YYYY-MM-DD, DST-safe via the en-CA locale (which formats
// as ISO-style YYYY-MM-DD). Used for the holiday-set lookup.
function etDateKey(now = new Date()) {
  return new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

function isUsMarketHoliday(now = new Date()) {
  return US_MARKET_HOLIDAYS.has(etDateKey(now));
}

// US options market hours: Mon–Fri 9:30 AM – 4:00 PM ET, excluding full-closure
// market holidays. We convert "now" to ET via toLocaleString and check the ET
// wall clock — this handles DST automatically without pulling in a tz library.
//
// This is the single source of truth for "is the trading bot allowed to fire?"
// Both the per-commodity snapshot scheduler AND the expiration-burst gate in
// src/index.js depend on it returning false on weekends and holidays, so the
// engine never prices an edge against a dark/frozen OPRA chain.
// NYSE early closes (1:00 PM ET), mirroring the site's lib/tools/nyse-early-closes.json — extend both each December.
const US_MARKET_EARLY_CLOSES = new Map([
  ['2026-11-27', 13 * 60],
  ['2026-12-24', 13 * 60],
  ['2027-11-26', 13 * 60],
  ['2028-07-03', 13 * 60],
  ['2028-11-24', 13 * 60],
]);

/** The options session's close, as minutes after ET midnight, on the ET date of `now` (960 = 4:00 PM). */
function sessionCloseMinute(now = new Date()) {
  return US_MARKET_EARLY_CLOSES.get(etDateKey(now)) ?? 16 * 60;
}

function isOptionsMarketOpen(now = new Date()) {
  const et = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const day = et.getDay(); // 0=Sun, 6=Sat
  if (day === 0 || day === 6) return false;
  if (isUsMarketHoliday(now)) return false;
  const minutes = et.getHours() * 60 + et.getMinutes();
  return minutes >= 9 * 60 + 30 && minutes < sessionCloseMinute(now);
}

/**
 * Does the hourly settle closing at `closeMs` belong to the options session (site handoff B1 decision 1: an event
 * belongs to the session it CLOSES in)? Trading day, top of the hour, 10:00 through the session close (4 PM, or
 * 1 PM on a half day). Every other hourly settle is an after-hours event.
 */
function isOptionsSettleClose(closeMs) {
  const d = new Date(closeMs);
  const et = new Date(d.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const day = et.getDay();
  if (day === 0 || day === 6 || isUsMarketHoliday(d)) return false;
  if (et.getMinutes() !== 0) return false;
  const hour = et.getHours();
  return hour >= 10 && hour * 60 <= sessionCloseMinute(d);
}

function num(v) {
  if (v == null) return null;
  const n = typeof v === 'number' ? v : Number.parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

// Massive snapshot row → engine-internal contract shape.
function normalizeContract(c) {
  const details = c?.details || {};
  const greeks = c?.greeks || {};
  const lastQuote = c?.last_quote || {};
  const lastTrade = c?.last_trade || {};
  const day = c?.day || {};
  return {
    ticker: details.ticker || c.ticker || null,
    contractType: details.contract_type || null, // 'call' | 'put'
    strike: num(details.strike_price),
    expirationDate: details.expiration_date || null,
    iv: num(c.implied_volatility),
    delta: num(greeks.delta),
    gamma: num(greeks.gamma),
    theta: num(greeks.theta),
    vega: num(greeks.vega),
    bid: num(lastQuote.bid),
    ask: num(lastQuote.ask),
    last: num(lastTrade.price),
    volume24h: num(day.volume),
    openInterest: num(c.open_interest),
    breakEven: num(c.break_even_price),
    underlyingPrice: num(c.underlying_asset?.price),
  };
}

// Plan §10 delta filter — `0.15 ≤ |Δ| ≤ 0.85` to keep the in-memory map
// manageable across four ETFs. Missing-delta passthrough so the bridge-week
// 15-min-delayed tier (which returns greeks: {}) still produces a chain.
// After Mon/Tue real-time cutover, greeks populate live and the filter
// activates — chain shrinks from ~250 contracts → ~50–80 per ETF.
function passesDeltaFilter(c) {
  if (c.delta == null) return true;
  const abs = Math.abs(c.delta);
  return abs >= DELTA_FILTER_MIN && abs <= DELTA_FILTER_MAX;
}

// Quality filters per handoff §2.3 — drop dust strikes that produce phantom
// "options imply 0%" rows when their garbage IV gets pulled into smile
// interpolation. Each predicate uses null-passthrough so cold-start / off-hours
// (no quote, no day-volume yet) doesn't zero out the chain.
function passesQualityFilters(c) {
  // (1) Bid > $0. A $0 bid means the market thinks the option is worthless;
  // any IV computed against it is unreliable.
  if (c.bid != null && c.bid <= 0) return false;

  // (2) 24h volume ≥ MIN. Strikes with no trading activity have stale prints
  // and noisy IV. Null volume passes — Massive sometimes omits day.volume on
  // weekend snapshots.
  if (c.volume24h != null && c.volume24h < OPTION_QUALITY_MIN_VOLUME) return false;

  // (3) Spread/mid ≤ 25%. Wide quotes mean the mid (and any IV solved against
  // it) is a fiction — the true price could be anywhere across the spread.
  if (c.bid != null && c.ask != null && c.bid > 0 && c.ask > 0) {
    const mid = (c.bid + c.ask) / 2;
    const spread = c.ask - c.bid;
    if (mid > 0 && spread / mid > OPTION_QUALITY_MAX_SPREAD_RATIO) return false;
  }

  // (4) Open interest ≥ MIN. Low OI = nobody actually holds this strike;
  // displayed price is more market-maker placeholder than fair value.
  if (c.openInterest != null && c.openInterest < OPTION_QUALITY_MIN_OI) return false;

  return true;
}

// "Speculative" tag for contracts that pass the minimum filters but are thin
// enough that the engine should treat any edge they imply as advisory. The
// commodity-base smile builder propagates this tag to the row's confidence.
function isSpeculativeOption(c) {
  if (c.volume24h == null) return false;
  return c.volume24h <= OPTION_VOLUME_SPECULATIVE_MAX;
}

async function fetchChain(underlying, expirationDate) {
  const apiKey = process.env.MASSIVE_API_KEY;
  if (!apiKey) throw new Error('MASSIVE_API_KEY not set');

  const params = new URLSearchParams({ limit: String(CHAIN_LIMIT) });
  if (expirationDate) params.set('expiration_date', expirationDate);
  const url = `${MASSIVE_BASE}/v3/snapshot/options/${underlying}?${params}`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`massive ${res.status} ${url.replace(apiKey, '<redacted>')}: ${body.slice(0, 200)}`);
  }
  const json = await res.json();
  const results = Array.isArray(json?.results) ? json.results : [];
  return results
    .map(normalizeContract)
    .filter((c) => c.strike != null)
    .filter(passesDeltaFilter)
    .filter(passesQualityFilters)
    .map((c) => ({ ...c, speculative: isSpeculativeOption(c) }));
}

async function pollOnce(underlying, expirationDateRef) {
  try {
    const expDate = expirationDateRef.value;
    const contracts = await fetchChain(underlying, expDate);
    chainCache.set(underlying, {
      fetchedAt: Date.now(),
      expirationDate: expDate,
      contracts,
    });
    recordTick(`massive_${underlying.toLowerCase()}`);
    setFeedStatus(`massive_${underlying.toLowerCase()}`, {
      connected: true,
      lastError: null,
    });
  } catch (err) {
    console.warn(`[massive] poll ${underlying} failed: ${err?.message || err}`);
    setFeedStatus(`massive_${underlying.toLowerCase()}`, {
      connected: false,
      lastError: (err?.message || String(err)).slice(0, 240),
    });
  }
}

function schedule(underlying, expirationDateRef) {
  if (stopRequested) return;
  const delay = isOptionsMarketOpen() ? POLL_INTERVAL_MARKET_MS : POLL_INTERVAL_OFF_MS;
  const t = setTimeout(async () => {
    await pollOnce(underlying, expirationDateRef);
    schedule(underlying, expirationDateRef);
  }, delay);
  timers.set(underlying, t);
}

// Public API.

export function startMassivePoller(underlying, expirationDateRef) {
  stopRequested = false;
  // Kick off immediately so the cache fills before the first engine snapshot.
  pollOnce(underlying, expirationDateRef).then(() => schedule(underlying, expirationDateRef));
  console.log(`[massive] started poller for ${underlying}`);
}

export function stopMassivePoller(underlying) {
  const t = timers.get(underlying);
  if (t) {
    clearTimeout(t);
    timers.delete(underlying);
  }
}

export function stopAllMassivePollers() {
  stopRequested = true;
  for (const [u, t] of timers) {
    clearTimeout(t);
    timers.delete(u);
  }
}

export function getChain(underlying) {
  return chainCache.get(underlying) || null;
}

// Underlying ETF previous-day close. Available on the Options Advanced tier
// (the live stocks endpoints `/v2/snapshot/...` and `/v1/last/stocks/...`
// return 403 NOT_AUTHORIZED on options-only plans).
//
// The engine uses this as the ETF underlying price when the options chain
// itself doesn't carry `underlying_asset.price` (15-min delayed tier off-hours,
// or quiet weekends). Real-time tier on Options Advanced fills the chain's
// underlying price live, so this is a bridge-week / off-hours fallback.
//
// Cached for 1 hour because previous-close moves once per day at most.
const prevCloseCache = new Map(); // ticker → { fetchedAt, close }
const PREV_CLOSE_TTL_MS = 60 * 60 * 1000;

export async function fetchPrevClose(ticker) {
  const cached = prevCloseCache.get(ticker);
  if (cached && Date.now() - cached.fetchedAt < PREV_CLOSE_TTL_MS) {
    return cached.close;
  }
  const apiKey = process.env.MASSIVE_API_KEY;
  if (!apiKey) throw new Error('MASSIVE_API_KEY not set');
  const url = `${MASSIVE_BASE}/v2/aggs/ticker/${ticker}/prev?adjusted=true`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`massive prev ${ticker} ${res.status}`);
  const json = await res.json();
  const close = num(json?.results?.[0]?.c);
  if (close == null) throw new Error(`massive prev ${ticker}: no close in response`);
  prevCloseCache.set(ticker, { fetchedAt: Date.now(), close });
  return close;
}

export { isOptionsMarketOpen, isOptionsSettleClose, sessionCloseMinute, isUsMarketHoliday, passesDeltaFilter, passesQualityFilters, isSpeculativeOption };
